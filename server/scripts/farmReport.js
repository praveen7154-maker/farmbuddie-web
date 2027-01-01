// A farm's health on one screen, from the VPS alone - the hub and each
// motor node right now, and every failure in the last N days (failure log,
// see src/bridge/failureLog.js - kept a year).
//
//   docker compose exec bridge node scripts/farmReport.js 0002
//   docker compose exec bridge node scripts/farmReport.js 0002 --days 30
//   docker compose exec bridge node scripts/farmReport.js 0002 --all     (every failure row, not just the last 40)
//   docker compose exec bridge node scripts/farmReport.js 0002 --backfill
//       once, for a farm with no failure rows yet: replays its stored device
//       data (up to 15 days) through the same detector, so its history is
//       there at once instead of starting from today.
//
// Reads only. Times are IST.

import { pool } from "../src/bridge/postgres.js";
import { createFailureDetector, ensureFailureSchema } from "../src/bridge/failureLog.js";
import { analyseVoltage, PH } from "../src/bridge/voltageCheck.js";
import { reachability } from "../src/bridge/reachable.js";
import { gsmOffLine } from "../src/bridge/gsmOff.js";
import { batterySleepLine, memoryNote, closedBy, gsmSendLine, damageLine, damageSummary } from "../src/bridge/hubMemory.js";

// A LoRa signal: from -15 dBm up the receiver is at the top of its scale
// (units a few feet apart at full power read about -1 dBm) - said as such,
// not as a number that looks like a fault. Same rule as the app's LoraSignal.
const loraDbm = (dbm) => (dbm != null && dbm !== 0 && dbm >= -15 ? `${dbm} dBm (very strong - units very close)` : `${dbm} dBm`);

const args = process.argv.slice(2);
const farmId = args.find((a) => /^\d{1,6}$/.test(a));
const daysArg = args.indexOf("--days");
const days = daysArg >= 0 ? Math.max(1, Number(args[daysArg + 1]) || 7) : 7;
const all = args.includes("--all");
const backfill = args.includes("--backfill");

if (!farmId) {
  console.log("Usage: node scripts/farmReport.js <farmId> [--days N] [--all] [--backfill]");
  process.exit(1);
}

const ist = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hourCycle: "h23" }) : "-");
const ago = (d) => {
  if (!d) return "never";
  const s = Math.round((Date.now() - new Date(d).getTime()) / 1000);
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${(s / 3600).toFixed(1)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};
const dur = (sec) => {
  if (sec == null || !Number.isFinite(Number(sec))) return "-";
  const s = Number(sec);
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${(s / 3600).toFixed(1)} h`;
  return `${(s / 86400).toFixed(1)} days`;
};

// A motor's current as the app shows it: the last status now, and over the
// window how often it was running with no current (a sensor / CT problem,
// or a start that didn't take) or stopped with current flowing (a run the
// app didn't know about). Status "i" in amps per phase, "state" 1 = running.
async function currentCheck(eventType, prefix = "current") {
  const tag = (what) => `  ${`${prefix} ${what}`.padEnd(17)} `;
  const { rows } = await pool.query(
    `SELECT payload->'state' AS state, payload->'i' AS i, payload->'v' AS v, recorded_at FROM device_events
      WHERE farm_id = $1 AND event_type = $2 AND NOT (payload ? 'event')
        AND recorded_at > now() - make_interval(days => $3) ORDER BY recorded_at`, [farmId, eventType, days]);
  const amps = (i) => (i && typeof i === "object" ? Math.max(Number(i.r) || 0, Number(i.y) || 0, Number(i.b) || 0) : null);
  const three = (o, unit) => (o && typeof o === "object" ? `${[o.r, o.y, o.b].map((x) => (x == null ? "-" : Number(x).toFixed(unit === "A" ? 1 : 0))).join("/")} ${unit}` : "-");
  const lines = [];
  const last = rows[rows.length - 1];
  if (last) {
    const st = Number(last.state);
    lines.push(`${tag("now")}${st === 1 ? "RUNNING" : st === 2 ? "STARTING" : "stopped"}, I ${three(last.i, "A")}, V ${three(last.v, "V")} (status ${ago(last.recorded_at)})`);
  }
  let run = 0, runNoI = 0, stopI = 0, sum = 0, lo = Infinity, hi = 0, lastNoI = null, lastStopI = null;
  for (const r of rows) {
    const a = amps(r.i);
    if (a == null) continue;
    if (Number(r.state) === 1) {
      run++;
      if (a < 0.5) { runNoI++; lastNoI = r.recorded_at; } else { sum += a; lo = Math.min(lo, a); hi = Math.max(hi, a); }
    } else if (Number(r.state) === 0 && a > 1) { stopI++; lastStopI = r.recorded_at; }
  }
  if (run) {
    const good = run - runNoI;
    lines.push(`${tag("running")}${run} status(es) while running${good ? ` - ${(sum / good).toFixed(1)} A typical, ${lo.toFixed(1)}-${hi.toFixed(1)} A` : ""}` +
      `${runNoI ? `, ${runNoI} with NO current (last ${ist(lastNoI)})   <-- running in the app, no current measured` : ""}`);
  }
  if (stopI) lines.push(`${tag("stopped")}${stopI} status(es) showed stopped with current flowing (last ${ist(lastStopI)})   <-- the app said stopped`);
  return lines;
}

// A motor's supply voltage as its unit measured it, over the window: its
// normal level per phase (median), the statuses that read far above it, and
// - for a motor unit - how it compared with Motor 1 at the same moment (on
// most farms the same supply). A one-phase jump to ~1.73x normal that comes
// and goes is the sensor reading phase-to-phase (its neutral / reference
// wire, or a glitch on its I2C converter - motor-node vi_sensor.cpp), not the
// supply: a real surge lifts every phase, and Motor 1 would see it too.
// Spikes shorter than the trip delay never trip the motor, so only this
// shows them (farm 0002, Motor 2, Dec 2026: ~400 V for a moment, then 230).
let motor1VoltsCache = null;
async function voltRows(eventType) {
  const { rows } = await pool.query(
    `SELECT payload->'v' AS v, recorded_at FROM device_events
      WHERE farm_id = $1 AND event_type = $2 AND NOT (payload ? 'event')
        AND recorded_at > now() - make_interval(days => $3) ORDER BY recorded_at`, [farmId, eventType, days]);
  return rows.filter((r) => r.v && typeof r.v === "object")
    .map((r) => ({ at: new Date(r.recorded_at).getTime(), v: PH.map((p) => Number(r.v[p]) || 0) }));
}
async function voltageCheck(eventType, prefix = "voltage") {
  const tag = (what) => `  ${`${prefix} ${what}`.padEnd(17)} `;
  const rows = await voltRows(eventType);
  if (!rows.length) return [];
  let ref = null;
  if (eventType !== "motor1_status") {
    if (!motor1VoltsCache) motor1VoltsCache = await voltRows("motor1_status");
    ref = motor1VoltsCache;
  }
  const a = analyseVoltage(rows, ref);
  const lines = [];
  if (a.med.some((x) => x)) lines.push(`${tag("normal")}${a.med.map((x) => (x ? Math.round(x) : "-")).join("/")} V (R/Y/B median of ${rows.length} statuses)`);
  if (a.spikes.length) {
    const last = a.spikes[a.spikes.length - 1];
    const max = a.spikes.reduce((x, y) => (y.v > x.v ? y : x));
    const sqrt3 = a.spikes.filter((s) => !s.allPhases && s.ratio > 1.55 && s.ratio < 1.9).length;
    const real = a.spikes.filter((s) => s.allPhases).length;
    lines.push(`${tag("spikes")}${a.spikes.length} status(es) read far above normal - max ${max.v} V on ${PH[max.phase].toUpperCase()}, last ${ist(last.at)}` +
      (sqrt3 ? `\n${tag("")}${sqrt3} of them one phase at ~1.73x normal   <-- the sensor reading phase-to-phase, not the supply: check this unit's voltage sensor neutral / reference wire and its connector` : "") +
      (real ? `\n${tag("")}${real} with every phase high together - a real supply surge` : ""));
  }
  if (a.compared && a.differ) {
    const w = a.worst;
    lines.push(`${tag("vs Motor 1")}${a.differ} of ${a.compared} statuses differ over 20% from Motor 1 at the same moment` +
      ` (worst ${w.v} V vs ${w.m} V on ${PH[w.k].toUpperCase()}, ${ist(w.at)})   <-- same supply? then this unit's voltage reading is off`);
  } else if (a.compared) {
    lines.push(`${tag("vs Motor 1")}matches Motor 1 within 20% (${a.compared} statuses compared)`);
  }
  return lines;
}

// A message stored long after the hub made it (its own "ts"): up to 28 Dec
// 2026 every server restart stored a silent farm's old valves snapshot once
// more, with the time of the restart. Not a sign of life. Health always
// counts - a hub whose clock is wrong is still heard.
const STORED_LATE = `(event_type <> 'health_health' AND CASE WHEN payload->>'ts' ~ '^[0-9]{10}$'
  THEN recorded_at - to_timestamp((payload->>'ts')::bigint) > interval '10 minutes' ELSE false END)`;

async function latest(eventType, extraWhere = "") {
  const { rows } = await pool.query(
    `SELECT payload, recorded_at FROM device_events
      WHERE farm_id = $1 AND event_type = $2 ${extraWhere}
      ORDER BY recorded_at DESC LIMIT 1`, [farmId, eventType]);
  return rows[0] || null;
}

// The newest snapshot by when the hub made it; if every one was stored late
// (the hub's clock is wrong), simply the newest.
const latestSnapshot = async (eventType) => (await latest(eventType, `AND NOT ${STORED_LATE}`)) || (await latest(eventType));

async function runBackfill() {
  await ensureFailureSchema();
  const have = (await pool.query(`SELECT count(*)::int AS n FROM device_failures WHERE farm_id = $1`, [farmId])).rows[0].n;
  if (have > 0) {
    console.log(`Farm ${farmId} already has ${have} failure rows - backfill skipped (it is only for a farm with none).`);
    return;
  }
  const detector = createFailureDetector();
  let lastId = 0, seen = 0, found = 0;
  for (;;) {
    const { rows } = await pool.query(
      `SELECT id, event_type, payload, recorded_at FROM device_events
        WHERE farm_id = $1 AND id > $2 ORDER BY id LIMIT 5000`, [farmId, lastId]);
    if (rows.length === 0) break;
    for (const r of rows) {
      lastId = r.id;
      seen++;
      for (const x of detector.onMessage(farmId, r.event_type, r.payload, new Date(r.recorded_at).getTime())) {
        await pool.query(`INSERT INTO device_failures (farm_id, unit, kind, detail, at) VALUES ($1, $2, $3, $4, $5)`,
          [farmId, x.unit, x.kind, x.detail || {}, r.recorded_at]);
        found++;
      }
    }
  }
  console.log(`Backfill: ${seen} stored messages replayed, ${found} failures recorded for farm ${farmId}.`);
}

async function main() {
  if (backfill) await runBackfill();
  console.log(`\n=== Farm ${farmId} - ${ist(new Date())} IST - last ${days} day(s) ===\n`);

  // ---- hub ----
  const health = await latest("health_health");
  const status = await latest("motor1_status", "AND NOT (payload ? 'event')");
  const lastAny = (await pool.query(
    `SELECT max(recorded_at) AS at FROM device_events WHERE farm_id = $1 AND recorded_at > now() - interval '15 days' AND NOT ${STORED_LATE}`, [farmId])).rows[0]?.at;
  console.log("HUB");
  console.log(`  last message      ${ist(lastAny)} (${ago(lastAny)})${lastAny && Date.now() - new Date(lastAny) > 15 * 60000 ? "   <-- OFFLINE" : ""}`);
  if (health) {
    const h = health.payload;
    console.log(`  firmware          ${h.fw_version || "-"} (board ${h.board || "-"})`);
    console.log(`  up since boot     ${dur(h.device_uptime_sec)} - last reset: ${h.reset_reason || "-"}${h.restart_cause ? ` / ${h.restart_cause}` : ""}`);
    // After a freeze (task-watchdog reset): what each CPU ran and who held
    // the mesh lock then (hub firmware 1.0.2).
    if (h.wdt_note) console.log(`  at the freeze     ${h.wdt_note}`);
    if (h.rtc_ok === false) console.log(`  clock chip: MISSING or unreadable (check the ${h.board === "v1" ? "DS3231 module" : "clock chip and its supply"}) - running on the server's time meanwhile`);
    console.log(`  link              ${h.transport || "-"}, signal ${h.signal_pct ?? "-"}%, server connects since boot ${h.mqtt_connects ?? "-"}, modem resets ${h.modem_resets ?? "-"}`);
    // Master 1.0.11+: on WiFi through the installer's hotspot ("irrigo") - the farm's own WiFi isn't set yet.
    if (h.wifi_installer) console.log(`  WiFi              on the installer's hotspot "irrigo"   <-- set the farm's own WiFi from the Irrigo app`);
    // Reachable: the hub sends health every 5 min - a gap over 7 min is time
    // the farmer couldn't reach it (link down, power off, restarting).
    {
      const nowMs = Date.now(), fromMs = nowMs - days * 86400000;
      const { rows: hs } = await pool.query(
        `(SELECT recorded_at FROM device_events WHERE farm_id = $1 AND event_type = 'health_health'
            AND recorded_at <= $2 ORDER BY recorded_at DESC LIMIT 1)
         UNION ALL
         (SELECT recorded_at FROM device_events WHERE farm_id = $1 AND event_type = 'health_health'
            AND recorded_at > $2 ORDER BY recorded_at)
         ORDER BY recorded_at`, [farmId, new Date(fromMs)]);
      const r = reachability(hs.map((x) => new Date(x.recorded_at).getTime()), { fromMs, nowMs });
      if (r) {
        console.log(`  reachable         ${r.pct.toFixed(2)}% of the window - ${r.gaps} gap(s), ${dur(Math.round(r.downMin * 60))} down, longest ${dur(Math.round(r.longestMin * 60))}` +
          `${r.downNow ? "   <-- away now" : r.pct < 99 ? "   <-- under 99 %" : ""}`);
      }
    }
    // Sends the modem was busy for (hub 1.0.16).
    if (gsmSendLine(h.gsm_send)) console.log(`  GSM sending       ${gsmSendLine(h.gsm_send)}`);
    // The hub's own record of its last server link outage (hub 1.0.4).
    if (h.last_outage && typeof h.last_outage === "object") {
      const o = h.last_outage;
      const at = o.at ? ist(new Date(o.at * 1000)) : "?";
      console.log(`  last outage       ${at}, ${dur(o.s)} - lost: ${o.how || "?"}${closedBy(o) ? ` - ${closedBy(o)}` : ""}, back by ${o.fix || "?"}` +
        ` (${o.tries ?? 0} tries${o.fails ? `, ${o.fails} failed` : ""}${o.fail ? `, last at ${o.fail}` : ""}` +
        `${o.resets ? `, ${o.resets} modem reset(s)` : ""}${o.net_down ? ", GSM network seen down" : ""}${o.csq != null ? `, CSQ ${o.csq}` : ""})`);
    }
    // The server got damaged data from the hub: which messages (hub 1.0.17).
    if (damageLine(h.last_outage)) console.log(`  ... sent last     ${damageLine(h.last_outage)} (alarm ${h.last_outage.alert ?? "?"})`);
    const dmg = damageSummary((await pool.query(`SELECT detail FROM device_failures WHERE farm_id = $1 AND kind = 'hub_outage'
      AND at > now() - make_interval(days => $2)`, [farmId, days])).rows.map((r) => r.detail));
    if (dmg) console.log(`  damaged data      ${dmg}`);
    // Why GSM was off for minutes or more (hub 1.0.14) - kept over a power cut.
    if (h.gsm_off && typeof h.gsm_off === "object") console.log(`  GSM off           ${gsmOffLine(h.gsm_off, ist, dur)}`);
    if (h.crash) console.log(`  last crash        ${h.crash}`);
    if (h.battery_mv !== undefined || h.supply_5v_mv !== undefined) {
      const parts = [];
      if (h.battery_mv !== undefined) parts.push(`battery ${(h.battery_mv / 1000).toFixed(2)} V (${h.battery_percent ?? "?"}%)`);
      if (h.supply_5v_mv !== undefined) parts.push(`5V supply ${(h.supply_5v_mv / 1000).toFixed(2)} V`);
      const low5 = h.supply_5v_mv !== undefined && h.supply_5v_mv < 4600;
      console.log(`  power             ${parts.join(", ")}${low5 ? "   <-- the 5V rail is low: check the power supply" : ""}`);
    }
    if (batterySleepLine(h.battery_sleep, dur)) console.log(`  battery sleep     ${batterySleepLine(h.battery_sleep, dur)}`);
    console.log(`  memory            free ${h.free_heap ?? "-"} B, largest block ${h.max_alloc_heap ?? "-"} B` +
      `${h.min_free_heap != null ? `, lowest since boot ${h.min_free_heap} B` : ""}${memoryNote(h)}`);
    // Master unit firmware 1.0.6, V1 board: voltage samples its glitch filter
    // left out since boot (vi_rms.h) - same as the motor units' "vgl".
    if (h.vgl) console.log(`  voltage sensor    ${h.vgl} glitch sample(s) left out since its boot   <-- noisy sensor wiring: check the voltage sensor's connector and its routing away from the contactor`);
    if (h.stack_free) console.log(`  task stack free   ${Object.entries(h.stack_free).map(([k, v]) => `${k} ${v} B`).join(", ")}`);
    if (h.mesh) {
      const m = h.mesh;
      console.log(`  mesh              link drops ${m.drops ?? "-"}, joins ${m.joins ?? "-"}, dropped msgs ${m.inbox_dropped ?? "-"}, ` +
        `longest wait ${m.wait_max_ms ?? "-"} ms, longest loop stall ${m.loop_busy_max_ms ?? "-"} ms (last 5 min)`);
      // The mesh task (hub firmware 1.0.2): its longest single
      // update and the longest a send waited for it (last 5 min); sends
      // skipped because it stayed busy over 2 s (since boot).
      if (m.update_max_ms !== undefined) {
        console.log(`  mesh task         longest update ${m.update_max_ms} ms, longest send wait ${m.lock_wait_max_ms ?? "-"} ms (last 5 min), ` +
          `sends skipped (mesh busy) ${m.busy_skips ?? 0} since boot${m.busy_skips ? "   <-- the mesh task got stuck" : ""}`);
      }
      // Hub 1.0.8 (patched painlessMesh): messages refused on a full link
      // send list, and received messages dropped for want of memory.
      if (m.send_drops !== undefined) {
        console.log(`  mesh buffers      full-link drops ${m.send_drops}, no-memory receive drops ${m.rx_nomem ?? 0} since boot` +
          `${m.rx_nomem ? "   <-- the hub ran out of memory" : ""}`);
      }
      // Links the hub closed because its send list to them stayed full (hub
      // 1.0.10 - a unit that heard nothing from the hub while the hub heard it).
      if (m.one_way_closed !== undefined) {
        console.log(`  one-way links     ${m.one_way_closed} closed since boot (send list full 30 s)` +
          (m.one_way_closed ? ` - last: id ${m.one_way_last ?? "?"}` : ""));
      }
      // Links of units that lost their power, dropped after 10 s (hub 1.0.17).
      if (m.dead_links) console.log(`  dead units        ${m.dead_links} link(s) dropped since boot (no answer for 10 s in a power cut, or memory short)`);
      // Units that joined the hub's WiFi but whose mesh link never followed -
      // the hub didn't take the link (hub firmware of Dec 2026, numbered 1.0.1 - mesh_join_watch.h).
      if (m.wifi_joins !== undefined) {
        console.log(`  WiFi joins        ${m.wifi_joins} since boot, ${m.wifi_no_link ?? 0} with no mesh link after` +
          `${m.wifi_no_link ? "   <-- the hub didn't take those links" : ""}`);
      }
      // Which device linked / dropped last: painlessMesh's node id is the
      // last 4 bytes of the unit's WiFi MAC (its station MAC, or the AP one =
      // station + 1). Units report their eFuse MAC as "mac" printed from a
      // little-endian uint64 - byte-reversed (MOTOR_3 "D06A0FE9BFB4" is
      // B4:BF:E9:0F:6A:D0) - so both byte orders are tried, against every
      // unit that reported a MAC and the hub's own list (mesh_units_seen_mac,
      // which also covers valve units).
      const { rows: macRows } = await pool.query(
        `SELECT DISTINCT ON (event_type) event_type, upper(payload->>'mac') AS mac,
                payload->'mesh_units_seen' AS seen, payload->'mesh_units_seen_mac' AS seen_mac
           FROM device_events
          WHERE farm_id = $1 AND recorded_at > now() - interval '60 days'
            AND (payload ? 'mac' OR payload ? 'mesh_units_seen_mac')
          ORDER BY event_type, recorded_at DESC`, [farmId]);
      const knownMacs = new Map();   // MAC hex (as reported) -> unit name
      for (const r of macRows) {
        if (r.mac) knownMacs.set(r.mac, r.event_type.replace(/_status$/, "").replace(/^motor(\d+)/, "MOTOR_$1"));
        if (Array.isArray(r.seen) && Array.isArray(r.seen_mac)) {
          r.seen_mac.forEach((mac, i) => { if (mac && r.seen[i]) knownMacs.set(String(mac).toUpperCase(), r.seen[i]); });
        }
      }
      const unitForNodeId = (id) => {
        const want = new Set([Number(id) >>> 0, (Number(id) - 1) >>> 0]);
        const names = new Set();
        for (const [mac, name] of knownMacs) {
          if (!/^[0-9A-F]{12}$/.test(mac)) continue;
          const bytes = mac.match(/../g);
          for (const order of [bytes, [...bytes].reverse()]) {
            if (want.has(parseInt(order.slice(2).join(""), 16) >>> 0)) names.add(name);
          }
        }
        return [...names];
      };
      for (const [what, id] of [["linked", m.last_join], ["dropped", m.last_drop], ["no link", m.wifi_no_link_last]]) {
        if (!id) continue;
        const hex = (Number(id) >>> 0).toString(16).padStart(8, "0").toUpperCase();
        const who = unitForNodeId(id);
        const name = who.length ? who.join(", ") : "not a unit that has reported here";
        console.log(`  last device ${what.padEnd(7)} id ${id} (MAC ..:${hex.match(/../g).join(":")}) - ${name}`);
      }
      for (const [k, n] of Object.entries(m.motor_nodes || {})) {
        console.log(`  motor ${k} (hub)    ${n.online ? "online" : "OFFLINE"}, heard ${Number.isFinite(n.seen_s) && n.seen_s >= 0 && n.seen_s < 4000000000 ? `${n.seen_s} s ago` : "never (since hub boot)"}, ` +
          `went offline ${n.offline_n} time(s) since hub boot, rssi ${n.link === "lora" ? loraDbm(n.rssi) : n.rssi}, ${n.link}`);
      }
    } else {
      console.log("  mesh              off (no motor / valve units on this farm) - or hub firmware older than this report");
    }
    if (h.lora) {
      const l = h.lora;
      console.log(`  lora              ${l.kbps ?? "-"} kbps, channel ${l.ch ?? "-"}, module ${l.cfg ?? "-"}${l.changing ? ", SPEED CHANGE UNDER WAY" : ""}${l.change ? ` - last change: ${l.change}` : ""}`);
      for (const u of l.units || []) {
        console.log(`  lora ${String(u.u).padEnd(12)} ${u.dbm != null ? loraDbm(u.dbm) : "signal -"}, heard ${u.seen_s ?? "-"} s ago${u.lr === false ? ", OLD FIRMWARE (can't follow a speed change)" : ""}`);
      }
    }
  } else {
    console.log("  no health report in the last 15 days");
  }
  if (status?.payload?.motor_nodes) console.log(`  node flags        ${JSON.stringify(status.payload.motor_nodes)}`);
  for (const l of await currentCheck("motor1_status", "motor 1")) console.log(l);
  for (const l of await voltageCheck("motor1_status", "motor 1 V")) console.log(l);

  // ---- valve units (the hub's valves topic snapshot) ----
  {
    const { rows: vs } = await pool.query(
      `SELECT payload, recorded_at FROM device_events WHERE farm_id = $1 AND event_type = 'valves_status'
         AND recorded_at > now() - make_interval(days => $2) ORDER BY recorded_at`, [farmId, days]);
    const last = await latestSnapshot("valves_status");
    const units = Array.isArray(last?.payload?.units) ? last.payload.units : [];
    if (units.length) {
      // Online / offline changes per unit across the window's snapshots.
      const flips = {}, prevOn = {};
      for (const r of vs) for (const u of r.payload?.units || []) {
        if (prevOn[u.u] !== undefined && prevOn[u.u] !== !!u.on) {
          flips[u.u] = flips[u.u] || { off: 0, on: 0, lastOff: null };
          if (u.on) flips[u.u].on++; else { flips[u.u].off++; flips[u.u].lastOff = r.recorded_at; }
        }
        prevOn[u.u] = !!u.on;
      }
      console.log("\nVALVE UNITS");
      console.log(`  last snapshot     ${ist(last.recorded_at)} (${ago(last.recorded_at)})`);
      for (const u of units) {
        const f = flips[u.u];
        console.log(`  ${String(u.u).padEnd(17)} ${u.on ? "online " : "OFFLINE"}, valves ${u.o + 1}-${u.o + u.n}, signal ${u.sig ?? "-"}%, ` +
          `${u.lk || "-"}, fw ${u.fw || "-"}${u.k ? `, ${u.k}` : ""}` +
          (f ? ` - went offline ${f.off}x, back ${f.on}x in the window${f.lastOff ? ` (last off ${ist(f.lastOff)})` : ""}` : ""));
        // Battery units (DC valve, master unit 1.0.4): cell, check-ins, alerts.
        if (u.bat != null || u.slp) {
          console.log(`  ${"".padEnd(17)} battery ${u.bat ?? "-"}%${u.chg ? " charging" : ""}${u.mv ? ` (${u.mv} mV)` : ""}${u.sol != null ? `, solar ${(u.sol / 1000).toFixed(1)} V${u.si != null ? ` ${u.si} mA` : ""}` : ""}` +
            `${u.slp ? `, checks in every ${dur(u.nx)}, last ${dur(u.age)} before the snapshot` : ""}${u.wor ? ", woken by radio for commands" : ""}` +
            `${u.al ? `, alerts: ${u.al}` : ""}${u.bat != null && u.bat <= 15 && !u.chg ? "   <-- battery low" : ""}`);
        }
      }
      // Valve -> motor map (installer, in the Irrigo app): absent = every valve Motor 1's.
      const own = last.payload?.own && typeof last.payload.own === "object" ? last.payload.own : null;
      const list = (hex) => {
        let m;
        try { m = BigInt(`0x${hex || "0"}`); } catch { return []; }
        const out = [];
        for (let v = 1; v <= 64 && m > 0n; v++, m >>= 1n) if (m & 1n) out.push(v);
        return out;
      };
      if (own && Object.keys(own).length) {
        const mapped = Object.entries(own).map(([m, hex]) => `Motor ${m}: ${list(hex).join(",")}`).join("; ");
        const start = Object.entries(last.payload.nstart || {}).map(([m, hex]) => `Motor ${m}: ${list(hex).join(",") || "-"}`).join("; ");
        console.log(`  valve -> motor    ${mapped}; every other valve Motor 1${last.payload.m1_none ? " (Motor 1 has none)" : ""}`);
        if (start) console.log(`  start valves      ${start}`);
      } else {
        console.log("  valve -> motor    every valve Motor 1 (no map)");
      }
    }
  }

  // ---- sensor units (sensors topic, master unit 1.0.4: Water-Level) ----
  {
    const last = await latestSnapshot("sensors_status");
    const units = Array.isArray(last?.payload?.units) ? last.payload.units : [];
    if (units.length) {
      console.log("\nSENSOR UNITS");
      console.log(`  last snapshot     ${ist(last.recorded_at)} (${ago(last.recorded_at)})`);
      for (const u of units) {
        const reading = u.k === "level"
          ? (u.cm != null ? `level ${u.cm} cm${u.pct != null ? ` (${u.pct}%)` : ""}` : "NO LEVEL (probe fault)") + (u.ma != null ? `, probe ${u.ma} mA` : "")
          : JSON.stringify(u).slice(0, 80);
        console.log(`  ${String(u.u).padEnd(17)} ${u.on ? "online " : "OFFLINE"}, ${u.k || "?"}, ${reading}, signal ${u.sig ?? "-"}%, ${u.lk || "-"}, fw ${u.fw || "-"}`);
        console.log(`  ${"".padEnd(17)} battery ${u.bat ?? "-"}%${u.chg ? " charging" : ""}${u.sol != null ? `, solar ${(u.sol / 1000).toFixed(1)} V${u.si != null ? ` ${u.si} mA` : ""}` : ""}, reports at least every ${dur(u.nx)}, last ${dur(u.age)} before the snapshot` +
          `${u.motor ? `, Motor ${u.motor}` : ""}${u.al ? `, alerts: ${u.al}` : ""}`);
      }
    }
  }

  // ---- motor nodes ----
  const { rows: nodeTypes } = await pool.query(
    `SELECT DISTINCT event_type FROM device_events
      WHERE farm_id = $1 AND event_type ~ '^motor([2-9]|[1-9][0-9])_status$' AND recorded_at > now() - interval '15 days'
      ORDER BY event_type`, [farmId]);
  for (const { event_type: et } of nodeTypes) {
    const n = await latest(et, "AND NOT (payload ? 'event')");
    const label = `MOTOR_${et.match(/^motor(\d+)/)[1]}`;
    console.log(`\n${label}`);
    if (!n) { console.log("  no status in the last 15 days"); continue; }
    const p = n.payload;
    console.log(`  last status       ${ist(n.recorded_at)} (${ago(n.recorded_at)})`);
    console.log(`  firmware          ${p.fw_version || "-"}${p.board ? ` (board ${p.board})` : ""}`);
    console.log(`  up since boot     ${dur(p.device_uptime_sec)} - last reset: ${p.reset_reason || "-"}${p.restart_cause ? ` / ${p.restart_cause}` : ""}`);
    if (p.crash) console.log(`  last crash        ${p.crash}`);
    if (p.free_heap !== undefined) console.log(`  memory            free ${p.free_heap} B, largest block ${p.max_alloc_heap ?? "-"} B` +
      `${p.min_free_heap != null ? `, lowest since boot ${p.min_free_heap} B` : ""}${p.stack_free != null ? `, loop stack free ${p.stack_free} B` : ""}`);
    if (p.mesh_restarts !== undefined) {
      console.log(`  mesh              ${p.mesh_secure === true ? "secure" : p.mesh_secure === false ? "legacy" : "-"}, peers ${p.mesh_peers}, hub last heard ${p.hub_silent_sec} s ago, ` +
        `mesh rebuilt ${p.mesh_restarts} time(s) since boot`);
    }
    if (p.node_rssi_pct !== undefined) console.log(`  signal at hub     ${p.node_rssi_pct}%`);
    // WiFi mesh path now, and its record of the last cut-off from the hub
    // (motor-node firmware of Dec 2026, numbered 1.0.1): whether the hub's signal reached it meanwhile.
    const ml = p.mesh_link && typeof p.mesh_link === "object" ? p.mesh_link : null;
    if (ml) {
      const via = ml.via === "hub" ? `straight to the hub${ml.hub_dbm ? ` (${ml.hub_dbm} dBm)` : ""}`
        : ml.via ? `through unit ${ml.via} (MAC ..:${(Number(ml.via) >>> 0).toString(16).padStart(8, "0").toUpperCase().match(/../g).join(":")})` +
          // motor-node firmware 1.0.3: the hub's AP in its own scans while linked through another unit
          (ml.hub_dbm ? ` - hears the hub itself at ${ml.hub_dbm} dBm` : "")
        : "no link";
      console.log(`  link now          ${via}`);
      // Links moved straight to the hub (from a relay) since its restart, and tries that didn't link.
      if (ml.moves || ml.move_fails) {
        console.log(`  moved to the hub  ${ml.moves ?? 0} time(s) since boot${ml.move_fails ? `, ${ml.move_fails} try(ies) not linked   <-- the hub refused or didn't answer` : ""}`);
      }
      if (ml.cut_s) {
        console.log(`  last cut off      ${dur(ml.cut_s)} from the hub, ${ml.cut_rebuilds ?? "-"} link rebuild(s) - hub's signal ` +
          (ml.cut_hub_dbm ? `seen at ${ml.cut_hub_dbm} dBm at best (it reached this unit; the link wasn't taken)`
                          : "never seen (it doesn't reach this unit where it stands)"));
      }
    }
    if (p.lora) console.log(`  lora              ${p.lora.kbps ?? "-"} kbps, channel ${p.lora.ch ?? "-"}, module ${p.lora.cfg ?? "-"}, hub heard at ${p.lora.hub_dbm != null ? loraDbm(p.lora.hub_dbm) : "-"}${p.lora.scan ? ", LOOKING FOR THE HUB (other speed)" : ""}`);
    // rtc_soft (motor-node firmware 1.0.2): with the chip
    // missing it keeps the hub's time in memory (lost at a restart, sent again).
    const chip = !p.rtc ? ""
      : p.rtc !== "not_found" ? `  clock chip: ${p.rtc}`
      : p.rtc_soft ? `  clock chip: NOT FOUND (check the DS3231 module) - ${p.ts ? "running on the hub's time meanwhile" : "waiting for the hub's time"}`
      : "  clock chip: NOT FOUND (check the DS3231 module)";
    console.log(`  clock             ${p.ts ? ist(p.ts * 1000) : "-"}${p.time_synced === false ? " (not synced)" : ""}${chip}`);
    // Motor-node firmware 1.0.4: voltage samples its glitch filter left out
    // since boot (vi_rms.h) - a steady count is a noisy sensor / I2C wiring.
    if (p.vgl) console.log(`  voltage sensor    ${p.vgl} glitch sample(s) left out since its boot   <-- noisy sensor wiring: check the voltage sensor's connector and its routing away from the contactor`);
    for (const l of await currentCheck(et)) console.log(l);
    for (const l of await voltageCheck(et)) console.log(l);
  }

  // ---- commands: how long each took to answer (src/bridge/cmdLog.js) ----
  // Timed at this server, from the command (an app tap, the app's get_status
  // every 60 s while it's on screen, this server's set_time) to the unit's
  // answer. Over 10 s the farmer waits; no answer, the farmer saw nothing.
  console.log(`\nCOMMANDS - last ${days} day(s) (timed at the server: command -> the unit's answer)`);
  try {
    const { rows: cs } = await pool.query(
      `SELECT motor, cmd, src, sent_at, reply_ms, ok, error, app_delay_s FROM cmd_replies
        WHERE farm_id = $1 AND sent_at > now() - make_interval(days => $2) ORDER BY sent_at`, [farmId, days]);
    const s1 = (ms) => (ms == null ? "-" : `${(ms / 1000).toFixed(1)} s`);
    if (!cs.length) console.log("  none recorded in the window");
    for (const m of [...new Set(cs.map((c) => c.motor))].sort((a, b) => a - b)) {
      const mine = cs.filter((c) => c.motor === m);
      const t = mine.filter((c) => c.reply_ms != null).map((c) => c.reply_ms).sort((a, b) => a - b);
      const q = (f) => (t.length ? t[Math.min(t.length - 1, Math.floor(f * t.length))] : null);
      const none = mine.length - t.length;
      const slow = t.filter((x) => x > 10000).length;
      console.log(`  Motor ${m}${m === 1 ? " (master)" : " (unit)  "}  ${mine.length} sent, ${t.length} answered - typical ${s1(q(0.5))}, 9 in 10 within ${s1(q(0.9))}, slowest ${s1(t[t.length - 1])}` +
        `${slow ? `, ${slow} over 10 s` : ""}${none ? `, ${none} NO ANSWER   <-- the farmer saw nothing` : ""}`);
    }
    const refused = {};
    for (const c of cs) if (c.ok === false) refused[`${c.cmd} (${c.error || "?"})`] = (refused[`${c.cmd} (${c.error || "?"})`] || 0) + 1;
    if (Object.keys(refused).length) console.log(`  refused           ${Object.entries(refused).map(([k, n]) => `${k} ${n}x`).join(", ")}`);
    const held = cs.filter((c) => c.src === "app" && c.app_delay_s != null && c.app_delay_s > 10);
    if (held.length) {
      console.log(`  phone held        ${held.length} tap(s) over 10 s before they reached the server, longest ${dur(Math.max(...held.map((c) => c.app_delay_s)))}` +
        " (the phone's own internet, or its clock)");
    }
    const bad = cs.filter((c) => c.reply_ms == null || c.reply_ms > 10000);
    if (bad.length) {
      console.log("  slow / no answer  (newest first, up to 20)");
      for (const c of bad.slice(-20).reverse()) {
        console.log(`    ${ist(c.sent_at).padEnd(22)} Motor ${c.motor}  ${String(c.cmd).padEnd(20)} ${String(c.src).padEnd(6)} ${c.reply_ms == null ? "NO ANSWER" : s1(c.reply_ms)}`);
      }
    }
  } catch (err) {
    console.log(`  not recorded yet - update the bridge on the VPS (${err.message})`);
  }

  // ---- failures ----
  const { rows: summary } = await pool.query(
    `SELECT unit, kind, count(*)::int AS n, max(at) AS last FROM device_failures
      WHERE farm_id = $1 AND at > now() - make_interval(days => $2)
      GROUP BY unit, kind ORDER BY unit, n DESC`, [farmId, days]);
  console.log(`\nFAILURES - last ${days} day(s)`);
  if (summary.length === 0) console.log("  none recorded");
  for (const r of summary) {
    console.log(`  ${r.unit.padEnd(9)} ${r.kind.padEnd(20)} ${String(r.n).padStart(5)}x   last ${ist(r.last)}`);
  }

  const { rows: list } = await pool.query(
    `SELECT unit, kind, detail, at FROM device_failures
      WHERE farm_id = $1 AND at > now() - make_interval(days => $2)
      ORDER BY at DESC ${all ? "" : "LIMIT 40"}`, [farmId, days]);
  if (list.length) {
    console.log(`\n${all ? "ALL" : "LATEST 40"} (newest first)`);
    for (const r of list) {
      console.log(`  ${ist(r.at).padEnd(22)} ${r.unit.padEnd(9)} ${r.kind.padEnd(20)} ${JSON.stringify(r.detail)}`);
    }
  }
  console.log("");
}

main()
  .catch((err) => { console.error("Report failed:", err.message); process.exitCode = 1; })
  .finally(() => pool.end());
