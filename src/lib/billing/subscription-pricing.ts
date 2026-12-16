import { createHash } from "node:crypto";
import { DateTime } from "luxon";

/**
 * Platform subscription billing M1a (docs/PLATFORM-SUBSCRIPTION-M1-PLAN.md rev 3, §4). Pure: the ONLY place a platform
 * invoice amount is computed. Every date here is an ISO calendar date ("YYYY-MM-DD") in the organization's time zone;
 * ISO dates compare correctly as strings. Money is handled in integer cents and returned as "35.00" strings.
 *
 * Platform billing only — nothing here is student dues.
 */

export const TRIAL_DAYS = 30;
/** Platform default prices (owner decision 2026-12-15): first billable location $35, each additional $25, USD. */
export const DEFAULT_FIRST_LOCATION_PRICE = "35.00";
export const DEFAULT_ADDITIONAL_LOCATION_PRICE = "25.00";
/** D-M4: a price change takes effect no sooner than this many days ahead. */
export const PRICE_CHANGE_NOTICE_DAYS = 30;

export type IsoDate = string;

export function addDays(date: IsoDate, days: number): IsoDate {
  return DateTime.fromISO(date, { zone: "UTC" }).plus({ days }).toISODate()!;
}

/**
 * Start of billing period `k` (k = 0 is the anchor). Always computed from the anchor, never from the previous period, so
 * a month-end anchor never drifts: anchor Jan 31 gives Feb 28 (or 29), then Mar 31, Apr 30 (D-M8, rev 3 requirement 7).
 * Luxon clamps a month addition to the target month's last day.
 */
export function periodStartFor(anchor: IsoDate, k: number): IsoDate {
  return DateTime.fromISO(anchor, { zone: "UTC" }).plus({ months: k }).toISODate()!;
}

/** Inclusive last day of period `k`: the day before period `k + 1` starts. */
export function periodEndFor(anchor: IsoDate, k: number): IsoDate {
  return addDays(periodStartFor(anchor, k + 1), -1);
}

/** The period index whose start is exactly `date`, or null when `date` is not a period start of this anchor. */
export function periodIndexOf(anchor: IsoDate, date: IsoDate): number | null {
  if (date < anchor) return null;
  const a = DateTime.fromISO(anchor, { zone: "UTC" });
  const d = DateTime.fromISO(date, { zone: "UTC" });
  const k = (d.year - a.year) * 12 + (d.month - a.month);
  return periodStartFor(anchor, k) === date ? k : null;
}

/** The index of the period that contains `date` (0 for any date before the anchor). */
export function periodIndexContaining(anchor: IsoDate, date: IsoDate): number {
  if (date < anchor) return 0;
  const a = DateTime.fromISO(anchor, { zone: "UTC" });
  const d = DateTime.fromISO(date, { zone: "UTC" });
  let k = (d.year - a.year) * 12 + (d.month - a.month);
  while (k > 0 && periodStartFor(anchor, k) > date) k -= 1;
  return k;
}

/** "35.00" → 3500. Accepts what Prisma's Decimal#toString gives ("35", "35.5", "35.00"). */
export function toCents(amount: string): number {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(amount.trim());
  if (!match) throw new Error(`Not a non-negative money amount with at most 2 decimals: ${amount}`);
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

export function fromCents(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

export interface EligibilityInput {
  academyId: string;
  locationName: string;
  academyCreatedAt: Date;
  eligibleFrom: IsoDate;
  eligibleUntil: IsoDate | null;
}

export interface PriceInput {
  effectiveFrom: IsoDate;
  firstLocationPrice: string;
  additionalLocationPrice: string;
}

export type RateKind = "FIRST_LOCATION" | "ADDITIONAL_LOCATION";

export interface InvoiceLineDraft {
  position: number;
  academyId: string;
  locationName: string;
  rateKind: RateKind;
  unitPrice: string;
}

export interface InvoiceDraft {
  periodStart: IsoDate;
  priceEffectiveFrom: IsoDate;
  firstLocationPrice: string;
  additionalLocationPrice: string;
  lines: InvoiceLineDraft[];
  billableLocationCount: number;
  total: string;
  /** Binds a preview to exactly what it showed; issuing refuses a preview whose fingerprint no longer matches. */
  fingerprint: string;
}

export type InvoiceComputation = { ok: true; draft: InvoiceDraft } | { ok: false; error: "noBillableLocations" | "noPrice" | "invalidPrice" };

/** Eligibility rule (§2): a location is billable for a period starting on S if eligibleFrom <= S < eligibleUntil. */
export function isEligibleOn(row: Pick<EligibilityInput, "eligibleFrom" | "eligibleUntil">, date: IsoDate): boolean {
  return row.eligibleFrom <= date && (row.eligibleUntil === null || date < row.eligibleUntil);
}

export function computeInvoice(periodStart: IsoDate, eligibility: EligibilityInput[], prices: PriceInput[]): InvoiceComputation {
  // 1. Billable set: the rows in force on the period's first day. Historical by construction (rev 3: late invoices).
  const billable = eligibility.filter((row) => isEligibleOn(row, periodStart));
  // 2. D-M11: zero billable locations is no invoice — never a $35 default, never a $0 invoice.
  if (billable.length === 0) return { ok: false, error: "noBillableLocations" };

  // 3. The price row in force: greatest effectiveFrom <= periodStart. None: refused, never a default.
  const price = prices
    .filter((row) => row.effectiveFrom <= periodStart)
    .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
  if (!price) return { ok: false, error: "noPrice" };

  // 4. D-M13: earliest current eligibility start, then the academy's creation time, then its id.
  const ordered = [...billable].sort(
    (a, b) =>
      a.eligibleFrom.localeCompare(b.eligibleFrom) ||
      a.academyCreatedAt.getTime() - b.academyCreatedAt.getTime() ||
      (a.academyId < b.academyId ? -1 : a.academyId > b.academyId ? 1 : 0),
  );

  const firstCents = toCents(price.firstLocationPrice);
  const additionalCents = toCents(price.additionalLocationPrice);
  const lines: InvoiceLineDraft[] = ordered.map((row, index) => ({
    position: index + 1,
    academyId: row.academyId,
    locationName: row.locationName,
    rateKind: index === 0 ? "FIRST_LOCATION" : "ADDITIONAL_LOCATION",
    unitPrice: fromCents(index === 0 ? firstCents : additionalCents),
  }));
  // 5. Total = first + additional × (n − 1). Never a $0 (or negative) invoice: the database refuses one too.
  const totalCents = firstCents + additionalCents * (lines.length - 1);
  if (firstCents <= 0 || totalCents <= 0) return { ok: false, error: "invalidPrice" };

  const base = {
    periodStart,
    priceEffectiveFrom: price.effectiveFrom,
    firstLocationPrice: fromCents(firstCents),
    additionalLocationPrice: fromCents(additionalCents),
    lines,
    billableLocationCount: lines.length,
    total: fromCents(totalCents),
  };
  return { ok: true, draft: { ...base, fingerprint: createHash("sha256").update(JSON.stringify(base)).digest("hex") } };
}

/** Uppercase, spaces and dashes removed: "ab-12 34" and "AB1234" are the same transfer. Empty means no reference. */
export function normalizePaymentReference(reference: string): string | null {
  const key = reference.toUpperCase().replace(/[\s-]+/g, "");
  return key.length > 0 ? key : null;
}

export function formatInvoiceNumber(year: number, sequence: bigint | number): string {
  return `MTR-${year}-${String(sequence).padStart(6, "0")}`;
}

/**
 * The optional `BILLING_PAYMENT_INSTRUCTIONS` setting (plan §8): plain text shown to the Owner, never HTML. Blank or unset
 * gives null, and the page shows a localized fallback. A literal "\n" becomes a line break, since hosted settings are
 * usually single-line.
 */
export function paymentInstructions(raw: string | undefined): string | null {
  const text = raw?.replace(/\\n/g, "\n").trim();
  return text ? text : null;
}
