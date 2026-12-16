import { DateTime } from "luxon";
import type { Currency } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { resolveInvoiceState, graceEndsOn, type InvoiceState } from "./deadline";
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
  dueOn: string; // ISO calendar date
  deadline: string; // ISO calendar date — graceEndsOn, the last day of grace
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

  let mostUrgent: { state: InvoiceState; dueOn: Date; deadline: string } | null = null;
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
    // GRACE_EXPIRED outranks DUE — if any invoice is expired, that's the one worth surfacing.
    if (!mostUrgent || (state === "GRACE_EXPIRED" && mostUrgent.state === "DUE")) {
      mostUrgent = { state, dueOn: invoice.dueOn, deadline: graceEndsOn(invoice, organization.timezone).toISODate()! };
    }
  }

  if (!mostUrgent) return null;

  return {
    state: mostUrgent.state as Extract<InvoiceState, "DUE" | "GRACE_EXPIRED">,
    dueOn: mostUrgent.dueOn.toISOString().slice(0, 10),
    deadline: mostUrgent.deadline,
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
