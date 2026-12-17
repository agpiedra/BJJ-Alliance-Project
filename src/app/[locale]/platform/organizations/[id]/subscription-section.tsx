"use client";

import { useState, useTransition } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { FIELD_CLASS, Input } from "@/components/ui/input";
import { Pill } from "@/components/ui/pill";
import { formatExactMoney } from "@/lib/payments/format-money";
import type { SubscriptionAdminView } from "@/lib/billing/subscription-service";
import {
  cancelScheduledPriceAction,
  endSubscriptionAction,
  issueInvoiceAction,
  previewInvoiceAction,
  resumeLocationBillingAction,
  schedulePriceChangeAction,
  startSubscriptionAction,
  stopLocationBillingAction,
  type PreviewActionResult,
} from "../subscription-actions";

const STATUS_VARIANT = { TRIAL: "accent", ACTIVE: "ok", EXEMPT: "plain", ENDED: "plain" } as const;

/** Platform subscription billing M1a — the platform admin's subscription card. Renders server data; never computes prices. */
function useAction() {
  const t = useTranslations("billing.subscription.errors");
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const run = (action: () => Promise<{ ok: boolean; error?: string }>, onOk?: () => void) => {
    setError(null);
    startTransition(async () => {
      const result = await action();
      if (!result.ok) setError(t.has(result.error ?? "") ? t(result.error as "invalid") : t("invalid"));
      else onOk?.();
    });
  };
  return { isPending, error, run };
}

function ErrorLine({ error }: { error: string | null }) {
  return error ? (
    <p role="alert" className="text-sm text-destructive">
      {error}
    </p>
  ) : null;
}

export interface StartFormLocation {
  id: string;
  name: string;
  active: boolean;
}

/**
 * D-M9: each current location is billed from the start date (default), from a later date, or left out for now. The full
 * list is always sent, so a location added after this form was shown makes the server refuse the stale submission.
 */
function StartForm({ organizationId, today, locations }: { organizationId: string; today: string; locations: StartFormLocation[] }) {
  const t = useTranslations("billing.subscription");
  const tl = useTranslations("billing.subscription.locations");
  const { isPending, error, run } = useAction();
  const [mode, setMode] = useState("TRIAL");
  const [startsOn, setStartsOn] = useState(today);
  // Only explicit unticks are stored; any location without an entry (including one that appeared after this state was
  // created) is included. The checkbox and the submission both read `isIncluded`, so what is shown is what is sent.
  const [excluded, setExcluded] = useState<Record<string, boolean>>({});
  const isIncluded = (id: string) => !excluded[id];
  const [from, setFrom] = useState<Record<string, string>>({});
  const choices = () => locations.map((l) => ({ academyId: l.id, eligibleFrom: isIncluded(l.id) ? from[l.id] || startsOn : null }));
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-muted-foreground">{t("none")}</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-sm">
          <span>{t("start.mode")}</span>
          <select className={FIELD_CLASS} value={mode} onChange={(e) => setMode(e.target.value)} disabled={isPending}>
            <option value="TRIAL">{t("start.modes.TRIAL")}</option>
            <option value="NO_TRIAL">{t("start.modes.NO_TRIAL")}</option>
            <option value="EXEMPT">{t("start.modes.EXEMPT")}</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>{t("start.startsOn")}</span>
          <Input type="date" min={today} value={startsOn} onChange={(e) => setStartsOn(e.target.value)} disabled={isPending} />
        </label>
        <Button size="sm" disabled={isPending} onClick={() => run(() => startSubscriptionAction(organizationId, mode, startsOn, choices()))}>
          {t("start.submit")}
        </Button>
      </div>
      {locations.length > 0 && (
        <fieldset className="flex flex-col gap-2 text-sm" data-testid="start-locations">
          <legend className="font-medium">{t("start.locationsHeading")}</legend>
          {locations.map((location) => (
            <div key={location.id} className="flex flex-wrap items-center gap-3">
              <label className="flex min-h-11 items-center gap-2">
                <input
                  type="checkbox"
                  className="size-5"
                  checked={isIncluded(location.id)}
                  onChange={(e) => setExcluded((prev) => ({ ...prev, [location.id]: !e.target.checked }))}
                  disabled={isPending}
                />
                <span>{location.name}</span>
              </label>
              <Pill variant="plain">{location.active ? tl("operationalActive") : tl("operationalInactive")}</Pill>
              <label className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">{t("start.locationFrom")}</span>
                <Input
                  type="date"
                  aria-label={t("start.locationFromFor", { name: location.name })}
                  min={startsOn}
                  value={from[location.id] ?? ""}
                  onChange={(e) => setFrom((prev) => ({ ...prev, [location.id]: e.target.value }))}
                  disabled={isPending || !isIncluded(location.id)}
                  className="w-44"
                />
              </label>
              {!isIncluded(location.id) && <span className="text-xs text-muted-foreground">{t("start.leftOut")}</span>}
            </div>
          ))}
        </fieldset>
      )}
      <p className="text-xs text-muted-foreground">{t("start.help")}</p>
      <ErrorLine error={error} />
    </div>
  );
}

function PriceSchedule({ organizationId, view }: { organizationId: string; view: SubscriptionAdminView }) {
  const t = useTranslations("billing.subscription");
  const locale = useLocale();
  const { isPending, error, run } = useAction();
  const [effectiveFrom, setEffectiveFrom] = useState("");
  const [first, setFirst] = useState("35.00");
  const [additional, setAdditional] = useState("25.00");
  const billing = view.status === "TRIAL" || view.status === "ACTIVE";
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold">{t("prices.heading")}</h3>
      {view.prices.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("prices.none")}</p>
      ) : (
        <ul className="flex flex-col gap-1 text-sm">
          {view.prices.map((price, index) => (
            <li key={price.effectiveFrom} className="flex flex-wrap items-center gap-2">
              <span>
                {t("prices.row", {
                  date: price.effectiveFrom,
                  first: formatExactMoney(price.firstLocationPrice, "USD", locale),
                  additional: formatExactMoney(price.additionalLocationPrice, "USD", locale),
                })}
              </span>
              {price.inEffect && <Pill variant="ok">{t("prices.inEffect")}</Pill>}
              {price.scheduled && <Pill variant="warn">{t("prices.scheduled")}</Pill>}
              {price.scheduled && index > 0 && (
                <Button variant="ghost" size="sm" disabled={isPending} onClick={() => run(() => cancelScheduledPriceAction(organizationId, price.effectiveFrom))}>
                  {t("prices.cancel")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {billing && (
        <>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-sm">
              <span>{t("prices.effectiveFrom")}</span>
              <Input type="date" value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} disabled={isPending} />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span>{t("pricing.firstLocation")}</span>
              <Input inputMode="decimal" className="w-28" value={first} onChange={(e) => setFirst(e.target.value)} disabled={isPending} />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span>{t("pricing.additionalLocation")}</span>
              <Input inputMode="decimal" className="w-28" value={additional} onChange={(e) => setAdditional(e.target.value)} disabled={isPending} />
            </label>
            <Button size="sm" disabled={isPending} onClick={() => run(() => schedulePriceChangeAction(organizationId, effectiveFrom, first, additional))}>
              {t("prices.schedule")}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">{t("prices.help")}</p>
        </>
      )}
      <ErrorLine error={error} />
    </div>
  );
}

function LocationRow({ organizationId, location, today }: { organizationId: string; location: SubscriptionAdminView["locations"][number]; today: string }) {
  const t = useTranslations("billing.subscription.locations");
  const { isPending, error, run } = useAction();
  const [date, setDate] = useState(today);
  const [note, setNote] = useState("");
  const [editing, setEditing] = useState(false);
  return (
    <li className="flex flex-col gap-1 border-b border-border py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{location.name}</span>
        <Pill variant={location.billableToday ? "ok" : "plain"}>{location.billableToday ? t("billable") : t("notBillable")}</Pill>
        <Pill variant="plain">{location.active ? t("operationalActive") : t("operationalInactive")}</Pill>
      </div>
      {location.rows.length > 0 && (
        <ul className="text-muted-foreground">
          {location.rows.map((row) => (
            <li key={row.eligibleFrom}>
              {row.eligibleUntil ? t("rowClosed", { from: row.eligibleFrom, until: row.eligibleUntil }) : t("rowOpen", { from: row.eligibleFrom })}
              {row.endNote ? ` — ${row.endNote}` : ""}
            </li>
          ))}
        </ul>
      )}
      {!editing ? (
        <div>
          <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>
            {location.open ? t("stop") : t("resume")}
          </Button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-xs">{location.open ? t("stopFrom") : t("resumeFrom")}</span>
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} disabled={isPending} />
            </label>
            {location.open && <Input aria-label={t("note")} placeholder={t("note")} value={note} onChange={(e) => setNote(e.target.value)} disabled={isPending} className="w-56" />}
            <Button
              size="sm"
              disabled={isPending}
              onClick={() =>
                run(
                  () => (location.open ? stopLocationBillingAction(organizationId, location.academyId, date, note) : resumeLocationBillingAction(organizationId, location.academyId, date)),
                  () => setEditing(false),
                )
              }
            >
              {location.open ? t("stop") : t("resume")}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
              ×
            </Button>
          </div>
          {location.open && <p className="text-xs text-muted-foreground">{t("stopHelp")}</p>}
        </>
      )}
      <ErrorLine error={error} />
    </li>
  );
}

function IssueInvoice({ organizationId, nextPeriodStart }: { organizationId: string; nextPeriodStart: string }) {
  const t = useTranslations("billing.subscription");
  const locale = useLocale();
  const { isPending, error, run } = useAction();
  const [periodStart, setPeriodStart] = useState(nextPeriodStart);
  const [preview, setPreview] = useState<PreviewActionResult["preview"] | null>(null);
  const [issued, setIssued] = useState(false);
  const usd = (amount: string) => formatExactMoney(amount, "USD", locale);
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold">{t("issue.heading")}</h3>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-sm">
          <span>{t("issue.periodStart")}</span>
          <Input
            type="date"
            value={periodStart}
            onChange={(e) => {
              setPeriodStart(e.target.value);
              setPreview(null);
            }}
            disabled={isPending}
          />
        </label>
        <Button
          size="sm"
          variant="outline"
          disabled={isPending}
          onClick={() => {
            setIssued(false);
            run(async () => {
              const result = await previewInvoiceAction(organizationId, periodStart);
              setPreview(result.ok ? (result.preview ?? null) : null);
              return result;
            });
          }}
        >
          {t("issue.preview")}
        </Button>
      </div>
      {preview && (
        <div className="flex flex-col gap-1 rounded-md border border-border p-3 text-sm" data-testid="invoice-preview">
          <div>{t("issue.period", { start: preview.periodStart, end: preview.periodEnd, due: preview.dueOn })}</div>
          <div className="text-muted-foreground">{t("issue.priceRow", { date: preview.priceEffectiveFrom })}</div>
          <table className="w-full">
            <tbody>
              {preview.lines.map((line) => (
                <tr key={line.position}>
                  <td className="py-0.5">{line.rateKind === "FIRST_LOCATION" ? t("pricing.firstLocation") : t("pricing.additionalLocation")}</td>
                  <td>{line.locationName}</td>
                  <td className="text-right tabular-nums">{usd(line.unitPrice)}</td>
                </tr>
              ))}
              <tr className="font-semibold">
                <td colSpan={2}>{t("pricing.total")}</td>
                <td className="text-right tabular-nums">{usd(preview.total)} USD</td>
              </tr>
            </tbody>
          </table>
          {preview.alreadyInvoiced ? (
            <p className="text-muted-foreground">{t("errors.periodAlreadyInvoiced")}</p>
          ) : (
            <div>
              <Button
                size="sm"
                disabled={isPending}
                onClick={() =>
                  run(
                    () => issueInvoiceAction(organizationId, preview.periodStart, preview.fingerprint),
                    () => {
                      setPreview(null);
                      setIssued(true);
                    },
                  )
                }
              >
                {t("issue.submit", { total: usd(preview.total) })}
              </Button>
            </div>
          )}
        </div>
      )}
      {issued && <p className="text-sm text-ok">{t("issue.issued")}</p>}
      <ErrorLine error={error} />
    </div>
  );
}

export function SubscriptionSection({
  organizationId,
  view,
  today,
  locations,
}: {
  organizationId: string;
  view: SubscriptionAdminView | null;
  today: string;
  locations: StartFormLocation[];
}) {
  const t = useTranslations("billing.subscription");
  const { isPending, error, run } = useAction();
  return (
    <Card>
      <CardContent className="flex flex-col gap-4">
        <h2 className="text-sm font-semibold">{t("heading")}</h2>
        {!view ? (
          <StartForm organizationId={organizationId} today={today} locations={locations} />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Pill variant={STATUS_VARIANT[view.status]}>{t(`status.${view.status}`)}</Pill>
              {view.trialStartsOn && view.trialEndsOn && <span>{t("trial", { start: view.trialStartsOn, end: view.trialEndsOn })}</span>}
              {view.billingAnchorOn && <span className="text-muted-foreground">{t("anchor", { date: view.billingAnchorOn })}</span>}
            </div>
            <PriceSchedule organizationId={organizationId} view={view} />
            <div className="flex flex-col gap-1">
              <h3 className="text-sm font-semibold">{t("locations.heading")}</h3>
              <p className="text-xs text-muted-foreground">{t("locations.help")}</p>
              <ul>
                {view.locations.map((location) => (
                  <LocationRow key={location.academyId} organizationId={organizationId} location={location} today={view.today} />
                ))}
              </ul>
            </div>
            {view.nextPeriodStart && <IssueInvoice key={view.nextPeriodStart} organizationId={organizationId} nextPeriodStart={view.nextPeriodStart} />}
            {view.status !== "ENDED" && (
              <div>
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={isPending}
                  onClick={() => {
                    if (confirm(t("end.confirm"))) run(() => endSubscriptionAction(organizationId));
                  }}
                >
                  {t("end.submit")}
                </Button>
              </div>
            )}
            <ErrorLine error={error} />
          </>
        )}
      </CardContent>
    </Card>
  );
}
