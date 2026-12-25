import { test } from "node:test";
import assert from "node:assert/strict";
import { isPushWorthy, buildNotification, apnsConfig, alertNotificationId } from "../src/bridge/pushNotifications.js";

test("a fault trip is named even when the motor still holds an earlier fault", () => {
  // Phase loss (5) tripping while phase-reversed (7) is still the active fault.
  const payload = { event: 5, fault: 7 };
  assert.equal(isPushWorthy(payload), true);
  assert.match(buildNotification("n", 1, payload).body, /^Phase loss/);
});

test("a plain fault trip and a non-fault event are unchanged", () => {
  assert.match(buildNotification("n", 1, { event: 7, fault: 7 }).body, /^Phase order reversed/);
  assert.match(buildNotification("n", 1, { event: 10, fault: 10 }).body, /^Power outage/);
  assert.equal(isPushWorthy({ event: 10, fault: 0 }), true); // legacy voltage restored
  assert.doesNotMatch(buildNotification("n", 1, { event: 71, fault: 0 }).body, /stopped/);
});

test("a stuck butterfly valve is pushed and says which way it failed", () => {
  const close = { event: 72, fault: 0, valve: 9, action: "close", reason: "no_feedback" };
  assert.equal(isPushWorthy(close), true);
  assert.match(buildNotification("n", 1, close).body, /^Valve 9 did not close .*may still be open/);
  const open = { event: 72, fault: 0, valve: 10, action: "open", reason: "no_feedback" };
  assert.match(buildNotification("n", 1, open).body, /^Valve 10 did not open/);
  const refused = { event: 72, fault: 0, valve: 9, action: "open", reason: "not_drivable" };
  assert.match(buildNotification("n", 1, refused).body, /^Valve 9 can't be operated/);
  // An older payload without the valve number still reads sensibly.
  assert.match(buildNotification("n", 1, { event: 72, fault: 0 }).body, /did not move/);
});

test("filter backwash failures are pushed, with their own text (same list as the app's PumpCodes.isPushWorthy)", () => {
  for (const event of [60, 62, 73, 74, 75]) {
    assert.equal(isPushWorthy({ event, fault: 0 }), true, `event ${event}`);
    assert.match(buildNotification("n", 1, { event, fault: 0 }).body, /backwash|filter/i, `event ${event}`);
  }
  // routine backwash progress stays quiet
  for (const event of [58, 59, 63]) assert.equal(isPushWorthy({ event, fault: 0 }), false, `event ${event}`);
});

test("AUTO RESTART restarts and give-ups are pushed, with the reason", () => {
  assert.equal(isPushWorthy({ event: 77, fault: 0 }), true);
  assert.equal(isPushWorthy({ event: 78, fault: 0 }), true);
  assert.match(buildNotification("n", 1, { event: 77, fault: 0, cause: 10 }).body, /^AUTO RESTART .*power is back/);
  assert.match(buildNotification("n", 2, { event: 77, fault: 0, cause: 2 }).body, /overload/);
  assert.match(buildNotification("n", 1, { event: 77, fault: 0, cause: 0 }).body, /fault was cleared/);
  assert.match(buildNotification("n", 1, { event: 78, fault: 0 }).body, /did not run after 3 tries/);
});

test("dry-run recovery giving up is pushed, with its own text", () => {
  assert.equal(isPushWorthy({ event: 79, fault: 1 }), true);
  assert.match(buildNotification("n", 1, { event: 79, fault: 1 }).body, /still dry after 5 restarts/);
  // Started at the panel, no valve opened in 20 s - motor stopped: pushed, names the valve.
  assert.equal(isPushWorthy({ event: 80, fault: 0, valve: 6 }), true);
  assert.match(buildNotification("n", 1, { event: 80, fault: 0, valve: 6 }).body, /Valve 6 did not open - the motor was stopped/);
  assert.match(buildNotification("n", 1, { event: 80, fault: 0 }).body, /no valve opened/);
  assert.equal(isPushWorthy({ event: 81, fault: 0 }), true);
  assert.match(buildNotification("n", 2, { event: 81, fault: 0 }).body, /no contact with the master unit for 15 minutes/);
});

test("the motor not starting (fault 8) is pushed as its own fault, not a dry run", () => {
  assert.equal(isPushWorthy({ event: 8, fault: 8 }), true);
  // "fault" can still be an earlier one at send time - event 8 is the trip.
  assert.equal(isPushWorthy({ event: 8, fault: 0 }), true);
  const body = buildNotification("n", 2, { event: 8, fault: 8 }).body;
  assert.match(body, /^Motor did not start/);
  assert.match(body, /contactor/);
});

test("Motor 1 changeover: the switch is pushed, and every Motor 1 alert names the pump", () => {
  const sw = { event: 82, co: "1B", fault: 0 };
  assert.equal(isPushWorthy(sw), true);
  assert.deepEqual(buildNotification("n", 1, sw), {
    title: "Motor 1 · Pump 1B",
    body: "Changeover - switched to Pump 1B. Motor 1 runs Pump 1B from now on"
  });
  const dry = buildNotification("n", 1, { event: 1, fault: 1, co: "1A" });
  assert.equal(dry.title, "Motor 1 · Pump 1A");
  assert.match(dry.body, /^Dry run/);
  // Without changeover (or a garbled value): as before.
  assert.equal(buildNotification("n", 1, { event: 1, fault: 1 }).title, "Motor 1");
  assert.equal(buildNotification("n", 1, { event: 1, fault: 1, co: "x" }).title, "Motor 1");
  assert.equal(buildNotification("n", 1, { event: 82, fault: 0 }).body, "Changeover - the pump was switched");
});

test("water level: Low, Sufficient and Full are pushed, with the % and the unit", () => {
  const low = { event: 83, unit: "LVL_1", band: 0, pct: 24, fault: 0 };
  assert.equal(isPushWorthy(low), true);
  assert.deepEqual(buildNotification("n", 1, low), { title: "Water level (LVL_1)", body: "Water level LOW - 24 % - under 25 %" });
  assert.equal(buildNotification("n", 2, { event: 83, band: 2, pct: 76, fault: 0 }).body, "Water level sufficient - 76 %");
  assert.equal(buildNotification("n", 1, { event: 83, band: 3, pct: 96, fault: 0, co: "1B" }).body, "Water level FULL - 96 %");
  assert.equal(buildNotification("n", 1, { event: 83, fault: 0 }).title, "Water level");
});

test("iPhones get a visible alert with the same text; the id matches the iPhone app's", () => {
  const trip = { pump: "B", event: 5, state: 2, fault: 5, ts: 1790000000 };
  const a = apnsConfig("farm0001", "node01", "2", trip);
  assert.deepEqual(a.payload.aps.alert, buildNotification("node01", "2", trip));
  assert.equal(a.payload.aps["thread-id"], "farm0001");
  assert.equal(a.payload.aps["mutable-content"], 1);
  assert.equal(a.payload.aps["interruption-level"], "time-sensitive");
  assert.equal(a.headers["apns-push-type"], "alert");
  assert.equal(a.headers["apns-priority"], "10");
  // Same fields, same order as IrrigoCore's AlertNotificationContent.notificationId.
  assert.equal(a.headers["apns-collapse-id"], "a-farm0001-2-5-5-1790000000-0");

  const opened = apnsConfig("farm0001", "n", "1", { event: 48, fault: 0, valve: 3, ts: 1790000001 });
  assert.equal(opened.payload.aps["interruption-level"], "active");
  assert.equal(opened.headers["apns-collapse-id"], "a-farm0001-1-48-0-1790000001-3");

  // Missing fields count as 0; an over-long id is left out rather than cut.
  assert.equal(alertNotificationId("f", undefined, { event: 11 }), "a-f-1-11-0-0-0");
  const long = apnsConfig("x".repeat(60), "n", "1", trip);
  assert.equal(long.headers["apns-collapse-id"], undefined);
  assert.equal(long.payload.aps.alert.title, "Motor 1");
});
