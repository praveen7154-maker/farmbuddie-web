// Two simulated farm days of the real master firmware (Motor repo,
// tools/farm_sim CAPTURE=, scenarios DS2 / DS3: programs, manual runs, valve
// switches, power cuts, low voltage, phase loss, dry run, overload, server
// link lost) through the server's own report, notification, failure and
// mirror code. The recording also holds what the motor and the valves really
// did ("truth") - the farmer's report has to say the same.
// New recordings: Motor/tools/e2e/make_fixtures.sh.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { buildDays, samplesOf, dayKey, dayStartMs, dayKeysBetween } from "../src/bridge/reports.js";
import { isPushWorthy, buildNotification } from "../src/bridge/pushNotifications.js";
import { createFailureDetector } from "../src/bridge/failureDetect.js";
import { createStatusThrottle } from "../src/bridge/statusThrottle.js";
import { valvesChangeKey } from "../src/bridge/valvesChange.js";

const load = (name) => gunzipSync(readFileSync(new URL(`./fixtures/firmware-days-${name}.jsonl.gz`, import.meta.url)))
  .toString().trim().split("\n").map((l) => JSON.parse(l)).filter((m) => m.t > 1_600_000_000_000);

// As reportStore.js reads a row.
const row = (m) => ({
  event_type: m.k, recorded_at: new Date(m.t), state: m.p.state, fault: m.p.fault, v: m.p.v, i: m.p.i,
  run_total_sec: m.p.run_total_sec, run_mode: m.p.run_mode, manual_stop: m.p.manual_stop, open: m.p.open, own: m.p.own,
  event: m.p.event, ts: m.p.ts, valve: m.p.valve, previous_valve: m.p.previous_valve
});

for (const name of ["auto", "manual"]) {
  const all = load(name);
  const msgs = all.filter((m) => m.k !== "truth");
  const truth = all.filter((m) => m.k === "truth");
  const endMs = all[all.length - 1].t;
  const spans = [];   // { start, end, open } while the motor really ran
  for (let k = 0; k < truth.length; k++) {
    if (truth[k].on) spans.push({ start: truth[k].t, end: k + 1 < truth.length ? truth[k + 1].t : endMs, open: truth[k].open });
  }
  const within = (d0, d1, want = () => true) => spans.filter(want).reduce((a, x) => a + Math.max(0, Math.min(x.end, d1) - Math.max(x.start, d0)), 0) / 1000;
  const snaps = msgs.filter((m) => m.k === "valves_status").map((m) => m.t);
  // Valves the installer mapped to Motor 2 are not in Motor 1's report.
  const own2 = BigInt(`0x${msgs.find((m) => m.k === "valves_status" && m.p.own)?.p.own["2"] || "0"}`);
  const motor2s = new Set(Array.from({ length: 64 }, (_, k) => k + 1).filter((v) => (own2 >> BigInt(v - 1)) & 1n));
  const days = buildDays({
    dayKeys: dayKeysBetween(dayKey(all[0].t), dayKey(endMs)),
    ...samplesOf(msgs.filter((m) => m.k === "motor1_status" || m.k === "valves_status").map(row), "1"),
    nowMs: endMs
  });

  test(`${name}: the report's run time is what the motor really ran, every day`, () => {
    assert.ok(days.length >= 2);
    for (const d of days) {
      const d0 = dayStartMs(d.day), real = within(d0, d0 + 86400000);
      assert.ok(Math.abs(d.runSec - real) <= Math.max(60, real * 0.02), `${d.day}: report ${d.runSec} s, really ${Math.round(real)} s`);
    }
  });

  test(`${name}: the report's watering per valve is what each valve really got`, () => {
    for (const d of days) {
      const d0 = dayStartMs(d.day);
      for (let v = 1; v <= 16; v++) {
        const real = within(d0, d0 + 86400000, (x) => x.open.includes(v));
        const got = d.valves.find((x) => x.valve === v)?.waterSec ?? 0;
        if (motor2s.has(v)) { assert.equal(got, 0, `valve ${v} is Motor 2's`); continue; }
        // Server link down: the report counts a valve open for 35 min after its last snapshot, no longer.
        let unseen = 0;
        for (let k = 0; k + 1 < snaps.length; k++) {
          const from = snaps[k] + 35 * 60000, to = snaps[k + 1];
          if (to > from) unseen += Math.max(0, Math.min(to, d0 + 86400000) - Math.max(from, d0)) / 1000;
        }
        assert.ok(got <= real + Math.max(60, real * 0.03) && got >= real - unseen - Math.max(60, real * 0.03),
          `${d.day} valve ${v}: report ${got} s, really ${Math.round(real)} s (${Math.round(unseen)} s without a snapshot)`);
      }
    }
  });

  test(`${name}: every alert that rings a phone has its own words`, () => {
    let n = 0;
    for (const m of msgs) {
      if (m.k !== "motor1_status" || m.p.event === undefined || !isPushWorthy(m.p)) continue;
      const text = buildNotification("hub", "1", m.p);
      assert.ok(text.title && text.body && !/New alert|undefined|null|NaN/.test(text.body), `event ${m.p.event}: "${text.body}"`);
      n++;
    }
    assert.ok(n >= 10, `${n} alerts`);
  });

  test(`${name}: no false failure in the failure log, few mirror writes`, () => {
    const det = createFailureDetector();
    const found = [];
    let clock = 0, writes = 0;
    const throttle = createStatusThrottle({ now: () => clock });
    let lastValves = null;
    for (const m of msgs) {
      clock = m.t;
      for (const f of det.onMessage("0001", m.k, m.p, m.t)) found.push(f);
      const field = m.p.event !== undefined ? null : { motor1_status: "motor1", health_health: "health" }[m.k];
      if (field && throttle.note("0001", "hub", field, m.p).write) { writes++; throttle.written("0001", throttle.pending("0001")); }
      if (m.k === "valves_status") { const key = valvesChangeKey(m.p); if (key !== lastValves) writes++; lastValves = key; }
    }
    const kinds = found.map((f) => f.kind);
    // What really happened: the master switched on once, units without power in
    // the cuts, the server link down. Nothing else (crash, freeze, memory, voltage).
    const happened = ["hub_reboot", "hub_silent", "node_online", "node_offline", "mesh_link_drops"];
    assert.deepEqual(kinds.filter((k) => !happened.includes(k)), [], JSON.stringify(found.filter((f) => !happened.includes(f.kind))));
    assert.ok(kinds.filter((k) => k === "hub_reboot").length <= 1, "one start of the master");
    const perDay = writes / ((endMs - all[0].t) / 86400000);
    // ~90 real changes a day (starts, stops, faults, valve switches) - a throttle
    // that writes every report makes 550+ of them, plus every valve snapshot.
    assert.ok(perDay < 300, `${Math.round(perDay)} Firestore writes a day`);
  });
}
