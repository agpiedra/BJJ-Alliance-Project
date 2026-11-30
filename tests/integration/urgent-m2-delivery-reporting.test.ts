import "dotenv/config";
import { randomUUID } from "node:crypto";
import { getTestPrismaClient } from "../helpers/test-db";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GenerationAlertReport } from "../../src/lib/dues/monthly-generation-alerts";

/**
 * D2 policy (docs/dues/URGENT-M2-DELIVERY-POLICY-PROPOSAL.md, approved for local implementation): a run that owed M2 content
 * and did not get it delivered — or could not record the delivery — reports a fault on M1 in the SAME run. This replaces the
 * 1c5769c characterization (M1 stayed green). Terms:
 *  - sent: at least one HTTP request for the alert `/fail` left the process;
 *  - accepted by Healthchecks: HTTP 200 to that `/fail` (`failAccepted`);
 *  - acceptance persisted: `recordOutcome` committed `firstAcceptedAt` / `repeatAcceptedAt` / `lastReminderAt`.
 * Retry and duplicate semantics are unchanged: owed keys are re-sent every run until accepted AND persisted.
 */
const { handleUrgentMonitorRequest } = await import("../../src/lib/monitoring/urgent/run");
const store = await import("../../src/lib/monitoring/urgent/store");
const { prisma: appPrisma } = await import("../../src/lib/prisma");
type Deps = Parameters<typeof handleUrgentMonitorRequest>[1];

const prisma = getTestPrismaClient();
const M1 = "https://hc.example/monitor-check";
const M2 = "https://hc.example/new-check";
const SUPPORTED = "0 */3 * * *";
const SECRET = "d2-reporting-test-secret";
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
const withA: Deps["detect"] = async () => ({
  report: okReport({ newMonthAtRisk: [A] }),
  atRisk: { "org-a:2031-11": { onsetNotBefore: "2031-11-01T21:00:00.000Z", evidenceAt: "2031-11-01T21:00:00.000Z" } },
});
const clean: Deps["detect"] = async () => ({ report: okReport(), atRisk: {} });

type Kind = "success" | "fail";
type Call = { check: "M1" | "M2"; kind: Kind; body?: string };
/** Fake Healthchecks: M1 always 200; each M2 request gets `m2(kind)` (null = timeout / network error). */
function fakeHc(m2: (kind: Kind) => number | null) {
  const calls: Call[] = [];
  const request: Deps["request"] = async (url, init) => {
    const call: Call = { check: url.startsWith(M1) ? "M1" : "M2", kind: url.endsWith("/fail") ? "fail" : "success", body: init.body };
    calls.push(call);
    return call.check === "M1" ? 200 : m2(call.kind);
  };
  return { calls, request };
}
const status = (n: number | null) => () => n;

type Opts = { urls?: Deps["urls"]; detect?: Deps["detect"]; schedule?: string | null; store?: Deps["store"] };
async function routeRun(m2: (kind: Kind) => number | null, o: Opts = {}) {
  await prisma.$executeRaw`UPDATE "MonitorState" SET "lastRunEndedAt" = NULL WHERE id = 1`;
  const hc = fakeHc(m2);
  const res = await handleUrgentMonitorRequest(new Request("http://localhost/x", { headers: { authorization: `Bearer ${SECRET}` } }), {
    db: appPrisma,
    detect: o.detect ?? withA,
    scheduleExpr: () => (o.schedule === undefined ? SUPPORTED : o.schedule),
    urls: o.urls ?? { m1: M1, m2: M2 },
    request: hc.request,
    sleep: async () => undefined,
    elapsedMs: () => 0,
    newLeaseId: () => randomUUID(),
    ...(o.store ? { store: o.store } : {}),
  });
  const body = (await res.json()) as {
    ok: boolean; outcome: string; sequence?: string; m2?: string; m1?: string; faults?: string[]; counts?: { new: number; repeat: number }; acceptanceRecorded?: boolean;
  };
  const m1 = hc.calls.filter((c) => c.check === "M1");
  return { body, m2Requests: hc.calls.filter((c) => c.check === "M2"), m1, m1Kinds: m1.map((c) => c.kind) };
}

const key = () => prisma.urgentAlertKey.findUnique({ where: { key: KEY } });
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

/** Expect M1 /fail whose body names exactly these parts (in order). */
function expectM1Fault(r: Awaited<ReturnType<typeof routeRun>>, parts: string[]) {
  expect(r.body.faults).toEqual(parts);
  expect(r.m1Kinds).toEqual(["fail"]);
  expect(r.m1[0].body!.startsWith(`MON ${parts.join(" ")} | r=`)).toBe(true);
  expect(Buffer.byteLength(r.m1[0].body!, "utf8")).toBeLessThanOrEqual(100);
}
function expectM1Green(r: Awaited<ReturnType<typeof routeRun>>) {
  expect(r.body.faults).toEqual([]);
  expect(r.m1Kinds).toEqual(["success"]);
}

describe("D2: undelivered M2 content is reported on M1 in the same run", () => {
  type Case = { name: string; m2: (k: Kind) => number | null; urls?: Deps["urls"]; signal?: "success"; part: string; m2Code: string; m2Requests: Kind[] };
  const CASES: Case[] = [
    { name: "M2 URL not configured", m2: status(200), urls: { m1: M1 }, part: "m2=notConfigured", m2Code: "notConfigured", m2Requests: [] },
    // m2LastSignal unknown → rearmFail; the success ping fails, so the alert /fail is never SENT (send.ts:75).
    { name: "failed rearm: 404 on the success ping", m2: status(404), part: "m2=rearm:notAccepted", m2Code: "notAccepted", m2Requests: ["success"] },
    { name: "failed rearm: 429 on the success ping", m2: status(429), part: "m2=rearm:rateLimited", m2Code: "rateLimited", m2Requests: ["success"] },
    { name: "failed rearm: 5xx twice on the success ping", m2: status(503), part: "m2=rearm:notAccepted", m2Code: "notAccepted", m2Requests: ["success", "success"] },
    { name: "failed rearm: timeout twice on the success ping", m2: status(null), part: "m2=rearm:notAccepted", m2Code: "notAccepted", m2Requests: ["success", "success"] },
    // m2LastSignal success → plain `fail`: the alert IS sent but not accepted.
    { name: "/fail sent, 404", m2: status(404), signal: "success", part: "m2=notAccepted", m2Code: "notAccepted", m2Requests: ["fail"] },
    { name: "/fail sent, 429", m2: status(429), signal: "success", part: "m2=rateLimited", m2Code: "rateLimited", m2Requests: ["fail"] },
    { name: "/fail sent, 5xx twice", m2: status(500), signal: "success", part: "m2=notAccepted", m2Code: "notAccepted", m2Requests: ["fail", "fail"] },
    { name: "/fail sent, timeout twice (Healthchecks may have recorded it: a later duplicate is possible)", m2: status(null), signal: "success", part: "m2=notAccepted", m2Code: "notAccepted", m2Requests: ["fail", "fail"] },
    { name: "rearm accepted, then /fail 500 twice", m2: (k) => (k === "success" ? 200 : 500), part: "m2=notAccepted", m2Code: "notAccepted", m2Requests: ["success", "fail", "fail"] },
  ];
  for (const c of CASES) {
    it(`${c.name}: M1 /fail [${c.part}], key stays owed, the next run re-sends and stays red`, async () => {
      if (c.signal) await prisma.monitorState.update({ where: { id: 1 }, data: { m2LastSignal: c.signal } });
      const r1 = await routeRun(c.m2, { urls: c.urls });
      expect(r1.body).toMatchObject({ ok: true, outcome: "ran", m2: c.m2Code, acceptanceRecorded: true });
      expect(r1.m2Requests.map((x) => x.kind)).toEqual(c.m2Requests);
      expectM1Fault(r1, [c.part]);
      expect((await key())!.firstAcceptedAt).toBeNull();
      // Retry semantics unchanged: still owed, counted new again, M1 still red.
      const r2 = await routeRun(c.m2, { urls: c.urls });
      expect(r2.body.counts!.new).toBe(1);
      expect(r2.m1Kinds).toEqual(["fail"]);
      expect((await key())!.firstAcceptedAt).toBeNull();
    });
  }

  it("recovery: two failing runs are red; the run whose /fail is accepted and persisted turns M1 green; the later repeat and refreshes stay green", async () => {
    let failing = true;
    const m2 = () => (failing ? 500 : 200);
    for (let i = 0; i < 2; i++) expectM1Fault(await routeRun(m2), ["m2=rearm:notAccepted"]);
    failing = false;
    const r3 = await routeRun(m2);
    expect(r3.body).toMatchObject({ sequence: "rearmFail", m2: "accepted", counts: { new: 1 } });
    expectM1Green(r3);
    expect((await key())!.firstAcceptedAt).toBeInstanceOf(Date);
    const r4 = await routeRun(m2); // the designed repeat (unchanged)
    expect(r4.body).toMatchObject({ m2: "accepted", counts: { new: 0, repeat: 1 } });
    expectM1Green(r4);
    const r5 = await routeRun(m2); // body refresh only
    expect(r5.body.sequence).toBe("failRefresh");
    expectM1Green(r5);
  });

  it("no false green: the finding clears before delivery, the key is still owed, M1 stays red until it is delivered", async () => {
    let failing = true;
    const m2 = () => (failing ? 500 : 200);
    expectM1Fault(await routeRun(m2), ["m2=rearm:notAccepted"]);
    const r2 = await routeRun(m2, { detect: clean });
    expect((await key())!.clearedAt).toBeInstanceOf(Date);
    expect(r2.body.counts!.new).toBe(1); // still owed: planM2 ignores clearedAt for unaccepted keys
    expectM1Fault(r2, ["m2=rearm:notAccepted"]);
    failing = false;
    const r3 = await routeRun(m2, { detect: clean });
    expect(r3.body).toMatchObject({ m2: "accepted" });
    expectM1Green(r3);
  });

  it("acceptance-write failure: Healthchecks accepted but the write failed → M1 /fail [ack=unrecorded]; next run re-sends (possible duplicate, by design) and turns green once persisted", async () => {
    const r1 = await routeRun(status(200), { store: { recordOutcome: async () => { throw new Error("db down"); } } });
    expect(r1.body).toMatchObject({ outcome: "ran", m2: "accepted", acceptanceRecorded: false });
    expectM1Fault(r1, ["ack=unrecorded"]);
    expect((await key())!.firstAcceptedAt).toBeNull();
    const r2 = await routeRun(status(200));
    expect(r2.body).toMatchObject({ m2: "accepted", counts: { new: 1 }, acceptanceRecorded: true });
    expect(r2.m2Requests.map((x) => x.kind)).toContain("fail"); // the re-send: a second email is possible
    expectM1Green(r2);
    expect((await key())!.firstAcceptedAt).toBeInstanceOf(Date);
  });

  it("delivery failure AND write failure in one run: both parts", async () => {
    const r = await routeRun(status(404), { store: { recordOutcome: async () => { throw new Error("db down"); } } });
    expectM1Fault(r, ["m2=rearm:notAccepted", "ack=unrecorded"]);
  });

  it("no-alert runs: M2 configured and nothing owed → green; nothing owed but M2 unconfigured → red", async () => {
    const r1 = await routeRun(status(200), { detect: clean });
    expect(r1.body.sequence).toBe("success");
    expectM1Green(r1);
    expectM1Green(await routeRun(status(200), { detect: clean }));
    expectM1Fault(await routeRun(status(200), { detect: clean, urls: { m1: M1 } }), ["m2=notConfigured"]);
  });

  it("a failed success-only ping (nothing owed) does NOT fail M1: no alert content is lost, the next owed run re-arms", async () => {
    const r1 = await routeRun(status(500), { detect: clean });
    expect(r1.body).toMatchObject({ sequence: "success", m2: "notAccepted" });
    expectM1Green(r1);
  });

  it("coexists with existing faults: schedule fault first, then the delivery part", async () => {
    const r = await routeRun(status(404), { schedule: null });
    expect(r.body.faults![0]).toBe("schedule=missing");
    expect(r.body.faults).toContain("m2=rearm:notAccepted");
    expectM1Fault(r, r.body.faults!);
  });

  it("existing fault with M2 delivering: unchanged (only the schedule part)", async () => {
    expectM1Fault(await routeRun(status(200), { schedule: null }), ["schedule=missing"]);
  });

  it("lease lost at the acceptance write: M1 never gets success (D2 alone: /fail ack=unrecorded; with D3: no M1, outcome leaseLost)", async () => {
    const stealThenRecord: Deps["store"] = {
      recordOutcome: async (db, leaseId, o) => {
        await prisma.$executeRaw`UPDATE "MonitorState" SET "leaseId" = 'other-run' WHERE id = 1`;
        return store.recordOutcome(db, leaseId, o);
      },
    };
    const r = await routeRun(status(200), { store: stealThenRecord });
    expect(r.m1Kinds).not.toContain("success");
    expect(["ran", "leaseLost"]).toContain(r.body.outcome);
    if (r.body.outcome === "ran") expectM1Fault(r, ["ack=unrecorded"]);
    else expect(r.m1).toEqual([]);
    expect((await key())!.firstAcceptedAt).toBeNull();
    await prisma.$executeRaw`UPDATE "MonitorState" SET "leaseId" = NULL WHERE id = 1`;
  });
});
