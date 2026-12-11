import { test } from "node:test";
import assert from "node:assert/strict";
import { analyseVoltage } from "../src/bridge/voltageCheck.js";
import { createFailureDetector } from "../src/bridge/failureDetect.js";

// Farm 0002, Motor 2 (Dec 2026): ~230 V, now and then one phase reading ~400 V
// (phase-to-phase) for one status, under the trip delay - no fault, but wrong.
const T0 = Date.parse("2026-12-11T06:00:00Z");
const row = (min, r, y, b) => ({ at: T0 + min * 60000, v: [r, y, b] });

test("report: one-phase ~1.73x jumps are spikes, and differ from Motor 1 at the same moment", () => {
  const m2 = [];
  const m1 = [];
  for (let k = 0; k < 30; k++) {
    m1.push(row(k, 231, 230, 229));
    m2.push(k === 10 || k === 20 ? row(k, 232, 398, 230) : row(k, 232, 231, 230));
  }
  const a = analyseVoltage(m2, m1);
  assert.deepEqual(a.med, [232, 231, 230]);
  assert.equal(a.spikes.length, 2);
  assert.equal(a.spikes[0].phase, 1);                 // Y
  assert.equal(a.spikes[0].allPhases, false);
  assert.ok(a.spikes[0].ratio > 1.55 && a.spikes[0].ratio < 1.9, "the phase-to-phase signature");
  assert.equal(a.compared, 30);
  assert.equal(a.differ, 2);
  assert.equal(a.worst.v, 398);
  assert.equal(a.worst.m, 230);
});

test("report: a steady supply has no spikes; a real surge lifts every phase", () => {
  const ok = Array.from({ length: 20 }, (_, k) => row(k, 230, 231, 229));
  assert.equal(analyseVoltage(ok, ok).spikes.length, 0);
  const surge = [...ok, row(21, 300, 302, 299)];
  const a = analyseVoltage(surge, null);
  assert.equal(a.spikes.length, 1);
  assert.equal(a.spikes[0].allPhases, true);
  // An outage (0 V) is not a spike, and doesn't count against Motor 1.
  assert.equal(analyseVoltage([...ok, row(22, 0, 0, 0)], ok).spikes.length, 0);
});

const status = (r, y, b) => ({ state: 0, fault: 0, ts: 1790000000, v: { r, y, b }, i: { r: 0, y: 0, b: 0 } });

test("live: the first spike is a voltage_spike row at once, then at most one an hour with the count", () => {
  const d = createFailureDetector();
  const found = [];
  const feed = (min, p) => {
    for (const x of d.onMessage("0002", "motor2_status", p, T0 + min * 60000)) found.push({ min, x });
  };
  for (let k = 0; k < 6; k++) feed(k, status(232, 231, 230));
  feed(6, status(232, 400, 230));
  assert.equal(found.length, 1);
  assert.equal(found[0].x.unit, "MOTOR_2");
  assert.equal(found[0].x.kind, "voltage_spike");
  assert.deepEqual(found[0].x.detail, { phase: "Y", v: 400, normal: 231, ratio: 1.73, all_phases: false, times: 1 });
  // More spikes within the hour: no new rows.
  for (let k = 7; k < 60; k++) feed(k, k % 5 === 0 ? status(232, 399, 230) : status(232, 231, 230));
  assert.equal(found.length, 1);
  // The next one after an hour: one row counting all of them.
  feed(70, status(232, 401, 230));
  assert.equal(found.length, 2);
  assert.equal(found[1].x.detail.times, 11);
  // Motor 1 (the hub's own) is checked the same way, as MOTOR_1.
  for (let k = 0; k < 6; k++) feed(k, status(230, 230, 230));
  const m1 = d.onMessage("0002", "motor1_status", status(230, 230, 230), T0);
  assert.equal(m1.filter((x) => x.kind === "voltage_spike").length, 0);
});

test("live: no spike before a normal is known, and none for a steady supply", () => {
  const d = createFailureDetector();
  const kinds = [];
  for (let k = 0; k < 3; k++) for (const x of d.onMessage("0003", "motor3_status", status(400, 400, 400), T0 + k * 60000)) kinds.push(x.kind);
  for (let k = 3; k < 40; k++) for (const x of d.onMessage("0003", "motor3_status", status(231, 230, 229), T0 + k * 60000)) kinds.push(x.kind);
  assert.equal(kinds.filter((k) => k === "voltage_spike").length, 0);
});
