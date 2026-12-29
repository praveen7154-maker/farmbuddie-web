// node --test server/test  (from the repo root) - farm Reports.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDays, toSample, dayKey, dayStartMs, totalsOf, estimatedKw, runSessions, samplesOf } from "../src/bridge/reports.js";
import { createReportService, REPORT_VERSION } from "../src/bridge/reportService.js";

// Local (IST) wall-clock -> epoch ms.
const at = (day, hhmm) => dayStartMs(day) + (Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3))) * 60000;
const D1 = "2026-10-07";
const D2 = "2026-10-08";
const V = { r: 230, y: 228, b: 232 };
const OFF = { r: 0, y: 0, b: 0 };
const A = { r: 10, y: 10, b: 10 };
const status = (t, state, extra = {}) => ({
  event_type: "motor1_status", recorded_at: new Date(t), state: String(state), fault: String(extra.fault ?? 0),
  v: extra.v ?? V, i: extra.i ?? (state === 1 ? A : { r: 0, y: 0, b: 0 }),
  run_total_sec: extra.rt !== undefined ? String(extra.rt) : null, run_mode: extra.mode ?? null,
  manual_stop: extra.manualStop ? "true" : null, open: null
});
const valves = (t, hex) => ({ event_type: "valves_status", recorded_at: new Date(t), open: hex });

function scenario() {
  const rows = [];
  // Idle with power from 05:30, every 10 min.
  for (let m = 5 * 60 + 30; m < 6 * 60 + 10; m += 10) rows.push(status(dayStartMs(D1) + m * 60000, 0));
  // Scheduled cyclic run 06:10 - 07:10, every 2 min; trips on dry run.
  let rt = 1000;
  for (let m = 6 * 60 + 10; m < 7 * 60 + 10; m += 2) {
    rows.push(status(dayStartMs(D1) + m * 60000, 1, { mode: "schedule_cyclic", rt }));
    rt += 120;
  }
  rows.push(status(at(D1, "07:10"), 0, { fault: 1, rt }));
  // Fault stays 20 min, then cleared; idle with power until 09:00.
  for (let m = 7 * 60 + 20; m < 9 * 60; m += 10) rows.push(status(dayStartMs(D1) + m * 60000, 0, { fault: m < 7 * 60 + 30 ? 1 : 0, rt }));
  // Power cut 09:00 - 21:50 (still reporting every 10 min).
  for (let m = 9 * 60; m < 21 * 60 + 50; m += 10) rows.push(status(dayStartMs(D1) + m * 60000, 0, { v: OFF, rt }));
  rows.push(status(at(D1, "21:50"), 0, { rt }));
  // Manual night run from 22:00; the hub's reports stop (GSM down) until
  // 01:00 next day, when it's stopped - the lifetime counter says it ran 3h.
  rows.push(status(at(D1, "22:00"), 1, { mode: "manual", rt }));
  rows.push(status(at(D2, "01:00"), 0, { rt: rt + 3 * 3600 }));
  rows.push(status(at(D2, "01:10"), 0, { rt: rt + 3 * 3600 }));
  const vrows = [valves(at(D1, "06:09"), "1"), valves(at(D1, "06:40"), "2"), valves(at(D1, "07:10"), "0")];
  return { samples: rows.map(toSample), valveSamples: vrows.map(toSample) };
}

// reportStore.js edgeTimes() over an array of rows.
const edgeTimesOf = (rows, wall = () => Infinity) => async (farm, type, beforeMs, fromMs) => {
  const ts = rows.filter((r) => r.event_type === type && r.recorded_at.getTime() <= wall()).map((r) => r.recorded_at.getTime());
  return {
    before: beforeMs === null ? null : ts.filter((t) => t < beforeMs).at(-1) ?? null,
    after: fromMs === null ? null : ts.find((t) => t >= fromMs) ?? null
  };
};

test("day boundaries are India local days", () => {
  assert.equal(dayKey(Date.parse("2026-10-07T18:29:00Z")), "2026-10-07");
  assert.equal(dayKey(Date.parse("2026-10-07T18:31:00Z")), "2026-10-08");
  assert.equal(dayStartMs("2026-10-08"), Date.parse("2026-10-07T18:30:00Z"));
});

test("runs: start/end/mode/why it stopped, split at midnight", () => {
  const { samples, valveSamples } = scenario();
  const [d1, d2] = buildDays({ dayKeys: [D1, D2], samples, valveSamples, nowMs: at(D2, "12:00") });
  assert.equal(d1.sessions.length, 2);
  const [morning, night] = d1.sessions;
  assert.equal(morning.start, at(D1, "06:10"));
  assert.equal(morning.end, at(D1, "07:10"));
  assert.equal(morning.mode, "schedule_cyclic");
  assert.equal(morning.endReason, "fault");
  assert.equal(morning.faultCode, 1);
  assert.equal(night.start, at(D1, "22:00"));
  assert.equal(night.continuesAfter, true);
  assert.equal(night.durationSec, 2 * 3600);
  assert.equal(d1.runSec, 3600 + 2 * 3600);
  assert.equal(d1.starts, 2);

  assert.equal(d2.sessions.length, 1);
  assert.equal(d2.sessions[0].startedBefore, true);
  assert.equal(d2.sessions[0].end, at(D2, "01:00"));
  assert.equal(d2.sessions[0].endReason, "stopped");
  assert.equal(d2.runSec, 3600);
  assert.equal(d2.starts, 0);
});

test("valves: water time is open AND motor running", () => {
  const { samples, valveSamples } = scenario();
  const [d1] = buildDays({ dayKeys: [D1], samples, valveSamples, nowMs: at(D2, "12:00") });
  const v1 = d1.valves.find((v) => v.valve === 1);
  const v2 = d1.valves.find((v) => v.valve === 2);
  assert.equal(v1.openSec, 31 * 60);       // 06:09 - 06:40
  assert.equal(v1.waterSec, 30 * 60);      // motor from 06:10
  assert.equal(v2.waterSec, 30 * 60);      // 06:40 - 07:10
  assert.equal(d1.waterSec, 60 * 60);
});

test("3-phase power hours, faults and voltage", () => {
  const { samples, valveSamples } = scenario();
  const [d1] = buildDays({ dayKeys: [D1], samples, valveSamples, nowMs: at(D2, "12:00") });
  // 05:30-09:00 and 21:50-24:00 (night run carries power through the gap? no:
  // power spans are capped at 12 min after the last report) -> 05:30-09:00 + 21:50-22:12
  assert.equal(d1.powerSpans[0][0], at(D1, "05:30"));
  assert.equal(d1.powerSpans[0][1], at(D1, "09:00"));
  assert.equal(d1.faults.length, 1);
  assert.deepEqual(d1.faults[0], { code: 1, count: 1, downtimeSec: 20 * 60 });
  assert.equal(d1.faultEvents[0].t, at(D1, "07:10"));
  assert.equal(d1.voltage[6].avg, 230);
  assert.equal(d1.voltage[12], null);      // power cut
  assert.ok(d1.kwh > 0);
});

test("energy estimate is 3 x Vph x I x PF", () => {
  const kw = estimatedKw({ v: [230, 230, 230], i: [10, 10, 10] });
  assert.equal(Math.round(kw * 100) / 100, 5.52);
});

test("a run still going, and a gap with no counter (motor node)", () => {
  const now = at(D1, "10:01");
  const live = [toSample(status(at(D1, "10:00"), 1, { mode: "manual" }))];
  assert.equal(runSessions(live, now)[0].endReason, "running");
  const gap = [
    toSample({ ...status(at(D1, "10:00"), 1), event_type: "motor2_status" }),
    toSample({ ...status(at(D1, "11:00"), 0), event_type: "motor2_status" })
  ];
  const s = runSessions(gap, at(D1, "12:00"))[0];
  assert.equal(s.endReason, "no_data");
  assert.equal(s.end - s.start, 5 * 60000);
});

// The server link down 06:06 - 06:40 in a program: 1 -> 2 at 06:10, -> 3 at
// 06:20, over at 06:30. Alerts wait in the hub and arrive at 06:40 together.
const outage = ({ clockOff = 0, endRt = 1000 + 30 * 60, more = [] } = {}) => {
  const ts = (t) => String(Math.round((t + clockOff) / 1000));
  const live = (t, state, rt, extra = {}) => ({ ...status(t, state, { rt, mode: "schedule_valve_cyclic", ...extra }), ts: ts(t) });
  const snap = (t, hex) => ({ ...valves(t, hex), ts: ts(t) });
  const alert = (t, event, valve, prev, state) => ({
    event_type: "motor1_status", recorded_at: new Date(at(D1, "06:40")), state: String(state), fault: "0", v: V, i: null,
    run_total_sec: null, run_mode: null, manual_stop: null, open: null, event: String(event), ts: ts(t), valve: String(valve), previous_valve: prev ? String(prev) : null
  });
  const rows = [live(at(D1, "05:55"), 0, 1000), snap(at(D1, "06:00"), "1"), live(at(D1, "06:00"), 1, 1000), live(at(D1, "06:02"), 1, 1120),
    live(at(D1, "06:04"), 1, 1240), live(at(D1, "06:06"), 1, 1360),
    alert(at(D1, "06:10"), 41, 2, 1, 1), alert(at(D1, "06:20"), 41, 3, 2, 1), alert(at(D1, "06:30"), 46, 3, 0, 0),
    ...more, live(at(D1, "06:40") + 1000, 0, endRt), snap(at(D1, "06:40") + 1000, "0")];
  return buildDays({ dayKeys: [D1], ...samplesOf(rows, "1"), nowMs: at(D2, "12:00") })[0];
};

for (const clockOff of [0, -5 * 60000, 7 * 60000]) {
  test(`server link lost in a program: the report has the whole run and every valve (hub clock ${clockOff / 60000} min off)`, () => {
    const d = outage({ clockOff });
    assert.equal(d.sessions.length, 1);
    assert.equal(d.starts, 1);
    assert.ok(Math.abs(d.runSec - 30 * 60) <= 2, `${d.runSec} s`);
    assert.equal(d.sessions[0].endReason, "stopped");
    assert.deepEqual(d.valves.map((v) => v.valve), [1, 2, 3]);
    for (const v of d.valves) assert.ok(Math.abs(v.waterSec - 600) <= 2, `valve ${v.valve}: ${v.waterSec} s`);
    assert.equal(d.sessions[0].avgA, 10);                       // alerts carry no current: not 0 A
    assert.ok(Math.abs(d.kwh - 5.52 / 2) < 0.05, `${d.kwh} kWh`);
  });
}

test("server link lost: the run counter decides, not the gap", () => {
  // It says 12 min: stopped by itself somewhere in the gap.
  const d = outage({ endRt: 1000 + 12 * 60 });
  assert.ok(Math.abs(d.runSec - 12 * 60) <= 2, `${d.runSec} s`);
  // The hub restarted and its counter went back: at most 5 min per gap, nothing made up.
  const e = outage({ endRt: 10 });
  assert.ok(e.runSec >= 6 * 60 && e.runSec <= 6 * 60 + 4 * 60 + 2 * 5 * 60, `${e.runSec} s`);
});

test("link back during the run: an alert first, then the status with the counter", () => {
  const live = (t, state, rt) => ({ ...status(t, state, { rt }), ts: String(t / 1000) });
  const back = at(D1, "06:40");
  const rows = [live(at(D1, "06:00"), 1, 1000),
    { ...live(back, 1, 0), run_total_sec: null, i: null, event: "49", valve: "11", ts: String(at(D1, "06:10") / 1000) },
    live(back + 500, 1, 1000 + 2399), live(at(D1, "06:42"), 1, 1000 + 2520), live(at(D1, "06:43"), 0, 1000 + 2580)];
  const { samples } = samplesOf(rows, "1");
  const s = runSessions(samples, at(D2, "12:00"));
  assert.equal(s.length, 1);
  assert.equal(s[0].end - s[0].start, 43 * 60000);
  assert.equal(s[0].endReason, "stopped");
});

test("alerts that come at once stay where they are", () => {
  const live = (t, state) => ({ ...status(t, state), ts: String(Math.round(t / 1000)) });
  const t = at(D1, "06:00");
  const rows = [live(t, 1), { ...live(t + 20000, 1), event: "49", valve: "1", ts: String(t / 1000 + 2), i: null }, live(t + 120000, 0),
    { ...live(t + 200000, 0), event: "18", ts: "0", i: null }];
  assert.deepEqual(samplesOf(rows, "1").samples.map((s) => s.t), [t, t + 20000, t + 120000, t + 200000]);
});

test("totals add up across days", () => {
  const { samples, valveSamples } = scenario();
  const days = buildDays({ dayKeys: [D1, D2], samples, valveSamples, nowMs: at(D2, "12:00") });
  const t = totalsOf(days);
  assert.equal(t.runSec, 4 * 3600);
  assert.equal(t.starts, 2);
  assert.equal(t.faults, 1);
  assert.deepEqual(t.valves.map((v) => v.valve), [1, 2]);
});

test("service: saved days are reused, finished days are saved, today is live", async () => {
  const { samples, valveSamples } = scenario();
  const raw = [...samples, ...valveSamples].map((s) => ({
    event_type: s.type, recorded_at: new Date(s.t), state: s.state === null ? null : String(s.state),
    fault: String(s.fault), v: { r: s.v[0], y: s.v[1], b: s.v[2] }, i: { r: s.i[0], y: s.i[1], b: s.i[2] },
    run_total_sec: s.runTotal === null ? null : String(s.runTotal), run_mode: s.mode, manual_stop: null, open: s.open
  })).sort((a, b) => a.recorded_at - b.recorded_at);
  const savedRows = new Map();
  let rawQueries = 0;
  let clock = Infinity;
  const wall = () => clock;   // what the server has received by now
  const store = {
    async samples(farm, types, from, to) {
      rawQueries++;
      return raw.filter((r) => types.includes(r.event_type) && r.recorded_at >= from && r.recorded_at < to && r.recorded_at.getTime() <= wall());
    },
    edgeTimes: edgeTimesOf(raw, () => wall()),
    async savedDays(farm, motor, keys) { return new Map(keys.filter((k) => savedRows.has(k)).map((k) => [k, savedRows.get(k)])); },
    async saveDays(farm, motor, days) { for (const d of days) savedRows.set(d.day, d); },
    async activeMotors() { return [{ farmId: "0001", motor: "1" }]; }
  };
  const svc = createReportService({ store, now: () => at(D2, "12:00"), log: { log() {}, error() {} } });
  const r1 = await svc.getReport("0001", "1", D1, D2);
  assert.equal(r1.days.length, 2);
  assert.equal(r1.totals.runSec, 4 * 3600);
  await new Promise((r) => setImmediate(r));
  assert.ok(savedRows.has(D1) && !savedRows.has(D2));   // today isn't saved
  assert.equal(savedRows.get(D1).v, REPORT_VERSION);
  rawQueries = 0;
  const r2 = await svc.getReport("0001", "1", D1, D1);
  assert.equal(rawQueries, 0);                           // came from report_days
  assert.equal(r2.days[0].runSec, r1.days[0].runSec);
  // A day saved by an older version is computed again - except the oldest
  // raw day, whose rows are already being deleted.
  const outdated = () => savedRows.set(D1, { ...savedRows.get(D1), v: 1, runSec: 5 });
  outdated();
  assert.equal((await svc.getReport("0001", "1", D1, D1)).days[0].runSec, 3 * 3600);   // alone: the run over midnight too
  await new Promise((r) => setImmediate(r));
  assert.equal(savedRows.get(D1).runSec, 3 * 3600);
  outdated();
  const old = createReportService({ store, now: () => at(D1, "12:00") + 15 * 86400000, log: { log() {}, error() {} } });
  assert.equal((await old.getReport("0001", "1", D1, D1)).days[0].runSec, 5);
  // Just after midnight, the night run's server link still down: shown, not saved yet.
  savedRows.clear();
  clock = at(D2, "00:30");
  const night = createReportService({ store, now: () => clock, log: { log() {}, error() {} } });
  assert.equal((await night.getReport("0001", "1", D1, D1)).days[0].runSec, 3600 + 300);
  await night.rollUp();
  assert.ok(!savedRows.has(D1));
  clock = at(D2, "03:30");
  await night.rollUp();
  assert.equal(savedRows.get(D1).runSec, 3 * 3600);
  assert.throws(() => svc.parseRange({ from: "2026-10-09", to: "2026-10-08" }), /after/);
  assert.throws(() => svc.parseRange({ from: "2026-01-01", to: "2026-10-08" }), /At most/);
});

test("valve -> motor map: each motor's report gets only its own valves", async () => {
  // Motor 1 runs 06:00-07:00 on valve 1; Motor 2 runs 08:00-09:00 on valve
  // 3, which an installer mapped to it ("own": {"2": "4"} = valve 3).
  const s1 = (t, state) => ({ ...status(t, state), event_type: "motor1_status" });
  const s2 = (t, state) => ({ ...status(t, state), event_type: "motor2_status" });
  const vm = (t, hex, own) => ({ event_type: "valves_status", recorded_at: new Date(t), open: hex, own });
  const raw = [];
  for (let m = 6 * 60; m <= 7 * 60; m += 2) raw.push(s1(dayStartMs(D1) + m * 60000, m < 7 * 60 ? 1 : 0));
  for (let m = 8 * 60; m <= 9 * 60; m += 2) raw.push(s2(dayStartMs(D1) + m * 60000, m < 9 * 60 ? 1 : 0));
  for (let m = 6 * 60; m < 7 * 60; m += 5) raw.push(vm(dayStartMs(D1) + m * 60000, "1", { 2: "4" }));
  for (let m = 8 * 60; m < 9 * 60; m += 5) raw.push(vm(dayStartMs(D1) + m * 60000, "4", { 2: "4" }));
  raw.sort((a, b) => a.recorded_at - b.recorded_at);
  const store = {
    async samples(farm, types, from, to) {
      return raw.filter((r) => types.includes(r.event_type) && r.recorded_at >= from && r.recorded_at < to);
    },
    edgeTimes: edgeTimesOf(raw),
    async savedDays() { return new Map(); },
    async saveDays() {},
    async activeMotors() { return []; }
  };
  const svc = createReportService({ store, now: () => at(D2, "12:00"), log: { log() {}, error() {} } });
  const m1 = await svc.getReport("0001", "1", D1, D1);
  const m2 = await svc.getReport("0001", "2", D1, D1);
  assert.deepEqual(m1.totals.valves.map((v) => v.valve), [1]);
  assert.deepEqual(m2.totals.valves.map((v) => v.valve), [3]);
  assert.ok(m2.totals.valves[0].waterSec >= 55 * 60);   // open while Motor 2 ran
  // No map: every valve stays Motor 1's, a motor node gets none (as before).
  const plain = raw.map((r) => (r.event_type === "valves_status" ? { ...r, own: null } : r));
  store.samples = async (farm, types, from, to) =>
    plain.filter((r) => types.includes(r.event_type) && r.recorded_at >= from && r.recorded_at < to);
  const p1 = await svc.getReport("0001", "1", D1, D1);
  const p2 = await svc.getReport("0001", "2", D1, D1);
  assert.deepEqual(p1.totals.valves.map((v) => v.valve), [1, 3]);
  assert.deepEqual(p2.totals.valves, []);
});

// The motor on for days (48 h and more), the hub's run counter with it.
test("a run over several midnights, also with the server link gone for over a day in it", async () => {
  const days = ["2026-10-06", "2026-10-07", "2026-10-08", "2026-10-09", "2026-10-10"];
  const t0 = dayStartMs(days[0]);
  const HOUR = 3600000;
  const run = async (onH, hours, quietFromH = 0, quietToH = 0, fault = 0) => {
    const raw = [];
    let rt = 1000;
    for (let m = 0; m < 5 * 1440; m += 2) {
      const h = m / 60, on = h >= onH && h < onH + hours;
      if (on) rt += 120;
      if (h >= quietFromH && h < quietToH) continue;
      raw.push(status(t0 + m * 60000, on ? 1 : 0, { rt, mode: on ? "manual" : null, fault: h === onH + hours ? fault : 0 }));
    }
    let clock = 0;
    const savedRows = new Map();
    const store = {
      async samples(farm, types, from, to) { return raw.filter((r) => types.includes(r.event_type) && r.recorded_at >= from && r.recorded_at < to && r.recorded_at.getTime() <= clock); },
      edgeTimes: edgeTimesOf(raw, () => clock),
      async savedDays(farm, motor, keys) { return new Map(keys.filter((k) => savedRows.has(k)).map((k) => [k, savedRows.get(k)])); },
      async saveDays(farm, motor, ds) { for (const d of ds) savedRows.set(d.day, d); },
      async activeMotors(from, to) { return raw.some((r) => r.recorded_at >= from && r.recorded_at < to && r.recorded_at.getTime() <= clock) ? [{ farmId: "0001", motor: "1" }] : []; }
    };
    const svc = createReportService({ store, now: () => clock, log: { log() {}, error() {} } });
    // Hour after hour as on the server, nobody opening Reports.
    for (clock = t0 + HOUR / 2; clock < t0 + 5 * 24 * HOUR; clock += HOUR) await svc.rollUp();
    const saved = days.slice(0, 4).map((d) => savedRows.get(d));
    clock = t0 + 5 * 24 * HOUR - HOUR;
    const opened = (await svc.getReport("0001", "1", days[0], days[3])).days;
    for (const list of [saved, opened]) {
      assert.deepEqual(list.map((d) => d.runSec / 3600), opened.map((d) => d.runSec / 3600));
      assert.ok(list.every((d) => !d.open));
    }
    return opened;
  };
  const hoursOf = (ds) => ds.map((d) => Math.round(d.runSec / 360) / 10);   // the reports come every 2 min
  const starts = (ds) => ds.map((d) => d.starts);
  for (const [name, quiet] of [["no outage", []], ["10 h", [30, 40]], ["26 h: a whole day with no message", [22, 50]]]) {
    const ds = await run(20, 50, ...quiet);
    assert.deepEqual(hoursOf(ds), [4, 24, 22, 0], name);
    assert.deepEqual(starts(ds), [1, 0, 0, 0], name);
    assert.deepEqual(ds.map((d) => d.sessions.map((x) => x.endReason)), [[null], [null], ["stopped"], []], name);
    assert.ok(ds.slice(0, 3).every((d) => d.hasData), name);
  }
  const dry = await run(20, 72, 0, 0, 1);
  assert.deepEqual(hoursOf(dry), [4, 24, 24, 20]);
  assert.equal(dry[3].sessions[0].endReason, "fault");
  // It stopped inside the outage: the counter says how long it ran.
  assert.deepEqual(hoursOf(await run(20, 20, 22, 50)), [4, 16, 0, 0]);
});
