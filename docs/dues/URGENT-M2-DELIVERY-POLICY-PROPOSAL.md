# D2 — M2 delivery failure: reporting and recovery policy (PROPOSAL, not approved, not implemented)

Status: proposal for the owner. Baseline: deployed 1c5769c (unchanged). Branch: `fix/urgent-m2-delivery-visibility`
holds only tests that show today's behaviour. Nothing here is deployed, migrated or covered by drill X3.

## 1. What happens today (1c5769c)

- M1 means "monitor alive and able to read" (`src/lib/jobs/heartbeat.ts:92`). The implementation plan sends M1
  `/fail` only for an open `FAULT:schedule` / `FAULT:findings` or a failed read (D). No document puts M2 delivery on M1,
  and none explicitly accepts it as out of scope.
- `run.ts:142-143`: M1 gets `/success` whenever no FAULT key is open, whatever M2 returned.
- M2 failure codes (`send.ts`): `notConfigured` (URL unset, no request); `notAccepted` (any 4xx except 429, no retry;
  5xx / network / 5 s timeout, one retry after 5 s if ≥ 10 s of budget remain; a malformed URL behaves like a network
  error); `rateLimited` (429, no retry).
- On failure the keys stay pending (`firstAcceptedAt` null) and are retried every 15 min without limit. Every failing run is `rearmFail`; when its success ping fails, the alert `/fail` itself is never sent (`send.ts:75`). Requests per run: 0 (not configured), 1 (4xx/429), 2 (5xx/timeout with retry);
  `lastErrorCode` / `lastAttemptAt` are overwritten each run and nothing reads them. The route answers HTTP 200
  `ok:true, outcome:"ran"`.
- Result: a wrong or missing M2 URL, a revoked check, or a sustained Healthchecks error for M2 means billing alerts are
  never delivered while M1 stays green. This is the one way an alert disappears silently.

## 2. Proposed rule

A run reports a fault on M1 when it owed M2 content and did not get it delivered:

| Condition at the end of the run | M1 | Fault part (≤ 100-byte body) |
|---|---|---|
| M2 URL not configured (any run, even with nothing due) | `/fail` | `m2=notConfigured` |
| Sequence `fail`/`rearmFail` and the `/fail` was not sent or not accepted (in `rearmFail` a failed success ping stops before the `/fail`, `send.ts:75`) | `/fail` | `m2=notAccepted` or `m2=rateLimited` |
| `recordOutcome` failed (acceptance not recorded) | `/fail` | `ack=unrecorded` |
| `success` / `failRefresh` ping failed, nothing due | unchanged (success) | — (no content is lost: `m2LastSignal=unknown` forces a re-arm on the next due run) |
| Otherwise | as today | as today |

- **No new state, no migration.** The decision uses only this run's plan and result.
- **Transient failures:** 5xx / network / timeout are already retried once inside the run. A run that still fails
  reports at once (K = 1). Reason: the contract is "alert within one hour"; waiting another 15-minute run to filter
  blips spends a quarter of that budget, and a blip costs at most one M1 Down + one Up email.
- **Recovery:** the first run whose `/fail` is accepted clears the fault part, so M1 returns to `/success`
  (an Up transition). The pending keys are accepted then, exactly as today.
- **Retries:** unchanged — pending keys are re-sent every run until accepted.

## 3. Duplicate-alert risk

- M2 duplicates: unchanged. A `/fail` that Healthchecks recorded but we saw as a timeout is re-sent; the next
  `rearmFail` makes a new Down transition and a second email. This is the existing, documented trade-off
  ("a duplicate email is possible, never a lost key").
- M1 adds one Down email per delivery-failure episode (Healthchecks emails on transitions, not per ping), plus an Up
  email on recovery if the M1 integration sends Up notices.

## 4. How delivery failure becomes visible

- M1 goes Down with a reason (`m2=…`, `ack=unrecorded`) within one run (≤ 15 min after the first failed send).
- Boundary that remains: M1 and M2 live in the same Healthchecks account. A Healthchecks or mail-integration outage
  that hits both is outside this system (proposal :395); this rule fixes the case where M2 alone is broken.

## 5. Alternative (not recommended unless M1 noise is a concern)

K = 2 for transient codes, with a persisted consecutive-failure streak on `MonitorState` (additive migration).
Cost: a migration and up to ~30 min more before a failing M2 is visible.

## 6. Tests after approval

Invert the `CURRENT BEHAVIOUR (D2 blind spot)` tests on the branch: M1 `/fail` with the right part for each code, a
clean recovery run turns M1 back to success, `success`/`failRefresh` failures do not fail M1, and the M2 re-send and
duplicate behaviour stay as today.

## 7. Effect on X3

None. X3 runs on 1c5769c with M2 working; it exercises no M2 failure path and must not be cited as covering one. If
this policy ships before a later drill, the M1 expectations in that drill's runbook change (M1 Down when M2 fails).
