# Urgent monitor review — deployed baseline 1c5769c (2026-11-30)

Read-only review of `src/lib/monitoring/urgent/*`, the monitor route, `src/lib/jobs/{heartbeat,job-health,
run-scheduled-job}.ts` and `src/lib/dues/urgent-findings.ts`. The baseline is unchanged. Line numbers are at 1c5769c.

Evidence levels used below:
- **DEMONSTRATED**: a test reproduces it (path and commit given).
- **CODE-VERIFIED**: traced end to end in the source; no test reproduces it.
- **HYPOTHESIS**: plausible; not reproduced; the reason is given.

## Proven defects

| ID | Defect | Evidence | Impact | Status |
|---|---|---|---|---|
| D2 | M1 reports `/success` whenever no FAULT key is open, whatever M2 returned (`run.ts:142-143`). `lastErrorCode` (`store.ts:216-217`) is never read. In `rearmFail` a failed success ping means the alert `/fail` is never sent (`send.ts:75`). | DEMONSTRATED: `tests/integration/urgent-m2-delivery-blind-spot.test.ts`, 365cd3f, 6/6 (branch `fix/urgent-m2-delivery-visibility`) | Alerts can stay undelivered indefinitely while the monitor reports healthy. | Fixed locally (cdb86f8), owner-approved for local only. **Launch-readiness: open until deployed.** |
| D3 | A `LeaseLostError` from the fenced `recordOutcome` is caught as "acceptance not recorded" (`run.ts:127-140`). The run pings M1 and returns `ran`. | DEMONSTRATED: B-I34 failed before the fix (`outcome:"ran"`) and passes after it (6b4ae43, branch `fix/urgent-lease-lost-acceptance`) | A run that no longer owns the lease reports success. It needs a run longer than the 125 s lease (`maxDuration` 60 s), so it is unlikely. | Fixed locally |
| D1 | `lastReminderAt` is stamped with the DB time after the sends (`store.ts:202,221`). The next run compares it against its own lease-time `dbNow` with `>= 60 min` (`plan.ts:35`). The hourly reminder therefore lands at 60 or 75 min. | CODE-VERIFIED | Late reminder, never a lost one. Already recorded in the X3 plan. | Open (not fixed) |
| P1b | When the due-slot window holds more than `SLOT_RUNS_CAP` (1000) JobRuns, the read throws (`store.ts:121`). The run ends as detection-failed **before** `persist`, so the checkpoint never advances and every later run fails the same way. `slotsDue` caps at 1000 slots (`slots.ts:22`), so this needs a checkpoint about 1000 slots (about 125 days) behind with more than 1000 runs in it. | DEMONSTRATED: `tests/integration/probe-urgent-monitor-p1-p3.test.ts`, 6655d72 (branch `probe/urgent-monitor-p1-p3`). I re-ran it on the combined local branch: passes. | Permanent: every M2 alert is blocked until the checkpoint is edited by hand. Visible on M1 (`MON D=…`), not silent. | Open |
| P1b-label | The overflow error's `code:"overflow"` is masked to `unrecognized_error` by `safeErrorCode` (`password-reset-log.ts:39-49`: only P-codes and allow-listed names pass). | CODE-VERIFIED | M1 does not say why the monitor is blind. | Open |
| P1a | After a schedule fault (`slots=[]`, checkpoint frozen), recovery judges every gap slot at once against runs from the fault period. A different schedule during the fault opens SLOT keys and sends an email. | DEMONSTRATED (probe, 6655d72) | None as a defect: this is the approved design ("false alarms, the safe direction", URGENT-ALERTING-ONE-HOUR-PROPOSAL.md:151-153; B-I18) and matches the owner principle that expected slots are owed. Gap: no authorized exclusion and no durable record — see URGENT-P1A-SCHEDULE-GAP-POLICY-PROPOSAL.md. | Reclassified: intended behaviour; exclusion mechanism proposed, not implemented |
| P2 | A run that commits late, after its earlier occurrence was cleared, repeat-accepted and deleted: `observeLate` finds no row and `start()`s a new open occurrence and a new email (`keys.ts:166-177`). | DEMONSTRATED for the logic (probe, 6655d72) | A duplicate email for an episode already reported. | Open |
| P3 | A malformed stored date (for example `onsetNotBefore:"not-a-date"`) makes `persist` throw `PrismaClientValidationError` inside the transaction, so it rolls back. Every later run throws the same way, so the alert is never sent. | DEMONSTRATED (probe, 6655d72) | All M2 alerts are blocked while that run is unprocessed; visible on M1 (`MON error=…`). | Open |

Notes:
- **P3's mechanism differs from the earlier suspicion.** `toISOString()` is never reached, and persist never commits.
- **App code cannot produce the P3 input.** The producers (`monthly-generation-alerts.ts:175-176`) write `new Date(finite).toISOString()`. Only an out-of-band write could create a malformed date.
- **The P2 logic is demonstrated, but its production likelihood is a hypothesis.** It needs two monthly-generation runs overlapping, with a monitor persist landing inside a window of about 3 s (finalize is bounded at about 1 s + 2 s, `monthly-generation-route.ts:45-48`).

## Missing test coverage (no defect)

- `run-scheduled-job.ts:207-209`: the branch where `urgentFindingsOnThrow` itself throws (and NULL is stored) has no test. The current caller wraps the builder in `safeFindings` (`monthly-generation-route.ts:226-233`), so no caller reaches it today.
- **D2 at 1c5769c:** no test asserted M1 when M2 is not accepted (B-I11 :226, B-I12 :237, B-I23 :409, B-I28 :488).
- **D3 at 1c5769c:** no test covered a lease lost at the acceptance write.

## Hypotheses / observations with no current effect

- `urgent-findings.ts:101-116` `earliestAtRiskEvidence`:
  - `min()` (103) is order-dependent when a value is NaN;
  - line 107 drops an entry when only one bound is null.
  - No src caller uses this function; the monitor uses `keys.ts:111` `earlier()` instead. No effect today.
- `store.ts:418` (`findUniqueOrThrow` after the lease UPDATE) can leave the lease held until it expires if it throws. Harmless at a 15-minute cadence. CODE-VERIFIED, not reproduced.
- The worst-case time chain is about 8 s persist + 30 s M2 + 8 s `recordOutcome` + 15 s M1, plus the read. That is close to the 60 s cap. A platform kill before M1 leaves M1 late, the keys pending and the lease held for 125 s. CODE-VERIFIED, not reproduced.

## Areas checked, no defect found

- **Lease:** acquire and release in DB time (UTC on both sides); 125 s lease vs 60 s `maxDuration`; 75 s spacing; fences on `persist` and `recordOutcome`. `release` only clears its own lease (`store.ts:73-76`).
- **Slot windows** `[S−2m, S+10m)`: a slot is judged only after `S+10`; the checkpoint moves in the same transaction as the keys.
- **Streaks:** insert, extend, clear and re-insert; deletion requires `cleared` **and** `repeatAccepted`.
- **Processed-run ledger:** anti-join; ledger, highWater and keys commit together; `skipDuplicates`.
- **M2 sequences:** a refresh only from `fail`; `rearmFail` re-arms after an unknown signal.
- **Summary body:** at most 100 bytes, with capped counts.
- **`run-scheduled-job.ts`:** create/finalize/heartbeat ordering, ambiguous commits and finalize-only findings writes.
- **`urgent-findings.ts`:** bounds copied as given, the truncation flag, detection/`conditionC` on failure.

## Effect on X3

No finding changes X3's assumptions:
- X3 runs 1c5769c with M2 working;
- it has a current checkpoint (P1b needs about 125 days of lag);
- it does not change the schedule (P1a);
- it does not create overlapping billing runs (P2: the X3 runbook :66 forbids cron-route calls and manual pings) or out-of-band writes (P3).

X3 covers none of the D2/D3 failure paths and must not be cited as evidence for them. D1 is already in the X3 plan.

## Status after local fixes (2026-12-01) — none deployed

| ID | Status |
|---|---|
| D2 | Fixed locally (cdb86f8), owner-approved for local implementation only. |
| D3 | Fixed locally (6b4ae43). |
| P1b | Fixed locally (643a668, 9537a99): at most one qualifying run per due slot. |
| P3 | Fixed locally (cc16a8b, 1b1dd67). |
| P1a | Intended behaviour; exclusion options and the fault audit record deferred by the owner. Uncertain slots remain owed. |
| D1 | **Open** (reminder 60 or 75 min). Documented for risk review. |
| P2 | **Open** (late commit after delete reopens an episode → duplicate email). Documented for risk review. |

Integration order and the B-I35 change: `URGENT-MONITOR-INTEGRATION-ORDER.md`. The probe test file (6655d72) asserts the
broken behaviour and is not integrated; its findings are the rows above.

### P1b query cost (local Postgres 17, EXPLAIN ANALYZE of the exact query at 8244ac7)

Only index: `JobRun(jobName, startedAt)`. Plan: `generate_series` × `LATERAL (Index Scan … LIMIT 1)`, one range probe per
slot over `[S−2m, S+10m)`; `finishedAt` is a filter. Runs between slot windows and rows of other jobs are never read.

| Data | Non-qualifying rows read | Time |
|---|---|---|
| 1000 slots, 1 kept run each, +100k between-window runs, +300k other-job rows | ~0 | 4.1 ms |
| 1000 missed slots, 50 unfinished in-window runs each | 50k | 19 ms |
| Normal 2-slot tick, one slot holding 300k non-qualifying runs | ~300k | 33 ms |
| 1000 slots × ~1,050 in-window non-qualifying runs (1.45M billing rows) | ~1.35M | 242 ms |

Remaining timeout risk: the largest measured case (~1.35M non-qualifying in-window rows) took 242 ms against the 3 s
`statement_timeout`. These are local Postgres 17, warm-cache, single-session figures; they were not measured on
staging or production storage, under concurrent load, cold cache, or bloated tables, and no threshold for the timeout
was measured. A persistent timeout therefore remains possible under different load or storage conditions. If it
happens, the read fails every tick with `D=P2010` on M1 (explicit, not silent) and slot judging stays paused until the
cause is removed. No index or schema change is requested.

### P3 clarifications

- "Evidence is lost" means: the monitor does not ingest anything from a malformed record (no A/C/RUNERR/RUNDET from
  it); it raises `FAULT:findings` with the run's own start/finish as bounds instead.
- Out-of-band malformed values stay in `JobRun.urgentFindings` exactly as written — the monitor never writes `JobRun`
  (P3-4 asserts the stored JSON is unchanged), so they remain available for diagnosis.
- At the write boundary (`safeFindings`), an invalid builder output is **not** stored: it is replaced by the marker
  `{unavailable:"builderFailed", code:"invalidFindings"}` plus a log line with the code only. Its content is not kept.
- Existing valid occurrences are untouched by a malformed run: identity, bounds, acceptance and open state (P3-4).
- Watermark: `findingsHighWater` uses the run's `finishedAt` column, never a date inside findings. A valid run that
  finished earlier but commits after a malformed run is processed as late: its evidence is still raised (P3-4: new
  RUNERR opened); like any late run it cannot clear anything — existing semantics, not new.
