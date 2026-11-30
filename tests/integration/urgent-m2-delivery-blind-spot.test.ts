import "dotenv/config";
import { randomUUID } from "node:crypto";
import { getTestPrismaClient } from "../helpers/test-db";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GenerationAlertReport } from "../../src/lib/dues/monthly-generation-alerts";

/**
 * CHARACTERIZATION of defect D2 (urgent monitor at 1c5769c): when M2 (the new-problem check) does not accept the alert, M1
 * (the monitor's own check) still gets `success` (run.ts:142-143 sends M1 /fail only for an open FAULT key), the route reports
 * `outcome:"ran"`, and the only trace is `lastErrorCode`/`lastAttemptAt` on the pending key (store.ts:216-217), which nothing
 * reads. Pending keys are re-counted every run with no attempt counter and no "failing since".
 *
 * Every test here asserts TODAY's behaviour. When the D2 policy is approved and implemented these tests must be INVERTED, not
 * deleted. Helpers copied (minimal) from tests/integration/urgent-monitor.test.ts; that file is not edited.
 */
const { handleUrgentMonitorRequest, runUrgentMonitor } = await import("../../src/lib/monitoring/urgent/run");
const { prisma: appPrisma } = await import("../../src/lib/prisma");
type Deps = Parameters<typeof runUrgentMonitor>[0];

const prisma = getTestPrismaClient();
const M1 = "https://hc.example/monitor-check";
const M2 = "https://hc.example/new-check";
const SUPPORTED = "0 */3 * * *";
const SECRET = "d2-blind-spot-test-secret";
const A = { organizationId: "org-a", year: 2031, month: 11 };
const KEY = "A:org-a:2031-11#1";

const okReport = (over: Partial<GenerationAlertReport> = {}): GenerationAlertReport => ({
  detection: "ok",
  newMonthAtRisk: [],
  olderMonthNotClean: [],
  notActiveOrganizations: [],
  conditionC: { activatedWithoutProgress: [], progressWithoutActivation: [] },
  workload: { reasons: [], counts: { progressRows: 0, organizations: 0, maxStudentsPerOrganization: 0, studentsTotal: 0, maxBranchesPerOrganization: 0 } },
  ...over,
});
/** One due key: an A finding (new month at risk). Schedule supported + watchingSince = now → no SLOT and no FAULT key. */
const withA = async () => ({
  report: okReport({ newMonthAtRisk: [A] }),
  atRisk: { "org-a:2031-11": { onsetNotBefore: "2031-11-01T21:00:00.000Z", evidenceAt: "2031-11-01T21:00:00.000Z" } },
});

type Call = { check: "M1" | "M2"; kind: "success" | "fail" };
/** Fake Healthchecks: M1 always 200; every M2 request gets `m2Status` (null = timeout / network error). */
function fakeHc(m2Status: () => number | null) {
  const calls: Call[] = [];
  const request: Deps["request"] = async (url) => {
    const call: Call = { check: url.startsWith(M1) ? "M1" : "M2", kind: url.endsWith("/fail") ? "fail" : "success" };
    calls.push(call);
    return call.check === "M1" ? 200 : m2Status();
  };
  return { calls, request };
}

/** One monitor run through the ROUTE handler, with the 75 s lease spacing reset first. */
async function routeRun(urls: Deps["urls"], m2Status: () => number | null) {
  await prisma.$executeRaw`UPDATE "MonitorState" SET "lastRunEndedAt" = NULL WHERE id = 1`;
  const hc = fakeHc(m2Status);
  const res = await handleUrgentMonitorRequest(new Request("http://localhost/x", { headers: { authorization: `Bearer ${SECRET}` } }), {
    db: appPrisma,
    detect: withA,
    scheduleExpr: () => SUPPORTED,
    urls,
    request: hc.request,
    sleep: async () => undefined,
    elapsedMs: () => 0,
    newLeaseId: () => randomUUID(),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { ok: boolean; outcome: string; sequence: string; m2: string; m1: string; faults: string[]; counts: { new: number; repeat: number } };
  return {
    body,
    m2Requests: hc.calls.filter((c) => c.check === "M2"),
    m1Requests: hc.calls.filter((c) => c.check === "M1"),
  };
}

const key = () => prisma.urgentAlertKey.findUniqueOrThrow({ where: { key: KEY } });
const state = () => prisma.monitorState.findUniqueOrThrow({ where: { id: 1 } });
async function dbNow() {
  const [{ now }] = await prisma.$queryRaw<{ now: Date }[]>`SELECT now() AS "now"`;
  return new Date(now);
}
async function reset() {
  await prisma.urgentAlertKey.deleteMany();
  await prisma.monitorProcessedRun.deleteMany();
  await prisma.$executeRaw`UPDATE "MonitorState" SET "leaseId" = NULL, "leaseUntil" = NULL, "lastRunEndedAt" = NULL, "watchingSince" = NULL,
    "slotCheckedThrough" = NULL, "findingsHighWater" = NULL, "m2LastSignal" = 'unknown', "lastReminderAt" = NULL WHERE id = 1`;
  await prisma.jobRun.deleteMany({ where: { jobName: "monthly-generation" } });
}
beforeEach(async () => {
  vi.stubEnv("CRON_SECRET", SECRET);
  await reset();
  await prisma.monitorState.update({ where: { id: 1 }, data: { watchingSince: await dbNow() } });
});
afterEach(() => vi.unstubAllEnvs());
afterAll(reset);

/** The full column sets today: no attempt counter and no "delivery failing since" anywhere. */
const KEY_COLUMNS = [
  "category", "clearedAt", "evidenceAt", "firstAcceptedAt", "firstSeenAt", "key", "lastAttemptAt", "lastErrorCode", "lastMissedSlot",
  "lastSeenAt", "missedCount", "occurrence", "onsetNotBefore", "problemKey", "repeatAcceptedAt", "source",
];
const STATE_COLUMNS = [
  "findingsHighWater", "id", "lastReminderAt", "lastRunEndedAt", "leaseId", "leaseUntil", "m2LastSignal", "slotCheckedThrough", "watchingSince",
];

type Failure = { name: string; urls: Deps["urls"]; m2Status: () => number | null; m2: string; errorCode: string; m2RequestsPerRun: number };
const FAILURES: Failure[] = [
  // executeM2 returns notConfigured before any request (send.ts:60); recordOutcome still stores the code.
  { name: "M2 URL not configured while M1 is configured", urls: { m1: M1 }, m2Status: () => 200, m2: "notConfigured", errorCode: "notConfigured", m2RequestsPerRun: 0 },
  // rearmFail: the GET gets 404, no retry on 4xx, the /fail is never attempted (send.ts:75).
  { name: "HTTP 404", urls: { m1: M1, m2: M2 }, m2Status: () => 404, m2: "notAccepted", errorCode: "notAccepted", m2RequestsPerRun: 1 },
  { name: "HTTP 429", urls: { m1: M1, m2: M2 }, m2Status: () => 429, m2: "rateLimited", errorCode: "rateLimited", m2RequestsPerRun: 1 },
  // 500, retry, 500: retry exhausted on the GET; the /fail is never attempted.
  { name: "HTTP 500 on both attempts", urls: { m1: M1, m2: M2 }, m2Status: () => 500, m2: "notAccepted", errorCode: "notAccepted", m2RequestsPerRun: 2 },
  { name: "timeout or network error", urls: { m1: M1, m2: M2 }, m2Status: () => null, m2: "notAccepted", errorCode: "notAccepted", m2RequestsPerRun: 2 },
];

describe("urgent monitor D2: M2 delivery failure is invisible to M1 (characterization at 1c5769c)", () => {
  for (const f of FAILURES) {
    it(`CURRENT BEHAVIOUR (D2 blind spot): ${f.name}: M2 ${f.m2}, M1 still success, route outcome ran, key stays pending, 3 runs re-sent with nothing recording how long`, async () => {
      const attempts: Date[] = [];
      let m2Total = 0;
      for (let run = 1; run <= 3; run++) {
        const r = await routeRun(f.urls, f.m2Status);
        // What M2 returned.
        expect(r.body.m2).toBe(f.m2);
        // The blind spot: M1 gets a plain success GET, no /fail and no fault part.
        expect(r.body.m1).toBe("accepted");
        expect(r.m1Requests).toEqual([{ check: "M1", kind: "success" }]);
        expect(r.body.faults).toEqual([]);
        // The route reports a normal run.
        expect(r.body).toMatchObject({ ok: true, outcome: "ran", sequence: "rearmFail" });
        // The key is counted as NEW again on every run (re-sent when M2 is configured).
        expect(r.body.counts.new).toBe(1);
        expect(r.m2Requests).toHaveLength(f.m2RequestsPerRun);
        m2Total += r.m2Requests.length;
        // Pending, with the error stored on the row only.
        const k = await key();
        expect(k.firstAcceptedAt).toBeNull();
        expect(k.lastErrorCode).toBe(f.errorCode);
        expect(k.lastAttemptAt).toBeInstanceOf(Date);
        attempts.push(k.lastAttemptAt!);
      }
      expect(m2Total).toBe(3 * f.m2RequestsPerRun);
      // Nothing records how long delivery has been failing: lastAttemptAt is overwritten each run (only the latest is kept),
      // there is no counter and no "failing since" column on the key or on MonitorState.
      expect(attempts[2].getTime()).toBeGreaterThan(attempts[0].getTime());
      const k = await key();
      expect(k.lastAttemptAt!.getTime()).toBe(attempts[2].getTime());
      expect(Object.keys(k).sort()).toEqual(KEY_COLUMNS);
      const s = await state();
      expect(Object.keys(s).sort()).toEqual(STATE_COLUMNS);
      expect(s.m2LastSignal).toBe("unknown");
      expect(s.lastReminderAt).toBeNull();
    });
  }

  it("CURRENT BEHAVIOUR (D2 blind spot): recovery: 3 runs of HTTP 500, then M2 accepts on run 4 (rearmFail = Down transition + email); key accepted, sent once more as its designed repeat on run 5, then never re-sent", async () => {
    let failing = true;
    const status = () => (failing ? 500 : 200);
    for (let run = 1; run <= 3; run++) {
      const r = await routeRun({ m1: M1, m2: M2 }, status);
      expect(r.body).toMatchObject({ outcome: "ran", m2: "notAccepted", m1: "accepted", sequence: "rearmFail" });
    }
    expect((await key()).firstAcceptedAt).toBeNull();

    failing = false;
    const r4 = await routeRun({ m1: M1, m2: M2 }, status);
    // rearmFail: GET (Up) then /fail (Down): the Down transition is the email.
    expect(r4.body).toMatchObject({ outcome: "ran", sequence: "rearmFail", m2: "accepted", m1: "accepted" });
    expect(r4.body.counts.new).toBe(1);
    expect(r4.m2Requests.map((c) => c.kind)).toEqual(["success", "fail"]);
    const k = await key();
    expect(k.firstAcceptedAt).toBeInstanceOf(Date);
    expect(k.lastErrorCode).toBeNull();
    expect((await state()).m2LastSignal).toBe("fail");

    // Run 5: NOT silent. An accepted, still-open key is a pending REPEAT (plan.ts:33 does not filter on clearedAt), so it is
    // sent once more as rep=1 by design (B-I32 "first alert" then "repeat"): rearmFail again = a second Down transition/email.
    const r5 = await routeRun({ m1: M1, m2: M2 }, status);
    expect(r5.body).toMatchObject({ outcome: "ran", sequence: "rearmFail", m2: "accepted", m1: "accepted", counts: { new: 0, repeat: 1 } });
    expect(r5.m2Requests.map((c) => c.kind)).toEqual(["success", "fail"]);
    expect((await key()).repeatAcceptedAt).toBeInstanceOf(Date);

    // Runs 6-7: the key is not counted again and no rearm/Down transition is made. (failRefresh is a body-only /fail POST
    // to a check that is already Down: no transition, no email; send.ts:66-69.)
    for (let run = 6; run <= 7; run++) {
      const r = await routeRun({ m1: M1, m2: M2 }, status);
      expect(r.body).toMatchObject({ outcome: "ran", sequence: "failRefresh", m2: "accepted", m1: "accepted" });
      expect(r.body.counts).toMatchObject({ new: 0, repeat: 0 });
      expect(r.m2Requests.map((c) => c.kind)).toEqual(["fail"]);
      expect((await key()).firstAcceptedAt!.getTime()).toBe(k.firstAcceptedAt!.getTime());
    }
  });
});
