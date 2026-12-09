import { test } from "node:test";
import assert from "node:assert/strict";
import { createCmdTimer, CMD_NO_REPLY_MS } from "../src/bridge/cmdTiming.js";

test("a command and its answer: time, ok, app vs server, phone delay", () => {
  const t = createCmdTimer();
  const at = 1_765_000_000_000;
  t.sent("0001", "1", { cmd: "motor_on", id: 1765000000123, sent_at: at / 1000 - 3 }, at);
  t.sent("0001", "1", { cmd: "set_time", id: 42, ts: 1 }, at + 10);
  assert.equal(t.size(), 2);
  // A QoS1 resend of the same command keeps the first time.
  t.sent("0001", "1", { cmd: "motor_on", id: 1765000000123, sent_at: at / 1000 - 3 }, at + 900);

  const r = t.replied("0001", "1", { cmd: "motor_on", id: 1765000000123, ok: true }, at + 1800);
  assert.equal(r.replyMs, 1800);
  assert.equal(r.ok, true);
  assert.equal(r.src, "app");
  assert.equal(r.appDelayS, 3);
  assert.equal(r.motor, 1);
  assert.equal(r.cmd, "motor_on");

  const s = t.replied("0001", "1", { cmd: "set_time", id: 42, ok: false, error: "bad_ts" }, at + 2010);
  assert.equal(s.src, "server");
  assert.equal(s.appDelayS, null);
  assert.equal(s.ok, false);
  assert.equal(s.error, "bad_ts");
  assert.equal(t.size(), 0);
  // A second reply (or the config echo after the ack) matches nothing.
  assert.equal(t.replied("0001", "1", { cmd: "motor_on", id: 1765000000123, ok: true }, at + 3000), null);
});

test("replies match their own farm and motor only; no id, no timing", () => {
  const t = createCmdTimer();
  t.sent("0001", "2", { cmd: "get_status", id: 7 }, 1000);
  assert.equal(t.replied("0002", "2", { id: 7, ok: true }, 2000), null);
  assert.equal(t.replied("0001", "1", { id: 7, ok: true }, 2000), null);
  assert.equal(t.replied("0001", "2", { type: "config", pump: "A" }, 2000), null);   // a config echo, no id
  assert.equal(t.replied("0001", "2", { id: "7", ok: true }, 2500).replyMs, 1500);  // id as string still matches
  t.sent("0001", "1", { cmd: "get_status" }, 3000);              // no id: can't be matched
  t.sent("0001", "1", { cmd: "get_status", id: 0 }, 3000);       // id 0: every old ack looked like this
  t.sent("0001", "1", { id: 9 }, 3000);                          // no cmd
  assert.equal(t.size(), 0);
});

test("no answer in 5 min: recorded as unanswered, oldest first; a late reply is ignored", () => {
  const t = createCmdTimer();
  t.sent("0003", "1", { cmd: "motor_off", id: 1, sent_at: 100 }, 10_000);
  t.sent("0003", "1", { cmd: "get_status", id: 2, sent_at: 100 }, 20_000);
  assert.deepEqual(t.expired(10_000 + CMD_NO_REPLY_MS - 1), []);
  const gone = t.expired(10_000 + CMD_NO_REPLY_MS);
  assert.equal(gone.length, 1);
  assert.equal(gone[0].cmd, "motor_off");
  assert.equal(gone[0].replyMs, null);
  assert.equal(gone[0].appDelayS, null);   // sent_at too small to be a real clock: no phone delay
  assert.equal(t.replied("0003", "1", { id: 1, ok: true }, 10_000 + CMD_NO_REPLY_MS + 5), null);
  assert.equal(t.expired(20_000 + CMD_NO_REPLY_MS)[0].cmd, "get_status");
  assert.equal(t.size(), 0);
});

test("at most maxPending waiting: the oldest goes first", () => {
  const t = createCmdTimer({ maxPending: 3 });
  for (let i = 1; i <= 5; i++) t.sent("0001", "1", { cmd: "get_status", id: i }, i);
  assert.equal(t.size(), 3);
  assert.equal(t.replied("0001", "1", { id: 1, ok: true }, 10), null);
  assert.equal(t.replied("0001", "1", { id: 2, ok: true }, 10), null);
  assert.equal(t.replied("0001", "1", { id: 5, ok: true }, 10).replyMs, 5);
});
