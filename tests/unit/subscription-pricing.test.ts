import { describe, expect, it } from "vitest";
import {
  addDays,
  computeInvoice,
  formatInvoiceNumber,
  normalizePaymentReference,
  periodEndFor,
  periodIndexContaining,
  periodIndexOf,
  periodStartFor,
  type EligibilityInput,
  type PriceInput,
} from "@/lib/billing/subscription-pricing";

// Platform subscription billing M1a — pure pricing (docs/PLATFORM-SUBSCRIPTION-M1-PLAN.md rev 3).
const PRICES: PriceInput[] = [{ effectiveFrom: "2027-01-01", firstLocationPrice: "35.00", additionalLocationPrice: "25.00" }];
const created = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));
const loc = (id: string, eligibleFrom: string, eligibleUntil: string | null = null, n = 0): EligibilityInput => ({
  academyId: id,
  locationName: `Location ${id}`,
  academyCreatedAt: created(n),
  eligibleFrom,
  eligibleUntil,
});
const total = (rows: EligibilityInput[], periodStart = "2027-02-01", prices = PRICES) => {
  const result = computeInvoice(periodStart, rows, prices);
  return result.ok ? result.draft.total : result.error;
};
const many = (n: number) => Array.from({ length: n }, (_, i) => loc(`a${String(i).padStart(2, "0")}`, "2027-01-01", null, i));

describe("computeInvoice — decided totals ($35 first, $25 each additional)", () => {
  it.each([
    [1, "35.00"],
    [2, "60.00"],
    [3, "85.00"],
    [4, "110.00"],
    [5, "135.00"],
    [10, "260.00"],
  ])("%i billable locations → %s", (n, expected) => {
    expect(total(many(n))).toBe(expected);
  });

  it("zero billable locations is no invoice, never a $35 default (D-M11)", () => {
    expect(total([])).toBe("noBillableLocations");
    expect(total([loc("a", "2027-01-01", "2027-02-01")])).toBe("noBillableLocations");
  });

  it("no price row in force is refused, never a default", () => {
    expect(total(many(1), "2027-02-01", [{ effectiveFrom: "2027-03-01", firstLocationPrice: "35.00", additionalLocationPrice: "25.00" }])).toBe("noPrice");
  });

  it("lines: first is FIRST_LOCATION at position 1, the rest ADDITIONAL; amounts snapshot", () => {
    const result = computeInvoice("2027-02-01", many(3), PRICES);
    if (!result.ok) throw new Error(result.error);
    expect(result.draft.lines.map((l) => [l.position, l.rateKind, l.unitPrice])).toEqual([
      [1, "FIRST_LOCATION", "35.00"],
      [2, "ADDITIONAL_LOCATION", "25.00"],
      [3, "ADDITIONAL_LOCATION", "25.00"],
    ]);
    expect(result.draft.billableLocationCount).toBe(3);
    expect(result.draft.priceEffectiveFrom).toBe("2027-01-01");
  });
});

describe("D-M13 first-location assignment", () => {
  it("earliest current eligibility, then creation time, then id — independent of input order", () => {
    const rows = [loc("z", "2027-01-01", null, 5), loc("b", "2027-01-15", null, 0), loc("a", "2027-01-01", null, 5), loc("c", "2027-01-01", null, 1)];
    const result = computeInvoice("2027-02-01", rows, PRICES);
    if (!result.ok) throw new Error(result.error);
    expect(result.draft.lines.map((l) => l.academyId)).toEqual(["c", "a", "z", "b"]);
    const reversed = computeInvoice("2027-02-01", [...rows].reverse(), PRICES);
    expect(reversed.ok && reversed.draft.fingerprint).toBe(result.draft.fingerprint);
  });

  it("original location closes: the next earliest becomes first at $35, total recalculates", () => {
    const rows = [loc("orig", "2027-01-01", "2027-03-01", 0), loc("second", "2027-01-10", null, 1), loc("third", "2027-01-20", null, 2)];
    expect(total(rows, "2027-02-01")).toBe("85.00");
    const march = computeInvoice("2027-03-01", rows, PRICES);
    if (!march.ok) throw new Error(march.error);
    expect(march.draft.lines.map((l) => [l.academyId, l.unitPrice])).toEqual([
      ["second", "35.00"],
      ["third", "25.00"],
    ]);
    expect(march.draft.total).toBe("60.00");
  });

  it("the only location closes → no invoice", () => {
    expect(total([loc("only", "2027-01-01", "2027-03-01")], "2027-03-01")).toBe("noBillableLocations");
  });

  it("reopening: a new row's start date counts, not the closed row's", () => {
    // `a` billed Jan, closed Mar 1, reopened Apr 1. `b` billed continuously since Jan 15 → b is first from April.
    const rows = [loc("a", "2027-01-01", "2027-03-01", 0), loc("a", "2027-04-01", null, 0), loc("b", "2027-01-15", null, 1)];
    expect(total(rows, "2027-03-01")).toBe("35.00");
    const april = computeInvoice("2027-04-01", rows, PRICES);
    if (!april.ok) throw new Error(april.error);
    expect(april.draft.lines.map((l) => [l.academyId, l.rateKind])).toEqual([
      ["b", "FIRST_LOCATION"],
      ["a", "ADDITIONAL_LOCATION"],
    ]);
  });
});

describe("eligibility boundaries and no proration", () => {
  it("added mid-period: billed from the next period only", () => {
    const rows = [loc("a", "2027-01-01"), loc("b", "2027-02-01")];
    expect(total(rows, "2027-01-01")).toBe("35.00");
    expect(total(rows, "2027-02-01")).toBe("60.00");
  });
  it("closure exactly on a period start excludes that period (eligibleUntil exclusive)", () => {
    const rows = [loc("a", "2027-01-01"), loc("b", "2027-01-01", "2027-03-01", 1)];
    expect(total(rows, "2027-02-01")).toBe("60.00");
    expect(total(rows, "2027-03-01")).toBe("35.00");
  });
  it("late invoice uses the eligibility in force on that period's first day (history, not today)", () => {
    const rows = [loc("a", "2027-01-01"), loc("b", "2027-01-01", "2027-02-15", 1)];
    expect(total(rows, "2027-02-01")).toBe("60.00");
  });
});

describe("price changes", () => {
  const prices: PriceInput[] = [...PRICES, { effectiveFrom: "2027-04-01", firstLocationPrice: "40.00", additionalLocationPrice: "30.00" }];
  it("apply to periods starting on/after effectiveFrom; earlier periods keep the old price", () => {
    expect(total(many(2), "2027-03-01", prices)).toBe("60.00");
    expect(total(many(2), "2027-04-01", prices)).toBe("70.00");
    expect(total(many(3), "2027-05-01", prices)).toBe("100.00");
  });
  it("a price change between preview and issue changes the fingerprint", () => {
    const before = computeInvoice("2027-04-01", many(2), PRICES);
    const after = computeInvoice("2027-04-01", many(2), prices);
    expect(before.ok && after.ok && before.draft.fingerprint !== after.draft.fingerprint).toBe(true);
  });
  it("a rename changes the fingerprint (stale preview)", () => {
    const a = computeInvoice("2027-02-01", [loc("a", "2027-01-01")], PRICES);
    const b = computeInvoice("2027-02-01", [{ ...loc("a", "2027-01-01"), locationName: "Renamed" }], PRICES);
    expect(a.ok && b.ok && a.draft.fingerprint !== b.draft.fingerprint).toBe(true);
  });
});

describe("month-end anchors never drift (rev 3 requirement 7)", () => {
  it("anchor Jan 31 → Feb 28 → Mar 31 → Apr 30, every period from the anchor", () => {
    const starts = [0, 1, 2, 3, 12, 13].map((k) => periodStartFor("2027-01-31", k));
    expect(starts).toEqual(["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30", "2028-01-31", "2028-02-29"]);
    expect(periodEndFor("2027-01-31", 1)).toBe("2027-03-30");
    expect(periodIndexOf("2027-01-31", "2027-03-31")).toBe(2);
    expect(periodIndexOf("2027-01-31", "2027-03-28")).toBeNull();
    expect(periodIndexContaining("2027-01-31", "2027-03-15")).toBe(1);
  });
  it("anchor the 30th: Feb clamps, March returns to the 30th", () => {
    expect([1, 2].map((k) => periodStartFor("2027-01-30", k))).toEqual(["2027-02-28", "2027-03-30"]);
  });
  it("Feb 22 trial → anchor Mar 24", () => {
    expect(addDays("2027-02-22", 30)).toBe("2027-03-24");
  });
});

describe("helpers", () => {
  it("payment references normalize; empty is none", () => {
    expect(normalizePaymentReference(" ab-12 34 ")).toBe("AB1234");
    expect(normalizePaymentReference(" - ")).toBeNull();
  });
  it("invoice numbers", () => {
    expect(formatInvoiceNumber(2027, BigInt(7))).toBe("MTR-2027-000007");
  });
});

describe("M1a corrections — never a zero-dollar invoice", () => {
  it("a zero or missing first-location price is refused, never a $0 invoice", () => {
    const zeroFirst: PriceInput[] = [{ effectiveFrom: "2027-01-01", firstLocationPrice: "0.00", additionalLocationPrice: "25.00" }];
    expect(total([loc("a", "2027-01-01")], "2027-02-01", zeroFirst)).toBe("invalidPrice");
    expect(total(many(3), "2027-02-01", zeroFirst)).toBe("invalidPrice");
  });

  it("a zero additional-location price is allowed: the first location still bills", () => {
    const freeAdditional: PriceInput[] = [{ effectiveFrom: "2027-01-01", firstLocationPrice: "35.00", additionalLocationPrice: "0.00" }];
    expect(total(many(3), "2027-02-01", freeAdditional)).toBe("35.00");
  });
});
