import { unscopedPrisma } from "@/lib/prisma/unscoped";
import { assertTransactionTimeouts } from "@/lib/db/transaction-timeouts";
import { deriveInitials, resolvePrimaryTheme, resolveSidebarTheme, type ResolvedPrimaryTheme, type ResolvedSidebarTheme } from "@/lib/theme";
import { MATROOM_DEFAULT_BRANDING } from "@/lib/branding/default-palette";
import { resolveDefaultBrandingVariant } from "@/lib/branding/resolve-default-variant";
import { DateTime } from "luxon";
import { resolveInvoiceState, isUnreviewed, type AcknowledgeableInvoice } from "@/lib/billing/deadline";
import { loadSubscriptionListFacts, type SubscriptionListFacts } from "@/lib/billing/subscription-service";
import { fromCents, toCents } from "@/lib/billing/subscription-pricing";
import type { Academy, OrganizationStatus, Prisma } from "@/generated/prisma/client";

/**
 * The full set of genuinely platform-level Academy lookups — every one of
 * these resolves a tenant's IDENTITY from a public, pre-auth signal (a kiosk
 * device's slug, a cron job's own id, a hardcoded signup allowlist), which is
 * exactly the shape that can never itself be organization-scoped: a query
 * cannot be filtered by the organization it exists to discover.
 *
 * Isolating `unscopedPrisma` to this one small module (rather than
 * allowlisting every route/page that happened to need one of these) is
 * deliberate. The previous allowlist named 8 individual route files, several
 * of them the exact unauthenticated, pre-tenant surfaces that produced every
 * real leak in this codebase (revision 23/24) — a lint-blessed
 * general-purpose unscoped client sitting directly in `signup/page.tsx`
 * meant the *next* edit to that exact file got no warning at all, which is
 * the guard going quiet precisely where it is needed most. Every other
 * caller now imports a function that does ONE thing, never a client that
 * can do anything.
 */

/**
 * Resolves an Academy by its public URL slug (kiosk devices, self-signup).
 * `null` if no row matches — callers decide what "not found" means for
 * their own response shape (a generic 404, an indistinguishable
 * "invalid_token", etc.), so this never throws on a miss.
 */
export async function resolveAcademyBySlug(slug: string): Promise<Academy | null> {
  return unscopedPrisma.academy.findUnique({ where: { slug } });
}

/**
 * Resolves an Academy's own id/name/organizationId from its id — for
 * callers that already know WHICH academy (a cron's own per-academy
 * iteration, a notification event keyed on `academyId`) but not yet which
 * organization it belongs to.
 *
 * Named `...OrThrow`, matching Prisma's own convention this wraps
 * (`findUniqueOrThrow`) — deliberately NOT the same null-on-miss contract
 * as `resolveAcademyBySlug` above. Both take an id-shaped input and look
 * similar at the call site, so the failure behavior has to be visible in
 * the name, not something a caller has to go read the implementation to
 * discover. Throws if the id doesn't name a real row: every current
 * caller already knows this id came from its own trusted source (a
 * `ClassSession`/`AttendanceRecord` FK, a cron's own just-fetched list),
 * so a miss here means real data corruption, not a value worth handling
 * gracefully.
 */
export async function resolveAcademyByIdOrThrow(
  academyId: string,
): Promise<Pick<Academy, "id" | "name" | "organizationId">> {
  return unscopedPrisma.academy.findUniqueOrThrow({
    where: { id: academyId },
    select: { id: true, name: true, organizationId: true },
  });
}

export interface SignupOrganization {
  id: string;
  name: string;
  academies: Array<{ slug: string; name: string }>;
}

/**
 * MULTI_ACADEMY_AND_KIDS_BELTS.md Phase 5 — replaces the old
 * `listSignupAcademies`'s hardcoded `z.enum(["escazu", "escalante"])`
 * stopgap. That restriction existed because signup was public and
 * pre-tenant — its unrestricted predecessor leaked every academy across
 * every organization to anonymous visitors (revision 23). The real fix
 * isn't a bigger allowlist, it's the same one login uses: the organization
 * is now explicit, named by `/o/[orgSlug]/signup`'s own URL segment, so the
 * academy list this returns is genuinely scoped by it — safe because the
 * org was deliberately identified, not because of a hardcoded list.
 *
 * `null` for an unknown OR non-ACTIVE organization slug — unlike login,
 * signup has no safe neutral fallback to show (there is nothing generic to
 * sign up FOR), so the caller renders a plain 404, same as any other
 * unmatched route.
 */
export async function resolveOrganizationForSignup(orgSlug: string): Promise<SignupOrganization | null> {
  const organization = await unscopedPrisma.organization.findUnique({
    where: { slug: orgSlug },
    select: { id: true, name: true, status: true },
  });
  if (!organization || organization.status !== "ACTIVE") return null;

  const academies = await unscopedPrisma.academy.findMany({
    where: { organizationId: organization.id, active: true },
    orderBy: { name: "asc" },
    select: { slug: true, name: true },
  });

  return { id: organization.id, name: organization.name, academies };
}

/**
 * The signed-in user's OWN pending application, if they have one: a `Student`
 * record linked to their account that staff have not approved yet, and the name
 * of the organization reviewing it. This is what lets `/no-organization-access`
 * tell a self-registered student "your registration is awaiting approval" instead
 * of the generic "your account isn't linked to any organization" — which is
 * accurate (approval is what creates the membership) but reads as an error.
 *
 * Keyed on the user's id and returns nothing about anyone else; unscoped because
 * the whole point is that this user has no tenant context yet. `Student.userId`
 * is globally unique, so at most one row can match.
 */
export async function resolvePendingApplication(userId: string): Promise<{ organizationName: string } | null> {
  const student = await unscopedPrisma.student.findFirst({
    where: { userId, status: "PENDING" },
    select: { organization: { select: { name: true } } },
  });
  return student ? { organizationName: student.organization.name } : null;
}

/**
 * Every active Academy's id, for the weekly-digest cron's own per-academy
 * dispatch loop — the one legitimate "iterate every organization on the
 * platform" job in this codebase.
 */
export async function listActiveAcademyIdsForDigest(): Promise<string[]> {
  const academies = await unscopedPrisma.academy.findMany({ where: { active: true }, select: { id: true } });
  return academies.map((academy) => academy.id);
}

/**
 * Monthly-generation discovery (docs/dues/MONTHLY-GENERATION-TRIGGER-PLAN.md revision 4, §5): up to `limit` progress rows whose
 * lease is free or expired, least recently visited first. Cross-organization by design — the job discovers which organization
 * it owes work to, so this read cannot be scoped by one. Bounded before reading (an indexed ORDER BY with LIMIT, under a
 * statement timeout). A candidate list only: the claim re-checks the lease against the database clock and may still lose.
 * Rows exist only for organizations stage 9 activates, so in production this returns nothing until then.
 *
 * `exclude`: progress-row ids (one row per organization-month) that the CALLING INVOCATION has already settled. Without it, 20+
 * settled rows heading the least-recently-visited order filled the LIMIT and hid an unfinished row behind them, so the run stopped
 * early with budget left. It is per invocation: nothing is persisted, so the next invocation sees every row again (Reopen).
 *
 * Cost: LIMIT bounds the rows RETURNED, not the rows scanned. The index walk passes leased and excluded rows before it finds
 * `limit` others — at worst the whole table (all organization-months since activation); the planner may instead scan and sort the
 * table. The `= ANY` test is hashed in the one-shot (custom) plans this client uses — unnamed statements; database-pool.ts never
 * sets `statementNameGenerator` — so the cost is linear in rows scanned (locally, 20,000 rows with 19,980 excluded: ~4 ms). Under a
 * generic plan it is not hashed (rows scanned × rows excluded: ~3.3 s at 20,000 × 19,980, past the 1 s statement timeout, which
 * would end the run as `discoveryFailed`, visibly). The year-one estimate is tens of rows.
 */
export async function listClaimableGenerationSegments(
  limit: number,
  bounds: { statementTimeoutMs: number; lockTimeoutMs: number; idleInTransactionTimeoutMs?: number; maxWaitMs: number; timeoutMs: number },
  exclude: readonly string[] = [],
): Promise<{ id: string; organizationId: string }[]> {
  assertTransactionTimeouts(bounds, "discovery bounds");
  // maxWait bounds waiting for a pool connection; timeout plus statement_timeout bound the transaction itself.
  return unscopedPrisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.trunc(bounds.statementTimeoutMs)}`);
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = ${Math.trunc(bounds.lockTimeoutMs)}`);
      if (bounds.idleInTransactionTimeoutMs !== undefined) {
        await tx.$executeRawUnsafe(`SET LOCAL idle_in_transaction_session_timeout = ${Math.trunc(bounds.idleInTransactionTimeoutMs)}`);
      }
      return tx.$queryRaw<{ id: string; organizationId: string }[]>`
      SELECT "id", "organizationId" FROM "DuesGenerationProgress"
      WHERE ("leaseUntil" IS NULL OR "leaseUntil" < (now() AT TIME ZONE 'UTC'))
        AND NOT ("id" = ANY(${[...exclude]}::text[]))
      ORDER BY "lastVisitedAt", "id"
      LIMIT ${Math.trunc(limit)}`;
    },
    { maxWait: bounds.maxWaitMs, timeout: bounds.timeoutMs },
  );
}

/** What the monthly-generation alert evaluator needs (MONTHLY-GENERATION-ALERTING-PLAN.md §6). Ids, months, timezones, counts. */
export interface GenerationAlertState {
  /** EVERY progress row: discovery filters only on the lease, so under Reopen every row is revisited (suspended organizations too). */
  progress: { organizationId: string; year: number; month: number; lastPassCompletedAt: Date | null; lastPassClean: boolean | null }[];
  /** Every branch (active or not) of the organizations that have progress rows, as rollover reads them. */
  branches: { organizationId: string; timezone: string }[];
  /** Student rows of any status per such organization: every one is visited by every pass. */
  students: { organizationId: string; count: number }[];
  /** Status of each such organization: a non-ACTIVE one is refused at the visit gate, so it owes no billing. */
  organizations: { organizationId: string; status: OrganizationStatus }[];
  /** Stage 9 condition C: every organization with an EFFECTIVE activation (read even when there is no progress row at all). */
  activatedOrganizations: string[];
  /** More rows than `cap`: nothing is evaluated (condition D). */
  overflow: boolean;
}

/**
 * The alert detection read: ONE read-only transaction, bounded like discovery (`SET LOCAL` statement, lock and idle timeouts;
 * `maxWait` and `timeout` on the whole), each list capped at `cap + 1`. Throws on any database error or timeout; the caller turns
 * that into condition D, never into "nothing to report".
 */
export async function readGenerationAlertState(
  cap: number,
  bounds: { statementTimeoutMs: number; lockTimeoutMs: number; idleInTransactionTimeoutMs: number; maxWaitMs: number; timeoutMs: number },
): Promise<GenerationAlertState> {
  assertTransactionTimeouts(bounds, "alert detection bounds", { requireIdle: true });
  const empty: GenerationAlertState = { progress: [], branches: [], students: [], organizations: [], activatedOrganizations: [], overflow: false };
  return unscopedPrisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.trunc(bounds.statementTimeoutMs)}`);
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = ${Math.trunc(bounds.lockTimeoutMs)}`);
      await tx.$executeRawUnsafe(`SET LOCAL idle_in_transaction_session_timeout = ${Math.trunc(bounds.idleInTransactionTimeoutMs)}`);
      const progress = await tx.duesGenerationProgress.findMany({
        select: { organizationId: true, year: true, month: true, lastPassCompletedAt: true, lastPassClean: true },
        orderBy: { id: "asc" },
        take: cap + 1,
      });
      if (progress.length > cap) return { ...empty, overflow: true };
      const activations = await tx.duesActivation.findMany({
        where: { effectiveAt: { not: null } },
        select: { organizationId: true },
        orderBy: { id: "asc" },
        take: cap + 1,
      });
      if (activations.length > cap) return { ...empty, overflow: true };
      const activatedOrganizations = activations.map((a) => a.organizationId);
      const organizationIds = [...new Set(progress.map((p) => p.organizationId))];
      if (organizationIds.length === 0) return { ...empty, progress, activatedOrganizations };
      const branches = await tx.academy.findMany({
        where: { organizationId: { in: organizationIds } },
        select: { organizationId: true, timezone: true },
        orderBy: { id: "asc" },
        take: cap + 1,
      });
      if (branches.length > cap) return { ...empty, overflow: true };
      const students = await tx.student.groupBy({ by: ["organizationId"], where: { organizationId: { in: organizationIds } }, _count: { _all: true } });
      const organizations = await tx.organization.findMany({ where: { id: { in: organizationIds } }, select: { id: true, status: true } });
      return {
        progress,
        branches,
        students: students.map((s) => ({ organizationId: s.organizationId, count: s._count._all })),
        organizations: organizations.map((o) => ({ organizationId: o.id, status: o.status })),
        activatedOrganizations,
        overflow: false,
      };
    },
    { maxWait: bounds.maxWaitMs, timeout: bounds.timeoutMs },
  );
}

export interface OrganizationAuditEntry {
  id: string;
  actorEmail: string | null;
  action: string;
  entityType: string;
  entityId: string;
  before: unknown;
  after: unknown;
  createdAt: Date;
}

/**
 * MULTI_ACADEMY_AND_KIDS_BELTS.md Phase 6 — the ONE deliberately cross-
 * tenant reader of `AuditLog`, now that it's a `TENANT_SCOPED_MODEL`
 * (tenant-guard.ts's own doc comment). A platform admin viewing
 * `/platform/organizations/[id]` needs a specific TARGET organization's
 * trail, which is never the admin's own tenant context (a SUPER_ADMIN may
 * have no organization membership at all) — `getScopedDb` cannot express
 * "read this OTHER organization," by design, so this goes through
 * `unscopedPrisma` explicitly, named and greppable, exactly the shape the
 * allowlist collapse (revision 23) established for every other genuinely
 * platform-level read in this file.
 *
 * Every caller of this function MUST itself be gated by `requireSuperAdmin`
 * first — this function has no gate of its own, the same way
 * `resolveAcademyBySlug` above trusts its own callers' gating.
 */
export async function resolveOrganizationAuditTrail(
  organizationId: string,
  limit = 100,
): Promise<OrganizationAuditEntry[]> {
  const entries = await unscopedPrisma.auditLog.findMany({
    where: { organizationId },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: {
      id: true,
      action: true,
      entityType: true,
      entityId: true,
      before: true,
      after: true,
      createdAt: true,
      actor: { select: { email: true } },
    },
  });
  return entries.map((entry) => ({
    id: entry.id,
    actorEmail: entry.actor?.email ?? null,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId,
    before: entry.before,
    after: entry.after,
    createdAt: entry.createdAt,
  }));
}

export interface OrganizationLoginBranding {
  displayName: string;
  initials: string;
  logoUrl: string | null;
  isDefaultMode: boolean;
  primary: ResolvedPrimaryTheme;
  sidebar: ResolvedSidebarTheme;
  /** See ResolvedBranding's own doc comment (get-branding.ts) — only present when `isDefaultMode`. */
  dark?: { primary: ResolvedPrimaryTheme; sidebar: ResolvedSidebarTheme };
}

/**
 * MULTI_ACADEMY_AND_KIDS_BELTS.md Phase 5 — real per-org login branding,
 * replacing Phase 4's `resolveSingleOrganizationBranding` stopgap outright
 * (deleted, not deprecated, exactly as promised when that stopgap was
 * built: "it should still be deleted outright once Phase 5's real per-org
 * login routing exists").
 *
 * `null` for an unknown slug OR a non-ACTIVE organization — and
 * deliberately the SAME `null` for both. An anonymous, pre-auth visitor is
 * "not yet a member" by this project's own settled disclosure rule
 * ("disclose to members, never to non-members" — see the Global rules
 * above), so a PENDING/SUSPENDED/CANCELLED organization's branding, or
 * even the fact that a slug does or doesn't correspond to a real
 * organization, is never shown pre-auth. The caller (`/o/[orgSlug]/login`)
 * renders the exact same neutral, unbranded login for all three cases. A
 * real member who actually signs in still reaches `/organization-unavailable`
 * via the existing `requireTenantContext` flow, which already discloses the
 * honest reason correctly — that path is untouched here.
 *
 * IMPORTANT: `orgSlug` is a pre-auth DISPLAY signal only, never an
 * authorization input. It decides what's SHOWN before credentials are
 * submitted; it must never be used to scope, gate, or influence which
 * organization a `signIn()` call actually authenticates into — that is
 * resolved entirely from the verified user identity afterward, exactly as
 * it is for bare `/login`.
 *
 * Duplicates get-branding.ts's own composition (resolve primary, feed its
 * background into the sidebar as the active-color default) rather than
 * sharing it — deliberately: that function takes a tenant `AccessContext`
 * and reads through `getScopedDb`, which requires exactly the tenant
 * identity this function is being asked to find. There is no context to
 * scope by yet, which is what makes this a platform-lookups.ts function at
 * all, same as every other one in this file.
 */
export async function resolveOrganizationLoginBranding(orgSlug: string): Promise<OrganizationLoginBranding | null> {
  const organization = await unscopedPrisma.organization.findUnique({
    where: { slug: orgSlug },
    select: { id: true, name: true, status: true },
  });
  if (!organization || organization.status !== "ACTIVE") return null;

  const row = await unscopedPrisma.organizationBranding.findUnique({ where: { organizationId: organization.id } });
  const isDefaultMode = !row || row.brandingIsDefault;

  const displayName = row?.displayName || organization.name;

  if (isDefaultMode) {
    return {
      displayName,
      initials: deriveInitials(displayName),
      logoUrl: row?.logoUrl ?? null,
      isDefaultMode: true,
      ...resolveDefaultBrandingVariant(MATROOM_DEFAULT_BRANDING.light),
      dark: resolveDefaultBrandingVariant(MATROOM_DEFAULT_BRANDING.dark),
    };
  }

  const primary = resolvePrimaryTheme(row!.primaryColor);
  return {
    displayName,
    initials: deriveInitials(displayName),
    logoUrl: row?.logoUrl ?? null,
    isDefaultMode: false,
    primary,
    sidebar: resolveSidebarTheme({
      background: row!.sidebarBackground,
      foreground: row!.sidebarForeground,
      activeBackground: row!.sidebarActiveBackground,
      activeForeground: row!.sidebarActiveForeground,
      activeBackgroundDefault: primary.background,
      border: row!.sidebarBorder,
    }),
  };
}

// ---------------------------------------------------------------------------
// MULTI_ACADEMY_AND_KIDS_BELTS.md Phase 6 — the platform admin panel's own
// reads. Every function below is gated by nothing of its own; every caller
// MUST already be behind `requireSuperAdmin`/`resolveSuperAdminActionContext`
// (platform/layout.tsx and the platform route files' own top-level gate) —
// same trust boundary as every other function in this file. Kept in THIS
// file, not a second one, per eslint.config.mjs's own allowlist comment:
// "every genuinely platform-level operation was extracted into named,
// single-purpose functions in src/lib/tenant/platform-lookups.ts... so the
// bracket-as-character-class glob bug that hid three entries from this list
// structurally cannot recur." A second file just reopens that exact hole.
// ---------------------------------------------------------------------------

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export interface PlatformOrganizationSummary {
  id: string;
  slug: string;
  name: string;
  status: OrganizationStatus;
  country: string | null;
  city: string | null;
  logoUrl: string | null;
  branchCount: number;
  studentCount: number;
  activeStudentCount: number;
  attendanceLast30Days: number;
  createdAt: Date;
  approvedAt: Date | null;
  lastActivityAt: Date | null;
  /** MULTI_ACADEMY_AND_KIDS_BELTS.md Phase 6 billing — the most urgent OPEN
   * invoice's derived state (GRACE_EXPIRED outranks DUE), or `null` when
   * every invoice is CURRENT/paid/voided/nonexistent. `billingUnreviewed`
   * is true only when that invoice is GRACE_EXPIRED and not yet
   * acknowledged for its current expiration episode — see deadline.ts's
   * own `isUnreviewed`. */
  billingState: "DUE" | "GRACE_EXPIRED" | null;
  billingUnreviewed: boolean;
  /** Platform subscription M1a (plan §9): null when the organization has no subscription (legacy billing only). */
  subscription: SubscriptionListFacts | null;
  /** Sum of every unpaid, unvoided invoice's recorded total, as text; null when there is none with an amount. */
  outstandingAmount: string | null;
  /** True when an open legacy invoice has no recorded amount: the sum above leaves it out. */
  outstandingIncludesUnrecorded: boolean;
}

export interface PlatformOrganizationFilters {
  status?: OrganizationStatus;
  country?: string;
  search?: string;
  /** "DUE" / "GRACE_EXPIRED" / "unreviewed" (doc: "filters for DUE /
   * GRACE_EXPIRED / acknowledged, so the overdue set is one click away") —
   * applied after the derived billing state is computed, since it can't be
   * expressed as a Prisma `where` clause (it depends on a per-organization
   * calculation, not a stored column). */
  billing?: PlatformBillingFilter;
}

/** Overdue filters (Phase 6) plus the platform subscription filters (M1a plan §9). */
export const PLATFORM_BILLING_FILTERS = ["DUE", "GRACE_EXPIRED", "unreviewed", "trialEnding", "trialEnded", "exempt", "zeroBillable"] as const;
export type PlatformBillingFilter = (typeof PLATFORM_BILLING_FILTERS)[number];

/**
 * `/platform/organizations` — list, filtered by status/country and searched
 * by name/slug/contact (doc: "Filters by status and country; search by
 * name/slug/contact"). Aggregates (`branchCount`, `studentCount`, etc.) are
 * computed via `groupBy` across the whole matching set in three queries,
 * not one query per organization.
 */
export async function listOrganizationsForPlatformAdmin(
  filters: PlatformOrganizationFilters = {},
  now: DateTime = DateTime.now(),
): Promise<PlatformOrganizationSummary[]> {
  const where: Prisma.OrganizationWhereInput = {};
  if (filters.status) where.status = filters.status;
  if (filters.country) where.country = filters.country;
  if (filters.search) {
    const search = filters.search;
    where.OR = [
      { name: { contains: search, mode: "insensitive" } },
      { slug: { contains: search, mode: "insensitive" } },
      { contactEmail: { contains: search, mode: "insensitive" } },
      { contactName: { contains: search, mode: "insensitive" } },
    ];
  }

  const organizations = await unscopedPrisma.organization.findMany({
    where,
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      slug: true,
      name: true,
      status: true,
      country: true,
      city: true,
      timezone: true,
      createdAt: true,
      approvedAt: true,
      branding: { select: { logoUrl: true } },
      _count: { select: { academies: true, students: true } },
      invoices: {
        where: { paidAt: null, voidedAt: null },
        select: { dueOn: true, graceDaysApplied: true, graceExtensionDays: true, paidAt: true, voidedAt: true, reviewAcknowledgedForFlaggedOn: true, totalAmount: true },
      },
    },
  });

  const organizationIds = organizations.map((organization) => organization.id);
  const windowStart = new Date(Date.now() - THIRTY_DAYS_MS);

  const [activeStudentGroups, attendanceGroups, lastActivityGroups, subscriptionFacts] = await Promise.all([
    unscopedPrisma.student.groupBy({
      by: ["organizationId"],
      where: { organizationId: { in: organizationIds }, status: "ACTIVE" },
      _count: { _all: true },
    }),
    unscopedPrisma.attendanceRecord.groupBy({
      by: ["organizationId"],
      where: { organizationId: { in: organizationIds }, voidedAt: null, occurredAt: { gte: windowStart } },
      _count: { _all: true },
    }),
    unscopedPrisma.attendanceRecord.groupBy({
      by: ["organizationId"],
      where: { organizationId: { in: organizationIds }, voidedAt: null },
      _max: { occurredAt: true },
    }),
    loadSubscriptionListFacts(organizations, now),
  ]);

  const activeStudentsByOrg = new Map(activeStudentGroups.map((g) => [g.organizationId, g._count._all]));
  const attendanceByOrg = new Map(attendanceGroups.map((g) => [g.organizationId, g._count._all]));
  const lastActivityByOrg = new Map(lastActivityGroups.map((g) => [g.organizationId, g._max.occurredAt]));

  const summaries = organizations.map((organization) => {
    const { billingState, billingUnreviewed, outstandingCents, outstandingIncludesUnrecorded } = summarizeOpenInvoices(organization.invoices, organization.timezone, now);

    return {
      id: organization.id,
      slug: organization.slug,
      name: organization.name,
      status: organization.status,
      country: organization.country,
      city: organization.city,
      logoUrl: organization.branding?.logoUrl ?? null,
      branchCount: organization._count.academies,
      studentCount: organization._count.students,
      activeStudentCount: activeStudentsByOrg.get(organization.id) ?? 0,
      attendanceLast30Days: attendanceByOrg.get(organization.id) ?? 0,
      createdAt: organization.createdAt,
      approvedAt: organization.approvedAt,
      lastActivityAt: lastActivityByOrg.get(organization.id) ?? null,
      billingState,
      billingUnreviewed,
      subscription: subscriptionFacts.get(organization.id) ?? null,
      outstandingAmount: outstandingCents > 0 ? fromCents(outstandingCents) : null,
      outstandingIncludesUnrecorded,
    };
  });

  switch (filters.billing) {
    case undefined:
      return summaries;
    case "unreviewed":
      return summaries.filter((s) => s.billingUnreviewed);
    case "trialEnding":
      return summaries.filter((s) => s.subscription?.trialEndingSoon);
    case "trialEnded":
      return summaries.filter((s) => s.subscription?.trialEndedWithoutInvoice);
    case "exempt":
      return summaries.filter((s) => s.subscription?.status === "EXEMPT");
    case "zeroBillable":
      return summaries.filter((s) => s.subscription?.billableLocations === 0);
    default:
      return summaries.filter((s) => s.billingState === filters.billing);
  }
}

type OpenInvoice = AcknowledgeableInvoice & { totalAmount: { toString(): string } | null };

/** One organization's open (unpaid, unvoided) invoices, folded into the list's billing columns. Pure. */
export function summarizeOpenInvoices(invoices: OpenInvoice[], timezone: string, now: DateTime) {
  let billingState: "DUE" | "GRACE_EXPIRED" | null = null;
  let billingUnreviewed = false;
  let outstandingCents = 0;
  let outstandingIncludesUnrecorded = false;
  for (const invoice of invoices) {
    if (invoice.totalAmount === null) outstandingIncludesUnrecorded = true;
    else outstandingCents += toCents(invoice.totalAmount.toString());
    // ANY expired invoice not acknowledged for its current expiration episode keeps the organization unreviewed; it
    // must never depend on which invoice the loop happens to see first.
    if (isUnreviewed(invoice, timezone, now)) billingUnreviewed = true;
    const state = resolveInvoiceState(invoice, timezone, now);
    if (state === "CURRENT") continue;
    if (!billingState || (state === "GRACE_EXPIRED" && billingState === "DUE")) billingState = state;
  }
  return { billingState, billingUnreviewed, outstandingCents, outstandingIncludesUnrecorded };
}

export interface PlatformOverview {
  countsByStatus: Record<OrganizationStatus, number>;
  totalStudents: number;
  newOrganizationsThisMonth: number;
  pendingCount: number;
}

/** `/platform` — the overview page's own numbers. */
export async function resolvePlatformOverview(): Promise<PlatformOverview> {
  const startOfMonth = new Date();
  startOfMonth.setDate(1);
  startOfMonth.setHours(0, 0, 0, 0);

  const [statusGroups, totalStudents, newOrganizationsThisMonth, pendingCount] = await Promise.all([
    unscopedPrisma.organization.groupBy({ by: ["status"], _count: { _all: true } }),
    unscopedPrisma.student.count(),
    unscopedPrisma.organization.count({ where: { createdAt: { gte: startOfMonth } } }),
    unscopedPrisma.organization.count({ where: { status: "PENDING" } }),
  ]);

  const countsByStatus: Record<OrganizationStatus, number> = { PENDING: 0, ACTIVE: 0, SUSPENDED: 0, CANCELLED: 0 };
  for (const group of statusGroups) {
    countsByStatus[group.status] = group._count._all;
  }

  return { countsByStatus, totalStudents, newOrganizationsThisMonth, pendingCount };
}

export interface PlatformWeeklyAttendancePoint {
  weekStart: string;
  count: number;
}

/**
 * Platform-wide 8-week attendance trend for the `/platform` overview,
 * reusing `WeeklyAttendanceChart` (dashboard/weekly-attendance-chart.tsx)
 * as-is — same component, same data shape, just summed across every
 * organization instead of one. Mirrors `getWeeklyAttendanceTrend`'s own
 * week-bucketing logic (analytics/retention.ts), deliberately not shared
 * with it: that function is bound to a single `TenantContext`/`getScopedDb`
 * by design, and this one is bound to none, on purpose.
 */
export async function getPlatformWeeklyAttendanceTrend(weeks: number): Promise<PlatformWeeklyAttendancePoint[]> {
  const now = new Date();
  const from = new Date(now.getTime() - weeks * 7 * 24 * 60 * 60 * 1000);

  const attendances = await unscopedPrisma.attendanceRecord.findMany({
    where: { type: "CHECKIN", voidedAt: null, occurredAt: { gte: from, lte: now } },
    select: { occurredAt: true },
  });

  const countByWeekStart = new Map<string, number>();
  for (const record of attendances) {
    const weekStart = new Date(record.occurredAt);
    const day = weekStart.getUTCDay();
    const diff = (day + 6) % 7; // Monday-start week, matching retention.ts's convention
    weekStart.setUTCDate(weekStart.getUTCDate() - diff);
    weekStart.setUTCHours(0, 0, 0, 0);
    const key = weekStart.toISOString().slice(0, 10);
    countByWeekStart.set(key, (countByWeekStart.get(key) ?? 0) + 1);
  }

  return [...countByWeekStart.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([weekStart, count]) => ({ weekStart, count }));
}

export interface PendingOrganizationSummary {
  id: string;
  name: string;
  slug: string;
  country: string | null;
  city: string | null;
  contactName: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  studentCountBand: string | null;
  referralSource: string | null;
  createdAt: Date;
}

/** `/platform/organizations/pending` — the approval queue, oldest first (first come, first reviewed). */
export async function listPendingOrganizations(): Promise<PendingOrganizationSummary[]> {
  return unscopedPrisma.organization.findMany({
    where: { status: "PENDING" },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      name: true,
      slug: true,
      country: true,
      city: true,
      contactName: true,
      contactEmail: true,
      contactPhone: true,
      studentCountBand: true,
      referralSource: true,
      createdAt: true,
    },
  });
}

/** `/platform/organizations/[id]` — the full detail read, everything the doc's page needs in one query plus the audit trail (fetched separately via `resolveOrganizationAuditTrail`, above). `null` on a miss — the page itself calls `notFound()`. */
export async function resolveOrganizationDetailForPlatformAdmin(organizationId: string) {
  return unscopedPrisma.organization.findUnique({
    where: { id: organizationId },
    include: {
      branding: true,
      academies: { orderBy: { name: "asc" } },
      promotionConfigs: true,
      memberships: { include: { user: { select: { email: true, active: true } } } },
      // MULTI_ACADEMY_AND_KIDS_BELTS.md Phase 6 billing — this is the
      // platform admin's OWN detail page, the one surface `graceDays`/
      // `graceDaysApplied`/`graceExtensionDays` are explicitly allowed on
      // (SUPER_ADMIN-only). The director-facing rule ("never a bare
      // findUnique whose whole row is handed to a component") governs
      // director surfaces, not this one — see billing/banner.ts for the
      // actual director-facing DTO that rule applies to.
      invoices: { orderBy: { dueOn: "desc" } },
    },
  });
}

export interface PlatformAdminUser {
  id: string;
  email: string;
  active: boolean;
}

/** `/platform/admins` — every current `isSuperAdmin` holder. */
export async function listPlatformAdmins(): Promise<PlatformAdminUser[]> {
  return unscopedPrisma.user.findMany({
    where: { isSuperAdmin: true },
    select: { id: true, email: true, active: true },
    orderBy: { email: "asc" },
  });
}

/**
 * Grant/revoke both write an `AuditLog` row with `organizationId: null` — a
 * genuinely platform-level action with no organization to scope by, the
 * exact case `AuditLog.organizationId`'s own schema doc comment
 * anticipated. `containsOrganizationId()` (tenant-guard.ts) requires a real
 * non-empty STRING, and a literal `null` does not satisfy that check — so
 * this transaction goes through `unscopedPrisma`, not the guarded `prisma`
 * export, exactly the "genuinely platform-level, route around it visibly"
 * case the guard's own error message names. `admins/actions.ts` keeps the
 * business-logic checks (self-revoke, last-admin, existence) — this
 * function is only the write.
 */
export async function grantSuperAdminFlag(actorUserId: string, targetUserId: string): Promise<void> {
  await unscopedPrisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: targetUserId }, data: { isSuperAdmin: true } });
    await tx.auditLog.create({
      data: {
        actorId: actorUserId,
        organizationId: null,
        action: "user.superAdminGranted",
        entityType: "User",
        entityId: targetUserId,
        before: { isSuperAdmin: false },
        after: { isSuperAdmin: true },
      },
    });
  });
}

/** See `grantSuperAdminFlag`'s own doc comment — same reasoning, reverse direction. */
export async function revokeSuperAdminFlag(actorUserId: string, targetUserId: string): Promise<void> {
  await unscopedPrisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: targetUserId }, data: { isSuperAdmin: false } });
    await tx.auditLog.create({
      data: {
        actorId: actorUserId,
        organizationId: null,
        action: "user.superAdminRevoked",
        entityType: "User",
        entityId: targetUserId,
        before: { isSuperAdmin: true },
        after: { isSuperAdmin: false },
      },
    });
  });
}

// ---------------------------------------------------------------------------
// /platform/monitoring (docs/SUPERADMIN_MONITORING_PLAN.md Increment 0) —
// cross-tenant, read-only. Same trust boundary as the section above: callers
// MUST already be behind `requireSuperAdmin` (src/lib/monitoring/
// load-monitoring.ts authorizes before calling any of these). Every query
// names its `select`: no ipAddress, no kioskTokenHash, no AuditLog
// before/after payload (which is where payment amounts and student ids live).
// ---------------------------------------------------------------------------

/** Inclusive at both ends: `start <= createdAt <= end`. */
export interface MonitoringWindow {
  start: Date;
  end: Date;
}

export interface KioskAttemptCounts {
  /** `success = true` — includes outcomes kept for review and recognized retries. */
  recordedSuccessful: number;
  /** `success = false AND countsAsFailure = true` — includes provisional, unfinalized reservations. */
  countedTowardPinLimit: number;
  /** `success = false AND countsAsFailure = false`. */
  other: number;
}

export async function countKioskAttemptsByOutcome(window: MonitoringWindow): Promise<KioskAttemptCounts> {
  const groups = await unscopedPrisma.kioskAttempt.groupBy({
    by: ["success", "countsAsFailure"],
    where: { createdAt: { gte: window.start, lte: window.end } },
    _count: { _all: true },
  });
  const counts: KioskAttemptCounts = { recordedSuccessful: 0, countedTowardPinLimit: 0, other: 0 };
  for (const group of groups) {
    if (group.success) counts.recordedSuccessful += group._count._all;
    else if (group.countsAsFailure) counts.countedTowardPinLimit += group._count._all;
    else counts.other += group._count._all;
  }
  return counts;
}

/** Count only — the row's `after` payload carries the amount and student, and is never read here. */
export async function countDuesPaymentRecordEvents(window: MonitoringWindow): Promise<number> {
  return unscopedPrisma.auditLog.count({
    where: { action: "duesPayment.record", createdAt: { gte: window.start, lte: window.end } },
  });
}

export interface MonitoringAuditEvent {
  id: string;
  action: string;
  createdAt: Date;
  actorId: string | null;
  entityType: string;
  entityId: string;
  organizationName: string | null;
}

/** Newest first; `id` breaks createdAt ties so the same rows always come back in the same order. */
export async function listRecentAuditEvents(actions: readonly string[], window: MonitoringWindow, limit: number): Promise<MonitoringAuditEvent[]> {
  const rows = await unscopedPrisma.auditLog.findMany({
    where: { action: { in: [...actions] }, createdAt: { gte: window.start, lte: window.end } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit,
    select: {
      id: true,
      action: true,
      createdAt: true,
      actorId: true,
      entityType: true,
      entityId: true,
      organization: { select: { name: true } },
    },
  });
  return rows.map(({ organization, ...row }) => ({ ...row, organizationName: organization?.name ?? null }));
}

export interface JobRunSummary {
  latestRun: { status: string; startedAt: Date; finishedAt: Date | null; failed: number; heartbeatStatus: string | null } | null;
  /** A separate lookup over all history — never derived from `latestRun`. */
  latestSuccess: { startedAt: Date; finishedAt: Date | null } | null;
}

export async function getJobRunSummary(jobName: string): Promise<JobRunSummary> {
  const orderBy = [{ startedAt: "desc" as const }, { id: "desc" as const }];
  const [latestRun, latestSuccess] = await Promise.all([
    unscopedPrisma.jobRun.findFirst({
      where: { jobName },
      orderBy,
      select: { status: true, startedAt: true, finishedAt: true, failed: true, heartbeatStatus: true },
    }),
    unscopedPrisma.jobRun.findFirst({
      where: { jobName, status: "SUCCEEDED" },
      orderBy,
      select: { startedAt: true, finishedAt: true },
    }),
  ]);
  return { latestRun, latestSuccess };
}
