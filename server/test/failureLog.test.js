import { test } from "node:test";
import assert from "node:assert/strict";
import { createFailureDetector, HUB_SILENCE_MS } from "../src/bridge/failureDetect.js";
import { gsmOffLine } from "../src/bridge/gsmOff.js";

const kinds = (list) => list.map((x) => `${x.unit}:${x.kind}`);

test("hub reboot, reconnect, low memory, loop stall, mesh drops", () => {
  const d = createFailureDetector();
  const t = 1_000_000;
  assert.deepEqual(d.onMessage("0002", "health_health", { device_uptime_sec: 5000, mqtt_connects: 1, max_alloc_heap: 90000,
    mesh: { drops: 2, inbox_dropped: 0, loop_busy_max_ms: 200 } }, t), []);   // seeds only
  const r = d.onMessage("0002", "health_health", { device_uptime_sec: 5300, mqtt_connects: 2, max_alloc_heap: 20000,
    mesh: { drops: 5, inbox_dropped: 3, loop_busy_max_ms: 45000 } }, t + 300000);
  assert.deepEqual(kinds(r), ["hub:hub_reconnect", "hub:hub_low_memory", "hub:hub_loop_stall", "hub:mesh_link_drops", "hub:mesh_inbox_dropped"]);
  assert.equal(r.find((x) => x.kind === "mesh_link_drops").detail.drops, 3);
  // Low memory noted once per boot.
  assert.ok(!kinds(d.onMessage("0002", "health_health", { device_uptime_sec: 5600, mqtt_connects: 2, max_alloc_heap: 20000 }, t + 600000)).includes("hub:hub_low_memory"));
  const b = d.onMessage("0002", "health_health", { device_uptime_sec: 40, reset_reason: "task_watchdog", restart_cause: "wdt_loop", mqtt_connects: 1 }, t + 900000);
  assert.deepEqual(kinds(b), ["hub:hub_reboot"]);
  assert.equal(b[0].detail.restart_cause, "wdt_loop");
  assert.equal(b[0].detail.uptime_before_s, 5600);
});

test("a fresh boot is recorded even as the first message seen", () => {
  const d = createFailureDetector();
  assert.deepEqual(kinds(d.onMessage("0003", "health_health", { device_uptime_sec: 120, reset_reason: "power_on" })), ["hub:hub_reboot"]);
  assert.deepEqual(kinds(d.onMessage("0004", "health_health", { device_uptime_sec: 99999 })), []);
});

test("hub silence is recorded when it reports again", () => {
  const d = createFailureDetector();
  d.onMessage("0002", "motor1_status", { state: 0 }, 0);
  assert.deepEqual(d.onMessage("0002", "motor1_status", { state: 0 }, 10 * 60000), []);
  const r = d.onMessage("0002", "valves_status", null, 10 * 60000 + HUB_SILENCE_MS + 60000);
  assert.deepEqual(kinds(r), ["hub:hub_silent"]);
  assert.equal(r[0].detail.minutes, 16);
});

test("motor node online flags, reboot, crash, mesh restart", () => {
  const d = createFailureDetector();
  d.onMessage("0002", "motor1_status", { motor_nodes: { 2: true, 3: true } }, 0);
  const off = d.onMessage("0002", "motor1_status", { motor_nodes: { 2: true, 3: false } }, 60000);
  assert.deepEqual(kinds(off), ["MOTOR_3:node_offline"]);
  const on = d.onMessage("0002", "motor1_status", { motor_nodes: { 2: true, 3: true } }, 660000);
  assert.deepEqual(kinds(on), ["MOTOR_3:node_online"]);
  assert.equal(on[0].detail.offline_s, 600);
  // Alerts on the status topic are not statuses.
  assert.deepEqual(d.onMessage("0002", "motor1_status", { event: 11, motor_nodes: { 2: false } }, 700000), []);

  assert.deepEqual(d.onMessage("0002", "motor3_status", { device_uptime_sec: 80000, mesh_restarts: 1 }, 0), []);
  assert.deepEqual(kinds(d.onMessage("0002", "motor3_status", { device_uptime_sec: 80100, mesh_restarts: 3, hub_silent_sec: 130 }, 1)),
    ["MOTOR_3:node_mesh_restart"]);
  const crash = d.onMessage("0002", "motor3_status", { device_uptime_sec: 36, reset_reason: "panic", crash: "abc12345 loopTask@0x400d1234 c28 v0x0 bt:400d1234" }, 2);
  assert.deepEqual(kinds(crash), ["MOTOR_3:node_reboot", "MOTOR_3:node_crash"]);
  // The same crash text in later statuses isn't recorded again.
  assert.deepEqual(d.onMessage("0002", "motor3_status", { device_uptime_sec: 60, crash: "abc12345 loopTask@0x400d1234 c28 v0x0 bt:400d1234" }, 3), []);
});

test("hub modem resets within a boot are recorded", () => {
  const d = createFailureDetector();
  d.onMessage("0002", "health_health", { device_uptime_sec: 1000, modem_resets: 0 }, 0);
  const r = d.onMessage("0002", "health_health", { device_uptime_sec: 1300, modem_resets: 1, signal_pct: 60 }, 300000);
  assert.deepEqual(kinds(r), ["hub:hub_modem_reset"]);
});

test("a hub crash is recorded once", () => {
  const d = createFailureDetector();
  d.onMessage("0002", "health_health", { device_uptime_sec: 9000 }, 0);
  const r = d.onMessage("0002", "health_health", { device_uptime_sec: 40, reset_reason: "panic", crash: "deadbeef loopTask@0x400d1 c28 v0x0 bt:400d1" }, 1);
  assert.deepEqual(kinds(r), ["hub:hub_reboot", "hub:hub_crash"]);
  assert.deepEqual(d.onMessage("0002", "health_health", { device_uptime_sec: 340, crash: "deadbeef loopTask@0x400d1 c28 v0x0 bt:400d1" }, 2), []);
});

test("LoRa: module not set up once per boot, a reverted speed change once", () => {
  const d = createFailureDetector();
  const h = (up, lora) => d.onMessage("0009", "health_health", { device_uptime_sec: up, lora });
  assert.deepEqual(h(5000, { kbps: "2.4", cfg: "ok" }).map((x) => x.kind), []);
  assert.deepEqual(h(5600, { kbps: "2.4", cfg: "no_answer", ch: 18 }).map((x) => x.kind), ["lora_module"]);
  assert.deepEqual(h(6200, { kbps: "2.4", cfg: "no_answer" }).map((x) => x.kind), []);
  const rev = "reverted to 2.4 kbps: VALVE_3 (+0) not heard at 9.6";
  const got = h(6800, { kbps: "2.4", cfg: "no_answer", change: rev });
  assert.deepEqual(got.map((x) => x.kind), ["lora_speed_reverted"]);
  assert.equal(got[0].detail.change, rev);
  assert.deepEqual(h(7400, { kbps: "2.4", cfg: "no_answer", change: rev }).map((x) => x.kind), []);
  assert.deepEqual(h(8000, { kbps: "9.6", cfg: "no_answer", change: "ok: 3 unit(s) at 9.6 kbps" }).map((x) => x.kind), []);
  // a reboot: the module problem is noted again
  assert.deepEqual(h(30, { kbps: "9.6", cfg: "wrong" }).map((x) => x.kind), ["hub_reboot", "lora_module"]);
});

test("an old crash isn't logged again after a bridge restart", () => {
  const d = createFailureDetector();
  const crash = "c9ea4ce3 IDLE0@0x40083bc1 c29 v0x00000000 bt:40083bc1 !";
  assert.deepEqual(d.onMessage("0002", "health_health", { device_uptime_sec: 50000, crash }, 1), []);
  assert.deepEqual(d.onMessage("0002", "motor2_status", { device_uptime_sec: 50000, crash }, 2), []);
  const fresh = createFailureDetector();
  assert.deepEqual(kinds(fresh.onMessage("0002", "health_health", { device_uptime_sec: 30, reset_reason: "panic", crash }, 1)), ["hub:hub_reboot", "hub:hub_crash"]);
});

test("two boots in a row with the same short uptime are two restarts", () => {
  const d = createFailureDetector();
  const base = 1_000_000;
  // boot at T (up 4 s), boot again ~2 min later (up 4 s again)
  assert.deepEqual(kinds(d.onMessage("0003", "health_health", { device_uptime_sec: 4, reset_reason: "power_on" }, base)), ["hub:hub_reboot"]);
  assert.deepEqual(kinds(d.onMessage("0003", "health_health", { device_uptime_sec: 4, reset_reason: "power_on" }, base + 130_000)), ["hub:hub_reboot"]);
  // a normal next report 5 min on: not a restart
  assert.deepEqual(d.onMessage("0003", "health_health", { device_uptime_sec: 304 }, base + 430_000), []);
  // long-running hub: growing uptime, even with a late message, isn't one
  const e = createFailureDetector();
  e.onMessage("0003", "health_health", { device_uptime_sec: 50_000 }, base);
  assert.deepEqual(e.onMessage("0003", "health_health", { device_uptime_sec: 50_300 }, base + 840_000), []);
  // node: same rule
  const n = createFailureDetector();
  n.onMessage("0003", "motor2_status", { device_uptime_sec: 3 }, base);
  assert.deepEqual(kinds(n.onMessage("0003", "motor2_status", { device_uptime_sec: 3 }, base + 150_000)), ["MOTOR_2:node_reboot"]);
});

test("motor node with no time for over 10 min: node_clock_missing once", () => {
  const d = createFailureDetector();
  const st = (ts, at, extra = {}) => d.onMessage("0002", "motor2_status", { device_uptime_sec: 1000 + at / 1000, ts, ...extra }, at);
  // Statuses every minute (as a node sends them), all without time.
  const found = [];
  for (let m = 0; m <= 30; m++) for (const x of st(0, m * 60000, { rtc: "not_found" })) found.push({ m, x });
  assert.deepEqual(found.map((f) => `${f.m}:${f.x.unit}:${f.x.kind}`), ["10:MOTOR_2:node_clock_missing"]);   // once, at 10 min
  assert.equal(found[0].x.detail.rtc, "not_found");
  assert.equal(found[0].x.detail.minutes, 10);
  // Time back (module fixed), then lost again: a new episode.
  assert.deepEqual(st(1793000000, 31 * 60000), []);
  const again = [];
  for (let m = 32; m <= 45; m++) again.push(...kinds(st(0, m * 60000)));
  assert.deepEqual(again, ["MOTOR_2:node_clock_missing"]);
  // A node with time never gets it; a status without ts (an older format) changes nothing.
  const d2 = createFailureDetector();
  const out = [];
  for (let m = 0; m <= 20; m++) out.push(...kinds(d2.onMessage("0002", "motor3_status", m === 0 ? { device_uptime_sec: 5000, ts: 1793000000 } : { device_uptime_sec: 5000 + m * 60 }, m * 60000)));
  assert.deepEqual(out, []);
});

test("motor node whose clock chip answers but can't be read (1.0.11: its time runs on its own timer): logged once", () => {
  const d = createFailureDetector();
  const found = [];
  for (let m = 0; m <= 30; m++) {
    const p = { device_uptime_sec: 1000 + m * 60, ts: 1793000000 + m * 60, rtc: "unreadable" };
    for (const x of d.onMessage("0002", "motor2_status", p, m * 60000)) found.push(`${m}:${x.kind}:${x.detail.rtc}`);
  }
  assert.deepEqual(found, ["10:node_clock_missing:unreadable"]);
});

test("hub's own clock chip bad for over 10 min: hub_clock_bad once an episode, never for a short trouble", () => {
  const d = createFailureDetector();
  const h = (m, ok) => kinds(d.onMessage("0002", "health_health", { device_uptime_sec: 1000 + m * 60, board: "v2-s3", ...(ok === undefined ? {} : { rtc_ok: ok }) }, m * 60000));
  const seen = [];
  for (let m = 0; m <= 60; m += 5) for (const k of h(m, false)) seen.push(`${m}:${k}`);
  assert.deepEqual(seen, ["10:hub:hub_clock_bad"]);
  assert.deepEqual(h(65, true), []);
  assert.deepEqual([...h(70, false), ...h(75, false), ...h(79, true), ...h(84, false), ...h(89, false)], []);   // short troubles
  assert.deepEqual(h(94, false), ["hub:hub_clock_bad"]);
  // An older hub that doesn't say: nothing.
  const e = createFailureDetector();
  for (let m = 0; m <= 60; m += 5) assert.deepEqual(e.onMessage("0003", "health_health", { device_uptime_sec: 1000 + m * 60 }, m * 60000), []);
});

test("hub: units joining its WiFi with no mesh link after (Dec 2026 hub firmware)", () => {
  const d = createFailureDetector();
  const t = 5_000_000;
  // Older hub firmware: no counter, nothing recorded.
  assert.deepEqual(d.onMessage("0002", "health_health", { device_uptime_sec: 5000, mesh: { drops: 0 } }, t), []);
  assert.deepEqual(d.onMessage("0002", "health_health", { device_uptime_sec: 5300, mesh: { drops: 0, wifi_joins: 3, wifi_no_link: 0 } }, t + 300000), []);
  const r = d.onMessage("0002", "health_health", { device_uptime_sec: 5600,
    mesh: { drops: 0, wifi_joins: 12, wifi_no_link: 8, wifi_no_link_last: 1192547057 } }, t + 600000);
  assert.deepEqual(kinds(r), ["hub:mesh_wifi_no_link"]);
  assert.deepEqual(r[0].detail, { times: 8, last: 1192547057 });
  // Unchanged: nothing. After a hub reboot the counter starts again: not a new event.
  assert.deepEqual(d.onMessage("0002", "health_health", { device_uptime_sec: 5900, mesh: { wifi_no_link: 8 } }, t + 900000), []);
  assert.deepEqual(kinds(d.onMessage("0002", "health_health", { device_uptime_sec: 30, mesh: { wifi_no_link: 1 } }, t + 1200000)), ["hub:hub_reboot"]);
});

test("motor node keeping the hub's time without its chip (rtc_soft): the missing chip still logged once", () => {
  const d = createFailureDetector();
  const st = (ts, at, extra = {}) => d.onMessage("0002", "motor2_status", { device_uptime_sec: 1000 + at / 1000, ts, ...extra }, at);
  const found = [];
  // ts 0 for a status, then the hub's time - the chip is still missing.
  for (let m = 0; m <= 30; m++) {
    for (const x of st(m === 0 ? 0 : 1793000000 + m * 60, m * 60000, { rtc: "not_found", rtc_soft: 1 })) found.push({ m, x });
  }
  assert.deepEqual(found.map((f) => `${f.m}:${f.x.kind}`), ["10:node_clock_missing"]);
  assert.deepEqual(found[0].x.detail, { rtc: "not_found", minutes: 10, on_hub_time: true });
  // The module pushed back in: the status says nothing about the chip - episode over.
  assert.deepEqual(st(1793002000, 31 * 60000), []);
  const again = [];
  for (let m = 32; m <= 45; m++) again.push(...kinds(st(1793002000 + m * 60, m * 60000, { rtc: "not_found", rtc_soft: 1 })));
  assert.deepEqual(again, ["MOTOR_2:node_clock_missing"]);
});

test("hub: a freeze's note rides on hub_reboot; a stuck mesh task is logged as mesh_busy (Dec 2026 hub firmware)", () => {
  const d = createFailureDetector();
  const t = 5_000_000;
  const note = "cpu0 IDLE0, cpu1 IDLE1; mesh lock: mesh in update() 91 s";
  assert.deepEqual(d.onMessage("0002", "health_health", { device_uptime_sec: 9000, mesh: { busy_skips: 0, update_max_ms: 40 } }, t), []);
  const r = d.onMessage("0002", "health_health", { device_uptime_sec: 20, reset_reason: "task_watchdog",
    restart_cause: "wdt_mesh", wdt_note: note, mesh: { busy_skips: 0, update_max_ms: 30 } }, t + 300000);
  assert.deepEqual(kinds(r), ["hub:hub_reboot"]);
  assert.equal(r[0].detail.wdt_note, note);
  assert.equal(r[0].detail.restart_cause, "wdt_mesh");
  // Sends skipped since the last report: logged with how many.
  const b = d.onMessage("0002", "health_health", { device_uptime_sec: 320,
    mesh: { busy_skips: 7, update_max_ms: 48000, lock_wait_max_ms: 2000 } }, t + 600000);
  assert.deepEqual(kinds(b), ["hub:mesh_busy"]);
  assert.deepEqual(b[0].detail, { skipped: 7, update_max_ms: 48000, lock_wait_max_ms: 2000 });
  // Quiet again: nothing.
  assert.deepEqual(d.onMessage("0002", "health_health", { device_uptime_sec: 620, mesh: { busy_skips: 7, update_max_ms: 35, lock_wait_max_ms: 0 } }, t + 900000), []);
  // One very long update, no send hit it: still logged.
  assert.deepEqual(kinds(d.onMessage("0002", "health_health", { device_uptime_sec: 920, mesh: { busy_skips: 7, update_max_ms: 12000 } }, t + 1200000)), ["hub:mesh_busy"]);
  // Older firmware (no fields) and no wdt_note: nothing extra.
  const d2 = createFailureDetector();
  assert.deepEqual(d2.onMessage("0002", "health_health", { device_uptime_sec: 9000, mesh: { drops: 0 } }, t), []);
  const r2 = d2.onMessage("0002", "health_health", { device_uptime_sec: 20, reset_reason: "power_on", mesh: { drops: 0 } }, t + 300000);
  assert.equal(r2[0].detail.wdt_note, undefined);
});

test("motor node: its record of a cut-off from the hub, once per new record (Dec 2026 motor-node firmware)", () => {
  const d = createFailureDetector();
  // First status after a bridge restart only seeds - an old record isn't logged again.
  assert.deepEqual(d.onMessage("0002", "motor2_status", { device_uptime_sec: 9000,
    mesh_link: { via: "hub", hub_dbm: -48, cut_s: 600, cut_rebuilds: 4, cut_hub_dbm: 0 } }, 0), []);
  assert.deepEqual(d.onMessage("0002", "motor2_status", { device_uptime_sec: 9300,
    mesh_link: { via: "hub", hub_dbm: -47, cut_s: 600, cut_rebuilds: 4, cut_hub_dbm: 0 } }, 300000), []);
  const r = d.onMessage("0002", "motor2_status", { device_uptime_sec: 10500,
    mesh_link: { via: 1365101945, cut_s: 1140, cut_rebuilds: 9, cut_hub_dbm: -71 } }, 600000);
  assert.deepEqual(kinds(r), ["MOTOR_2:node_cut_off"]);
  assert.deepEqual(r[0].detail, { s: 1140, rebuilds: 9, hub_dbm: -71 });
  // Same record in later statuses: once.
  assert.deepEqual(d.onMessage("0002", "motor2_status", { device_uptime_sec: 10800,
    mesh_link: { via: "hub", cut_s: 1140, cut_rebuilds: 9, cut_hub_dbm: -71 } }, 900000), []);
  // A unit's first cut-off since the bridge saw it (no record before): logged.
  assert.deepEqual(d.onMessage("0002", "motor3_status", { device_uptime_sec: 9000, mesh_link: { via: "hub" } }, 0), []);
  assert.deepEqual(kinds(d.onMessage("0002", "motor3_status", { device_uptime_sec: 9300,
    mesh_link: { via: "hub", cut_s: 75, cut_rebuilds: 0, cut_hub_dbm: -60 } }, 300000)), ["MOTOR_3:node_cut_off"]);
  // LoRa unit (no mesh_link): nothing.
  assert.deepEqual(d.onMessage("0003", "motor2_status", { device_uptime_sec: 9000 }, 0), []);
  assert.deepEqual(d.onMessage("0003", "motor2_status", { device_uptime_sec: 9300 }, 300000), []);
});

test("low memory: a V1 board's own limit, 8 KB (hub 1.0.15 reports its real memory)", () => {
  const d = createFailureDetector();
  const h = (up, block, board) => ({ device_uptime_sec: up, max_alloc_heap: block, board });
  d.onMessage("0002", "health_health", h(5000, 20000, "v1"), 0);
  assert.deepEqual(d.onMessage("0002", "health_health", h(5300, 12000, "v1"), 300000), []);
  assert.deepEqual(kinds(d.onMessage("0002", "health_health", h(5600, 7000, "v1"), 600000)), ["hub:hub_low_memory"]);
  d.onMessage("0001", "health_health", h(5000, 90000, "v2-s3"), 0);
  assert.deepEqual(kinds(d.onMessage("0001", "health_health", h(5300, 20000, "v2-s3"), 300000)), ["hub:hub_low_memory"]);
});

test("hub: what ended the session, in the outage record (hub 1.0.15)", () => {
  const d = createFailureDetector();
  d.onMessage("0002", "health_health", { device_uptime_sec: 9000 }, 0);
  const lo = { at: 1798600000, s: 5, how: "closed", fix: "reconnect", tries: 1, via: "gsm", by: "modem", code: 1 };
  const r = d.onMessage("0002", "health_health", { device_uptime_sec: 9300, last_outage: lo }, 300000);
  assert.deepEqual(r[0].detail, { s: 5, how: "closed", fix: "reconnect", tries: 1, at: 1798600000, via: "gsm", by: "modem", code: 1 });
});

test("hub: damaged data - what was sent last goes into the log (hub 1.0.17)", () => {
  const d = createFailureDetector();
  d.onMessage("0002", "health_health", { device_uptime_sec: 9000 }, 0);
  const lo = { at: 1798700000, s: 6, how: "closed", fix: "reconnect", tries: 1, via: "gsm", by: "tls", code: 0x7780, alert: 20, msgs: [["health", 1184, 610], ["1/status", 925, 10250]] };
  const r = d.onMessage("0002", "health_health", { device_uptime_sec: 9300, last_outage: lo }, 300000);
  assert.deepEqual(r[0].detail, { s: 6, how: "closed", fix: "reconnect", tries: 1, at: 1798700000, via: "gsm", by: "tls", code: 0x7780, alert: 20, msgs: [["health", 1184, 610], ["1/status", 925, 10250]] });
  assert.equal(d.onMessage("0002", "health_health", { device_uptime_sec: 9600, last_outage: lo }, 600000).length, 0);   // once
});

test("hub: its record of a server link outage, once per record (hub 1.0.4)", () => {
  const d = createFailureDetector();
  const lo = { at: 1796790000, s: 212, how: "ping", fix: "modem_reset", tries: 2, fails: 1, fail: "handshake", resets: 1, csq: 17, via: "gsm" };
  // After a bridge restart the first health only seeds - not logged again.
  assert.deepEqual(d.onMessage("0001", "health_health", { device_uptime_sec: 9000, last_outage: lo }, 0), []);
  assert.deepEqual(d.onMessage("0001", "health_health", { device_uptime_sec: 9300, last_outage: lo }, 300000), []);
  const lo2 = { at: 1796799000, s: 41, how: "closed", fix: "reconnect", tries: 1, via: "gsm", net_down: 1 };
  const r = d.onMessage("0001", "health_health", { device_uptime_sec: 9600, last_outage: lo2 }, 600000);
  assert.deepEqual(kinds(r), ["hub:hub_outage"]);
  assert.deepEqual(r[0].detail, { s: 41, how: "closed", fix: "reconnect", tries: 1, at: 1796799000, net_down: 1, via: "gsm" });
  // Repeated in later healths: once. Gone after 24 h: nothing.
  assert.deepEqual(d.onMessage("0001", "health_health", { device_uptime_sec: 9900, last_outage: lo2 }, 900000), []);
  assert.deepEqual(d.onMessage("0001", "health_health", { device_uptime_sec: 10200 }, 1200000), []);
  assert.deepEqual(d.onMessage("0001", "health_health", { device_uptime_sec: 10500, last_outage: lo2 }, 1500000), []);
});

test("hub GSM off record (gsm_off): logged once, when it is over", () => {
  const d = createFailureDetector();
  const at = 1798460000;                       // GSM lost
  const end = (at + 43560) * 1000;             // 12.1 h later
  const h = (id, up, ms, gsm_off) => d.onMessage(id, "health_health", { device_uptime_sec: up, fw_version: "1.0.14", ...(gsm_off ? { gsm_off } : {}) }, ms);
  const g = { at, s: 43560, by: "power_on", last: "no_modem", tries: { no_modem: 1293, no_sim: 4 }, restarts: 8, power_ons: 1 };
  // The bridge never saw this farm before, the record ended a minute ago: logged.
  const r = h("0002", 300, end + 60000, g);
  assert.deepEqual(kinds(r), ["hub:hub_reboot", "hub:hub_gsm_off"]);   // the power-on itself too
  assert.deepEqual(r[1].detail, { s: 43560, why: "no_modem", by: "power_on", at, restarts: 8, power_ons: 1, tries: g.tries });
  assert.deepEqual(h("0002", 600, end + 360000, g), []);              // repeated: once
  assert.deepEqual(h("0002", 900, end + 660000), []);                 // gone
  assert.deepEqual(h("0002", 1200, end + 960000, g), []);
  // A bridge restart hours later only seeds; the next one is new.
  assert.deepEqual(h("0003", 9000, end + 5 * 3600000, g), []);
  assert.deepEqual(kinds(h("0003", 9300, end + 5.1 * 3600000, { ...g, at: at + 60000, s: 300, last: "no_net", tries: { no_net: 20 }, by: "retry" })), ["hub:hub_gsm_off"]);
  // Still off (the farm is on WiFi): not logged until it is over.
  assert.deepEqual(h("0001", 9000, end), []);
  assert.deepEqual(h("0001", 9300, end + 300000, { at, s: 600, open: 1, last: "no_sim", tries: { no_sim: 9 } }), []);
});

test("farm report's GSM off line", () => {
  const ist = () => "28/12/2026, 02:15:25", dur = (s) => `${(s / 3600).toFixed(1)} h`;
  assert.equal(gsmOffLine({ at: 1, s: 43560, by: "power_on", last: "no_modem", tries: { no_modem: 1293, no_sim: 4 }, restarts: 8, power_ons: 1 }, ist, dur),
    "28/12/2026, 02:15:25, 12.1 h - modem not answering (1293 tries, 4 with SIM not found, 8 restart(s) of the master unit, 1 power off/on), back by power off and on   <-- modem supply / wiring");
  assert.equal(gsmOffLine({ s: 7200, open: 1, last: "no_sim", tries: { no_sim: 40 }, resets: 255 }, ist, dur),
    "?, 2.0 h so far - SIM not found (40 tries, 255+ modem reset(s))   <-- SIM card / holder");
  assert.equal(gsmOffLine({ s: 3600 }, ist, dur), "?, 1.0 h - reason unknown (? tries), back by ?");   // nothing more sent: no crash
});

test("hub task stack nearly used up: once per task per boot", () => {
  const d = createFailureDetector();
  const t = 2_000_000;
  const h = (up, sf) => d.onMessage("0005", "health_health", { device_uptime_sec: up, fw_version: "1.0.8", stack_free: sf }, t + up * 1000);
  assert.deepEqual(h(5000, { loop: 5000, safety: 2000 }), []);
  const r = h(5300, { loop: 900, safety: 2000 });
  assert.deepEqual(kinds(r), ["hub:hub_stack_low"]);
  assert.deepEqual(r[0].detail, { task: "loop", free: 900, fw: "1.0.8" });
  assert.deepEqual(h(5600, { loop: 880, safety: 1800 }), []);   // same task, same boot: once
  assert.deepEqual(kinds(h(5900, { loop: 880, safety: 700 })), ["hub:hub_stack_low"]);   // another task
  // A new boot: noted again.
  assert.ok(kinds(h(20, { loop: 800 })).includes("hub:hub_stack_low"));
});
