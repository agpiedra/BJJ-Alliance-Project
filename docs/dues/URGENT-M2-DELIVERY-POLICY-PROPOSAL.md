# D2 — M2 delivery failure: same-run reporting on M1

Status: policy approved by the owner (2026-11-30, same-run reporting). Implemented in `cdb86f8` and integrated with D3,
P1b and P3 on `fix/urgent-monitor-d2-d3-p1b-p3` (based on the deployed 1c5769c). Merge and deployment each need separate
owner approval. Not covered by drill X3.

## 1. Terms

- **Owed**: this run's plan has M2 content due — a new key (`firstAcceptedAt` null), a pending repeat
  (`firstAcceptedAt` set, `repeatAcceptedAt` null) or the hourly reminder. Sequence `fail` or `rearmFail`.
- **Sent**: at least one HTTP request for the alert `/fail` left the process. In `rearmFail` the success ping comes
  first; if it fails, the run stops and the `/fail` is **not sent** (`send.ts:75`).
- **Accepted by Healthchecks**: HTTP 200 to that `/fail` (`failAccepted`). Any other status, a timeout or a network
  error is "not accepted" — even though Healthchecks may in fact have recorded a request whose response was lost.
- **Acceptance persisted**: `recordOutcome` committed `firstAcceptedAt` / `repeatAcceptedAt` / `lastReminderAt` under
  this run's lease. Until then the content is still owed and is sent again.

## 2. Rule (implemented in `run.ts` `deliveryParts`)

M1 gets `/fail` with these parts, after any existing fault parts (`schedule=…`, `findings=…`):

| Condition in this run | Part |
|---|---|
| M2 URL not configured (every run, owed or not: any future alert would be lost) | `m2=notConfigured` |
| Owed, success ping of `rearmFail` failed → `/fail` not sent | `m2=rearm:<code>` (`notAccepted` / `rateLimited`) |
| Owed, `/fail` sent but not accepted | `m2=<code>` (`notAccepted` / `rateLimited`) |
| `recordOutcome` failed for any reason other than a lost lease | `ack=unrecorded` |

Otherwise M1 behaves as before (success when no fault part). The body stays ≤ 100 bytes (`encodeMonitorFault`).
Not a fault: a failed `success` or `failRefresh` ping when nothing is owed — no alert content is lost; `m2LastSignal`
becomes `unknown`, which forces a re-arm (Up then Down) on the next owed run.

## 3. Recovery — when M1 turns green again

M1 is green only in a run with no fault part. Because owed content stays owed until it is accepted **and** persisted,
"nothing to send" means "everything owed was delivered":
- **Finding clears before delivery**: the key keeps `firstAcceptedAt` null and `planM2` ignores `clearedAt` for new
  and repeat keys, so it is still owed and still sent; M1 stays red until it is accepted and persisted (tested).
- **Only the acceptance write failed**: the keys are still owed; the next run sends again (a duplicate email is
  possible) and turns green only after that acceptance is persisted (tested).
- **No alert owed and M2 configured**: green (tested). With M2 unconfigured: red every run (tested).
- **One accepted gap**: a failed hourly *reminder* stops being owed once every problem is cleared and its new/repeat
  emails were delivered. The reminder for already-resolved, already-reported problems is then dropped by design.

## 4. Lease loss

- **D2 alone**: a lost lease at the acceptance write is swallowed (defect D3), so the run reports `ack=unrecorded`
  on M1 — a `/fail`, never a success (tested).
- **With D3** (branch `fix/urgent-lease-lost-acceptance`): the run returns `leaseLost` and sends no M1 ping at all,
  like a lease lost at `persist` (tested on the combined local branch).
- **Residual window (cannot be closed)**: the fence proves the lease at the moment `recordOutcome` commits; the M1 ping
  follows. The lease lasts 125 s and the function is capped at 60 s (`maxDuration`), so the lease cannot expire in
  between unless the platform overruns its own cap. An HTTP ping cannot be fenced atomically.

## 5. Retries, duplicates and uncertainty (unchanged semantics)

- Owed content is re-sent every run (15 min) until accepted and persisted. Inside a run: 5xx / network / timeout get
  one retry after 5 s when ≥ 10 s of budget remain; 4xx and 429 get none.
- A `/fail` that Healthchecks recorded but whose response we lost (timeout) is re-sent; with `m2LastSignal=unknown`
  the next run re-arms (Up then Down), so a **second email is possible**. Same after an unpersisted acceptance.
  Unavoidable without an idempotency key on the Healthchecks side.
- The stored `lastErrorCode` keeps only the latest code; the HTTP status itself is not stored.

## 6. Emails on M1

Healthchecks emails on transitions, not on every ping. Each green → red change on M1 is one Down email (and one Up
email on recovery if the M1 integration sends Up notices). **Intermittent delivery creates multiple episodes**: fail,
deliver, fail again is two Down emails (and Up emails between them). There is no damping (K = 1, by decision).

## 7. What M1 can report vs. when M1 itself is unreachable

- **Reportable on M1**: M2 is broken while M1 works — wrong/revoked M2 URL (404), M2 check rate limited (429),
  M2-only 5xx or timeouts, M2 URL unset, the outcome write failing.
- **Not reportable on M1**:
  - M1 URL unset: no monitor-health signal at all (route body `m1: "notConfigured"`; existing boundary).
  - M1 ping fails (wrong M1 URL, M1 errors): nothing is sent; M1 goes late and Healthchecks marks it Down after its
    grace period — only if Healthchecks itself is up.
  - Healthchecks or its mail integration down: neither check can notify. Outside this system (proposal :395).
  - The function is killed before the M1 ping (60 s cap): M1 goes late, as above.

## 8. Effect on X3

None. X3 runs the deployed 1c5769c with M2 working; it exercises no M2 failure path and must not be cited as covering
one. If this ships before a later drill, that drill's M1 expectations change (M1 Down while M2 is failing).

## 9. Merge interaction with D3 (must be carried)

D3 (`fix/urgent-lease-lost-acceptance`, 6b4ae43) adds B-I35 to `tests/integration/urgent-monitor.test.ts`, which pins the
1c5769c behaviour: a generic acceptance-write failure gives M1 **success**. Under D2 that run gives M1 `/fail`
`ack=unrecorded`. Whichever branch lands second must change B-I35 to expect `["fail"]` and `faults: ["ack=unrecorded"]`,
as done on the disposable branch `local/integration-d2-d3` (06d54eb, 59/59 with the P1–P3 probes). Neither branch may
be merged alone without accounting for this; with D3 present, a lost lease gives `leaseLost` and no M1 (B-I34).
