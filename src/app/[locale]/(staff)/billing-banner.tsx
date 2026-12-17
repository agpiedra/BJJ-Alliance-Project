import { getLocale, getTranslations } from "next-intl/server";
import { cn } from "cn";
import type { Currency } from "@/generated/prisma/client";
import { formatExactMoney } from "@/lib/payments/format-money";

/**
 * MULTI_ACADEMY_AND_KIDS_BELTS.md Phase 6 billing — "non-blocking banner...
 * names the due date and the deadline, fully localized, and never exposes
 * graceDays as a number the director can act on." Never renders anything
 * that blocks interaction (no modal, no overlay, nothing disabled) — a
 * plain bar, same as every other non-blocking notice in this app. The
 * props here are exactly `DirectorBillingBanner`'s own three fields
 * (billing/banner.ts) — this component structurally cannot render a grace
 * number it was never given.
 */
export async function BillingBanner({
  state,
  dueOn,
  deadline,
  multipleDeadlines,
  amountDue,
  currency,
  isOwner,
}: {
  state: "DUE" | "GRACE_EXPIRED";
  dueOn: string;
  deadline: string;
  /** Several overdue invoices with different deadlines: say that only the earliest is shown. */
  multipleDeadlines: boolean;
  /** Platform subscription M1a (plan §8): the overdue total as text, or null when it isn't known. */
  amountDue: string | null;
  currency: Currency | null;
  /** The Owner gets a link to the billing page; a location director is told to contact the Owner (D-M7). */
  isOwner: boolean;
}) {
  const t = await getTranslations("billing.banner");
  const locale = await getLocale();

  return (
    <div
      className={cn(
        "px-4 py-2 text-sm",
        state === "GRACE_EXPIRED" ? "bg-bad-soft text-destructive" : "bg-warn-soft text-warn",
      )}
    >
      {t(state === "GRACE_EXPIRED" ? "graceExpired" : "due", { dueOn, deadline })}
      {multipleDeadlines && <> {t("multipleDeadlines")}</>}
      {amountDue && currency && <> {t("amountDue", { amount: formatExactMoney(amountDue, currency, locale), currency })}</>}{" "}
      {isOwner ? (
        <a href={`/${locale}/billing`} className="font-medium underline underline-offset-2">
          {t("viewBilling")}
        </a>
      ) : (
        t("contactOwner")
      )}
    </div>
  );
}

/** Platform subscription M1a: the Owner-only trial-ending notice, from day 23 of the trial (plan §3, §8). Non-blocking. */
export async function TrialEndingBanner({ trialEndsOn }: { trialEndsOn: string }) {
  const t = await getTranslations("billing.banner");
  const locale = await getLocale();
  return (
    <div className="bg-warn-soft px-4 py-2 text-sm text-warn">
      {t("trialEnds", { date: trialEndsOn })}{" "}
      <a href={`/${locale}/billing`} className="font-medium underline underline-offset-2">
        {t("viewBilling")}
      </a>
    </div>
  );
}
