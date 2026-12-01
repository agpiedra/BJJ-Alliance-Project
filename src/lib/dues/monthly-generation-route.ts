import type { NextResponse } from "next/server";
import { runScheduledJob, type BookkeepingBounds, type JobOrgBreakdown, type JobOutcome } from "@/lib/jobs/run-scheduled-job";
import { planRouteBudget, type RouteBudget } from "@/lib/dues/monthly-generation-route-budget";
import {
  alertSignalsFor,
  detectGenerationAlertsDetailed,
  DETECTION_READ_WORST_MS,
  type GenerationAlertDetail,
  type GenerationAlertReport,
} from "@/lib/dues/monthly-generation-alerts";
import { buildUrgentFindings, unavailableFindings, validFindings, type UrgentFindingsInput } from "@/lib/dues/urgent-findings";
import { safeErrorCode } from "@/lib/auth/password-reset-log";
import type { Prisma } from "@/generated/prisma/client";
import {
  DEFAULT_GENERATION_LIMITS,
  runMonthlyGeneration,
  type MonthlyGenerationRunDeps,
  type MonthlyGenerationRunReport,
} from "@/lib/dues/monthly-generation-progress";

/**
 * G2b (docs/dues/G2-ROUTE-BUDGET-PLAN.md §7, owner approval 2026-11-02): the monthly-generation cron route's logic.
 * `src/app/api/cron/monthly-generation/route.ts` is a thin wrapper around `handleMonthlyGenerationRequest`.
 *
 * NOT SCHEDULED: `vercel.json` has no entry for this route until the schedule (D5) is approved, so the platform never calls
 * it; it runs only when someone sends `CRON_SECRET`. With production defaults (`LedgerActivation` inactive, no
 * `generationStart`, an empty `DuesGenerationProgress` table until stage 9) a run claims no segment and writes no financial
 * row and no progress row.
 *
 * WHAT A SUCCESSFUL RESPONSE MEANS: this invocation ran and recorded no failure (`JobRun` SUCCEEDED). It NEVER means that
 * any month's billing is complete — a run may stop at its deadline with passes in progress; pass results live on the
 * progress rows (MONTHLY-GENERATION-TRIGGER-PLAN.md §3, §8). The body says so in `billingCompletenessCertified: false`.
 */

/** F: the function's maximum duration. MUST equal `maxDuration` in the route file (a unit test checks). Owner-approved. */
export const MONTHLY_GENERATION_FUNCTION_MAX_SECONDS = 300;
/**
 * C and M are RESERVES chosen by the owner (2026-11-02) — not measured values and not guaranteed bounds. Neither the cold
 * start nor the function-to-database round trip has been measured on the host (docs/dues/PHASE2-MEASUREMENT-PROPOSAL.md
 * §6), and whether pre-handler initialization counts against F is not documented.
 */
export const COLD_START_RESERVE_MS = 30_000;
export const MARGIN_MS = 30_000;
/** The G2a bookkeeping bounds (4 s per write: maxWait 1 s + timeout 2 s + statement 1 s), as planned in the G2 plan §2. */
export const MONTHLY_GENERATION_BOOKKEEPING: BookkeepingBounds = {
  maxWaitMs: 1_000,
  timeoutMs: 2_000,
  statementTimeoutMs: 1_000,
  lockTimeoutMs: 1_000,
  idleInTransactionTimeoutMs: 1_000,
};

/** Thrown inside the wrapped job so the wrapper records FAILED, pings `/fail` and answers 500 with this name as the code. */
export class RouteBudgetInfeasibleError extends Error {
  constructor() {
    super("route budget infeasible");
    this.name = "RouteBudgetInfeasibleError";
  }
}

/** The scheduler ping plus the three alert pings, sent one after another (MONTHLY-GENERATION-ALERTING-PLAN.md §5). */
export const MONTHLY_GENERATION_PINGS = 4;

/**
 * With F = 300 s, C = M = 30 s, 4 s bookkeeping writes, 4 pings and the 4 s detection read: generation deadline 212 s,
 * admission 48 s. 212 s is conservative (no concurrent pings assumed). Stage 1's k observations were MEASURED at 227 s; their
 * transfer to 212 s is an estimate, not a measurement.
 */
export function monthlyGenerationRouteBudget(functionMaxMs = MONTHLY_GENERATION_FUNCTION_MAX_SECONDS * 1000): RouteBudget {
  return planRouteBudget({
    functionMaxMs,
    coldStartReserveMs: COLD_START_RESERVE_MS,
    marginMs: MARGIN_MS,
    bookkeeping: MONTHLY_GENERATION_BOOKKEEPING,
    generation: DEFAULT_GENERATION_LIMITS,
    heartbeatPings: MONTHLY_GENERATION_PINGS,
    preRunnerReadMs: DETECTION_READ_WORST_MS,
  });
}

/**
 * MONTHLY-GENERATION-TRIGGER-PLAN.md §8 outcome mapping: `sent` = created; `skipped` = INELIGIBLE + COVERED; `failed` = a
 * pass that finished with UNPRICED or PENDING students, a skipped rollover, and an error outside a student transaction
 * (a visit's stage error, a claim error, a discovery error). A run that stops at its deadline with work left is NOT a
 * failure. The §8 "overdue month" failure comes from `alerts` (MONTHLY-GENERATION-ALERTING-PLAN.md): conditions A (new month at
 * risk), B (older month not clean), C (stage 9: an activation without progress rows or progress rows without an activation) and
 * D (detection failed) each count in `failed`; workload-review thresholds NEVER do. Deliberately NOT added (G2-ROUTE-BUDGET-PLAN.md §1.4, revision 2,
 * which corrected §8): a `remainingSegments` or completeness field — a deadline stop shows `stoppedBy`, each visit's `ended`,
 * and its codes. `runLevelErrors` (claim, discovery, visit-stage and skipped-rollover errors) feed the urgent alert check.
 * Only ids, months, reason codes and counts leave this function (plan §10).
 * `runErrors` (urgent monitor PR-A) is the same run-level errors, split for the durable findings: `global` = claim and
 * discovery errors, `organizations` = academies with a visit-stage error or a skipped rollover. Computed in the same loop as
 * `runLevelErrors`, so the two cannot drift.
 */
export function summarizeMonthlyGenerationRun(
  report: MonthlyGenerationRunReport,
  alerts?: GenerationAlertReport,
): { outcome: JobOutcome; body: Record<string, unknown>; runLevelErrors: number; runErrors: { global: number; organizations: string[] } } {
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  let runLevelErrors = 0;
  let globalRunErrors = 0;
  const runErrorOrganizations = new Set<string>();
  const errors: string[] = [];
  const byOrganization = new Map<string, JobOrgBreakdown>();

  for (const visit of report.visits) {
    const month = `${visit.year}-${String(visit.month).padStart(2, "0")}`;
    const where = `segment:${visit.segmentId} org:${visit.organizationId} ${month}`;
    let visitFailed = 0;
    if (visit.passFinished && (visit.passFinished.unpriced > 0 || visit.passFinished.pending > 0)) {
      visitFailed++;
      errors.push(`${where} passEnded unpriced=${visit.passFinished.unpriced} pending=${visit.passFinished.pending}`);
    }
    if (visit.rollover && "skipped" in visit.rollover) {
      visitFailed++;
      runLevelErrors++;
      runErrorOrganizations.add(visit.organizationId);
      errors.push(`${where} rolloverSkipped=${visit.rollover.skipped}${visit.rollover.skipped === "error" ? `:${visit.rollover.code}` : ""}`);
    }
    if (visit.error) {
      visitFailed++;
      runLevelErrors++;
      runErrorOrganizations.add(visit.organizationId);
      errors.push(`${where} stage=${visit.error.stage} code=${visit.error.code}`);
    }
    const visitSkipped = visit.classes.INELIGIBLE + visit.classes.COVERED;
    sent += visit.created;
    skipped += visitSkipped;
    failed += visitFailed;
    const org = byOrganization.get(visit.organizationId) ?? { organizationId: visit.organizationId, sent: 0, failed: 0, skipped: 0 };
    org.sent += visit.created;
    org.failed += visitFailed;
    org.skipped += visitSkipped;
    byOrganization.set(visit.organizationId, org);
  }
  if (report.claimErrors > 0) {
    failed += report.claimErrors;
    runLevelErrors += report.claimErrors;
    globalRunErrors += report.claimErrors;
    errors.push(`claimErrors=${report.claimErrors}`);
  }
  if (report.discoveryError) {
    failed += 1;
    runLevelErrors += 1;
    globalRunErrors += 1;
    errors.push(`discovery code=${report.discoveryError}`);
  }
  if (alerts) {
    const month = (m: { year: number; month: number }) => `${m.year}-${String(m.month).padStart(2, "0")}`;
    if (alerts.detection !== "ok") {
      failed += 1;
      errors.push(`alertDetection code=${alerts.detection}`);
    }
    for (const m of alerts.newMonthAtRisk) {
      failed += 1;
      errors.push(`newMonthAtRisk org:${m.organizationId} ${month(m)}`);
    }
    for (const m of alerts.olderMonthNotClean) {
      failed += 1;
      errors.push(`olderMonthNotClean org:${m.organizationId} ${month(m)}`);
    }
    for (const id of alerts.conditionC?.activatedWithoutProgress ?? []) {
      failed += 1;
      errors.push(`activatedWithoutProgress org:${id}`);
    }
    for (const id of alerts.conditionC?.progressWithoutActivation ?? []) {
      failed += 1;
      errors.push(`progressWithoutActivation org:${id}`);
    }
  }

  const body = {
    ok: failed === 0,
    billingCompletenessCertified: false,
    stoppedBy: report.stoppedBy,
    created: sent,
    failed,
    skipped,
    claimErrors: report.claimErrors,
    ...(report.discoveryError ? { discoveryError: report.discoveryError } : {}),
    visits: report.visits.map((v) => ({
      segmentId: v.segmentId,
      organizationId: v.organizationId,
      year: v.year,
      month: v.month,
      ended: v.ended,
      created: v.created,
      ...(v.refused ? { refused: v.refused } : {}),
      ...(v.passFinished ? { passFinished: v.passFinished } : {}),
      ...(v.error ? { error: v.error } : {}),
      // Codes and counts only (plan §10): UNPRICED/PENDING reason codes, and safe codes of student transactions that failed.
      // A student failure becomes a run failure only when its pass ends (§8); until then it is visible here.
      ...(Object.keys(v.reasons).length ? { reasons: v.reasons } : {}),
      ...(Object.keys(v.errorCodes).length ? { errorCodes: v.errorCodes } : {}),
    })),
    // What the last finished passes observed, as read at the start of this run; never "billing complete".
    ...(alerts ? { alerts } : {}),
  };
  return {
    outcome: { sent, failed, skipped, organizationsProcessed: byOrganization.size, organizationBreakdown: [...byOrganization.values()], errors },
    body,
    runLevelErrors,
    runErrors: { global: globalRunErrors, organizations: [...runErrorOrganizations].sort() },
  };
}

/** Test seams only: the route passes none of these. */
export interface MonthlyGenerationRouteTestOverrides {
  functionMaxMs?: number;
  run?: (deps: MonthlyGenerationRunDeps) => Promise<MonthlyGenerationRunReport>;
  /** Report only: findings then carry null evidence bounds (existing tests). `detectDetailed` wins when both are given. */
  detect?: (now: Date) => Promise<GenerationAlertReport>;
  detectDetailed?: (now: Date) => Promise<GenerationAlertDetail>;
  now?: () => Date;
  /** Test seam: replaces the findings builder (to prove a builder failure never changes the run's outcome). */
  buildFindings?: typeof buildUrgentFindings;
}

/**
 * Builds the durable findings without ever throwing: a builder failure is logged with a safe code only and stored as the
 * explicit `unavailable` marker, never as NULL and never as a clean result, and it never changes the run's own outcome
 * (urgent monitor PR-A; PR-B treats the marker, and an unexpected NULL, as a monitoring fault). P3: output that fails the v1
 * contract (`validFindings`, e.g. a malformed date) is stored as the same marker with code `invalidFindings`: the finalize
 * update still commits, and the monitor raises FAULT:findings instead of ingesting a value Prisma would reject.
 */
function safeFindings(build: typeof buildUrgentFindings, input: UrgentFindingsInput): Prisma.InputJsonValue {
  try {
    const built = build(input);
    if (validFindings(built)) return built as unknown as Prisma.InputJsonValue;
    console.error("[cron:monthly-generation] urgent findings unavailable", { error: "invalidFindings" });
    return unavailableFindings("invalidFindings") as unknown as Prisma.InputJsonValue;
  } catch (error) {
    const code = safeErrorCode(error);
    console.error("[cron:monthly-generation] urgent findings unavailable", { error: code });
    return unavailableFindings(code) as unknown as Prisma.InputJsonValue;
  }
}

/**
 * `startedAtMs` is `performance.now()` taken on the handler's first line, so the JobRun create's real duration is charged to
 * the runner's own admission check (G2 plan §2 wiring).
 */
export function handleMonthlyGenerationRequest(
  request: Request,
  startedAtMs: number,
  overrides: MonthlyGenerationRouteTestOverrides = {},
): Promise<NextResponse> {
  const elapsedMs = () => performance.now() - startedAtMs;
  const run = overrides.run ?? runMonthlyGeneration;
  const detect = overrides.detectDetailed
    ?? (overrides.detect ? async (at: Date) => ({ report: await overrides.detect!(at), atRisk: {} }) : (at: Date) => detectGenerationAlertsDetailed(at));
  const now = overrides.now ?? (() => new Date());
  // Set once detection has finished, so a later throw still stores what detection found (urgent monitor PR-A).
  let detected: GenerationAlertDetail | undefined;
  const findings = (input: UrgentFindingsInput) => safeFindings(overrides.buildFindings ?? buildUrgentFindings, input);
  return runScheduledJob(
    "monthly-generation",
    request,
    async () => {
      const budget = monthlyGenerationRouteBudget(overrides.functionMaxMs);
      if (!budget.ok) throw new RouteBudgetInfeasibleError();
      // The detection read runs first, so its result does not depend on generation finishing. It never throws (a failure is
      // condition D), and a failed detection never stops generation. Its real duration is charged through `elapsedMs`.
      detected = await detect(now());
      const alerts = detected.report;
      // Production defaults only: activation and the start month S come from the organization's effective `DuesActivation`
      // (stage 9), never from the request. D3 = Reopen (approved): no month closes.
      const report = await run({ closurePolicy: "reopen", limits: { deadlineMs: budget.generationDeadlineMs }, elapsedMs });
      const { outcome, body, runLevelErrors, runErrors } = summarizeMonthlyGenerationRun(report, alerts);
      return {
        outcome,
        body,
        alerts: alertSignalsFor(alerts, runLevelErrors),
        urgentFindings: findings({ runErrors, alerts, atRisk: detected.atRisk }),
      };
    },
    {
      bookkeeping: MONTHLY_GENERATION_BOOKKEEPING,
      alerting: true,
      urgentFindingsOnThrow: () => findings({ runErrors: { global: 1, organizations: [] }, alerts: detected?.report, atRisk: detected?.atRisk, thrown: true }),
    },
  );
}
