import "dotenv/config";
import { getTestPrismaClient } from "../helpers/test-db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DateTime } from "luxon";
import { hashSecret } from "../../src/lib/crypto";
import { deletePlatformBillingForTest } from "../helpers/force-delete";

/**
 * Platform subscription billing M1a (docs/PLATFORM-SUBSCRIPTION-M1-PLAN.md rev 3) against the real local test database:
 * hooks, issuance, immutability, eligibility overlap, payments and reversals, concurrency, authorization and tenant
 * isolation. Synthetic data only; email is mocked and never sent.
 */
vi.mock("@/lib/email/send-transactional-email", () => ({ sendTransactionalEmail: vi.fn(async () => ({ success: true, outcome: "accepted" as const })) }));
let currentSession: { user: { id: string } } | null = null;
vi.mock("@/auth", () => ({ auth: () => Promise.resolve(currentSession) }));
vi.mock("next-intl/server", () => ({ getLocale: () => Promise.resolve("en") }));

const svc = await import("../../src/lib/billing/subscription-service");
const { approveOrganization } = await import("../../src/lib/organizations/approve-organization");
const { createLocationForOwner } = await import("../../src/lib/locations/location-service");
const actions = await import("../../src/app/[locale]/platform/organizations/subscription-actions");
const legacy = await import("../../src/app/[locale]/platform/organizations/billing-actions");

const prisma = getTestPrismaClient();
const TZ = "America/Costa_Rica";
/** Audit rows reference real users: actors are created in beforeAll. */
let ACTOR = "";
let REVERSER = "";
const at = (iso: string) => DateTime.fromISO(`${iso}T12:00`, { zone: TZ });
const orgIds: string[] = [];
const userIds: string[] = [];
let n = 0;
const uniq = () => `${Date.now()}-${++n}-${Math.floor(Math.random() * 1e6)}`;

beforeAll(async () => {
  ACTOR = (await user(true)).id;
  REVERSER = (await user(true)).id;
});

afterEach(() => {
  currentSession = null;
});

afterAll(async () => {
  await deletePlatformBillingForTest(prisma, orgIds);
  await prisma.auditLog.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.organizationInvoice.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.invitation.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.paymentPlan.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.staffAssignment.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.organizationMembership.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.academy.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.promotionConfig.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.beltRank.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.organizationBranding.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});

async function makeOrg(locations: string[], status: "ACTIVE" | "PENDING" = "ACTIVE", timezone = TZ) {
  const s = uniq();
  const org = await prisma.organization.create({
    data: { slug: `m1a-${s}`, name: `M1a ${s}`, status, timezone, city: "Test City", country: "Costa Rica", contactEmail: `m1a-owner-${s}@example.test` },
  });
  orgIds.push(org.id);
  const academies = [];
  for (const [i, name] of locations.entries()) {
    academies.push(await prisma.academy.create({ data: { organizationId: org.id, name, slug: `m1a-${s}-${i}`, kioskTokenHash: `m1a-hash-${s}-${i}` } }));
  }
  return { org, academies };
}

/** Explicit D-M9 choices: every current location of the organization billable from `from`. */
async function everyLocation(organizationId: string, from: string) {
  return (await prisma.academy.findMany({ where: { organizationId }, select: { id: true } })).map((a) => ({ academyId: a.id, eligibleFrom: from }));
}

/** An organization billing from `startsOn` (no trial), so its first period starts on `startsOn`. */
async function billingOrg(locations: string[], startsOn = "2027-01-31") {
  const fx = await makeOrg(locations);
  expect(await svc.startSubscription(fx.org.id, ACTOR, { mode: "NO_TRIAL", startsOn, locations: await everyLocation(fx.org.id, startsOn) }, at(startsOn))).toEqual({ ok: true });
  return fx;
}

async function issue(orgId: string, periodStart: string, now = at(periodStart)) {
  const preview = await svc.previewInvoice(orgId, periodStart);
  if (!preview.ok) return preview;
  return svc.issueInvoice(orgId, ACTOR, { periodStart, fingerprint: preview.preview.draft.fingerprint }, now);
}

async function issued(orgId: string, periodStart: string) {
  const result = await issue(orgId, periodStart);
  if (!result.ok) throw new Error(`issue failed: ${result.error}`);
  return result;
}

async function user(superAdmin: boolean) {
  const u = await prisma.user.create({
    data: { email: `m1a-user-${uniq()}@example.test`, passwordHash: await hashSecret("irrelevant-password-123"), role: superAdmin ? "ADMIN" : "DIRECTOR", isSuperAdmin: superAdmin },
  });
  userIds.push(u.id);
  return u;
}

const pay = (invoiceId: string, amount: string, reference: string, receivedOn = "2027-02-01") =>
  svc.recordSubscriptionPayment(ACTOR, { invoiceId, amount, method: "BANK_TRANSFER", reference, receivedOn }, at(receivedOn));

describe("migration is additive", () => {
  it("writes no rows and adds no data backfill", () => {
    const sql = readFileSync("prisma/migrations/20261215120000_platform_subscription_m1a/migration.sql", "utf8");
    expect(sql).not.toMatch(/^\s*INSERT\s/im);
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    expect(sql).not.toMatch(/^\s*DELETE\s/im);
  });

  it("a legacy (dates-only) invoice keeps working and can never be given a number", async () => {
    const { org } = await makeOrg(["Legacy"]);
    const inv = await prisma.organizationInvoice.create({
      data: { organizationId: org.id, periodStart: new Date("2027-01-01T06:00:00Z"), periodEnd: new Date("2027-01-31T06:00:00Z"), dueOn: new Date("2027-01-01T06:00:00Z"), graceDaysApplied: 5 },
    });
    expect(inv.number).toBeNull();
    expect(inv.totalAmount).toBeNull();
    await expect(prisma.organizationInvoice.update({ where: { id: inv.id }, data: { number: "MTR-2027-999999" } })).rejects.toThrow();
    expect(await svc.loadSubscriptionAdminView(org.id)).toBeNull();
  });
});

describe("hooks in existing flows", () => {
  it("approval starts one 30-day trial in the approval transaction; a re-approval never starts another", async () => {
    const { org } = await makeOrg([], "PENDING");
    const approver = await user(true);
    await approveOrganization(org.slug, approver.id);
    const today = svc.todayIn(TZ);
    const sub = await prisma.organizationSubscription.findUniqueOrThrow({ where: { organizationId: org.id } });
    expect(sub.status).toBe("TRIAL");
    expect(svc.isoOf(sub.trialStartsOn!)).toBe(today);
    expect(svc.isoOf(sub.trialEndsOn!)).toBe(DateTime.fromISO(today).plus({ days: 29 }).toISODate());
    expect(svc.isoOf(sub.billingAnchorOn!)).toBe(DateTime.fromISO(today).plus({ days: 30 }).toISODate());
    const prices = await prisma.organizationSubscriptionPrice.findMany({ where: { organizationId: org.id } });
    expect(prices.map((p) => [svc.isoOf(p.effectiveFrom), p.firstLocationPrice.toString(), p.additionalLocationPrice.toString()])).toEqual([
      [svc.isoOf(sub.billingAnchorOn!), "35", "25"],
    ]);
    const rows = await prisma.academyBillingEligibility.findMany({ where: { organizationId: org.id } });
    expect(rows).toHaveLength(1);
    expect(svc.isoOf(rows[0].eligibleFrom)).toBe(today);

    await approveOrganization(org.slug, approver.id);
    expect(await prisma.organizationSubscription.count({ where: { organizationId: org.id } })).toBe(1);
    expect(await prisma.academyBillingEligibility.count({ where: { organizationId: org.id } })).toBe(1);
  });

  it("adding a location adds its eligibility row and never touches Academy.active", async () => {
    const { org } = await makeOrg([], "PENDING");
    const approver = await user(true);
    await approveOrganization(org.slug, approver.id);
    const context = { kind: "tenant", organizationId: org.id, actorUserId: approver.id, organizationRole: "ADMIN", academyIds: "ALL", selfStudentId: null, linkedStudentId: null } as never;
    await createLocationForOwner(context, { name: "Second", address: null });
    expect(await prisma.academyBillingEligibility.count({ where: { organizationId: org.id } })).toBe(2);
    expect(await prisma.academy.count({ where: { organizationId: org.id, active: false } })).toBe(0);
  });

  it("an organization approved before M1a (no subscription) gets none from adding a location", async () => {
    const { org } = await makeOrg(["Old"]);
    const context = { kind: "tenant", organizationId: org.id, actorUserId: ACTOR, organizationRole: "ADMIN", academyIds: "ALL", selfStudentId: null, linkedStudentId: null } as never;
    await createLocationForOwner(context, { name: "Old 2", address: null });
    expect(await prisma.organizationSubscription.count({ where: { organizationId: org.id } })).toBe(0);
    expect(await prisma.academyBillingEligibility.count({ where: { organizationId: org.id } })).toBe(0);
  });
});

describe("issuing invoices", () => {
  it("issues a numbered invoice with immutable line snapshots: 2 locations = $60, total stored", async () => {
    const { org, academies } = await billingOrg(["Main", "North"]);
    const result = await issued(org.id, "2027-01-31");
    expect(result.number).toMatch(/^MTR-2027-\d{6}$/);
    const inv = await prisma.organizationInvoice.findUniqueOrThrow({ where: { id: result.invoiceId }, include: { lines: { orderBy: { position: "asc" } } } });
    expect(inv.totalAmount!.toString()).toBe("60");
    expect(inv.billableLocationCount).toBe(2);
    expect(inv.currency).toBe("USD");
    expect(inv.lines.map((l) => [l.position, l.rateKind, l.academyId, l.unitPrice.toString(), l.locationName])).toEqual([
      [1, "FIRST_LOCATION", academies[0].id, "35", "Main"],
      [2, "ADDITIONAL_LOCATION", academies[1].id, "25", "North"],
    ]);
  });

  it("refuses final issuance before the period begins", async () => {
    const { org } = await billingOrg(["A"]);
    expect(await issue(org.id, "2027-02-28", at("2027-02-27"))).toEqual({ ok: false, error: "periodNotStarted" });
    expect(await prisma.organizationInvoice.count({ where: { organizationId: org.id } })).toBe(0);
  });

  it("rejects a stale preview and issues nothing", async () => {
    const { org, academies } = await billingOrg(["A"]);
    const preview = await svc.previewInvoice(org.id, "2027-01-31");
    if (!preview.ok) throw new Error(preview.error);
    await prisma.academy.update({ where: { id: academies[0].id }, data: { name: "A renamed" } });
    expect(await svc.issueInvoice(org.id, ACTOR, { periodStart: "2027-01-31", fingerprint: preview.preview.draft.fingerprint }, at("2027-01-31"))).toEqual({
      ok: false,
      error: "previewStale",
    });
    expect(await prisma.organizationInvoice.count({ where: { organizationId: org.id } })).toBe(0);
  });

  it("one invoice per period, also under concurrent issuance", async () => {
    const { org } = await billingOrg(["A", "B"]);
    const preview = await svc.previewInvoice(org.id, "2027-01-31");
    if (!preview.ok) throw new Error(preview.error);
    const input = { periodStart: "2027-01-31", fingerprint: preview.preview.draft.fingerprint };
    const results = await Promise.all([1, 2, 3].map(() => svc.issueInvoice(org.id, ACTOR, input, at("2027-01-31"))));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).map((r) => !r.ok && r.error)).toEqual(["periodAlreadyInvoiced", "periodAlreadyInvoiced"]);
    expect(await prisma.organizationInvoice.count({ where: { organizationId: org.id } })).toBe(1);
  });

  it("month-end anchor: Jan 31 → Feb 28 → Mar 31, no drift; non-period dates refused", async () => {
    const { org } = await billingOrg(["A"]);
    await issued(org.id, "2027-01-31");
    await issued(org.id, "2027-02-28");
    await issued(org.id, "2027-03-31");
    const starts = (await prisma.organizationInvoice.findMany({ where: { organizationId: org.id }, orderBy: { periodStart: "asc" } })).map((i) =>
      DateTime.fromJSDate(i.periodStart, { zone: TZ }).toISODate(),
    );
    expect(starts).toEqual(["2027-01-31", "2027-02-28", "2027-03-31"]);
    expect(await issue(org.id, "2027-03-28")).toEqual({ ok: false, error: "invalidPeriod" });
  });

  it("zero billable locations is no invoice", async () => {
    const { org, academies } = await billingOrg(["Only"]);
    expect(await svc.stopLocationBilling(org.id, ACTOR, { academyId: academies[0].id, until: "2027-02-01", note: "closing" })).toEqual({ ok: true });
    expect(await issue(org.id, "2027-02-28")).toEqual({ ok: false, error: "noBillableLocations" });
  });

  it("the original location closes: the next one becomes $35; earlier invoices keep their snapshot", async () => {
    const { org, academies } = await billingOrg(["Original", "Second", "Third"]);
    const jan = await issued(org.id, "2027-01-31");
    expect(await svc.stopLocationBilling(org.id, ACTOR, { academyId: academies[0].id, until: "2027-02-28", note: "closed" })).toEqual({ ok: true });
    const feb = await issued(org.id, "2027-02-28");
    const lines = await prisma.organizationInvoiceLine.findMany({ where: { invoiceId: feb.invoiceId }, orderBy: { position: "asc" } });
    expect(lines.map((l) => [l.academyId, l.unitPrice.toString()])).toEqual([
      [academies[1].id, "35"],
      [academies[2].id, "25"],
    ]);
    expect((await prisma.organizationInvoice.findUniqueOrThrow({ where: { id: jan.invoiceId } })).totalAmount!.toString()).toBe("85");
    expect((await prisma.academy.findUniqueOrThrow({ where: { id: academies[0].id } })).active).toBe(true);
  });

  it("an eligibility change that would contradict an issued invoice is refused", async () => {
    const { org, academies } = await billingOrg(["A", "B"]);
    await issued(org.id, "2027-01-31");
    await issued(org.id, "2027-02-28");
    // Stopping from Feb 15 would drop B from the already-issued Feb 28 invoice.
    expect(await svc.stopLocationBilling(org.id, ACTOR, { academyId: academies[1].id, until: "2027-02-15", note: "x" })).toEqual({
      ok: false,
      error: "conflictsWithIssuedInvoice",
    });
  });

  it("price changes apply from their date only, need 30 days' notice, and a used price can't be cancelled", async () => {
    const { org } = await billingOrg(["A", "B"]);
    const now = at("2027-01-31");
    expect(await svc.schedulePriceChange(org.id, ACTOR, { effectiveFrom: "2027-02-15", firstLocationPrice: "40", additionalLocationPrice: "30" }, now)).toEqual({
      ok: false,
      error: "noticeTooShort",
    });
    expect(await svc.schedulePriceChange(org.id, ACTOR, { effectiveFrom: "2027-03-31", firstLocationPrice: "40", additionalLocationPrice: "30" }, now)).toEqual({ ok: true });
    const jan = await issued(org.id, "2027-01-31");
    await issued(org.id, "2027-02-28");
    const mar = await issued(org.id, "2027-03-31");
    expect((await prisma.organizationInvoice.findUniqueOrThrow({ where: { id: jan.invoiceId } })).totalAmount!.toString()).toBe("60");
    expect((await prisma.organizationInvoice.findUniqueOrThrow({ where: { id: mar.invoiceId } })).totalAmount!.toString()).toBe("70");
    expect(await svc.cancelScheduledPrice(org.id, ACTOR, "2027-03-31", now)).toEqual({ ok: false, error: "priceNotCancellable" });
  });
});

describe("immutability (database-enforced)", () => {
  it("issued numbers, totals, lines and snapshots never change; numbered invoices are never deleted", async () => {
    const { org } = await billingOrg(["A"]);
    const { invoiceId } = await issued(org.id, "2027-01-31");
    const line = await prisma.organizationInvoiceLine.findFirstOrThrow({ where: { invoiceId } });
    await expect(prisma.organizationInvoiceLine.update({ where: { id: line.id }, data: { unitPrice: "1.00", amount: "1.00" } })).rejects.toThrow();
    await expect(prisma.organizationInvoiceLine.delete({ where: { id: line.id } })).rejects.toThrow();
    await expect(prisma.organizationInvoice.update({ where: { id: invoiceId }, data: { totalAmount: "1.00" } })).rejects.toThrow();
    await expect(prisma.organizationInvoice.update({ where: { id: invoiceId }, data: { number: "MTR-2027-000000" } })).rejects.toThrow();
    await expect(prisma.organizationInvoice.update({ where: { id: invoiceId }, data: { periodStart: new Date("2027-02-01T06:00:00Z") } })).rejects.toThrow();
    await expect(prisma.organizationInvoice.delete({ where: { id: invoiceId } })).rejects.toThrow();
    const after = await prisma.organizationInvoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { lines: true } });
    expect(after.totalAmount!.toString()).toBe("35");
    expect(after.lines[0].unitPrice.toString()).toBe("35");
  });

  it("price rows are never updated", async () => {
    const { org } = await billingOrg(["A"]);
    const price = await prisma.organizationSubscriptionPrice.findFirstOrThrow({ where: { organizationId: org.id } });
    await expect(prisma.organizationSubscriptionPrice.update({ where: { id: price.id }, data: { firstLocationPrice: "1.00" } })).rejects.toThrow();
  });
});

describe("eligibility intervals never overlap", () => {
  it("database refuses an overlapping row, including a second open row", async () => {
    const { org, academies } = await billingOrg(["A"]);
    await expect(
      prisma.academyBillingEligibility.create({ data: { organizationId: org.id, academyId: academies[0].id, eligibleFrom: svc.dbDate("2027-03-01"), startedById: ACTOR } }),
    ).rejects.toThrow();
    await expect(
      prisma.academyBillingEligibility.create({
        data: { organizationId: org.id, academyId: academies[0].id, eligibleFrom: svc.dbDate("2026-12-01"), eligibleUntil: svc.dbDate("2027-02-15"), startedById: ACTOR },
      }),
    ).rejects.toThrow();
  });

  it("reopening: resume after a stop; an overlapping resume is refused; concurrent resumes yield one row; history is preserved", async () => {
    const { org, academies } = await billingOrg(["A", "B"]);
    const id = academies[1].id;
    expect(await svc.stopLocationBilling(org.id, ACTOR, { academyId: id, until: "2027-03-01", note: "seasonal" })).toEqual({ ok: true });
    expect(await svc.resumeLocationBilling(org.id, ACTOR, { academyId: id, from: "2027-02-15" })).toEqual({ ok: false, error: "overlapsEligibility" });
    const results = await Promise.all([1, 2, 3].map(() => svc.resumeLocationBilling(org.id, ACTOR, { academyId: id, from: "2027-04-01" })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const rows = await prisma.academyBillingEligibility.findMany({ where: { academyId: id }, orderBy: { eligibleFrom: "asc" } });
    expect(rows.map((r) => [svc.isoOf(r.eligibleFrom), r.eligibleUntil && svc.isoOf(r.eligibleUntil)])).toEqual([
      ["2027-01-31", "2027-03-01"],
      ["2027-04-01", null],
    ]);
    await expect(prisma.academyBillingEligibility.update({ where: { id: rows[0].id }, data: { eligibleUntil: svc.dbDate("2027-05-01") } })).rejects.toThrow();
    await expect(prisma.academyBillingEligibility.delete({ where: { id: rows[0].id } })).rejects.toThrow();
  });
});

describe("payments, reversals and voids", () => {
  it("exact amount; bank transfer needs a reference; duplicate references refused across invoices", async () => {
    const { org } = await billingOrg(["A"]);
    const jan = await issued(org.id, "2027-01-31");
    const feb = await issued(org.id, "2027-02-28");
    expect(await pay(jan.invoiceId, "30.00", "REF-1")).toEqual({ ok: false, error: "amountMismatch" });
    expect(await pay(jan.invoiceId, "35.00", "  ")).toEqual({ ok: false, error: "referenceRequired" });
    expect((await pay(jan.invoiceId, "35.00", "ref 1")).ok).toBe(true);
    expect(await pay(feb.invoiceId, "35.00", "REF-1", "2027-03-01")).toEqual({ ok: false, error: "duplicateReference" });
  });

  it("concurrent payments on one invoice: exactly one is recorded", async () => {
    const { org } = await billingOrg(["A"]);
    const { invoiceId } = await issued(org.id, "2027-01-31");
    const results = await Promise.all(["C-1", "C-2", "C-3"].map((ref) => pay(invoiceId, "35.00", ref)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await prisma.organizationInvoicePayment.count({ where: { invoiceId } })).toBe(1);
  });

  it("reversal keeps the full history: original amount, reference, dates, actors and reason survive a later payment", async () => {
    const { org } = await billingOrg(["A"]);
    const { invoiceId } = await issued(org.id, "2027-01-31");
    const first = await pay(invoiceId, "35.00", "WRONG-REF");
    if (!first.ok) throw new Error(first.error);
    expect(await svc.reverseSubscriptionPayment(REVERSER, { paymentId: first.paymentId, reason: "  " })).toEqual({ ok: false, error: "reasonRequired" });
    expect(await svc.reverseSubscriptionPayment(REVERSER, { paymentId: first.paymentId, reason: "wrong account" })).toEqual({ ok: true });
    expect((await prisma.organizationInvoice.findUniqueOrThrow({ where: { id: invoiceId } })).paidAt).toBeNull();
    expect(await svc.reverseSubscriptionPayment(REVERSER, { paymentId: first.paymentId, reason: "again" })).toEqual({ ok: false, error: "paymentNotFound" });
    expect((await pay(invoiceId, "35.00", "WRONG-REF", "2027-02-02")).ok).toBe(true);
    const history = await prisma.organizationInvoicePayment.findMany({ where: { invoiceId }, orderBy: { recordedAt: "asc" } });
    expect(history).toHaveLength(2);
    expect([history[0].amount.toString(), history[0].reference, svc.isoOf(history[0].receivedOn), history[0].recordedById, history[0].reversedById, history[0].reversalReason]).toEqual([
      "35",
      "WRONG-REF",
      "2027-02-01",
      ACTOR,
      REVERSER,
      "wrong account",
    ]);
    expect(history[0].reversedAt).not.toBeNull();
    expect(history[1].reversedAt).toBeNull();
    await expect(prisma.organizationInvoicePayment.update({ where: { id: history[0].id }, data: { amount: "1.00" } })).rejects.toThrow();
    await expect(prisma.organizationInvoicePayment.update({ where: { id: history[0].id }, data: { reversalReason: "rewritten" } })).rejects.toThrow();
    await expect(prisma.organizationInvoicePayment.delete({ where: { id: history[0].id } })).rejects.toThrow();
  });

  it("void is refused while a payment is active; concurrent void and payment leave one consistent outcome", async () => {
    const { org } = await billingOrg(["A"]);
    const jan = await issued(org.id, "2027-01-31");
    await pay(jan.invoiceId, "35.00", "PAID-1");
    expect(await svc.voidNumberedInvoice(ACTOR, jan.invoiceId, org.id, "mistake")).toEqual({ ok: false, error: "alreadyResolved" });

    const feb = await issued(org.id, "2027-02-28");
    const [voided, paid] = await Promise.all([svc.voidNumberedInvoice(ACTOR, feb.invoiceId, org.id, "race"), pay(feb.invoiceId, "35.00", "RACE-1", "2027-03-01")]);
    expect([voided.ok, paid.ok].filter(Boolean)).toHaveLength(1);
    const inv = await prisma.organizationInvoice.findUniqueOrThrow({ where: { id: feb.invoiceId } });
    expect(inv.voidedAt !== null).toBe(voided.ok);
    expect(inv.paidAt !== null).toBe(paid.ok);
  });

  it("a voided period can be issued again with a new number", async () => {
    const { org } = await billingOrg(["A"]);
    const first = await issued(org.id, "2027-01-31");
    expect(await svc.voidNumberedInvoice(ACTOR, first.invoiceId, org.id, "wrong locations")).toEqual({ ok: true });
    const second = await issued(org.id, "2027-01-31");
    expect(second.number).not.toBe(first.number);
  });
});

describe("tenant isolation", () => {
  it("one organization's id never reaches another's invoices, and rows can't reference another organization's academy", async () => {
    const a = await billingOrg(["A"]);
    const b = await billingOrg(["B"]);
    const invB = await issued(b.org.id, "2027-01-31");
    expect(await svc.voidNumberedInvoice(ACTOR, invB.invoiceId, a.org.id, "cross-tenant")).toEqual({ ok: false, error: "alreadyResolved" });
    expect((await prisma.organizationInvoice.findUniqueOrThrow({ where: { id: invB.invoiceId } })).voidedAt).toBeNull();
    expect((await svc.loadOwnerInvoices(a.org.id)).map((i) => i.id)).not.toContain(invB.invoiceId);
    expect((await svc.loadNumberedInvoiceDetails(a.org.id)).has(invB.invoiceId)).toBe(false);
    await expect(
      prisma.academyBillingEligibility.create({ data: { organizationId: a.org.id, academyId: b.academies[0].id, eligibleFrom: svc.dbDate("2027-06-01"), startedById: ACTOR } }),
    ).rejects.toThrow();
  });

  it("the Owner's read models carry no internal fields", async () => {
    const { org } = await billingOrg(["A"]);
    const { invoiceId } = await issued(org.id, "2027-01-31");
    await pay(invoiceId, "35.00", "OWNER-VIEW-1");
    const serialized = JSON.stringify([await svc.loadOwnerBillingView(org.id, at("2027-02-01")), await svc.loadOwnerInvoices(org.id, at("2027-02-01"))]);
    for (const field of ["graceDays", "graceExtension", "voidReason", "recordedById", "paidNote", "internalNotes", "reviewAcknowledged", "startedById", "method"]) {
      expect(serialized).not.toContain(field);
    }
    expect(serialized).toContain("OWNER-VIEW-1");
  });
});

describe("authorization (server actions)", () => {
  it("non-super-admins (and no session) are refused before anything is written", async () => {
    const { org } = await makeOrg(["A"]);
    const director = await user(false);
    for (const session of [null, { user: { id: director.id } }]) {
      currentSession = session;
      expect(await actions.startSubscriptionAction(org.id, "NO_TRIAL", svc.todayIn(TZ), await everyLocation(org.id, svc.todayIn(TZ)))).toEqual({ ok: false, error: "notFound" });
      expect(await actions.previewInvoiceAction(org.id, svc.todayIn(TZ))).toEqual({ ok: false, error: "notFound" });
      expect(await actions.recordSubscriptionPaymentAction("any", "35.00", "CASH", "", svc.todayIn(TZ))).toEqual({ ok: false, error: "notFound" });
    }
    expect(await prisma.organizationSubscription.count({ where: { organizationId: org.id } })).toBe(0);
  });

  it("a super-admin can start, preview and issue; untrusted values are refused", async () => {
    const { org } = await makeOrg(["A", "B"]);
    currentSession = { user: { id: (await user(true)).id } };
    const today = svc.todayIn(TZ);
    expect(await actions.startSubscriptionAction(org.id, "BOGUS", today, await everyLocation(org.id, today))).toEqual({ ok: false, error: "invalid" });
    expect(await actions.startSubscriptionAction(org.id, "NO_TRIAL", today, await everyLocation(org.id, today))).toEqual({ ok: true });
    const preview = await actions.previewInvoiceAction(org.id, today);
    expect(preview.preview?.total).toBe("60.00");
    expect(await actions.issueInvoiceAction(org.id, today, preview.preview!.fingerprint)).toEqual({ ok: true });
  });

  it("legacy actions: no dates-only invoice once subscribed; numbered invoices are paid only with amount and reference", async () => {
    const { org } = await billingOrg(["A"]);
    const { invoiceId } = await issued(org.id, "2027-01-31");
    currentSession = { user: { id: (await user(true)).id } };
    const form = new FormData();
    form.set("periodStart", "2027-05-01");
    form.set("periodEnd", "2027-05-31");
    form.set("dueOn", "2027-05-01");
    expect((await legacy.createInvoiceAction(org.id, {}, form)).error).toBe("useSubscriptionInvoice");
    expect((await legacy.recordInvoicePaymentAction(invoiceId, undefined)).error).toBe("useSubscriptionPayment");
    expect((await prisma.organizationInvoice.findUniqueOrThrow({ where: { id: invoiceId } })).paidAt).toBeNull();
  });

  it("legacy payment recording is race-free: concurrent calls record once", async () => {
    const { org } = await makeOrg(["A"]);
    const inv = await prisma.organizationInvoice.create({
      data: { organizationId: org.id, periodStart: new Date("2027-01-01T06:00:00Z"), periodEnd: new Date("2027-01-31T06:00:00Z"), dueOn: new Date("2027-01-01T06:00:00Z"), graceDaysApplied: 5 },
    });
    currentSession = { user: { id: (await user(true)).id } };
    const results = await Promise.all([1, 2, 3].map(() => legacy.recordInvoicePaymentAction(inv.id, undefined)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await prisma.auditLog.count({ where: { organizationId: org.id, entityId: inv.id } })).toBe(1);
  });
});

// ── Corrective round (owner review of ebd8722) ──────────────────────────────────────────────────────────────────────
const bannerModule = await import("../../src/lib/billing/banner");
const ownerContext = (organizationId: string, organizationRole: "ADMIN" | "DIRECTOR" = "ADMIN") => ({
  kind: "tenant" as const,
  organizationId,
  actorUserId: "irrelevant",
  organizationRole,
  academyIds: "ALL" as const,
  selfStudentId: null,
  linkedStudentId: null,
});

/** A numbered invoice written straight to the database, bypassing the service (direct-write integrity checks). */
const numberedRow = (organizationId: string, extra: Record<string, unknown> = {}) => ({
  organizationId,
  periodStart: new Date("2027-01-31T06:00:00Z"),
  periodEnd: new Date("2027-02-27T06:00:00Z"),
  dueOn: new Date("2027-01-31T06:00:00Z"),
  graceDaysApplied: 5,
  number: `MTR-T-${uniq()}`,
  currency: "USD" as const,
  billableLocationCount: 1,
  totalAmount: "35.00",
  priceEffectiveFrom: svc.dbDate("2027-01-31"),
  ...extra,
});

/** A numbered invoice plus one first-location line, in one transaction, written directly. */
const withLine = (organizationId: string, academyId: string, extra: Record<string, unknown>, unitPrice = "35.00") =>
  prisma.$transaction(async (tx) => {
    const inv = await tx.organizationInvoice.create({ data: numberedRow(organizationId, extra) });
    await tx.organizationInvoiceLine.create({
      data: { organizationId, invoiceId: inv.id, academyId, position: 1, rateKind: "FIRST_LOCATION", locationName: "A", unitPrice, amount: unitPrice },
    });
  });

describe("corrections: no zero-dollar invoice", () => {
  it("a zero first-location price is refused by the service and by the database; EXEMPT still works", async () => {
    const { org } = await billingOrg(["A"]);
    const now = at("2027-01-31");
    for (const first of ["0", "0.00"]) {
      expect(await svc.schedulePriceChange(org.id, ACTOR, { effectiveFrom: "2027-04-30", firstLocationPrice: first, additionalLocationPrice: "25" }, now)).toEqual({
        ok: false,
        error: "invalidPrice",
      });
    }
    await expect(
      prisma.organizationSubscriptionPrice.create({
        data: { organizationId: org.id, effectiveFrom: svc.dbDate("2027-05-31"), firstLocationPrice: "0.00", additionalLocationPrice: "25.00", currency: "USD" },
      }),
    ).rejects.toThrow();
    const exempt = await makeOrg(["E"]);
    expect(await svc.startSubscription(exempt.org.id, ACTOR, { mode: "EXEMPT", startsOn: "2027-01-31", locations: await everyLocation(exempt.org.id, "2027-01-31") }, now)).toEqual({ ok: true });
    expect(await svc.previewInvoice(exempt.org.id, "2027-01-31")).toEqual({ ok: false, error: "notBillable" });
  });

  it("the database refuses a numbered invoice with a zero total, even with a matching zero line", async () => {
    const { org, academies } = await makeOrg(["A"]);
    await expect(withLine(org.id, academies[0].id, { totalAmount: "0.00" }, "0.00")).rejects.toThrow();
    expect(await prisma.organizationInvoice.count({ where: { organizationId: org.id } })).toBe(0);
  });
});

describe("corrections: database integrity against direct writes", () => {
  it("a numbered invoice missing its location count or total is refused (NULL never passes a CHECK silently)", async () => {
    const { org, academies } = await makeOrg(["A"]);
    // Each with a line that would otherwise satisfy the commit-time line check, so only the CHECK can refuse it.
    await expect(withLine(org.id, academies[0].id, { billableLocationCount: null })).rejects.toThrow();
    await expect(withLine(org.id, academies[0].id, { totalAmount: null })).rejects.toThrow();
    await expect(prisma.organizationInvoice.create({ data: numberedRow(org.id, { currency: null }) })).rejects.toThrow();
    await expect(prisma.organizationInvoice.create({ data: numberedRow(org.id, { priceEffectiveFrom: null }) })).rejects.toThrow();
    expect(await prisma.organizationInvoice.count({ where: { organizationId: org.id } })).toBe(0);
  });

  it("a trial needs both dates and the anchor: a NULL trial end is refused", async () => {
    const { org } = await makeOrg(["A"]);
    await expect(
      prisma.organizationSubscription.create({
        data: { organizationId: org.id, status: "TRIAL", trialStartsOn: svc.dbDate("2027-01-01"), trialEndsOn: null, billingAnchorOn: svc.dbDate("2027-01-31") },
      }),
    ).rejects.toThrow();
    await expect(
      prisma.organizationSubscription.create({
        data: { organizationId: org.id, status: "EXEMPT", trialStartsOn: svc.dbDate("2027-01-01"), trialEndsOn: svc.dbDate("2027-01-30"), billingAnchorOn: null },
      }),
    ).rejects.toThrow();
  });

  it("a reversal without a reason is refused even when written directly", async () => {
    const { org } = await billingOrg(["A"]);
    const { invoiceId } = await issued(org.id, "2027-01-31");
    const paid = await pay(invoiceId, "35.00", `NULL-REASON-${uniq()}`);
    if (!paid.ok) throw new Error(paid.error);
    await expect(
      prisma.$transaction([
        prisma.organizationInvoicePayment.update({ where: { id: paid.paymentId }, data: { reversedAt: new Date(), reversedById: REVERSER } }),
        prisma.organizationInvoice.update({ where: { id: invoiceId }, data: { paidAt: null } }),
      ]),
    ).rejects.toThrow();
    const payment = await prisma.organizationInvoicePayment.findUniqueOrThrow({ where: { id: paid.paymentId } });
    expect(payment.reversedAt).toBeNull();
  });

  it("a numbered invoice inserted already paid, with no payment, is refused at commit", async () => {
    const { org, academies } = await makeOrg(["A"]);
    await expect(withLine(org.id, academies[0].id, { paidAt: new Date() })).rejects.toThrow();
    expect(await prisma.organizationInvoice.count({ where: { organizationId: org.id } })).toBe(0);
  });

  it("a payment can't be inserted already reversed, nor for a paid or voided invoice", async () => {
    const { org } = await billingOrg(["A"]);
    const { invoiceId } = await issued(org.id, "2027-01-31");
    const base = { organizationId: org.id, invoiceId, amount: "35.00", currency: "USD" as const, method: "CASH" as const, receivedOn: svc.dbDate("2027-02-01"), recordedById: ACTOR };
    await expect(
      prisma.organizationInvoicePayment.create({ data: { ...base, reversedAt: new Date(), reversedById: REVERSER, reversalReason: "backdated history" } }),
    ).rejects.toThrow();
    expect(await prisma.organizationInvoicePayment.count({ where: { invoiceId } })).toBe(0);
  });
});

describe("corrections: legacy invoice versus subscription start", () => {
  it("a dates-only invoice can't slip in while a subscription is being started (same billing lock)", async () => {
    const { org } = await makeOrg(["A"]);
    currentSession = { user: { id: (await user(true)).id } };
    const form = new FormData();
    form.set("periodStart", "2027-01-01");
    form.set("periodEnd", "2027-01-31");
    form.set("dueOn", "2027-01-01");
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    // A subscription start that holds the organization's billing lock, uncommitted, while the legacy action runs.
    const starting = prisma.$transaction(
      async (tx) => {
        // The test client and the app client type their transactions differently; at runtime both are a Prisma tx.
        await svc.lockOrganizationBilling(tx as never, org.id);
        await tx.organizationSubscription.create({ data: { organizationId: org.id, status: "EXEMPT", startedById: ACTOR } });
        locked();
        await held;
      },
      { timeout: 20_000 },
    );
    await lockTaken;
    const legacyCall = legacy.createInvoiceAction(org.id, {}, form);
    await new Promise((resolve) => setTimeout(resolve, 500));
    release();
    await starting;
    expect((await legacyCall).error).toBe("useSubscriptionInvoice");
    expect(await prisma.organizationInvoice.count({ where: { organizationId: org.id } })).toBe(0);
  });
});

describe("corrections: the Owner's next-invoice estimate", () => {
  it("skips a past period with no billable locations and shows the reopened location's period", async () => {
    const { org, academies } = await billingOrg(["Only"]);
    await issued(org.id, "2027-01-31");
    expect(await svc.stopLocationBilling(org.id, ACTOR, { academyId: academies[0].id, until: "2027-02-28", note: "closed" })).toEqual({ ok: true });
    // February (Feb 28 – Mar 30) has nothing to bill; the location reopens from March 31.
    const closed = await svc.loadOwnerBillingView(org.id, at("2027-03-05"));
    expect(closed?.nextInvoice).toEqual({ periodStart: "2027-03-31", ok: false, reason: "noBillableLocations" });
    expect(await svc.resumeLocationBilling(org.id, ACTOR, { academyId: academies[0].id, from: "2027-03-31" })).toEqual({ ok: true });
    const view = await svc.loadOwnerBillingView(org.id, at("2027-03-05"));
    expect(view?.nextInvoice).toMatchObject({ periodStart: "2027-03-31", ok: true, total: "35.00" });
    expect((await svc.loadSubscriptionAdminView(org.id, at("2027-03-05")))?.nextPeriodStart).toBe("2027-03-31");
  });

  it("a period still to be invoiced late is the estimate, at its own historical locations", async () => {
    const { org, academies } = await billingOrg(["A", "B"]);
    await issued(org.id, "2027-01-31");
    expect(await svc.stopLocationBilling(org.id, ACTOR, { academyId: academies[1].id, until: "2027-03-31", note: "closing" })).toEqual({ ok: true });
    // Feb 28 is not invoiced yet on Apr 5: it is still the next invoice, at both locations ($60).
    expect((await svc.loadOwnerBillingView(org.id, at("2027-04-05")))?.nextInvoice).toMatchObject({ periodStart: "2027-02-28", ok: true, total: "60.00" });
  });

  it("voiding: the latest invoice voided is estimated again; an older voided one is not re-predicted", async () => {
    const { org } = await billingOrg(["A", "B"]);
    const jan = await issued(org.id, "2027-01-31");
    const feb = await issued(org.id, "2027-02-28");
    expect(await svc.voidNumberedInvoice(ACTOR, feb.invoiceId, org.id, "wrong")).toEqual({ ok: true });
    expect((await svc.loadOwnerBillingView(org.id, at("2027-03-05")))?.nextInvoice).toMatchObject({ periodStart: "2027-02-28", ok: true, total: "60.00" });
    await issued(org.id, "2027-02-28");
    expect(await svc.voidNumberedInvoice(ACTOR, jan.invoiceId, org.id, "waived")).toEqual({ ok: true });
    expect((await svc.loadOwnerBillingView(org.id, at("2027-03-05")))?.nextInvoice).toMatchObject({ periodStart: "2027-03-31", ok: true, total: "60.00" });
  });
});

describe("corrections: banners (plan §8)", () => {
  it("the trial-ending notice shows the Owner only, from day 23 of the trial to its last day", async () => {
    const { org } = await makeOrg(["A"]);
    expect(await svc.startSubscription(org.id, ACTOR, { mode: "TRIAL", startsOn: "2027-01-01", locations: await everyLocation(org.id, "2027-01-01") }, at("2027-01-01"))).toEqual({ ok: true });
    const trial = (iso: string, role: "ADMIN" | "DIRECTOR" = "ADMIN") => bannerModule.resolveOwnerTrialBanner(ownerContext(org.id, role), at(iso));
    expect(await trial("2027-01-22")).toBeNull();
    expect(await trial("2027-01-23")).toEqual({ trialEndsOn: "2027-01-30" });
    expect(await trial("2027-01-30")).toEqual({ trialEndsOn: "2027-01-30" });
    expect(await trial("2027-01-31")).toBeNull();
    expect(await trial("2027-01-25", "DIRECTOR")).toBeNull();
  });

  it("the overdue banner carries the overdue total as text, never a grace number", async () => {
    const { org } = await billingOrg(["A", "B"]);
    await issued(org.id, "2027-01-31");
    await issued(org.id, "2027-02-28");
    const banner = await bannerModule.resolveDirectorBillingBanner(ownerContext(org.id), at("2027-03-10"));
    expect(banner).toEqual({ state: "GRACE_EXPIRED", dueOn: "2027-01-31", deadline: "2027-02-05", multipleDeadlines: true, amountDue: "120.00", currency: "USD" });
    expect(Object.values(banner!).some((value) => typeof value === "number")).toBe(false);
  });
});

const lookups = await import("../../src/lib/tenant/platform-lookups");
const pricing = await import("../../src/lib/billing/subscription-pricing");

describe("final round: overdue banner deadlines and dates", () => {
  it("two DUE invoices: the earliest deadline is shown, never an older invoice's extended one", async () => {
    const { org } = await billingOrg(["A"]);
    const older = await issued(org.id, "2027-01-31");
    await issued(org.id, "2027-02-28");
    // The older invoice was given 30 more days: its deadline (03-07) is later than the newer one's (03-05).
    await prisma.organizationInvoice.update({ where: { id: older.invoiceId }, data: { graceExtensionDays: 30 } });
    const banner = await bannerModule.resolveDirectorBillingBanner(ownerContext(org.id), at("2027-03-04"));
    expect(banner).toMatchObject({ state: "DUE", dueOn: "2027-01-31", deadline: "2027-03-05", multipleDeadlines: true, amountDue: "70.00" });
  });

  it("two expired invoices: the earliest passed deadline is shown", async () => {
    const { org } = await billingOrg(["A"]);
    const older = await issued(org.id, "2027-01-31");
    await issued(org.id, "2027-02-28");
    await prisma.organizationInvoice.update({ where: { id: older.invoiceId }, data: { graceExtensionDays: 30 } });
    const banner = await bannerModule.resolveDirectorBillingBanner(ownerContext(org.id), at("2027-03-10"));
    expect(banner).toMatchObject({ state: "GRACE_EXPIRED", dueOn: "2027-01-31", deadline: "2027-03-05", multipleDeadlines: true });
  });

  it("one overdue invoice: a single deadline, not flagged as several", async () => {
    const { org } = await billingOrg(["A"]);
    await issued(org.id, "2027-01-31");
    const banner = await bannerModule.resolveDirectorBillingBanner(ownerContext(org.id), at("2027-02-03"));
    expect(banner).toMatchObject({ state: "DUE", dueOn: "2027-01-31", deadline: "2027-02-05", multipleDeadlines: false });
  });

  it("dates are the organization's calendar dates, also at a positive UTC offset", async () => {
    const tokyo = (iso: string) => DateTime.fromISO(`${iso}T12:00`, { zone: "Asia/Tokyo" });
    const { org } = await makeOrg(["A"], "ACTIVE", "Asia/Tokyo");
    expect(await svc.startSubscription(org.id, ACTOR, { mode: "NO_TRIAL", startsOn: "2027-01-31", locations: await everyLocation(org.id, "2027-01-31") }, tokyo("2027-01-31"))).toEqual({ ok: true });
    const preview = await svc.previewInvoice(org.id, "2027-01-31");
    if (!preview.ok) throw new Error(preview.error);
    const result = await svc.issueInvoice(org.id, ACTOR, { periodStart: "2027-01-31", fingerprint: preview.preview.draft.fingerprint }, tokyo("2027-01-31"));
    expect(result.ok).toBe(true);
    const banner = await bannerModule.resolveDirectorBillingBanner(ownerContext(org.id), tokyo("2027-02-03"));
    expect(banner).toMatchObject({ state: "DUE", dueOn: "2027-01-31", deadline: "2027-02-05" });
  });
});

describe("final round: payment instructions", () => {
  it("unset or blank gives null (the page shows the fallback); a literal \\n becomes a line break", () => {
    expect(pricing.paymentInstructions(undefined)).toBeNull();
    expect(pricing.paymentInstructions("   ")).toBeNull();
    expect(pricing.paymentInstructions("  Bank: EXAMPLE BANK\\nAccount: 000-PLACEHOLDER  ")).toBe("Bank: EXAMPLE BANK\nAccount: 000-PLACEHOLDER");
  });
});

describe("final round: platform organization list", () => {
  type Billing = NonNullable<Parameters<typeof lookups.listOrganizationsForPlatformAdmin>[0]>["billing"];
  const list = (billing: Billing, now: DateTime) => lookups.listOrganizationsForPlatformAdmin({ search: "m1a-", billing }, now);
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

  it("trial ending within 7 days, then trial ended without an invoice", async () => {
    const { org } = await makeOrg(["A"]);
    expect(await svc.startSubscription(org.id, ACTOR, { mode: "TRIAL", startsOn: "2027-01-01", locations: await everyLocation(org.id, "2027-01-01") }, at("2027-01-01"))).toEqual({ ok: true });
    expect(ids(await list("trialEnding", at("2027-01-22")))).not.toContain(org.id); // 8 days left
    expect(ids(await list("trialEnding", at("2027-01-23")))).toContain(org.id);
    expect(ids(await list("trialEnded", at("2027-01-30")))).not.toContain(org.id); // last trial day
    expect(ids(await list("trialEnded", at("2027-02-02")))).toContain(org.id);
    expect(ids(await list("trialEnding", at("2027-02-02")))).not.toContain(org.id);
    await issued(org.id, "2027-01-31");
    expect(ids(await list("trialEnded", at("2027-02-02")))).not.toContain(org.id);
  });

  it("EXEMPT and zero billable locations are their own filters", async () => {
    const exempt = (await makeOrg(["A"])).org;
    expect(await svc.startSubscription(exempt.id, ACTOR, { mode: "EXEMPT", startsOn: "2027-01-31", locations: await everyLocation(exempt.id, "2027-01-31") }, at("2027-01-31"))).toEqual({ ok: true });
    const empty = (await billingOrg([])).org;
    const billed = (await billingOrg(["A"])).org;
    const now = at("2027-02-01");
    expect(ids(await list("exempt", now))).toContain(exempt.id);
    expect(ids(await list("exempt", now))).not.toContain(billed.id);
    expect(ids(await list("zeroBillable", now))).toContain(empty.id);
    expect(ids(await list("zeroBillable", now))).not.toContain(billed.id);
    expect(ids(await list("zeroBillable", now))).not.toContain(exempt.id);
  });

  it("columns: billable locations, next invoice total and outstanding amount, as text", async () => {
    const { org } = await billingOrg(["A", "B"]);
    await issued(org.id, "2027-01-31");
    const row = (await list(undefined, at("2027-02-03"))).find((r) => r.id === org.id)!;
    expect(row.subscription).toMatchObject({ status: "ACTIVE", billableLocations: 2, nextInvoicePeriodStart: "2027-02-28", nextInvoiceTotal: "60.00" });
    expect(row.outstandingAmount).toBe("60.00");
    expect(row.outstandingIncludesUnrecorded).toBe(false);
  });

  it("existing filters still work alongside: status, search and the overdue filter", async () => {
    const { org } = await billingOrg(["A"]);
    await issued(org.id, "2027-01-31");
    expect(ids(await lookups.listOrganizationsForPlatformAdmin({ search: org.slug, billing: "DUE" }, at("2027-02-03")))).toEqual([org.id]);
    expect(ids(await lookups.listOrganizationsForPlatformAdmin({ search: org.slug, status: "PENDING" }, at("2027-02-03")))).toEqual([]);
  });
});

describe("D-M9: per-location billing start dates when starting a subscription", () => {
  const rowsOf = (organizationId: string) =>
    prisma.academyBillingEligibility.findMany({ where: { organizationId }, select: { academyId: true, eligibleFrom: true, eligibleUntil: true } });
  const total = async (orgId: string, periodStart: string) => {
    const p = await svc.previewInvoice(orgId, periodStart);
    return p.ok ? p.preview.draft.lines.map((l) => `${l.rateKind}:${l.locationName}:${l.unitPrice}`) : p.error;
  };

  it("billable from the start, delayed and excluded: rows, invoices and later enrollment", async () => {
    const { org, academies } = await makeOrg(["A", "B", "C"]);
    const [a, b, c] = academies;
    const result = await svc.startSubscription(
      org.id,
      ACTOR,
      { mode: "NO_TRIAL", startsOn: "2027-01-31", locations: [{ academyId: a.id, eligibleFrom: "2027-01-31" }, { academyId: b.id, eligibleFrom: "2027-02-10" }, { academyId: c.id, eligibleFrom: null }] },
      at("2027-01-31"),
    );
    expect(result).toEqual({ ok: true });
    const rows = await rowsOf(org.id);
    expect(rows.map((r) => [r.academyId, svc.isoOf(r.eligibleFrom)]).sort()).toEqual([[a.id, "2027-01-31"], [b.id, "2027-02-10"]].sort());
    // No proration: B, eligible mid-period, is billed from the next period. C is not billed.
    expect(await total(org.id, "2027-01-31")).toEqual(["FIRST_LOCATION:A:35.00"]);
    expect(await total(org.id, "2027-02-28")).toEqual(["FIRST_LOCATION:A:35.00", "ADDITIONAL_LOCATION:B:25.00"]);
    // The excluded location stays operational and can be enrolled later.
    expect((await prisma.academy.findUniqueOrThrow({ where: { id: c.id } })).active).toBe(true);
    expect(await svc.resumeLocationBilling(org.id, ACTOR, { academyId: c.id, from: "2027-03-01" }, at("2027-02-20"))).toEqual({ ok: true });
    expect(await total(org.id, "2027-03-31")).toEqual(["FIRST_LOCATION:A:35.00", "ADDITIONAL_LOCATION:B:25.00", "ADDITIONAL_LOCATION:C:25.00"]);
    expect((await prisma.academy.findMany({ where: { organizationId: org.id } })).every((x) => x.active)).toBe(true);
  });

  it("all locations excluded: the subscription starts and issuing is refused with no billable locations", async () => {
    const { org, academies } = await makeOrg(["A"]);
    expect(
      await svc.startSubscription(org.id, ACTOR, { mode: "NO_TRIAL", startsOn: "2027-01-31", locations: [{ academyId: academies[0].id, eligibleFrom: null }] }, at("2027-01-31")),
    ).toEqual({ ok: true });
    expect(await total(org.id, "2027-01-31")).toBe("noBillableLocations");
  });

  it("refuses stale, cross-organization, duplicate, early and backdated choices, writing nothing", async () => {
    const { org, academies } = await makeOrg(["A", "B"]);
    const other = await makeOrg(["X"]);
    const [a, b] = academies;
    const start = (locations: { academyId: string; eligibleFrom: string | null }[], startsOn = "2027-01-31") =>
      svc.startSubscription(org.id, ACTOR, { mode: "NO_TRIAL", startsOn, locations }, at("2027-01-20"));
    // Stale: a location missing from the submission (added after the form was shown).
    expect(await start([{ academyId: a.id, eligibleFrom: "2027-01-31" }])).toEqual({ ok: false, error: "staleLocations" });
    // Cross-organization: another organization's academy in place of one of ours.
    expect(await start([{ academyId: a.id, eligibleFrom: "2027-01-31" }, { academyId: other.academies[0].id, eligibleFrom: "2027-01-31" }])).toEqual({ ok: false, error: "staleLocations" });
    expect(await start([{ academyId: a.id, eligibleFrom: "2027-01-31" }, { academyId: b.id, eligibleFrom: "2027-01-31" }, { academyId: a.id, eligibleFrom: null }])).toEqual({ ok: false, error: "invalidLocations" });
    // A location date before the subscription start (and therefore before today) is refused.
    expect(await start([{ academyId: a.id, eligibleFrom: "2027-01-30" }, { academyId: b.id, eligibleFrom: "2027-01-31" }])).toEqual({ ok: false, error: "locationBeforeStart" });
    expect(await start([{ academyId: a.id, eligibleFrom: "not-a-date" }, { academyId: b.id, eligibleFrom: "2027-01-31" }])).toEqual({ ok: false, error: "invalidDate" });
    expect(await start([{ academyId: a.id, eligibleFrom: "2027-01-19" }, { academyId: b.id, eligibleFrom: null }], "2027-01-19")).toEqual({ ok: false, error: "dateInPast" });
    expect(await prisma.organizationSubscription.count({ where: { organizationId: org.id } })).toBe(0);
    expect(await rowsOf(org.id)).toEqual([]);
  });

  it("concurrent starts: one subscription, one set of rows", async () => {
    const { org, academies } = await makeOrg(["A"]);
    const choice = [{ academyId: academies[0].id, eligibleFrom: "2027-01-31" }];
    const results = await Promise.all([0, 1].map(() => svc.startSubscription(org.id, ACTOR, { mode: "NO_TRIAL", startsOn: "2027-01-31", locations: choice }, at("2027-01-31"))));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await rowsOf(org.id)).toHaveLength(1);
  });

  it("later enrollment is never backdated", async () => {
    const { org, academies } = await makeOrg(["A", "B"]);
    await svc.startSubscription(
      org.id,
      ACTOR,
      { mode: "NO_TRIAL", startsOn: "2027-01-31", locations: [{ academyId: academies[0].id, eligibleFrom: "2027-01-31" }, { academyId: academies[1].id, eligibleFrom: null }] },
      at("2027-01-31"),
    );
    expect(await svc.resumeLocationBilling(org.id, ACTOR, { academyId: academies[1].id, from: "2027-02-01" }, at("2027-02-05"))).toEqual({ ok: false, error: "dateInPast" });
  });

  it("the server action validates untrusted location choices before anything runs", async () => {
    const { org } = await makeOrg(["A"]);
    currentSession = { user: { id: ACTOR } };
    expect(await actions.startSubscriptionAction(org.id, "NO_TRIAL", "2099-01-31", "nope" as never)).toEqual({ ok: false, error: "invalid" });
    expect(await actions.startSubscriptionAction(org.id, "NO_TRIAL", "2099-01-31", [{ academyId: 5, eligibleFrom: null }] as never)).toEqual({ ok: false, error: "invalid" });
    expect(await prisma.organizationSubscription.count({ where: { organizationId: org.id } })).toBe(0);
  });
});

describe("Unreviewed platform filter: any unacknowledged expired invoice keeps the organization listed", () => {
  const unreviewed = async (orgId: string, now: DateTime) =>
    (await lookups.listOrganizationsForPlatformAdmin({ search: "m1a-", billing: "unreviewed" }, now)).some((r) => r.id === orgId);
  const acknowledge = async (invoiceId: string) => {
    currentSession = { user: { id: ACTOR } };
    expect((await legacy.acknowledgeInvoiceReviewAction(invoiceId, "Reviewed in a synthetic test.")).error).toBeUndefined();
  };
  const twoExpired = async () => {
    const { org } = await billingOrg(["A"]);
    const first = await issued(org.id, "2027-01-31");
    const second = await issued(org.id, "2027-02-28");
    return { org, first: first.invoiceId, second: second.invoiceId };
  };
  const NOW = at("2027-03-10");

  it("first invoice acknowledged, second not: listed", async () => {
    const { org, first } = await twoExpired();
    await acknowledge(first);
    expect(await unreviewed(org.id, NOW)).toBe(true);
  });

  it("second invoice acknowledged, first not: listed", async () => {
    const { org, second } = await twoExpired();
    await acknowledge(second);
    expect(await unreviewed(org.id, NOW)).toBe(true);
  });

  it("both acknowledged: not listed; an extension that expires again lists it again", async () => {
    const { org, first, second } = await twoExpired();
    await acknowledge(first);
    await acknowledge(second);
    expect(await unreviewed(org.id, NOW)).toBe(false);
    await prisma.organizationInvoice.update({ where: { id: first }, data: { graceExtensionDays: 10 } });
    expect(await unreviewed(org.id, NOW)).toBe(true);
  });

  it("the unacknowledged invoice paid or voided: not listed", async () => {
    const paid = await twoExpired();
    await acknowledge(paid.first);
    expect((await pay(paid.second, "35.00", `REF-${uniq()}`, "2027-03-09")).ok).toBe(true);
    expect(await unreviewed(paid.org.id, NOW)).toBe(false);

    const voided = await twoExpired();
    await acknowledge(voided.second);
    expect((await svc.voidNumberedInvoice(ACTOR, voided.first, voided.org.id, "Synthetic test void.")).ok).toBe(true);
    expect(await unreviewed(voided.org.id, NOW)).toBe(false);
  });
});

describe("Unreviewed: both invoice orderings (pure aggregation, order controlled)", () => {
  const due = (iso: string) => DateTime.fromISO(iso, { zone: TZ }).toJSDate();
  const invoice = (dueOn: string, acknowledged: boolean) => {
    const base = { dueOn: due(dueOn), graceDaysApplied: 5, graceExtensionDays: 0, paidAt: null, voidedAt: null, totalAmount: "35.00", reviewAcknowledgedForFlaggedOn: null as Date | null };
    if (acknowledged) base.reviewAcknowledgedForFlaggedOn = DateTime.fromISO(dueOn, { zone: TZ }).plus({ days: 6 }).toJSDate();
    return base;
  };
  it.each([
    ["acknowledged first", [invoice("2027-01-31", true), invoice("2027-02-28", false)]],
    ["acknowledged second", [invoice("2027-02-28", false), invoice("2027-01-31", true)]],
    ["unacknowledged first", [invoice("2027-01-31", false), invoice("2027-02-28", true)]],
    ["unacknowledged second", [invoice("2027-02-28", true), invoice("2027-01-31", false)]],
  ])("%s: still unreviewed", (_label, invoices) => {
    expect(lookups.summarizeOpenInvoices(invoices, TZ, at("2027-03-10")).billingUnreviewed).toBe(true);
  });
  it("both acknowledged in either order: not unreviewed", () => {
    const pair = [invoice("2027-01-31", true), invoice("2027-02-28", true)];
    expect(lookups.summarizeOpenInvoices(pair, TZ, at("2027-03-10")).billingUnreviewed).toBe(false);
    expect(lookups.summarizeOpenInvoices([...pair].reverse(), TZ, at("2027-03-10")).billingUnreviewed).toBe(false);
  });
});

describe("corrective round: explicit location choices and nothing billed before the subscription starts", () => {
  const rows = async (organizationId: string) =>
    (await prisma.academyBillingEligibility.findMany({ where: { organizationId }, select: { academyId: true, eligibleFrom: true } })).map((r) => [r.academyId, svc.isoOf(r.eligibleFrom)]);
  const lines = async (orgId: string, periodStart: string) => {
    const p = await svc.previewInvoice(orgId, periodStart);
    return p.ok ? p.preview.draft.lines.map((l) => `${l.rateKind}:${l.locationName}`) : p.error;
  };

  it("the server action refuses missing location choices, writing nothing", async () => {
    const { org } = await makeOrg(["A"]);
    currentSession = { user: { id: (await user(true)).id } };
    expect(await (actions.startSubscriptionAction as (...a: unknown[]) => Promise<unknown>)(org.id, "NO_TRIAL", "2099-01-31")).toEqual({ ok: false, error: "invalid" });
    expect(await (actions.startSubscriptionAction as (...a: unknown[]) => Promise<unknown>)(org.id, "NO_TRIAL", "2099-01-31", undefined)).toEqual({ ok: false, error: "invalid" });
    expect(await prisma.organizationSubscription.count({ where: { organizationId: org.id } })).toBe(0);
    expect(await rows(org.id)).toEqual([]);
  });

  it("the service refuses missing location choices too (no silent all-locations default)", async () => {
    const { org } = await makeOrg(["A"]);
    expect(await svc.startSubscription(org.id, ACTOR, { mode: "NO_TRIAL", startsOn: "2027-01-31" } as never, at("2027-01-31"))).toEqual({ ok: false, error: "invalidLocations" });
    expect(await prisma.organizationSubscription.count({ where: { organizationId: org.id } })).toBe(0);
  });

  it("future NO_TRIAL subscription: resuming an excluded location before the start is refused; A keeps FIRST", async () => {
    const { org, academies } = await makeOrg(["A", "B"]);
    const [a, b] = academies;
    const now = at("2026-12-30");
    expect(
      await svc.startSubscription(org.id, ACTOR, { mode: "NO_TRIAL", startsOn: "2027-02-01", locations: [{ academyId: a.id, eligibleFrom: "2027-02-01" }, { academyId: b.id, eligibleFrom: null }] }, now),
    ).toEqual({ ok: true });
    expect(await svc.resumeLocationBilling(org.id, ACTOR, { academyId: b.id, from: "2027-01-01" }, now)).toEqual({ ok: false, error: "locationBeforeStart" });
    expect(await rows(org.id)).toEqual([[a.id, "2027-02-01"]]);
    expect(await svc.resumeLocationBilling(org.id, ACTOR, { academyId: b.id, from: "2027-02-01" }, now)).toEqual({ ok: true });
    expect(await lines(org.id, "2027-02-01")).toEqual(["FIRST_LOCATION:A", "ADDITIONAL_LOCATION:B"]);
  });

  it("future trial: the floor is the trial start, not the billing anchor", async () => {
    const { org, academies } = await makeOrg(["A", "B"]);
    const [a, b] = academies;
    const now = at("2026-12-30");
    expect(
      await svc.startSubscription(org.id, ACTOR, { mode: "TRIAL", startsOn: "2027-01-05", locations: [{ academyId: a.id, eligibleFrom: "2027-01-05" }, { academyId: b.id, eligibleFrom: null }] }, now),
    ).toEqual({ ok: true });
    expect(await svc.resumeLocationBilling(org.id, ACTOR, { academyId: b.id, from: "2027-01-04" }, now)).toEqual({ ok: false, error: "locationBeforeStart" });
    // After the trial start but before the anchor (2027-02-04): allowed, like the locations chosen at start.
    expect(await svc.resumeLocationBilling(org.id, ACTOR, { academyId: b.id, from: "2027-01-10" }, now)).toEqual({ ok: true });
    expect(await lines(org.id, "2027-02-04")).toEqual(["FIRST_LOCATION:A", "ADDITIONAL_LOCATION:B"]);
  });

  it("a location created before a future subscription starts is billable from the start, not from today", async () => {
    const { org, academies } = await makeOrg(["A"]);
    const now = at("2026-12-30");
    expect(
      await svc.startSubscription(org.id, ACTOR, { mode: "NO_TRIAL", startsOn: "2027-02-01", locations: [{ academyId: academies[0].id, eligibleFrom: "2027-02-01" }] }, now),
    ).toEqual({ ok: true });
    const created = await prisma.academy.create({ data: { organizationId: org.id, name: "New", slug: `m1a-new-${uniq()}`, kioskTokenHash: `m1a-hash-new-${uniq()}` } });
    await prisma.$transaction((tx) => svc.addEligibilityForNewAcademy(tx as never, org.id, created.id, TZ, ACTOR, now));
    expect((await rows(org.id)).find(([id]) => id === created.id)).toEqual([created.id, "2027-02-01"]);
    expect(await lines(org.id, "2027-02-01")).toEqual(["FIRST_LOCATION:A", "ADDITIONAL_LOCATION:New"]);
  });
});
