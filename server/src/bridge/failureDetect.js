// The failure detector - pure (no I/O), so it can be tested; see
// failureLog.js for what each kind means and where it is stored.

import { PH, median, SPIKE_RATIO, SPIKE_MIN_V } from "./voltageCheck.js";
import { gsmOffWhy } from "./gsmOff.js";
import { damageMsgs } from "./hubMemory.js";

const VOLT_HISTORY = 9;
const VOLT_HISTORY_MIN = 5;
const VOLT_SPIKE_LOG_EVERY_MS = 60 * 60 * 1000;

export const HUB_SILENCE_MS = 15 * 60 * 1000;   // idle hubs send status every 10 min, health every 5
const FRESH_BOOT_SEC = 15 * 60;
const LOOP_STALL_MS = 30 * 1000;
const MESH_SLOW_UPDATE_MS = 10 * 1000;   // one mesh.update() this long: the mesh task got stuck
const LOW_BLOCK_BYTES = 30 * 1024;
// The V1 board reports the memory it can really use since firmware 1.0.15
// (before: a constant 42996 B), and its two large pieces are in use while it
// is connected - what it still needs in one piece is a 6 KB task stack.
const LOW_BLOCK_BYTES_V1 = 8 * 1024;
// A hub task with less than this much stack left (health stack_free).
const STACK_LOW_BYTES = 1024;
const NODE_CLOCK_MISSING_MS = 10 * 60 * 1000;   // a node with no time this long has a clock chip problem

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

// Restarted since its previous message: the uptime went back - or, a fresh
// boot (under FRESH_BOOT_SEC), it grew clearly less than the time that
// passed. Two reports straight after two boots both said "up 4 s", and
// "uptime went back" alone missed the second restart.
const REBOOT_SLACK_S = 30;
function restartedSince(prev, up, atMs) {
  if (!prev) return up < FRESH_BOOT_SEC;
  if (up < prev.up) return true;
  if (up >= FRESH_BOOT_SEC || prev.atMs == null || atMs == null) return false;
  const elapsedS = (atMs - prev.atMs) / 1000;
  return elapsedS > 2 * REBOOT_SLACK_S && up + REBOOT_SLACK_S < prev.up + elapsedS;
}

/**
 * The detector itself - pure, no I/O, so it can be tested. onMessage()
 * returns the failures a message reveals: [{ farmId, unit, kind, detail }].
 */
export function createFailureDetector() {
  const farms = new Map();   // farmId -> { lastMsgAt, hub: {...}, nodes: Map<label, {...}>, online: {} }

  function farmState(farmId) {
    let f = farms.get(farmId);
    if (!f) {
      f = { lastMsgAt: null, hub: null, nodes: new Map(), online: null, volts: new Map() };
      farms.set(farmId, f);
    }
    return f;
  }

  function onHealth(farmId, f, p, out, atMs) {
    const up = num(p.device_uptime_sec);
    const prev = f.hub;
    const fw = p.fw_version || null;
    const rebooted = up !== null && restartedSince(prev, up, atMs);
    if (up !== null) {
      if (rebooted) {
        out.push({ farmId, unit: "hub", kind: "hub_reboot", detail: {
          reset_reason: p.reset_reason || null, restart_cause: p.restart_cause || null, fw,
          uptime_before_s: prev ? prev.up : null, uptime_s: up,
          // After a freeze: what ran on each CPU and who held the mesh lock.
          ...(typeof p.wdt_note === "string" && p.wdt_note ? { wdt_note: p.wdt_note } : {}) } });
      }
    }
    const sameBoot = prev && up !== null && !rebooted;
    const connects = num(p.mqtt_connects);
    if (sameBoot && connects !== null && prev.connects !== null && connects > prev.connects) {
      out.push({ farmId, unit: "hub", kind: "hub_reconnect", detail: { times: connects - prev.connects, signal_pct: num(p.signal_pct) } });
    }
    const crash = typeof p.crash === "string" && p.crash ? p.crash : null;
    // The hub repeats its last crash in every health. Without an earlier
    // health (the bridge restarted) it counts only on a fresh boot - an old
    // crash from an earlier boot isn't logged again.
    if (crash && (prev ? prev.crash !== crash : up !== null && up < FRESH_BOOT_SEC)) {
      out.push({ farmId, unit: "hub", kind: "hub_crash", detail: { crash, fw, reset_reason: p.reset_reason || null } });
    }
    const modemResets = num(p.modem_resets);
    if (sameBoot && modemResets !== null && prev.modemResets !== null && modemResets > prev.modemResets) {
      out.push({ farmId, unit: "hub", kind: "hub_modem_reset", detail: { times: modemResets - prev.modemResets, signal_pct: num(p.signal_pct) } });
    }
    // The hub's record of its last server link outage (hub 1.0.4,
    // link_outage.h): repeated in every health for 24 h - logged once. After
    // a bridge restart the first one only seeds (it was logged before).
    const lo = p.last_outage && typeof p.last_outage === "object" ? p.last_outage : null;
    const outageKey = lo ? `${num(lo.at) ?? ""}:${num(lo.s) ?? ""}:${lo.how ?? ""}` : (prev ? prev.outageKey : null);
    if (lo && prev && outageKey !== prev.outageKey) {
      const detail = { s: num(lo.s), how: lo.how ?? null, fix: lo.fix ?? null, tries: num(lo.tries) };
      for (const k of ["fails", "resets", "csq", "at"]) if (num(lo[k]) !== null) detail[k] = num(lo[k]);
      if (typeof lo.fail === "string" && lo.fail) detail.fail = lo.fail;
      if (lo.net_down) detail.net_down = 1;
      if (lo.via) detail.via = lo.via;
      if (typeof lo.by === "string" && lo.by) {   // what ended the session (hub 1.0.15)
        detail.by = lo.by;
        if (num(lo.code) !== null) detail.code = num(lo.code);
        const msgs = damageMsgs(lo);   // the server got damaged data: what was sent last (hub 1.0.17)
        if (msgs.length) { detail.alert = num(lo.alert); detail.msgs = msgs; }
      }
      out.push({ farmId, unit: "hub", kind: "hub_outage", detail });
    }
    // GSM was off for minutes or more, and why (hub 1.0.14, gsm_off.h) - kept
    // over a power cut and repeated for 24 h: logged once, when it is over.
    // The first health after a bridge restart counts only if it just ended.
    const go = p.gsm_off && typeof p.gsm_off === "object" && !p.gsm_off.open ? p.gsm_off : null;
    const gsmOffKey = go ? `${num(go.at) ?? ""}:${num(go.s) ?? ""}` : (prev ? prev.gsmOffKey ?? null : null);
    if (go) {
      const endMs = num(go.at) !== null && num(go.s) !== null ? (num(go.at) + num(go.s)) * 1000 : null;
      const isNew = prev ? gsmOffKey !== (prev.gsmOffKey ?? null) : endMs !== null && Math.abs(atMs - endMs) < FRESH_BOOT_SEC * 1000;
      if (isNew) {
        const detail = { s: num(go.s), why: gsmOffWhy(go), by: go.by ?? null };
        for (const k of ["at", "restarts", "power_ons", "resets"]) if (num(go[k]) !== null) detail[k] = num(go[k]);
        if (go.tries && typeof go.tries === "object") detail.tries = go.tries;
        out.push({ farmId, unit: "hub", kind: "hub_gsm_off", detail });
      }
    }
    // Its own clock chip missing or unreadable for over 10 min. The hub goes
    // on with the server's time meanwhile, but after a power cut without the
    // internet its schedules wait. Once per episode.
    let clockBadSince = prev ? prev.clockBadSince ?? null : null;
    let clockBadNoted = prev ? prev.clockBadNoted ?? false : false;
    if (p.rtc_ok === false) {
      if (clockBadSince === null) clockBadSince = atMs;
      if (!clockBadNoted && atMs - clockBadSince >= NODE_CLOCK_MISSING_MS) {
        out.push({ farmId, unit: "hub", kind: "hub_clock_bad", detail: {
          minutes: Math.round((atMs - clockBadSince) / 60000), board: typeof p.board === "string" ? p.board : null, fw } });
        clockBadNoted = true;
      }
    } else if (p.rtc_ok === true) {
      clockBadSince = null;
      clockBadNoted = false;
    }
    const block = num(p.max_alloc_heap);
    let lowMemNoted = sameBoot ? prev.lowMemNoted : false;
    if (block !== null && block < (p.board === "v1" ? LOW_BLOCK_BYTES_V1 : LOW_BLOCK_BYTES) && !lowMemNoted) {
      out.push({ farmId, unit: "hub", kind: "hub_low_memory", detail: { max_alloc_heap: block, free_heap: num(p.free_heap) } });
      lowMemNoted = true;
    }
    // A task stack nearly used up (hub 1.0.8 sized its stacks from farm
    // health - see Motor main.cpp / mesh_bridge.cpp): once per task per boot.
    const stacks = p.stack_free && typeof p.stack_free === "object" ? p.stack_free : null;
    const stackLowNoted = sameBoot && prev.stackLowNoted ? { ...prev.stackLowNoted } : {};
    if (stacks) {
      for (const [task, v] of Object.entries(stacks)) {
        const free = num(v);
        if (free !== null && free < STACK_LOW_BYTES && !stackLowNoted[task]) {
          out.push({ farmId, unit: "hub", kind: "hub_stack_low", detail: { task, free, fw } });
          stackLowNoted[task] = true;
        }
      }
    }
    const mesh = p.mesh && typeof p.mesh === "object" ? p.mesh : null;
    if (mesh) {
      const busy = num(mesh.loop_busy_max_ms);
      if (busy !== null && busy >= LOOP_STALL_MS) {
        out.push({ farmId, unit: "hub", kind: "hub_loop_stall", detail: { ms: busy } });
      }
      const drops = num(mesh.drops), inboxDropped = num(mesh.inbox_dropped);
      if (sameBoot && drops !== null && prev.drops !== null && drops > prev.drops) {
        out.push({ farmId, unit: "hub", kind: "mesh_link_drops", detail: { drops: drops - prev.drops } });
      }
      if (sameBoot && inboxDropped !== null && prev.inboxDropped !== null && inboxDropped > prev.inboxDropped) {
        out.push({ farmId, unit: "hub", kind: "mesh_inbox_dropped", detail: { messages: inboxDropped - prev.inboxDropped } });
      }
      // The mesh task stuck (hub firmware 1.0.2): sends skipped
      // because the mesh lock stayed busy over 2 s, or one update over 10 s.
      const skips = num(mesh.busy_skips), updateMax = num(mesh.update_max_ms);
      const newSkips = sameBoot && skips !== null && prev.busySkips != null && skips > prev.busySkips ? skips - prev.busySkips : 0;
      if (newSkips > 0 || (updateMax !== null && updateMax >= MESH_SLOW_UPDATE_MS)) {
        out.push({ farmId, unit: "hub", kind: "mesh_busy", detail: {
          skipped: newSkips, update_max_ms: updateMax, lock_wait_max_ms: num(mesh.lock_wait_max_ms) } });
      }
      // Units that joined the hub's WiFi but whose mesh link never followed
      // (hub firmware of Dec 2026 - numbered 1.0.1 - mesh_join_watch.h): the hub didn't take the link.
      const noLink = num(mesh.wifi_no_link);
      if (sameBoot && noLink !== null && prev.wifiNoLink !== null && prev.wifiNoLink !== undefined && noLink > prev.wifiNoLink) {
        out.push({ farmId, unit: "hub", kind: "mesh_wifi_no_link", detail: { times: noLink - prev.wifiNoLink, last: num(mesh.wifi_no_link_last) } });
      }
    }
    // LoRa radio: a module whose settings can't be set (or that doesn't
    // answer) - once per boot; a speed change that the hub had to undo
    // (a unit not heard at the new speed) - once per outcome.
    const lora = p.lora && typeof p.lora === "object" ? p.lora : null;
    let loraModuleNoted = sameBoot ? prev.loraModuleNoted : false;
    let loraChange = prev ? prev.loraChange : null;
    if (lora) {
      if ((lora.cfg === "wrong" || lora.cfg === "no_answer" || lora.cfg === "absent") && !loraModuleNoted) {
        out.push({ farmId, unit: "hub", kind: "lora_module", detail: { cfg: lora.cfg, kbps: lora.kbps ?? null, ch: num(lora.ch) } });
        loraModuleNoted = true;
      }
      const change = typeof lora.change === "string" ? lora.change : null;
      if (change && change !== loraChange && change.startsWith("reverted")) {
        out.push({ farmId, unit: "hub", kind: "lora_speed_reverted", detail: { change } });
      }
      if (change) loraChange = change;
    }
    f.hub = { up: up ?? (prev ? prev.up : 0), atMs: up !== null ? atMs : (prev ? prev.atMs : null), connects, modemResets, lowMemNoted, crash: crash || (prev ? prev.crash : null),
      drops: mesh ? num(mesh.drops) : null, inboxDropped: mesh ? num(mesh.inbox_dropped) : null,
      wifiNoLink: mesh ? num(mesh.wifi_no_link) : null, busySkips: mesh ? num(mesh.busy_skips) : null, loraModuleNoted, loraChange,
      outageKey, gsmOffKey, stackLowNoted, clockBadSince, clockBadNoted };
  }

  function onMotorNodesFlags(farmId, f, flags, atMs, out) {
    if (!flags || typeof flags !== "object") return;
    const prev = f.online;
    const next = {};
    for (const [k, v] of Object.entries(flags)) {
      if (!/^\d+$/.test(k) || typeof v !== "boolean") continue;
      next[k] = { on: v, since: prev && prev[k] && prev[k].on === v ? prev[k].since : atMs };
      if (!prev || !prev[k] || prev[k].on === v) continue;
      const unit = `MOTOR_${k}`;
      if (v) out.push({ farmId, unit, kind: "node_online", detail: { offline_s: Math.round((atMs - prev[k].since) / 1000) } });
      else out.push({ farmId, unit, kind: "node_offline", detail: { online_s: Math.round((atMs - prev[k].since) / 1000) } });
    }
    f.online = next;
  }

  function onNodeStatus(farmId, f, unit, p, out, atMs) {
    const up = num(p.device_uptime_sec);
    const prev = f.nodes.get(unit);
    const fw = p.fw_version || null;
    const rebooted = up !== null && restartedSince(prev, up, atMs);
    if (up !== null) {
      if (rebooted) {
        out.push({ farmId, unit, kind: "node_reboot", detail: {
          reset_reason: p.reset_reason || null, restart_cause: p.restart_cause || null, fw,
          uptime_before_s: prev ? prev.up : null, uptime_s: up } });
      }
    }
    const crash = typeof p.crash === "string" && p.crash ? p.crash : null;
    if (crash && (prev ? prev.crash !== crash : up !== null && up < FRESH_BOOT_SEC)) {
      out.push({ farmId, unit, kind: "node_crash", detail: { crash, fw, reset_reason: p.reset_reason || null } });
    }
    const restarts = num(p.mesh_restarts);
    const sameBoot = prev && up !== null && !rebooted;
    if (sameBoot && restarts !== null && prev.restarts !== null && restarts > prev.restarts) {
      out.push({ farmId, unit, kind: "node_mesh_restart", detail: {
        times: restarts - prev.restarts, hub_silent_sec: num(p.hub_silent_sec), peers: num(p.mesh_peers) } });
    }
    // The unit's record of its last cut-off from the hub (motor-node firmware of Dec 2026 - numbered 1.0.1 -
    // status mesh_link): logged when a new one appears. hub_dbm 0 = the hub's
    // AP never seen in its scans meanwhile (the hub's signal doesn't reach
    // it); any value = seen, and the link still didn't come (the hub didn't
    // take it - see the hub's mesh_wifi_no_link).
    const ml = p.mesh_link && typeof p.mesh_link === "object" ? p.mesh_link : null;
    const cutKey = ml && num(ml.cut_s) ? `${ml.cut_s}/${ml.cut_rebuilds}/${ml.cut_hub_dbm}` : null;
    if (sameBoot && cutKey && prev.cutKey !== undefined && cutKey !== prev.cutKey) {
      out.push({ farmId, unit, kind: "node_cut_off", detail: {
        s: num(ml.cut_s), rebuilds: num(ml.cut_rebuilds), hub_dbm: num(ml.cut_hub_dbm) } });
    }
    // No time (ts 0) for over NODE_CLOCK_MISSING_MS: its clock chip is
    // missing or unreadable (the hub sends set_time within 30 s otherwise).
    // Motor-node firmware 1.0.2 keeps the hub's time in memory
    // without the chip ("rtc_soft"), so its ts isn't 0 - the chip still
    // counts as missing while the status says "not_found" (or, from 1.0.11
    // on, "unreadable": it answers, but its time can't be trusted, and the
    // unit runs on its own timer). Once per episode - the time (and the
    // chip) coming back ends it.
    const ts = num(p.ts);
    const chipMissing = p.rtc === "not_found" || p.rtc === "unreadable";
    let noTimeSince = prev ? prev.noTimeSince : null;
    let clockNoted = prev ? prev.clockNoted : false;
    if (ts === 0 || chipMissing) {
      if (noTimeSince === null || noTimeSince === undefined) noTimeSince = atMs;
      if (!clockNoted && atMs - noTimeSince >= NODE_CLOCK_MISSING_MS) {
        out.push({ farmId, unit, kind: "node_clock_missing", detail: {
          rtc: typeof p.rtc === "string" ? p.rtc : null, minutes: Math.round((atMs - noTimeSince) / 60000),
          ...(p.rtc_soft ? { on_hub_time: ts !== null && ts > 0 } : {}) } });
        clockNoted = true;
      }
    } else if (ts !== null) {
      noTimeSince = null;
      clockNoted = false;
    }
    f.nodes.set(unit, { up: up ?? (prev ? prev.up : 0), atMs: up !== null ? atMs : (prev ? prev.atMs : null), crash: crash || (prev ? prev.crash : null), restarts,
      noTimeSince, clockNoted, cutKey: cutKey ?? (prev && prev.cutKey !== undefined ? prev.cutKey : null) });
  }

  // A motor's voltage reading far above its own normal (voltageCheck.js):
  // the first spike is recorded at once, later ones at most once an hour
  // with how many there were - a sensor that glitches all day is one row an
  // hour, not hundreds. Normal = the median of the last readings per phase.
  function onVoltage(farmId, f, unit, p, out, atMs) {
    if (!p.v || typeof p.v !== "object") return;
    const v = PH.map((k) => Number(p.v[k]) || 0);
    let s = f.volts.get(unit);
    if (!s) { s = { hist: [[], [], []], count: 0, loggedAt: null }; f.volts.set(unit, s); }
    const normal = s.hist.map((h) => (h.length >= VOLT_HISTORY_MIN ? median(h) : null));
    const high = v.map((x, k) => normal[k] && normal[k] > 150 && x > SPIKE_MIN_V && x > normal[k] * SPIKE_RATIO);
    if (high.some(Boolean)) {
      s.count++;
      if (s.loggedAt === null || atMs - s.loggedAt >= VOLT_SPIKE_LOG_EVERY_MS) {
        const k = v.indexOf(Math.max(...v.filter((_, j) => high[j])));
        out.push({ farmId, unit, kind: "voltage_spike", detail: {
          phase: PH[k].toUpperCase(), v: v[k], normal: Math.round(normal[k]), ratio: Math.round((v[k] / normal[k]) * 100) / 100,
          all_phases: high.every(Boolean), times: s.count } });
        s.loggedAt = atMs;
        s.count = 0;
      }
      return;   // a spike isn't "normal" - kept out of the history
    }
    v.forEach((x, k) => { if (x > 150) { s.hist[k].push(x); if (s.hist[k].length > VOLT_HISTORY) s.hist[k].shift(); } });
  }

  return {
    onMessage(farmId, eventType, payload, atMs = Date.now()) {
      const out = [];
      const f = farmState(farmId);
      if (f.lastMsgAt !== null && atMs - f.lastMsgAt >= HUB_SILENCE_MS) {
        out.push({ farmId, unit: "hub", kind: "hub_silent", detail: {
          from: new Date(f.lastMsgAt).toISOString(), minutes: Math.round((atMs - f.lastMsgAt) / 60000) } });
      }
      f.lastMsgAt = atMs;
      const p = payload && typeof payload === "object" ? payload : null;
      if (!p) return out;
      if (eventType === "health_health") onHealth(farmId, f, p, out, atMs);
      const m = /^motor(\d+)_status$/.exec(eventType || "");
      if (m && p.event === undefined) {
        onVoltage(farmId, f, `MOTOR_${m[1]}`, p, out, atMs);
        if (m[1] === "1") onMotorNodesFlags(farmId, f, p.motor_nodes, atMs, out);
        else onNodeStatus(farmId, f, `MOTOR_${m[1]}`, p, out, atMs);
      }
      return out;
    }
  };
}

