# Urgent monitor fixes — integration order (local, not merged, not deployed)

Base: deployed 1c5769c (unchanged). Verified combination: disposable branch `local/integration-monitor-all` at
`3802d2c` (D2 + D3 + B-I35 change + P1b + P3 + P3-4). Nothing here is pushed, merged into a release branch, migrated or
deployed. No schema or migration change in any fix. Drill X3 does not exercise any of these failure paths.

## Order

| # | Branch | Commits to carry | Why this position |
|---|---|---|---|
| 1 | `fix/urgent-lease-lost-acceptance` (D3) | 6b4ae43 (fix + B-I34/B-I35), e6ae96e (merge note) | Smallest, independent; establishes B-I34/B-I35. |
| 2 | `fix/urgent-m2-delivery-visibility` (D2) | cdb86f8 (fix + tests), 885e449 (doc §9); 365cd3f/d6417bc are superseded history (the blind-spot test file is deleted by cdb86f8) | Changes M1 semantics; must carry the **B-I35 change** below in the same PR. |
| 3 | `fix/urgent-slot-window-overflow` (P1b) | 643a668, 9537a99 (tests renumbered B-I40–B-I45) | Conflicts with D2 only on `run.ts` import lines (resolution below). |
| 4 | `fix/urgent-malformed-findings` (P3) | cc16a8b, 1b1dd67 (P3-4) | Conflicts with P1b only where both append a `describe` block at the end of `urgent-monitor.test.ts`. |

F1 (`fix/f1-academy-picker`) is separate and independent of all of the above.

## The B-I35 expectation change (required when D2 and D3 are both present)

D3's B-I35 pins the 1c5769c behaviour for a generic acceptance-write failure (M1 **success**). Under D2 that run reports
`ack=unrecorded`. In `tests/integration/urgent-monitor.test.ts`, B-I35 becomes (06d54eb / c00b130):

```ts
it("B-I35 (D3 control): any other acceptance-write error still runs: acceptanceRecorded false, keys pending, M1 pinged (with D2: /fail ack=unrecorded, never success)", async () => {
  ...
  expect(r).toMatchObject({ outcome: "ran", m2: "accepted", m1: "accepted", acceptanceRecorded: false });
  expect(failing.hc.m1().map((c) => c.kind)).toEqual(["fail"]); // was ["success"]
  expect(r).toMatchObject({ faults: ["ack=unrecorded"] });       // new
  ...
});
```

## Known conflict resolutions (as done on the combined branch)

- `src/lib/monitoring/urgent/run.ts` imports (D2 × P1b): keep
  `import { checkSchedule, judgeSlots, slotsDue, streakOps } from "@/lib/monitoring/urgent/slots";` (no `slotRunWindow`)
  and `import { planM2, type M2Sequence } from "@/lib/monitoring/urgent/plan";`.
- `tests/integration/urgent-monitor.test.ts` (P1b × P3): keep both appended `describe` blocks; git drops the shared
  closing `  });\n});` of the P1b block — restore it (b29f321). Typecheck catches it (`TS1005 '}' expected`).

## Not integrated

- Probe tests `probe/urgent-monitor-p1-p3` 6655d72 (`probe-urgent-monitor-p1-p3.test.ts`): they assert the broken
  1c5769c behaviour (P1b wedge, P3 wedge) and import the removed `SLOT_RUNS_CAP`. Their findings are kept in
  `URGENT-MONITOR-1C5769C-REVIEW.md`; the fixes' own tests replace them.
- P1a exclusion options and the fault audit record: deferred by the owner (2026-12-01). Uncertain slots remain owed.

## Verification on the combined branch (`3802d2c` / full suites at `8244ac7`)

- Full unit: 148 files, 2375/2375.
- Full integration at 8244ac7: 190 files, 2648 tests; 2636 passed, 12 failed — all 12 also fail on unmodified 1c5769c
  source in the same minute: 8 weekly-digest tests failed only because my run lacked CI's `RESEND_API_KEY`/`EMAIL_FROM`
  placeholders (re-run with them: pass); 4 analytics tests are the known month-boundary fixture bug (TZ=Pacific/Kiritimati
  vs Costa Rica, 10:00Z on a month's last day → 06:00Z on the 1st). No other failures.
- Monitor-related integration at 3802d2c: 6 files, 166/166 (urgent-monitor 53, D2 reporting 19, urgent-findings 17,
  run-scheduled-job 35, monthly-generation-route 28, health-jobs-endpoint 14). Typecheck and lint clean.
