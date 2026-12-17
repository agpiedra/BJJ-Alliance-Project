import { DateTime } from "luxon";
import { prisma } from "@/lib/prisma";
import type { Tx } from "@/lib/students/lock";
import { isUniqueConstraintError } from "@/lib/prisma-errors";
import { graceEndsOn, resolveInvoiceState, toDateKey } from "@/lib/billing/deadline";
import {
  DEFAULT_ADDITIONAL_LOCATION_PRICE,
  DEFAULT_FIRST_LOCATION_PRICE,
  PRICE_CHANGE_NOTICE_DAYS,
  TRIAL_DAYS,
  addDays,
  computeInvoice,
  formatInvoiceNumber,
  fromCents,
  normalizePaymentReference,
  periodEndFor,
  periodIndexContaining,
  periodIndexOf,
  periodStartFor,
  toCents,
  type EligibilityInput,
  type InvoiceDraft,
  type IsoDate,
  type PriceInput,
} from "@/lib/billing/subscription-pricing";

/**
 * Platform subscription billing M1a (docs/PLATFORM-SUBSCRIPTION-M1-PLAN.md rev 3) — every database write and read model.
 * Platform billing only: never reads or writes a student-dues table, and never writes `Academy.active` (D-M5).
 *
 * Like `OrganizationInvoice`, these platform models are outside the tenant guard's list; every query below is scoped by
 * an explicit `organizationId` resolved from an id the caller already authorized, never from client input alone.
 *
 * Concurrency (rev 3 requirement 5): every write takes `lockOrganizationBilling` first, so issue, payment, reversal, void,
 * eligibility and price changes of one organization are serialized and each re-reads state under the lock. Partial unique
 * indexes and triggers in the migration are the backstop. `now` is injectable for tests only; actions never pass it.
 */

export type BillingError =
  | "noSubscription"
  | "alreadyStarted"
  | "notBillable"
  | "invalidDate"
  | "dateInPast"
  | "invalidPeriod"
  | "periodNotStarted"
  | "periodAlreadyInvoiced"
  | "previewStale"
  | "noBillableLocations"
  | "noPrice"
  | "invalidPrice"
  | "noticeTooShort"
  | "priceDateTaken"
  | "priceNotCancellable"
  | "academyNotFound"
  | "notEligible"
  | "alreadyEligible"
  | "overlapsEligibility"
  | "conflictsWithIssuedInvoice"
  | "invoiceNotFound"
  | "notNumbered"
  | "alreadyResolved"
  | "amountMismatch"
  | "referenceRequired"
  | "duplicateReference"
  | "paymentNotFound"
  | "reasonRequired"
  | "noteRequired"
  | "staleLocations"
  | "invalidLocations"
  | "locationBeforeStart";

export type BillingResult<T = Record<never, never>> = ({ ok: true } & T) | { ok: false; error: BillingError };

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(value: string): boolean {
  return ISO.test(value) && DateTime.fromISO(value, { zone: "UTC" }).isValid;
}

/** A `@db.Date` value is stored and returned as UTC midnight. */
export function dbDate(iso: IsoDate): Date {
  return new Date(`${iso}T00:00:00.000Z`);
}

export function isoOf(date: Date): IsoDate {
  return date.toISOString().slice(0, 10);
}

/** The existing invoice timestamp columns hold org-local midnight (billing-actions.ts `parseCalendarDate`). */
function orgMidnight(iso: IsoDate, timezone: string): Date {
  return DateTime.fromISO(iso, { zone: timezone }).startOf("day").toJSDate();
}

export function todayIn(timezone: string, now: DateTime = DateTime.now()): IsoDate {
  return now.setZone(timezone).toISODate()!;
}

/** Serializes every platform-billing write of one organization; released with the transaction (pooler-safe). */
export async function lockOrganizationBilling(tx: Tx, organizationId: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`platform-billing:${organizationId}`}))::text AS locked`;
}

async function audit(tx: Tx, actorId: string | null, organizationId: string, action: string, entityType: string, entityId: string, after: object, before?: object) {
  await tx.auditLog.create({ data: { actorId, organizationId, action, entityType, entityId, after, ...(before ? { before } : {}) } });
}

/** The latest period start of a live (numbered, not voided) invoice, or null. */
async function latestIssuedPeriodStart(db: Tx | typeof prisma, organizationId: string, timezone: string): Promise<IsoDate | null> {
  const latest = await db.organizationInvoice.findFirst({
    where: { organizationId, number: { not: null }, voidedAt: null },
    orderBy: { periodStart: "desc" },
    select: { periodStart: true },
  });
  return latest ? toDateKey(latest.periodStart, timezone) : null;
}

/** An eligibility change dated `date` would contradict a live invoice for a period starting on or after it. */
async function conflictsWithIssuedInvoice(tx: Tx, organizationId: string, timezone: string, date: IsoDate): Promise<boolean> {
  const latest = await latestIssuedPeriodStart(tx, organizationId, timezone);
  return latest !== null && latest >= date;
}

type PricingInputs = { eligibility: EligibilityInput[]; prices: PriceInput[] };

/** Pricing inputs for several organizations in two queries (the platform list must not query per organization). */
async function loadPricingInputsFor(db: Tx | typeof prisma, organizationIds: string[]): Promise<Map<string, PricingInputs>> {
  const [rows, priceRows] = await Promise.all([
    db.academyBillingEligibility.findMany({
      where: { organizationId: { in: organizationIds } },
      select: { organizationId: true, academyId: true, eligibleFrom: true, eligibleUntil: true, academy: { select: { name: true, createdAt: true } } },
    }),
    db.organizationSubscriptionPrice.findMany({ where: { organizationId: { in: organizationIds } } }),
  ]);
  const byOrg = new Map<string, PricingInputs>(organizationIds.map((id) => [id, { eligibility: [], prices: [] }]));
  for (const row of rows) {
    byOrg.get(row.organizationId)?.eligibility.push({
      academyId: row.academyId,
      locationName: row.academy.name,
      academyCreatedAt: row.academy.createdAt,
      eligibleFrom: isoOf(row.eligibleFrom),
      eligibleUntil: row.eligibleUntil ? isoOf(row.eligibleUntil) : null,
    });
  }
  for (const row of priceRows) {
    byOrg.get(row.organizationId)?.prices.push({
      effectiveFrom: isoOf(row.effectiveFrom),
      firstLocationPrice: row.firstLocationPrice.toString(),
      additionalLocationPrice: row.additionalLocationPrice.toString(),
    });
  }
  return byOrg;
}

async function loadPricingInputs(db: Tx | typeof prisma, organizationId: string): Promise<PricingInputs> {
  return (await loadPricingInputsFor(db, [organizationId])).get(organizationId)!;
}

const money = (amount: string) => fromCents(toCents(amount));

/** Today, or the day after the latest invoiced period start when that is today or later (never contradicts an invoice). */
/**
 * The day the subscription actually starts: the trial start for a trial, otherwise the billing anchor (the start date of
 * a NO_TRIAL subscription). Null for EXEMPT, which is never invoiced. No billing eligibility may begin before it.
 */
function subscriptionStartsOn(subscription: { trialStartsOn: Date | null; billingAnchorOn: Date | null }): IsoDate | null {
  const start = subscription.trialStartsOn ?? subscription.billingAnchorOn;
  return start ? isoOf(start) : null;
}

const latestOf = (a: IsoDate, b: IsoDate | null): IsoDate => (b !== null && b > a ? b : a);

async function newLocationEligibleFrom(db: Tx | typeof prisma, organizationId: string, timezone: string, today: IsoDate): Promise<IsoDate> {
  const latest = await latestIssuedPeriodStart(db, organizationId, timezone);
  return latest !== null && latest >= today ? addDays(latest, 1) : today;
}

// ── Hooks inside existing flows ─────────────────────────────────────────────────────────────────────────────────────

/**
 * D-M1: approving a new organization starts its 30-day trial, inside the approval's own transaction. `trialStartsOn` is
 * the approval date (organization time zone); the anchor is the day after the trial; the platform default prices take
 * effect on the anchor. Inserts nothing when a subscription already exists. Never backdates (D-M12).
 */
export async function startTrialOnApproval(tx: Tx, organizationId: string, timezone: string, actorId: string, now?: DateTime): Promise<void> {
  await lockOrganizationBilling(tx, organizationId);
  if (await tx.organizationSubscription.findFirst({ where: { organizationId }, select: { id: true } })) return;
  const startsOn = todayIn(timezone, now);
  const trialEndsOn = addDays(startsOn, TRIAL_DAYS - 1);
  const anchor = addDays(startsOn, TRIAL_DAYS);
  const subscription = await tx.organizationSubscription.create({
    data: {
      organizationId,
      status: "TRIAL",
      currency: "USD",
      trialStartsOn: dbDate(startsOn),
      trialEndsOn: dbDate(trialEndsOn),
      billingAnchorOn: dbDate(anchor),
      startedById: actorId,
    },
  });
  await tx.organizationSubscriptionPrice.create({
    data: {
      organizationId,
      effectiveFrom: dbDate(anchor),
      firstLocationPrice: DEFAULT_FIRST_LOCATION_PRICE,
      additionalLocationPrice: DEFAULT_ADDITIONAL_LOCATION_PRICE,
      currency: "USD",
      createdById: actorId,
    },
  });
  await audit(tx, actorId, organizationId, "organizationSubscription.start", "OrganizationSubscription", subscription.id, {
    status: "TRIAL",
    trialStartsOn: startsOn,
    trialEndsOn,
    billingAnchorOn: anchor,
    firstLocationPrice: DEFAULT_FIRST_LOCATION_PRICE,
    additionalLocationPrice: DEFAULT_ADDITIONAL_LOCATION_PRICE,
    source: "approval",
  });
}

/**
 * A location created while a subscription is running becomes billable from the next period (D-M10, no proration):
 * `eligibleFrom` is today, or the day after the latest invoiced period start if that is today or later, so a live
 * invoice is never contradicted. No row when there is no subscription, or it has ended.
 */
export async function addEligibilityForNewAcademy(tx: Tx, organizationId: string, academyId: string, timezone: string, actorId: string, now?: DateTime): Promise<void> {
  await lockOrganizationBilling(tx, organizationId);
  const subscription = await tx.organizationSubscription.findFirst({ where: { organizationId }, select: { status: true, trialStartsOn: true, billingAnchorOn: true } });
  if (!subscription || subscription.status === "ENDED") return;
  // Never before the subscription starts (a location created while a future subscription is pending).
  const eligibleFrom = latestOf(await newLocationEligibleFrom(tx, organizationId, timezone, todayIn(timezone, now)), subscriptionStartsOn(subscription));
  const row = await tx.academyBillingEligibility.create({
    data: { organizationId, academyId, eligibleFrom: dbDate(eligibleFrom), startedById: actorId },
  });
  await audit(tx, actorId, organizationId, "academyBilling.start", "AcademyBillingEligibility", row.id, { academyId, eligibleFrom, source: "locationCreated" });
}

// ── Platform admin writes ───────────────────────────────────────────────────────────────────────────────────────────

interface OrgBasics {
  id: string;
  timezone: string;
  graceDays: number;
}

async function loadOrg(db: Tx | typeof prisma, organizationId: string): Promise<OrgBasics | null> {
  return db.organization.findUnique({ where: { id: organizationId }, select: { id: true, timezone: true, graceDays: true } });
}

export type StartMode = "TRIAL" | "NO_TRIAL" | "EXEMPT";

/** D-M9: one choice per current location. `eligibleFrom` null = not billable for now (it stays operational). */
export interface StartLocationChoice {
  academyId: string;
  eligibleFrom: IsoDate | null;
}

/**
 * D-M9: an organization approved before M1a has no subscription until the platform admin starts one explicitly. Each
 * current location is billable from the start date (the default), from a later date, or not at all for now (enrolled
 * later through `resumeLocationBilling`). The choices must name exactly the organization's current locations: a
 * location added or removed since the form was shown, or another organization's location, is `staleLocations`.
 * Nothing is ever backdated; `Academy.active` is never read or written here.
 */
export async function startSubscription(
  organizationId: string,
  actorId: string,
  input: { mode: StartMode; startsOn: IsoDate; locations: StartLocationChoice[] },
  now?: DateTime,
): Promise<BillingResult> {
  if (!isIsoDate(input.startsOn)) return { ok: false, error: "invalidDate" };
  // Explicit choices are required: never a silent "every location" default.
  if (!Array.isArray(input.locations)) return { ok: false, error: "invalidLocations" };
  if (new Set(input.locations.map((l) => l.academyId)).size !== input.locations.length) return { ok: false, error: "invalidLocations" };
  for (const choice of input.locations) {
    if (choice.eligibleFrom === null) continue;
    if (!isIsoDate(choice.eligibleFrom)) return { ok: false, error: "invalidDate" };
    if (choice.eligibleFrom < input.startsOn) return { ok: false, error: "locationBeforeStart" };
  }
  return prisma.$transaction(async (tx) => {
    await lockOrganizationBilling(tx, organizationId);
    const org = await loadOrg(tx, organizationId);
    if (!org) return { ok: false, error: "noSubscription" };
    if (await tx.organizationSubscription.findFirst({ where: { organizationId }, select: { id: true } })) return { ok: false, error: "alreadyStarted" };
    if (input.startsOn < todayIn(org.timezone, now)) return { ok: false, error: "dateInPast" };
    // Read under the billing lock: the choices must match the locations as they are now.
    const academies = await tx.academy.findMany({ where: { organizationId }, select: { id: true } });
    const choices = input.locations;
    const current = new Set(academies.map((a) => a.id));
    if (choices.length !== current.size || choices.some((c) => !current.has(c.academyId))) return { ok: false, error: "staleLocations" };

    const trial = input.mode === "TRIAL";
    const anchor = input.mode === "EXEMPT" ? null : trial ? addDays(input.startsOn, TRIAL_DAYS) : input.startsOn;
    const subscription = await tx.organizationSubscription.create({
      data: {
        organizationId,
        status: input.mode === "EXEMPT" ? "EXEMPT" : trial ? "TRIAL" : "ACTIVE",
        currency: "USD",
        trialStartsOn: trial ? dbDate(input.startsOn) : null,
        trialEndsOn: trial ? dbDate(addDays(input.startsOn, TRIAL_DAYS - 1)) : null,
        billingAnchorOn: anchor ? dbDate(anchor) : null,
        startedById: actorId,
      },
    });
    if (anchor) {
      await tx.organizationSubscriptionPrice.create({
        data: {
          organizationId,
          effectiveFrom: dbDate(anchor),
          firstLocationPrice: DEFAULT_FIRST_LOCATION_PRICE,
          additionalLocationPrice: DEFAULT_ADDITIONAL_LOCATION_PRICE,
          currency: "USD",
          createdById: actorId,
        },
      });
    }
    for (const choice of choices) {
      if (choice.eligibleFrom === null) continue;
      await tx.academyBillingEligibility.create({
        data: { organizationId, academyId: choice.academyId, eligibleFrom: dbDate(choice.eligibleFrom), startedById: actorId },
      });
    }
    await audit(tx, actorId, organizationId, "organizationSubscription.start", "OrganizationSubscription", subscription.id, {
      mode: input.mode,
      startsOn: input.startsOn,
      billingAnchorOn: anchor,
      billableLocations: choices.filter((c) => c.eligibleFrom !== null).length,
      locations: choices.map((c) => ({ academyId: c.academyId, eligibleFrom: c.eligibleFrom })),
      source: "platformAdmin",
    });
    return { ok: true };
  });
}

export async function endSubscription(organizationId: string, actorId: string): Promise<BillingResult> {
  return prisma.$transaction(async (tx) => {
    await lockOrganizationBilling(tx, organizationId);
    const subscription = await tx.organizationSubscription.findFirst({ where: { organizationId } });
    if (!subscription) return { ok: false, error: "noSubscription" };
    if (subscription.status === "ENDED") return { ok: false, error: "notBillable" };
    await tx.organizationSubscription.update({ where: { organizationId }, data: { status: "ENDED", endedAt: new Date(), endedById: actorId } });
    await audit(tx, actorId, organizationId, "organizationSubscription.end", "OrganizationSubscription", subscription.id, { status: "ENDED" }, { status: subscription.status });
    return { ok: true };
  });
}

const PRICE = /^\d{1,6}(\.\d{1,2})?$/;

/** D-M4: a new price row for both prices, effective at least 30 days ahead; periods before it keep the old prices. The
 * first-location price must be positive. */
export async function schedulePriceChange(
  organizationId: string,
  actorId: string,
  input: { effectiveFrom: IsoDate; firstLocationPrice: string; additionalLocationPrice: string },
  now?: DateTime,
): Promise<BillingResult> {
  if (!isIsoDate(input.effectiveFrom)) return { ok: false, error: "invalidDate" };
  if (!PRICE.test(input.firstLocationPrice.trim()) || !PRICE.test(input.additionalLocationPrice.trim())) return { ok: false, error: "invalidPrice" };
  // The first-location price is what keeps an invoice above $0; an additional-location price of 0 is allowed.
  if (toCents(input.firstLocationPrice) <= 0) return { ok: false, error: "invalidPrice" };
  return prisma.$transaction(async (tx) => {
    await lockOrganizationBilling(tx, organizationId);
    const org = await loadOrg(tx, organizationId);
    const subscription = await tx.organizationSubscription.findFirst({ where: { organizationId }, select: { status: true } });
    if (!org || !subscription) return { ok: false, error: "noSubscription" };
    if (subscription.status !== "TRIAL" && subscription.status !== "ACTIVE") return { ok: false, error: "notBillable" };
    if (input.effectiveFrom < addDays(todayIn(org.timezone, now), PRICE_CHANGE_NOTICE_DAYS)) return { ok: false, error: "noticeTooShort" };
    if (await tx.organizationSubscriptionPrice.findFirst({ where: { organizationId, effectiveFrom: dbDate(input.effectiveFrom) }, select: { id: true } })) {
      return { ok: false, error: "priceDateTaken" };
    }
    const first = money(input.firstLocationPrice);
    const additional = money(input.additionalLocationPrice);
    const row = await tx.organizationSubscriptionPrice.create({
      data: { organizationId, effectiveFrom: dbDate(input.effectiveFrom), firstLocationPrice: first, additionalLocationPrice: additional, currency: "USD", createdById: actorId },
    });
    await audit(tx, actorId, organizationId, "organizationSubscription.schedulePrice", "OrganizationSubscriptionPrice", row.id, {
      effectiveFrom: input.effectiveFrom,
      firstLocationPrice: first,
      additionalLocationPrice: additional,
    });
    return { ok: true };
  });
}

/** Only a row still in the future, used by no invoice, and not the schedule's first row (the trigger enforces the first two). */
export async function cancelScheduledPrice(organizationId: string, actorId: string, effectiveFrom: IsoDate, now?: DateTime): Promise<BillingResult> {
  if (!isIsoDate(effectiveFrom)) return { ok: false, error: "invalidDate" };
  return prisma.$transaction(async (tx) => {
    await lockOrganizationBilling(tx, organizationId);
    const org = await loadOrg(tx, organizationId);
    if (!org) return { ok: false, error: "noSubscription" };
    const row = await tx.organizationSubscriptionPrice.findFirst({ where: { organizationId, effectiveFrom: dbDate(effectiveFrom) } });
    if (!row || effectiveFrom <= todayIn(org.timezone, now)) return { ok: false, error: "priceNotCancellable" };
    const used = await tx.organizationInvoice.findFirst({ where: { organizationId, priceEffectiveFrom: dbDate(effectiveFrom) }, select: { id: true } });
    const earlier = await tx.organizationSubscriptionPrice.findFirst({ where: { organizationId, effectiveFrom: { lt: dbDate(effectiveFrom) } }, select: { id: true } });
    if (used || !earlier) return { ok: false, error: "priceNotCancellable" };
    await tx.organizationSubscriptionPrice.delete({ where: { id: row.id } });
    await audit(tx, actorId, organizationId, "organizationSubscription.cancelScheduledPrice", "OrganizationSubscriptionPrice", row.id, { cancelled: true }, {
      effectiveFrom,
      firstLocationPrice: money(row.firstLocationPrice.toString()),
      additionalLocationPrice: money(row.additionalLocationPrice.toString()),
    });
    return { ok: true };
  });
}

/**
 * Stop billing a location from `until` (excluded from periods starting on or after it). No proration, no refund, and
 * `Academy.active` untouched. Refused when a live invoice for a period starting on or after `until` exists: void it first.
 */
export async function stopLocationBilling(organizationId: string, actorId: string, input: { academyId: string; until: IsoDate; note: string }): Promise<BillingResult> {
  if (!isIsoDate(input.until)) return { ok: false, error: "invalidDate" };
  const note = input.note.trim();
  if (!note) return { ok: false, error: "noteRequired" };
  return prisma.$transaction(async (tx) => {
    await lockOrganizationBilling(tx, organizationId);
    const org = await loadOrg(tx, organizationId);
    if (!org) return { ok: false, error: "noSubscription" };
    const open = await tx.academyBillingEligibility.findFirst({ where: { organizationId, academyId: input.academyId, eligibleUntil: null } });
    if (!open) return { ok: false, error: "notEligible" };
    if (input.until <= isoOf(open.eligibleFrom)) return { ok: false, error: "invalidDate" };
    if (await conflictsWithIssuedInvoice(tx, organizationId, org.timezone, input.until)) return { ok: false, error: "conflictsWithIssuedInvoice" };
    await tx.academyBillingEligibility.update({ where: { id: open.id }, data: { eligibleUntil: dbDate(input.until), endedById: actorId, endNote: note } });
    await audit(tx, actorId, organizationId, "academyBilling.stop", "AcademyBillingEligibility", open.id, { academyId: input.academyId, eligibleUntil: input.until, note });
    return { ok: true };
  });
}

/** Resume billing a location from `from`: always a new row, never an edit of an old one. */
export async function resumeLocationBilling(organizationId: string, actorId: string, input: { academyId: string; from: IsoDate }, now?: DateTime): Promise<BillingResult> {
  if (!isIsoDate(input.from)) return { ok: false, error: "invalidDate" };
  return prisma.$transaction(async (tx) => {
    await lockOrganizationBilling(tx, organizationId);
    const org = await loadOrg(tx, organizationId);
    const subscription = await tx.organizationSubscription.findFirst({ where: { organizationId }, select: { status: true, trialStartsOn: true, billingAnchorOn: true } });
    if (!org || !subscription) return { ok: false, error: "noSubscription" };
    if (subscription.status === "ENDED") return { ok: false, error: "notBillable" };
    // Also the path that enrolls a location left out at start (D-M9): never backdated, never before the subscription
    // starts (a future subscription would otherwise give this location FIRST priority under D-M13).
    if (input.from < todayIn(org.timezone, now)) return { ok: false, error: "dateInPast" };
    const startsOn = subscriptionStartsOn(subscription);
    if (startsOn !== null && input.from < startsOn) return { ok: false, error: "locationBeforeStart" };
    const academy = await tx.academy.findFirst({ where: { organizationId, id: input.academyId }, select: { id: true } });
    if (!academy) return { ok: false, error: "academyNotFound" };
    const rows = await tx.academyBillingEligibility.findMany({ where: { organizationId, academyId: input.academyId } });
    if (rows.some((row) => row.eligibleUntil === null)) return { ok: false, error: "alreadyEligible" };
    if (rows.some((row) => row.eligibleUntil !== null && isoOf(row.eligibleUntil) > input.from)) return { ok: false, error: "overlapsEligibility" };
    if (await conflictsWithIssuedInvoice(tx, organizationId, org.timezone, input.from)) return { ok: false, error: "conflictsWithIssuedInvoice" };
    const row = await tx.academyBillingEligibility.create({ data: { organizationId, academyId: input.academyId, eligibleFrom: dbDate(input.from), startedById: actorId } });
    await audit(tx, actorId, organizationId, "academyBilling.resume", "AcademyBillingEligibility", row.id, { academyId: input.academyId, eligibleFrom: input.from });
    return { ok: true };
  });
}

// ── Invoices ────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface InvoicePreview {
  draft: InvoiceDraft;
  periodEnd: IsoDate;
  dueOn: IsoDate;
}

async function computePreview(
  db: Tx,
  organizationId: string,
  periodStart: IsoDate,
): Promise<BillingResult<{ preview: InvoicePreview; timezone: string; graceDays: number; status: string }>> {
  if (!isIsoDate(periodStart)) return { ok: false, error: "invalidPeriod" };
  const org = await loadOrg(db, organizationId);
  const subscription = await db.organizationSubscription.findFirst({ where: { organizationId } });
  if (!org || !subscription) return { ok: false, error: "noSubscription" };
  if ((subscription.status !== "TRIAL" && subscription.status !== "ACTIVE") || !subscription.billingAnchorOn) return { ok: false, error: "notBillable" };
  const anchor = isoOf(subscription.billingAnchorOn);
  const k = periodIndexOf(anchor, periodStart);
  if (k === null) return { ok: false, error: "invalidPeriod" };
  const { eligibility, prices } = await loadPricingInputs(db, organizationId);
  const computed = computeInvoice(periodStart, eligibility, prices);
  if (!computed.ok) return { ok: false, error: computed.error };
  // Billed in advance: due on the period's first day.
  return { ok: true, timezone: org.timezone, graceDays: org.graceDays, status: subscription.status, preview: { draft: computed.draft, periodEnd: periodEndFor(anchor, k), dueOn: periodStart } };
}

async function liveInvoiceFor(db: Tx, organizationId: string, periodStart: IsoDate, timezone: string) {
  return db.organizationInvoice.findFirst({
    where: { organizationId, number: { not: null }, voidedAt: null, periodStart: orgMidnight(periodStart, timezone) },
    select: { id: true },
  });
}

/** Read-only; allowed for future periods. Its `draft.fingerprint` must be passed back to `issueInvoice`. */
export async function previewInvoice(organizationId: string, periodStart: IsoDate): Promise<BillingResult<{ preview: InvoicePreview; alreadyInvoiced: boolean }>> {
  return prisma.$transaction(async (tx) => {
    const result = await computePreview(tx, organizationId, periodStart);
    if (!result.ok) return result;
    return { ok: true, preview: result.preview, alreadyInvoiced: Boolean(await liveInvoiceFor(tx, organizationId, periodStart, result.timezone)) };
  });
}

/**
 * Issues a numbered invoice. Everything is recomputed under the billing lock and compared with the preview the admin
 * confirmed (rev 3 requirement 2): any change in locations, names, prices or total refuses with `previewStale`. Refused
 * before the period begins (requirement 3). Lines, number and totals are immutable from here on (database triggers).
 */
export async function issueInvoice(
  organizationId: string,
  actorId: string,
  input: { periodStart: IsoDate; fingerprint: string },
  now?: DateTime,
): Promise<BillingResult<{ invoiceId: string; number: string }>> {
  try {
    return await prisma.$transaction(async (tx) => {
      await lockOrganizationBilling(tx, organizationId);
      const result = await computePreview(tx, organizationId, input.periodStart);
      if (!result.ok) return result;
      const { preview, timezone, graceDays, status } = result;
      const today = todayIn(timezone, now);
      if (input.periodStart > today) return { ok: false, error: "periodNotStarted" };
      if (await liveInvoiceFor(tx, organizationId, input.periodStart, timezone)) return { ok: false, error: "periodAlreadyInvoiced" };
      if (preview.draft.fingerprint !== input.fingerprint) return { ok: false, error: "previewStale" };

      const [{ seq }] = await tx.$queryRaw<{ seq: bigint }[]>`SELECT nextval('"OrganizationInvoice_number_seq"') AS seq`;
      const number = formatInvoiceNumber(Number(today.slice(0, 4)), seq);
      const invoice = await tx.organizationInvoice.create({
        data: {
          organizationId,
          periodStart: orgMidnight(input.periodStart, timezone),
          periodEnd: orgMidnight(preview.periodEnd, timezone),
          dueOn: orgMidnight(preview.dueOn, timezone),
          graceDaysApplied: graceDays,
          number,
          currency: "USD",
          billableLocationCount: preview.draft.billableLocationCount,
          totalAmount: preview.draft.total,
          priceEffectiveFrom: dbDate(preview.draft.priceEffectiveFrom),
        },
        select: { id: true },
      });
      await tx.organizationInvoiceLine.createMany({
        data: preview.draft.lines.map((line) => ({
          organizationId,
          invoiceId: invoice.id,
          academyId: line.academyId,
          position: line.position,
          rateKind: line.rateKind,
          locationName: line.locationName,
          unitPrice: line.unitPrice,
          amount: line.unitPrice,
        })),
      });
      if (status === "TRIAL") await tx.organizationSubscription.update({ where: { organizationId }, data: { status: "ACTIVE" } });
      await audit(tx, actorId, organizationId, "organizationInvoice.issue", "OrganizationInvoice", invoice.id, {
        number,
        periodStart: input.periodStart,
        periodEnd: preview.periodEnd,
        dueOn: preview.dueOn,
        currency: "USD",
        total: preview.draft.total,
        billableLocationCount: preview.draft.billableLocationCount,
        priceEffectiveFrom: preview.draft.priceEffectiveFrom,
        lines: preview.draft.lines.map((line) => ({ academyId: line.academyId, rateKind: line.rateKind, unitPrice: line.unitPrice })),
      });
      return { ok: true, invoiceId: invoice.id, number };
    });
  } catch (error) {
    // The partial unique index (one live numbered invoice per period) is the backstop behind the lock.
    if (isUniqueConstraintError(error)) return { ok: false, error: "periodAlreadyInvoiced" };
    throw error;
  }
}

const METHODS = ["BANK_TRANSFER", "CASH", "OTHER"] as const;
export type PaymentMethod = (typeof METHODS)[number];

export function isPaymentMethod(value: string): value is PaymentMethod {
  return (METHODS as readonly string[]).includes(value);
}

/**
 * Records a payment on a numbered invoice: exact total only (D-M3), the invoice's currency, a unique transfer reference
 * among payments in force. Appends a payment row; the invoice's `paidAt` is set by a conditional update so a concurrent
 * second recording can never also succeed (rev 3 requirements 1 and 5).
 */
export async function recordSubscriptionPayment(
  actorId: string,
  input: { invoiceId: string; amount: string; method: PaymentMethod; reference: string; receivedOn: IsoDate },
  now?: DateTime,
): Promise<BillingResult<{ paymentId: string }>> {
  if (!isIsoDate(input.receivedOn)) return { ok: false, error: "invalidDate" };
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(input.amount.trim())) return { ok: false, error: "amountMismatch" };
  const reference = input.reference.trim();
  const referenceKey = normalizePaymentReference(reference);
  if (input.method === "BANK_TRANSFER" && !referenceKey) return { ok: false, error: "referenceRequired" };

  const target = await prisma.organizationInvoice.findUnique({ where: { id: input.invoiceId }, select: { organizationId: true } });
  if (!target) return { ok: false, error: "invoiceNotFound" };
  const organizationId = target.organizationId;
  try {
    return await prisma.$transaction(async (tx) => {
      await lockOrganizationBilling(tx, organizationId);
      const org = await loadOrg(tx, organizationId);
      const invoice = await tx.organizationInvoice.findFirst({ where: { id: input.invoiceId, organizationId } });
      if (!org || !invoice) return { ok: false, error: "invoiceNotFound" };
      if (!invoice.number || !invoice.totalAmount || !invoice.currency) return { ok: false, error: "notNumbered" };
      if (invoice.paidAt || invoice.voidedAt) return { ok: false, error: "alreadyResolved" };
      if (input.receivedOn > todayIn(org.timezone, now)) return { ok: false, error: "invalidDate" };
      if (toCents(input.amount) !== toCents(invoice.totalAmount.toString())) return { ok: false, error: "amountMismatch" };
      // Global on purpose: one bank transfer pays one invoice, whichever organization it was recorded against. The
      // refusal names no other organization; only the platform admin can reach this.
      if (referenceKey && (await tx.organizationInvoicePayment.findFirst({ where: { referenceKey, reversedAt: null }, select: { id: true } }))) {
        return { ok: false, error: "duplicateReference" };
      }
      const payment = await tx.organizationInvoicePayment.create({
        data: {
          organizationId,
          invoiceId: invoice.id,
          amount: money(input.amount),
          currency: invoice.currency,
          method: input.method,
          reference: referenceKey ? reference : null,
          referenceKey,
          receivedOn: dbDate(input.receivedOn),
          recordedById: actorId,
        },
      });
      const updated = await tx.organizationInvoice.updateMany({
        where: { id: invoice.id, organizationId, paidAt: null, voidedAt: null },
        data: { paidAt: new Date(), paidNote: referenceKey ? reference : null, recordedById: actorId },
      });
      if (updated.count !== 1) throw new Error("invoice changed under the billing lock");
      await audit(
        tx,
        actorId,
        organizationId,
        "organizationInvoice.recordPayment",
        "OrganizationInvoice",
        invoice.id,
        { paymentId: payment.id, number: invoice.number, amount: money(input.amount), currency: invoice.currency, method: input.method, reference: payment.reference, receivedOn: input.receivedOn },
        { paidAt: null },
      );
      return { ok: true, paymentId: payment.id };
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) return { ok: false, error: "duplicateReference" };
    throw error;
  }
}

/** Reverses the payment in force: the payment row keeps every original field and gains the reversal; the invoice reopens. */
export async function reverseSubscriptionPayment(actorId: string, input: { paymentId: string; reason: string }): Promise<BillingResult> {
  const reason = input.reason.trim();
  if (!reason) return { ok: false, error: "reasonRequired" };
  const target = await prisma.organizationInvoicePayment.findUnique({ where: { id: input.paymentId }, select: { organizationId: true } });
  if (!target) return { ok: false, error: "paymentNotFound" };
  const organizationId = target.organizationId;
  return prisma.$transaction(async (tx) => {
    await lockOrganizationBilling(tx, organizationId);
    const payment = await tx.organizationInvoicePayment.findFirst({ where: { id: input.paymentId, organizationId } });
    if (!payment || payment.reversedAt) return { ok: false, error: "paymentNotFound" };
    const reversedAt = new Date();
    const reversed = await tx.organizationInvoicePayment.updateMany({
      where: { id: payment.id, organizationId, reversedAt: null },
      data: { reversedAt, reversedById: actorId, reversalReason: reason },
    });
    if (reversed.count !== 1) return { ok: false, error: "paymentNotFound" };
    await tx.organizationInvoice.updateMany({ where: { id: payment.invoiceId, organizationId }, data: { paidAt: null, paidNote: null, recordedById: null } });
    await audit(
      tx,
      actorId,
      organizationId,
      "organizationInvoice.reversePayment",
      "OrganizationInvoice",
      payment.invoiceId,
      { paymentId: payment.id, reversedAt: reversedAt.toISOString(), reason },
      { paid: true, amount: money(payment.amount.toString()), reference: payment.reference },
    );
    return { ok: true };
  });
}

/** Voids a numbered invoice with no payment in force; it keeps its number and lines. */
export async function voidNumberedInvoice(actorId: string, invoiceId: string, organizationId: string, voidReason: string): Promise<BillingResult> {
  return prisma.$transaction(async (tx) => {
    await lockOrganizationBilling(tx, organizationId);
    const voidedAt = new Date();
    const updated = await tx.organizationInvoice.updateMany({
      where: { id: invoiceId, organizationId, number: { not: null }, paidAt: null, voidedAt: null },
      data: { voidedAt, voidReason },
    });
    if (updated.count !== 1) return { ok: false, error: "alreadyResolved" };
    await audit(tx, actorId, organizationId, "organizationInvoice.void", "OrganizationInvoice", invoiceId, { voidedAt: voidedAt.toISOString(), voidReason }, { voidedAt: null });
    return { ok: true };
  });
}

// ── Read models ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface PriceRowView {
  effectiveFrom: IsoDate;
  firstLocationPrice: string;
  additionalLocationPrice: string;
  inEffect: boolean;
  scheduled: boolean;
}

function priceRowsView(prices: PriceInput[], today: IsoDate): PriceRowView[] {
  const sorted = [...prices].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  const inEffect = [...sorted].reverse().find((p) => p.effectiveFrom <= today);
  return sorted.map((p) => ({
    effectiveFrom: p.effectiveFrom,
    firstLocationPrice: money(p.firstLocationPrice),
    additionalLocationPrice: money(p.additionalLocationPrice),
    inEffect: p === inEffect,
    scheduled: p.effectiveFrom > today,
  }));
}

/** The first period start on or after `date`: a location eligible from `date` is first billed in that period. */
export function firstPeriodStartOnOrAfter(anchor: IsoDate, date: IsoDate): IsoDate {
  const k = periodIndexContaining(anchor, date);
  const start = periodStartFor(anchor, k);
  return start >= date ? start : periodStartFor(anchor, k + 1);
}

/** How many periods past today the estimate looks for a location that is billable again. */
const ESTIMATE_HORIZON_PERIODS = 12;

/**
 * The next invoice to issue: the first period after the latest live numbered invoice (else the anchor's) with something
 * to bill. A period that has started with no billable location is skipped: it is never invoiced. When no period up to
 * the horizon has a billable location, the first period that has not started is reported with `noBillableLocations`.
 * A voided invoice older than the latest live one is not predicted again: reissuing it is the platform admin's choice.
 */
export function nextInvoiceEstimate(
  anchor: IsoDate,
  latestIssued: IsoDate | null,
  eligibility: EligibilityInput[],
  prices: PriceInput[],
  today: IsoDate,
): { periodStart: IsoDate; computed: ReturnType<typeof computeInvoice> } {
  const first = latestIssued === null ? 0 : (periodIndexOf(anchor, latestIssued) ?? periodIndexContaining(anchor, latestIssued)) + 1;
  const last = Math.max(first, periodIndexContaining(anchor, today) + ESTIMATE_HORIZON_PERIODS);
  let upcoming: { periodStart: IsoDate; computed: ReturnType<typeof computeInvoice> } | null = null;
  for (let k = first; k <= last; k += 1) {
    const periodStart = periodStartFor(anchor, k);
    const computed = computeInvoice(periodStart, eligibility, prices);
    if (computed.ok || computed.error !== "noBillableLocations") return { periodStart, computed };
    if (periodStart > today && upcoming === null) upcoming = { periodStart, computed };
  }
  return upcoming ?? { periodStart: periodStartFor(anchor, last), computed: computeInvoice(periodStartFor(anchor, last), eligibility, prices) };
}

export interface SubscriptionAdminView {
  status: "TRIAL" | "ACTIVE" | "EXEMPT" | "ENDED";
  trialStartsOn: IsoDate | null;
  trialEndsOn: IsoDate | null;
  billingAnchorOn: IsoDate | null;
  today: IsoDate;
  nextPeriodStart: IsoDate | null;
  prices: PriceRowView[];
  locations: {
    academyId: string;
    name: string;
    active: boolean;
    billableToday: boolean;
    open: boolean;
    rows: { eligibleFrom: IsoDate; eligibleUntil: IsoDate | null; endNote: string | null }[];
  }[];
}

export async function loadSubscriptionAdminView(organizationId: string, now?: DateTime): Promise<SubscriptionAdminView | null> {
  const [org, subscription] = await Promise.all([loadOrg(prisma, organizationId), prisma.organizationSubscription.findFirst({ where: { organizationId } })]);
  if (!org || !subscription) return null;
  const today = todayIn(org.timezone, now);
  const [academies, rows, priceRows, latest, pricing] = await Promise.all([
    prisma.academy.findMany({ where: { organizationId }, select: { id: true, name: true, active: true }, orderBy: { createdAt: "asc" } }),
    prisma.academyBillingEligibility.findMany({ where: { organizationId }, orderBy: { eligibleFrom: "asc" } }),
    prisma.organizationSubscriptionPrice.findMany({ where: { organizationId } }),
    latestIssuedPeriodStart(prisma, organizationId, org.timezone),
    loadPricingInputs(prisma, organizationId),
  ]);
  const anchor = subscription.billingAnchorOn ? isoOf(subscription.billingAnchorOn) : null;
  const billing = subscription.status === "TRIAL" || subscription.status === "ACTIVE";
  return {
    status: subscription.status,
    trialStartsOn: subscription.trialStartsOn ? isoOf(subscription.trialStartsOn) : null,
    trialEndsOn: subscription.trialEndsOn ? isoOf(subscription.trialEndsOn) : null,
    billingAnchorOn: anchor,
    today,
    nextPeriodStart: anchor && billing ? nextInvoiceEstimate(anchor, latest, pricing.eligibility, pricing.prices, today).periodStart : null,
    prices: priceRowsView(
      priceRows.map((p) => ({ effectiveFrom: isoOf(p.effectiveFrom), firstLocationPrice: p.firstLocationPrice.toString(), additionalLocationPrice: p.additionalLocationPrice.toString() })),
      today,
    ),
    locations: academies.map((academy) => {
      const own = rows.filter((row) => row.academyId === academy.id);
      return {
        academyId: academy.id,
        name: academy.name,
        active: academy.active,
        open: own.some((row) => row.eligibleUntil === null),
        billableToday: own.some((row) => isoOf(row.eligibleFrom) <= today && (!row.eligibleUntil || today < isoOf(row.eligibleUntil))),
        rows: own.map((row) => ({ eligibleFrom: isoOf(row.eligibleFrom), eligibleUntil: row.eligibleUntil ? isoOf(row.eligibleUntil) : null, endNote: row.endNote })),
      };
    }),
  };
}

export interface NumberedInvoiceDetail {
  number: string;
  currency: string;
  total: string;
  billableLocationCount: number;
  lines: { position: number; rateKind: "FIRST_LOCATION" | "ADDITIONAL_LOCATION"; locationName: string; unitPrice: string }[];
  payments: {
    id: string;
    amount: string;
    method: PaymentMethod;
    reference: string | null;
    receivedOn: IsoDate;
    recordedAt: string;
    reversedAt: string | null;
    reversalReason: string | null;
  }[];
}

/** Numbered details for an organization's invoices, keyed by invoice id. Legacy invoices are absent. */
export async function loadNumberedInvoiceDetails(organizationId: string): Promise<Map<string, NumberedInvoiceDetail>> {
  const invoices = await prisma.organizationInvoice.findMany({
    where: { organizationId, number: { not: null } },
    select: {
      id: true,
      number: true,
      currency: true,
      totalAmount: true,
      billableLocationCount: true,
      lines: { orderBy: { position: "asc" }, select: { position: true, rateKind: true, locationName: true, unitPrice: true } },
      payments: { orderBy: { recordedAt: "asc" } },
    },
  });
  return new Map(
    invoices.map((invoice) => [
      invoice.id,
      {
        number: invoice.number!,
        currency: invoice.currency!,
        total: money(invoice.totalAmount!.toString()),
        billableLocationCount: invoice.billableLocationCount!,
        lines: invoice.lines.map((line) => ({ ...line, unitPrice: money(line.unitPrice.toString()) })),
        payments: invoice.payments.map((payment) => ({
          id: payment.id,
          amount: money(payment.amount.toString()),
          method: payment.method,
          reference: payment.reference,
          receivedOn: isoOf(payment.receivedOn),
          recordedAt: payment.recordedAt.toISOString(),
          reversedAt: payment.reversedAt?.toISOString() ?? null,
          reversalReason: payment.reversalReason,
        })),
      },
    ]),
  );
}

export interface OwnerBillingView {
  status: "TRIAL" | "ACTIVE" | "EXEMPT" | "ENDED";
  trialEndsOn: IsoDate | null;
  priceInEffect: { firstLocationPrice: string; additionalLocationPrice: string } | null;
  scheduledPrice: { effectiveFrom: IsoDate; firstLocationPrice: string; additionalLocationPrice: string } | null;
  nextInvoice:
    | { periodStart: IsoDate; ok: true; lines: { rateKind: "FIRST_LOCATION" | "ADDITIONAL_LOCATION"; locationName: string; unitPrice: string }[]; total: string }
    | { periodStart: IsoDate; ok: false; reason: "noBillableLocations" | "noPrice" | "invalidPrice" }
    | null;
  /** Locations added today are first billed in the period starting on this date. */
  additionsBilledFrom: IsoDate | null;
}

/**
 * The Owner's own organization only: the caller passes the session's already-validated `organizationId`. Carries no
 * grace configuration, review notes, internal notes or actor ids.
 */
export async function loadOwnerBillingView(organizationId: string, now?: DateTime): Promise<OwnerBillingView | null> {
  const [org, subscription] = await Promise.all([loadOrg(prisma, organizationId), prisma.organizationSubscription.findFirst({ where: { organizationId } })]);
  if (!org || !subscription) return null;
  const today = todayIn(org.timezone, now);
  const { eligibility, prices } = await loadPricingInputs(prisma, organizationId);
  const view = priceRowsView(prices, today);
  // During a trial the first price row is still in the future: show it as the plan.
  const plan = view.find((p) => p.inEffect) ?? view[0] ?? null;
  const scheduled = view.find((p) => p.scheduled && p !== plan) ?? null;
  const anchor = subscription.billingAnchorOn ? isoOf(subscription.billingAnchorOn) : null;
  const billing = (subscription.status === "TRIAL" || subscription.status === "ACTIVE") && anchor !== null;

  let nextInvoice: OwnerBillingView["nextInvoice"] = null;
  if (billing && anchor) {
    const { periodStart, computed } = nextInvoiceEstimate(anchor, await latestIssuedPeriodStart(prisma, organizationId, org.timezone), eligibility, prices, today);
    nextInvoice = computed.ok
      ? { periodStart, ok: true, lines: computed.draft.lines.map(({ rateKind, locationName, unitPrice }) => ({ rateKind, locationName, unitPrice })), total: computed.draft.total }
      : { periodStart, ok: false, reason: computed.error };
  }
  return {
    status: subscription.status,
    trialEndsOn: subscription.status === "TRIAL" && subscription.trialEndsOn ? isoOf(subscription.trialEndsOn) : null,
    priceInEffect: plan ? { firstLocationPrice: plan.firstLocationPrice, additionalLocationPrice: plan.additionalLocationPrice } : null,
    scheduledPrice: scheduled ? { effectiveFrom: scheduled.effectiveFrom, firstLocationPrice: scheduled.firstLocationPrice, additionalLocationPrice: scheduled.additionalLocationPrice } : null,
    nextInvoice,
    additionsBilledFrom: billing && anchor ? firstPeriodStartOnOrAfter(anchor, await newLocationEligibleFrom(prisma, organizationId, org.timezone, today)) : null,
  };
}

export interface OwnerInvoiceView {
  id: string;
  number: string | null;
  periodStart: IsoDate;
  periodEnd: IsoDate;
  dueOn: IsoDate;
  /** The last day to pay (grace end). The grace number itself is never exposed (banner.ts rule). */
  payBy: IsoDate;
  state: "CURRENT" | "DUE" | "GRACE_EXPIRED";
  paid: boolean;
  paidOn: IsoDate | null;
  voided: boolean;
  /** null on a legacy invoice: "amount not recorded". */
  total: string | null;
  currency: string | null;
  lines: { rateKind: "FIRST_LOCATION" | "ADDITIONAL_LOCATION"; locationName: string; unitPrice: string }[];
  paymentReference: string | null;
}

/**
 * The Owner's own invoices, newest first. Deliberately omits grace days, extensions, review data, void reasons, internal
 * notes, payment methods and actor ids: "not visible" means never read into this shape.
 */
export async function loadOwnerInvoices(organizationId: string, now?: DateTime): Promise<OwnerInvoiceView[]> {
  const org = await loadOrg(prisma, organizationId);
  if (!org) return [];
  const invoices = await prisma.organizationInvoice.findMany({
    where: { organizationId },
    orderBy: { periodStart: "desc" },
    select: {
      id: true,
      number: true,
      periodStart: true,
      periodEnd: true,
      dueOn: true,
      graceDaysApplied: true,
      graceExtensionDays: true,
      paidAt: true,
      voidedAt: true,
      totalAmount: true,
      currency: true,
      lines: { orderBy: { position: "asc" }, select: { rateKind: true, locationName: true, unitPrice: true } },
      payments: { where: { reversedAt: null }, select: { reference: true, receivedOn: true } },
    },
  });
  return invoices.map((invoice) => ({
    id: invoice.id,
    number: invoice.number,
    periodStart: toDateKey(invoice.periodStart, org.timezone),
    periodEnd: toDateKey(invoice.periodEnd, org.timezone),
    dueOn: toDateKey(invoice.dueOn, org.timezone),
    payBy: graceEndsOn(invoice, org.timezone).toISODate()!,
    state: resolveInvoiceState(invoice, org.timezone, now),
    paid: invoice.paidAt !== null,
    paidOn: invoice.payments[0] ? isoOf(invoice.payments[0].receivedOn) : invoice.paidAt ? toDateKey(invoice.paidAt, org.timezone) : null,
    voided: invoice.voidedAt !== null,
    total: invoice.totalAmount ? money(invoice.totalAmount.toString()) : null,
    currency: invoice.currency,
    lines: invoice.lines.map((line) => ({ rateKind: line.rateKind, locationName: line.locationName, unitPrice: money(line.unitPrice.toString()) })),
    paymentReference: invoice.payments[0]?.reference ?? null,
  }));
}

/** Days ahead the platform list's "trial ending" filter looks (plan §9). */
export const TRIAL_ENDING_WITHIN_DAYS = 7;

export interface SubscriptionListFacts {
  status: "TRIAL" | "ACTIVE" | "EXEMPT" | "ENDED";
  trialEndsOn: IsoDate | null;
  /** Locations on the next invoice; 0 when nothing is billable; null when not billing or no price applies. */
  billableLocations: number | null;
  nextInvoicePeriodStart: IsoDate | null;
  nextInvoiceTotal: string | null;
  trialEndingSoon: boolean;
  trialEndedWithoutInvoice: boolean;
}

/**
 * Platform list (plan §9): subscription facts for every listed organization in four queries, whatever the list length.
 * Same estimate as the Owner page and the admin card (`nextInvoiceEstimate`), so the three never disagree.
 */
export async function loadSubscriptionListFacts(organizations: { id: string; timezone: string }[], now?: DateTime): Promise<Map<string, SubscriptionListFacts>> {
  const ids = organizations.map((o) => o.id);
  if (ids.length === 0) return new Map();
  const [subscriptions, inputs, latest] = await Promise.all([
    prisma.organizationSubscription.findMany({ where: { organizationId: { in: ids } }, select: { organizationId: true, status: true, trialEndsOn: true, billingAnchorOn: true } }),
    loadPricingInputsFor(prisma, ids),
    prisma.organizationInvoice.groupBy({ by: ["organizationId"], where: { organizationId: { in: ids }, number: { not: null }, voidedAt: null }, _max: { periodStart: true } }),
  ]);
  const timezoneOf = new Map(organizations.map((o) => [o.id, o.timezone]));
  const latestOf = new Map(latest.map((row) => [row.organizationId, row._max.periodStart]));
  const facts = new Map<string, SubscriptionListFacts>();
  for (const sub of subscriptions) {
    const timezone = timezoneOf.get(sub.organizationId)!;
    const today = todayIn(timezone, now);
    const latestDate = latestOf.get(sub.organizationId);
    const latestIssued = latestDate ? toDateKey(latestDate, timezone) : null;
    const trialEndsOn = sub.trialEndsOn ? isoOf(sub.trialEndsOn) : null;
    const anchor = sub.billingAnchorOn ? isoOf(sub.billingAnchorOn) : null;
    const billing = (sub.status === "TRIAL" || sub.status === "ACTIVE") && anchor !== null;
    let estimate: ReturnType<typeof nextInvoiceEstimate> | null = null;
    if (billing && anchor) {
      const { eligibility, prices } = inputs.get(sub.organizationId)!;
      estimate = nextInvoiceEstimate(anchor, latestIssued, eligibility, prices, today);
    }
    const computed = estimate?.computed;
    facts.set(sub.organizationId, {
      status: sub.status,
      trialEndsOn,
      billableLocations: !computed ? null : computed.ok ? computed.draft.lines.length : computed.error === "noBillableLocations" ? 0 : null,
      nextInvoicePeriodStart: estimate?.periodStart ?? null,
      nextInvoiceTotal: computed?.ok ? computed.draft.total : null,
      trialEndingSoon: sub.status === "TRIAL" && trialEndsOn !== null && trialEndsOn >= today && trialEndsOn <= addDays(today, TRIAL_ENDING_WITHIN_DAYS),
      trialEndedWithoutInvoice: billing && trialEndsOn !== null && trialEndsOn < today && latestIssued === null,
    });
  }
  return facts;
}
