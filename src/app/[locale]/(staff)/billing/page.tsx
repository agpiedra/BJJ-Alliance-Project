import { getLocale, getTranslations } from "next-intl/server";
import { requireTenantContext } from "@/lib/tenant/context";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Pill } from "@/components/ui/pill";
import { formatExactMoney } from "@/lib/payments/format-money";
import { loadOwnerBillingView, loadOwnerInvoices } from "@/lib/billing/subscription-service";
import { paymentInstructions } from "@/lib/billing/subscription-pricing";

export const dynamic = "force-dynamic";

const STATE_VARIANT = { CURRENT: "ok", DUE: "warn", GRACE_EXPIRED: "bad" } as const;

/**
 * Platform subscription billing M1a — the Owner's billing page (docs/PLATFORM-SUBSCRIPTION-M1-PLAN.md §8, D-M7: OWNER
 * only; anyone else gets a 404 like every unauthorized admin route). Reads only the session's own organization, through
 * read models that never carry grace configuration, review data or internal notes. Platform billing, not student dues.
 */
export default async function OwnerBillingPage() {
  const context = await requireTenantContext(["ADMIN"]);
  const t = await getTranslations("billing.owner");
  const tp = await getTranslations("billing.subscription.pricing");
  const tStatus = await getTranslations("billing.status");
  const locale = await getLocale();
  const usd = (amount: string) => formatExactMoney(amount, "USD", locale);

  const [view, invoices] = await Promise.all([loadOwnerBillingView(context.organizationId), loadOwnerInvoices(context.organizationId)]);

  return (
    <main className="flex flex-col gap-6 p-4 sm:p-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-bold">{t("heading")}</h1>
      </header>

      <Card>
        <CardHeader>
          <CardTitle>{t("plan.heading")}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-sm">
          {!view ? (
            <p className="text-muted-foreground">{t("plan.none")}</p>
          ) : (
            <>
              <p>
                <Pill variant={view.status === "TRIAL" ? "accent" : view.status === "ACTIVE" ? "ok" : "plain"}>{t(`plan.status.${view.status}`)}</Pill>
              </p>
              {view.trialEndsOn && <p>{t("plan.trialEnds", { date: view.trialEndsOn })}</p>}
              {view.priceInEffect && (
                <p>{tp("summary", { first: usd(view.priceInEffect.firstLocationPrice), additional: usd(view.priceInEffect.additionalLocationPrice) })}</p>
              )}
              {view.scheduledPrice && (
                <p className="text-muted-foreground">
                  {tp("scheduledChange", {
                    date: view.scheduledPrice.effectiveFrom,
                    first: usd(view.scheduledPrice.firstLocationPrice),
                    additional: usd(view.scheduledPrice.additionalLocationPrice),
                  })}
                </p>
              )}
            </>
          )}
        </CardContent>
      </Card>

      {view?.nextInvoice && (
        <Card>
          <CardHeader>
            <CardTitle>{t("next.heading", { date: view.nextInvoice.periodStart })}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm" data-testid="next-invoice">
            {view.nextInvoice.ok ? (
              <table className="w-full max-w-md">
                <tbody>
                  {view.nextInvoice.lines.map((line, index) => (
                    <tr key={index}>
                      <td className="py-0.5">{line.rateKind === "FIRST_LOCATION" ? tp("firstLocation") : tp("additionalLocation")}</td>
                      <td>{line.locationName}</td>
                      <td className="text-right tabular-nums">{usd(line.unitPrice)}</td>
                    </tr>
                  ))}
                  <tr className="font-semibold">
                    <td colSpan={2}>{tp("total")}</td>
                    <td className="text-right tabular-nums">{usd(view.nextInvoice.total)} USD</td>
                  </tr>
                </tbody>
              </table>
            ) : (
              <p className="text-muted-foreground">{view.nextInvoice.reason === "noBillableLocations" ? tp("noBillableLocations") : t("next.noPrice")}</p>
            )}
            {view.additionsBilledFrom && <p className="text-muted-foreground">{tp("nextPeriodNote", { date: view.additionsBilledFrom })}</p>}
          </CardContent>
        </Card>
      )}

      {invoices.some((invoice) => !invoice.paid && !invoice.voided) && (
        <Card>
          <CardHeader>
            <CardTitle>{t("howToPay.heading")}</CardTitle>
          </CardHeader>
          <CardContent className="text-sm">
            {/* Plain text, rendered as text (never HTML); line breaks kept. */}
            <p className="whitespace-pre-line" data-testid="payment-instructions">
              {paymentInstructions(process.env.BILLING_PAYMENT_INSTRUCTIONS) ?? t("howToPay.notConfigured")}
            </p>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>{t("history.heading")}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col text-sm">
          {invoices.length === 0 ? (
            <p className="text-muted-foreground">{t("history.empty")}</p>
          ) : (
            invoices.map((invoice) => (
              <div key={invoice.id} className="flex flex-col gap-1 border-b border-border py-3" data-testid="owner-invoice">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{invoice.number ? t("history.number", { number: invoice.number }) : t("history.legacy")}</span>
                  {invoice.voided ? (
                    <Pill variant="plain">{t("history.voided")}</Pill>
                  ) : invoice.paid ? (
                    <Pill variant="ok">{t("history.paid")}</Pill>
                  ) : (
                    <Pill variant={STATE_VARIANT[invoice.state]}>{tStatus(invoice.state)}</Pill>
                  )}
                </div>
                <div className="text-muted-foreground">{t("history.period", { start: invoice.periodStart, end: invoice.periodEnd })}</div>
                {invoice.lines.length > 0 && (
                  <table className="w-full max-w-md">
                    <tbody>
                      {invoice.lines.map((line, index) => (
                        <tr key={index}>
                          <td>{line.rateKind === "FIRST_LOCATION" ? tp("firstLocation") : tp("additionalLocation")}</td>
                          <td>{line.locationName}</td>
                          <td className="text-right tabular-nums">{usd(line.unitPrice)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                <div>{invoice.total ? t("history.total", { total: `${usd(invoice.total)} ${invoice.currency}` }) : t("history.amountNotRecorded")}</div>
                {!invoice.paid && !invoice.voided && (
                  <div>
                    {t("history.dueAndPayBy", { due: invoice.dueOn, payBy: invoice.payBy })}
                    {invoice.number && <span className="block text-muted-foreground">{t("history.quoteReference", { number: invoice.number })}</span>}
                  </div>
                )}
                {invoice.paid && invoice.paidOn && (
                  <div className="text-muted-foreground">
                    {invoice.paymentReference ? t("history.paidOnRef", { date: invoice.paidOn, reference: invoice.paymentReference }) : t("history.paidOn", { date: invoice.paidOn })}
                  </div>
                )}
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </main>
  );
}
