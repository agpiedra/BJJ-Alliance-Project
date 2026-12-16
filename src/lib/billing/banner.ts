import { DateTime } from "luxon";
import type { Currency } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { resolveInvoiceState, graceEndsOn, toDateKey, type InvoiceState } from "./deadline";
import { addDays, fromCents, toCents } from "./subscription-pricing";
import type { AccessContext } from "@/lib/tenant/types";

/**
 * MULTI_ACADEMY_AND_KIDS_BELTS.md Phase 6 billing — the ONLY shape a
 * director-facing surface is ever handed. Deliberately just these three
 * fields: no `graceDays`, no `graceDaysApplied`, no `graceExtensionDays`,
 * no invoice id, nothing from `OrganizationInvoice` beyond what's rendered.
 * "Not visible to directors" means omitted from the data, not hidden in
 * the UI — a route-handler response, a server-action return value, or an
 * RSC prop built from this type structurally cannot leak the grace number,
 * because it was never read past the point this function's own DB query
 * selects; assert this in tests against the actual serialized value, not
 * the rendered DOM.
 */
export interface DirectorBillingBanner {
  state: Extract<InvoiceState, "DUE" | "GRACE_EXPIRED">;
  dueOn: string; // ISO calendar date (organization time zone) of the earliest overdue invoice
  /** ISO calendar date: the earliest last day of grace among the invoices in `state`, never a later one. */
  deadline: string;
  /** True when the overdue invoices have more than one deadline: the banner then says only the earliest is shown. */
  multipleDeadlines: boolean;
  /**
   * Platform subscription M1a (plan §8): the sum of every overdue invoice's total, as text ("120.00"), never a number.
   * null when any overdue invoice is a legacy one with no recorded amount: a partial sum would understate what is owed.
   */
  amountDue: string | null;
  currency: Currency | null;
}

/**
 * `OrganizationInvoice` is not in `TENANT_SCOPED_MODELS` — every read here
 * is already scoped by the caller's OWN, already-validated
 * `context.organizationId` (never a client-supplied id), so this goes
 * through the plain guarded `prisma` client with an explicit
 * `organizationId` filter. There is nothing platform-level about a
 * director reading their own organization's billing state — unlike
 * `resolveOrganizationAuditTrail` (platform-lookups.ts), which genuinely
 * needs to read a DIFFERENT organization than the caller's own.
 */
export async function resolveDirectorBillingBanner(context: AccessContext, now: DateTime = DateTime.now()): Promise<DirectorBillingBanner | null> {
  if (context.kind !== "tenant") return null;

  const organization = await prisma.organization.findUnique({
    where: { id: context.organizationId },
    select: { timezone: true },
  });
  if (!organization) return null;

  const openInvoices = await prisma.organizationInvoice.findMany({
    where: { organizationId: context.organizationId, paidAt: null, voidedAt: null },
    // Oldest first, so the banner names the earliest of equally urgent invoices.
    orderBy: { dueOn: "asc" },
    select: { dueOn: true, graceDaysApplied: true, graceExtensionDays: true, paidAt: true, voidedAt: true, totalAmount: true, currency: true },
  });

  const overdue: { state: InvoiceState; dueOn: string; deadline: string }[] = [];
  let dueCents: number | null = 0;
  const currencies = new Set<Currency>();
  for (const invoice of openInvoices) {
    const state = resolveInvoiceState(invoice, organization.timezone, now);
    if (state === "CURRENT") continue;
    if (invoice.totalAmount === null || invoice.currency === null) dueCents = null;
    else {
      if (dueCents !== null) dueCents += toCents(invoice.totalAmount.toString());
      currencies.add(invoice.currency);
    }
    overdue.push({ state, dueOn: toDateKey(invoice.dueOn, organization.timezone), deadline: graceEndsOn(invoice, organization.timezone).toISODate()! });
  }

  if (overdue.length === 0) return null;
  // GRACE_EXPIRED outranks DUE. Within that state the EARLIEST deadline is the one that applies: an older invoice with an
  // extension can have a later deadline than a newer one, and naming it would understate the urgency.
  const state = overdue.some((o) => o.state === "GRACE_EXPIRED") ? "GRACE_EXPIRED" : "DUE";
  const earliest = (values: string[]) => values.reduce((a, b) => (b < a ? b : a));

  return {
    state,
    dueOn: earliest(overdue.map((o) => o.dueOn)),
    deadline: earliest(overdue.filter((o) => o.state === state).map((o) => o.deadline)),
    multipleDeadlines: new Set(overdue.map((o) => o.deadline)).size > 1,
    amountDue: dueCents !== null && currencies.size === 1 ? fromCents(dueCents) : null,
    currency: dueCents !== null && currencies.size === 1 ? [...currencies][0] : null,
  };
}

/** The trial-ending notice (plan §3, §8) is shown from this day of the trial (day 1 = the trial's first day). */
export const TRIAL_NOTICE_FROM_DAY = 23;

/**
 * Platform subscription M1a: "Trial ends on {date}" for the Owner (ADMIN) only, from day 23 of the trial through its last
 * day. Directors never see it (plan §8). Reads the caller's own, already-validated organization only.
 */
export async function resolveOwnerTrialBanner(context: AccessContext, now: DateTime = DateTime.now()): Promise<{ trialEndsOn: string } | null> {
  if (context.kind !== "tenant" || context.organizationRole !== "ADMIN") return null;
  const [organization, subscription] = await Promise.all([
    prisma.organization.findUnique({ where: { id: context.organizationId }, select: { timezone: true } }),
    prisma.organizationSubscription.findFirst({
      where: { organizationId: context.organizationId },
      select: { status: true, trialStartsOn: true, trialEndsOn: true },
    }),
  ]);
  if (!organization || !subscription || subscription.status !== "TRIAL" || !subscription.trialStartsOn || !subscription.trialEndsOn) return null;
  // @db.Date columns come back as UTC midnight: their UTC date is the calendar date.
  const startsOn = subscription.trialStartsOn.toISOString().slice(0, 10);
  const endsOn = subscription.trialEndsOn.toISOString().slice(0, 10);
  const today = now.setZone(organization.timezone).toISODate()!;
  return today >= addDays(startsOn, TRIAL_NOTICE_FROM_DAY - 1) && today <= endsOn ? { trialEndsOn: endsOn } : null;
}
