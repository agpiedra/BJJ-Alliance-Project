"use server";

import { revalidatePath } from "next/cache";
import { getLocale } from "next-intl/server";
import { resolveSuperAdminActionContext } from "@/lib/auth/require-super-admin";
import {
  cancelScheduledPrice,
  endSubscription,
  isPaymentMethod,
  issueInvoice,
  previewInvoice,
  recordSubscriptionPayment,
  resumeLocationBilling,
  reverseSubscriptionPayment,
  schedulePriceChange,
  startSubscription,
  stopLocationBilling,
  type StartLocationChoice,
  type StartMode,
} from "@/lib/billing/subscription-service";
import { prisma } from "@/lib/prisma";

/**
 * Platform subscription billing M1a — SUPER_ADMIN only (docs/PLATFORM-SUBSCRIPTION-M1-PLAN.md rev 3, §9). Every export
 * here is a callable server action: each resolves the super-admin context first and treats every argument as untrusted;
 * the service re-reads all state under the organization's billing lock.
 */

export type SubscriptionActionResult = { ok: true } | { ok: false; error: string };

export interface PreviewActionResult {
  ok: boolean;
  error?: string;
  preview?: {
    periodStart: string;
    periodEnd: string;
    dueOn: string;
    priceEffectiveFrom: string;
    lines: { position: number; rateKind: string; locationName: string; unitPrice: string }[];
    total: string;
    fingerprint: string;
    alreadyInvoiced: boolean;
  };
}

const str = (value: unknown, max = 200): string | null => (typeof value === "string" && value.length <= max ? value : null);

async function revalidate(organizationId: string): Promise<void> {
  try {
    const locale = await getLocale();
    revalidatePath(`/${locale}/platform/organizations/${organizationId}`);
    revalidatePath(`/${locale}/platform/organizations`);
  } catch (error) {
    console.error("[platform/organizations/subscription] failed to revalidate", { error });
  }
}

async function run(organizationId: unknown, write: (organizationId: string, actorId: string) => Promise<{ ok: true } | { ok: false; error: string }>): Promise<SubscriptionActionResult> {
  const auth = await resolveSuperAdminActionContext();
  if (!auth.ok) return { ok: false, error: "notFound" };
  const id = str(organizationId, 64);
  if (!id) return { ok: false, error: "notFound" };
  const result = await write(id, auth.context.actorUserId);
  if (result.ok) await revalidate(id);
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

/** D-M9 location choices from the client: untrusted, shape-checked here; the service checks them against the database. */
function parseLocationChoices(value: unknown): StartLocationChoice[] | null {
  if (!Array.isArray(value) || value.length > 500) return null;
  const choices: StartLocationChoice[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return null;
    const { academyId, eligibleFrom } = item as Record<string, unknown>;
    const id = str(academyId, 64);
    if (!id || (eligibleFrom !== null && !str(eligibleFrom, 10))) return null;
    choices.push({ academyId: id, eligibleFrom: eligibleFrom as string | null });
  }
  return choices;
}

/** `locations` is required: one explicit choice per current location (missing = refused, never "all locations"). */
export async function startSubscriptionAction(organizationId: string, mode: string, startsOn: string, locations: StartLocationChoice[]): Promise<SubscriptionActionResult> {
  const modes: StartMode[] = ["TRIAL", "NO_TRIAL", "EXEMPT"];
  if (!modes.includes(mode as StartMode) || !str(startsOn, 10)) return { ok: false, error: "invalid" };
  const choices = parseLocationChoices(locations);
  if (choices === null) return { ok: false, error: "invalid" };
  return run(organizationId, (id, actor) => startSubscription(id, actor, { mode: mode as StartMode, startsOn, locations: choices }));
}

export async function endSubscriptionAction(organizationId: string): Promise<SubscriptionActionResult> {
  return run(organizationId, (id, actor) => endSubscription(id, actor));
}

export async function schedulePriceChangeAction(organizationId: string, effectiveFrom: string, firstLocationPrice: string, additionalLocationPrice: string): Promise<SubscriptionActionResult> {
  if (!str(effectiveFrom, 10) || !str(firstLocationPrice, 12) || !str(additionalLocationPrice, 12)) return { ok: false, error: "invalid" };
  return run(organizationId, (id, actor) => schedulePriceChange(id, actor, { effectiveFrom, firstLocationPrice, additionalLocationPrice }));
}

export async function cancelScheduledPriceAction(organizationId: string, effectiveFrom: string): Promise<SubscriptionActionResult> {
  if (!str(effectiveFrom, 10)) return { ok: false, error: "invalid" };
  return run(organizationId, (id, actor) => cancelScheduledPrice(id, actor, effectiveFrom));
}

export async function stopLocationBillingAction(organizationId: string, academyId: string, until: string, note: string): Promise<SubscriptionActionResult> {
  if (!str(academyId, 64) || !str(until, 10) || str(note, 500) === null) return { ok: false, error: "invalid" };
  return run(organizationId, (id, actor) => stopLocationBilling(id, actor, { academyId, until, note }));
}

export async function resumeLocationBillingAction(organizationId: string, academyId: string, from: string): Promise<SubscriptionActionResult> {
  if (!str(academyId, 64) || !str(from, 10)) return { ok: false, error: "invalid" };
  return run(organizationId, (id, actor) => resumeLocationBilling(id, actor, { academyId, from }));
}

/** Read-only. The returned fingerprint must come back unchanged to `issueInvoiceAction`. */
export async function previewInvoiceAction(organizationId: string, periodStart: string): Promise<PreviewActionResult> {
  const auth = await resolveSuperAdminActionContext();
  if (!auth.ok) return { ok: false, error: "notFound" };
  const id = str(organizationId, 64);
  if (!id || !str(periodStart, 10)) return { ok: false, error: "invalid" };
  const result = await previewInvoice(id, periodStart);
  if (!result.ok) return { ok: false, error: result.error };
  const { draft, periodEnd, dueOn } = result.preview;
  return {
    ok: true,
    preview: {
      periodStart: draft.periodStart,
      periodEnd,
      dueOn,
      priceEffectiveFrom: draft.priceEffectiveFrom,
      lines: draft.lines.map(({ position, rateKind, locationName, unitPrice }) => ({ position, rateKind, locationName, unitPrice })),
      total: draft.total,
      fingerprint: draft.fingerprint,
      alreadyInvoiced: result.alreadyInvoiced,
    },
  };
}

export async function issueInvoiceAction(organizationId: string, periodStart: string, fingerprint: string): Promise<SubscriptionActionResult> {
  if (!str(periodStart, 10) || !str(fingerprint, 64)) return { ok: false, error: "invalid" };
  return run(organizationId, (id, actor) => issueInvoice(id, actor, { periodStart, fingerprint }));
}

export async function recordSubscriptionPaymentAction(
  invoiceId: string,
  amount: string,
  method: string,
  reference: string,
  receivedOn: string,
): Promise<SubscriptionActionResult> {
  const auth = await resolveSuperAdminActionContext();
  if (!auth.ok) return { ok: false, error: "notFound" };
  if (!str(invoiceId, 64) || !str(amount, 14) || !isPaymentMethod(String(method)) || str(reference, 120) === null || !str(receivedOn, 10)) {
    return { ok: false, error: "invalid" };
  }
  const result = await recordSubscriptionPayment(auth.context.actorUserId, { invoiceId, amount, method: method as "BANK_TRANSFER", reference, receivedOn });
  if (!result.ok) return { ok: false, error: result.error };
  const invoice = await prisma.organizationInvoice.findUnique({ where: { id: invoiceId }, select: { organizationId: true } });
  if (invoice) await revalidate(invoice.organizationId);
  return { ok: true };
}

export async function reverseSubscriptionPaymentAction(paymentId: string, reason: string): Promise<SubscriptionActionResult> {
  const auth = await resolveSuperAdminActionContext();
  if (!auth.ok) return { ok: false, error: "notFound" };
  if (!str(paymentId, 64) || str(reason, 500) === null) return { ok: false, error: "invalid" };
  const result = await reverseSubscriptionPayment(auth.context.actorUserId, { paymentId, reason });
  if (!result.ok) return { ok: false, error: result.error };
  const payment = await prisma.organizationInvoicePayment.findUnique({ where: { id: paymentId }, select: { organizationId: true } });
  if (payment) await revalidate(payment.organizationId);
  return { ok: true };
}
