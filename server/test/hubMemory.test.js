import test from "node:test";
import assert from "node:assert/strict";
import { batterySleepLine, memoryNote, closedBy, gsmSendLine, damageLine, damageMsgs, damageSummary, sentName } from "../src/bridge/hubMemory.js";

test("memory: only a V1 board before 1.0.15 gets the correction", () => {
  const h = { board: "v1", fw_version: "1.0.14", free_heap: 95744, min_free_heap: 47492, max_alloc_heap: 42996 };
  assert.equal(memoryNote(h), "   (V1 before 1.0.15 counts ~43 kB too much: really about 53 kB free, lowest 4 kB)");
  assert.equal(memoryNote({ ...h, fw_version: "1.0.15" }), "");
  assert.equal(memoryNote({ ...h, fw_version: "1.1.0" }), "");
  assert.equal(memoryNote({ ...h, board: "v2-s3" }), "");
  assert.equal(memoryNote({ ...h, fw_version: undefined }), "");
  assert.equal(memoryNote({ board: "v1", fw_version: "1.0.9" }), "");
  assert.match(memoryNote({ ...h, min_free_heap: undefined }), /about 53 kB free\)$/);
});

test("what ended the session, in words", () => {
  assert.equal(closedBy({ by: "server" }), "the server ended it");
  assert.match(closedBy({ by: "modem", code: 1 }), /other end/);
  assert.match(closedBy({ by: "modem", code: 99 }), /modem reported/);
  assert.equal(closedBy({ by: "tls", code: 0x7780 }), "the server got damaged data from the master");
  assert.equal(closedBy({ by: "tls", code: 0x7180 }), "damaged data received");
  assert.match(closedBy({ by: "tls", code: 0x7f00 }), /out of memory/);
  assert.match(closedBy({ by: "tls", code: 0x7200 }), /0x7200/);
  assert.equal(closedBy({ how: "ping" }), "");
  assert.equal(closedBy({ by: "send", code: 0x7280 }), "sending failed");   // 1.0.15: no detail yet
  assert.equal(closedBy({ by: "send", code: 104 }), "sending failed - the modem lost the data");
  assert.equal(closedBy({ by: "send", code: 8 }), "sending failed - the modem stayed busy");
});

test("sends the modem was busy for (1.0.16)", () => {
  assert.equal(gsmSendLine(undefined), "");
  assert.equal(gsmSendLine({ held: 0 }), "");
  assert.equal(gsmSendLine({ held: 12, ms: 2310, err: 4 }), "12 send(s) had to wait for the modem since boot and went out, longest 2.3 s (last refusal: code 4)");
  assert.equal(gsmSendLine({ held: 1, ms: 1200 }), "1 send(s) had to wait for the modem since boot and went out, longest 1.2 s");
  assert.match(gsmSendLine({ held: 3, ms: 900, err: 100 }), /no number/);
});

test("V3 battery sleep (1.0.21)", () => {
  const dur = (s) => `${s} s`;
  assert.equal(batterySleepLine({ at_percent: 50, s: 32400, from_mv: 3797, to_mv: 3778, by: "r_phase" }, dur),
    "slept 32400 s before this start, cell 3.80 V -> 3.78 V, woken: the R phase came back (sleeps from 50% down)");
  assert.equal(batterySleepLine({ at_percent: 50 }, dur), "");   // a start with no sleep before it
  assert.equal(batterySleepLine(undefined, dur), "");            // V1, V2, older firmware
  assert.equal(batterySleepLine({ s: 60, by: "x" }, dur), "slept 60 s before this start, cell ? -> ?, woken: ?");
  assert.match(batterySleepLine({ at_percent: 80, s: 5400, from_mv: 3940, to_mv: 3921, by: "other_phases" }, dur), /woken: the Y or B phase came back, R still missing \(sleeps from 80% down\)$/);
});

test("damaged data: which message, in words (1.0.17)", () => {
  const o = { by: "tls", code: 0x7780, alert: 20, msgs: [["health", 1184, 610], ["2/status", 922, 10250], ["t12", 2, 21400]] };
  assert.equal(damageLine(o), "health report 1184 B 0.6 s before, Motor 2 status 922 B 10.3 s before, ping 2 B 21.4 s before");
  assert.equal(damageLine(undefined), "");
  assert.equal(damageLine({ by: "tls", code: 0x7780 }), "");   // 1.0.16 and older
  assert.equal(sentName("1/response"), "Motor 1 answer");
  assert.equal(sentName("t99"), "t99");
  // Never trusted: wrong types, too many, odd text.
  assert.deepEqual(damageMsgs({ msgs: "x" }), []);
  assert.deepEqual(damageMsgs({ msgs: [["ok", 5, 1], [1, 2, 3], ["bad tag", 5, 1], ["neg", -1, 0], ["a".repeat(11), 5, 1], ["late", 5, 1]] }), [["ok", 5, 1]]);
});

test("all damaged-data drops of a window, by the message sent last", () => {
  const d = (tag, n) => ({ by: "tls", code: 0x7780, alert: 20, msgs: [[tag, n, 500]] });
  assert.equal(damageSummary([]), "");
  assert.equal(damageSummary([{ by: "modem", code: 1 }, null]), "");
  assert.equal(damageSummary([d("health", 1184), d("1/status", 925), d("health", 1201), { by: "tls", code: 0x7780 }]),
    "4 drop(s) - sent last: health report 2x (1184-1201 B), Motor 1 status 1x (925 B)");
  assert.equal(damageSummary([{ by: "tls", code: 0x7780 }]), "1 drop(s)");
});
