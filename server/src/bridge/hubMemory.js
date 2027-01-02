// What a master unit's memory and connection figures mean, for the farm report.

const older = (v, than) => {
  const a = String(v || "").split(".").map(Number), b = than.split(".").map(Number);
  if (a.length !== 3 || a.some((n) => !Number.isFinite(n))) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
};

// A V1 board before firmware 1.0.15 counted ~43 KB of leftover instruction
// memory that nothing can use as free (largest block: always 42996 B).
export const V1_UNUSABLE = 43 * 1000;
export function memoryNote(h) {
  if (h.board !== "v1" || !older(h.fw_version, "1.0.15") || typeof h.free_heap !== "number") return "";
  const kb = (b) => `${Math.max(0, Math.round((b - V1_UNUSABLE) / 1000))} kB`;
  return `   (V1 before 1.0.15 counts ~43 kB too much: really about ${kb(h.free_heap)} free` +
    `${typeof h.min_free_heap === "number" ? `, lowest ${kb(h.min_free_heap)}` : ""})`;
}

// A V3 master slept through a power cut to save its cell (health
// battery_sleep, firmware 1.0.21): the sleep its last start came out of.
const WOKE = { r_phase: "the R phase came back", charger: "the charger (R phase not seen: check its voltage sensor)", button: "its button", gave_up: "the sleep kept failing",
  other_phases: "the Y or B phase came back, R still missing" };
export function batterySleepLine(b, dur) {
  if (!b || typeof b !== "object" || !Number.isFinite(b.s)) return "";
  const v = (mv) => (Number.isFinite(mv) && mv > 0 ? `${(mv / 1000).toFixed(2)} V` : "?");
  return `slept ${dur(b.s)} before this start, cell ${v(b.from_mv)} -> ${v(b.to_mv)}, woken: ${WOKE[b.by] || "?"}` +
    `${Number.isFinite(b.at_percent) ? ` (sleeps from ${b.at_percent}% down)` : ""}`;
}

// What ended the session (last_outage.by / .code, firmware 1.0.15).
export function closedBy(o) {
  const code = typeof o.code === "number" ? o.code : null;
  switch (o.by) {
    case "server": return "the server ended it";
    case "modem": return code === 1 ? "closed from the other end (server or mobile network)"
      : code === 2 ? "the modem gave up sending" : code === 0 ? "closed by the modem itself" : "the modem reported it closed";
    // 0x7780: the server's own alarm - what it got from the farm was damaged
    // (a real nginx sends it for a changed, lost or repeated byte).
    case "tls": return code === 0x7780 ? "the server got damaged data from the master"
      : code === 0x7180 ? "damaged data received" : code === 0x7f00 ? "out of memory while receiving"
      : `unreadable data (error 0x${(code ?? 0).toString(16)})`;
    case "send": return `sending failed${SEND_WHY[code] ? ` - ${SEND_WHY[code]}` : ""}`;
    default: return "";
  }
}

// Why a send failed for good (firmware 1.0.16): the modem's own number, or
// from 100 the driver's (SendError in Motor's TinyGsmClientA7672x.h).
const SEND_WHY = {
  2: "the modem's mobile data was closed", 4: "the modem kept refusing it (code 4)", 8: "the modem stayed busy",
  100: "the modem kept refusing it", 101: "the modem did not answer", 102: "the modem did not confirm it",
  103: "the modem refused the data", 104: "the modem lost the data", 105: "the modem was too slow",
};

// What the hub sent last before the server's alarm for damaged data
// (last_outage.msgs, firmware 1.0.17: [what, bytes, ms before], newest first).
const MSG_NAME = {
  health: "health report", valves: "valve status", sensors: "sensor status", ota: "update status", backup: "settings copy",
  data: "long message", t1: "sign-in", t4: "receipt", t8: "subscribe", t12: "ping",
};
export function sentName(tag) {
  const m = /^(\d{1,2})\/(status|response)$/.exec(tag);
  if (m) return `Motor ${m[1]} ${m[2] === "status" ? "status" : "answer"}`;
  return MSG_NAME[tag] || String(tag);
}
// Only what a hub can send: at most 3, [short text, bytes, ms].
export function damageMsgs(o) {
  if (!o || !Array.isArray(o.msgs)) return [];
  return o.msgs.slice(0, 3).filter((m) => Array.isArray(m) && typeof m[0] === "string" && /^[\x21-\x7e]{1,10}$/.test(m[0]) &&
    Number.isFinite(m[1]) && m[1] > 0 && Number.isFinite(m[2]) && m[2] >= 0).map((m) => [m[0], m[1], m[2]]);
}
export function damageLine(o) {
  return damageMsgs(o).map(([t, n, ms]) => `${sentName(t)} ${n} B ${(ms / 1000).toFixed(1)} s before`).join(", ");
}
// All drops of that kind in the window (rows: device_failures.detail) - which
// message was the last one sent, and how large they were.
export function damageSummary(details) {
  const by = new Map();
  let n = 0;
  for (const d of details) {
    if (!d || d.by !== "tls" || d.code !== 0x7780) continue;
    n++;
    const [first] = damageMsgs(d);
    if (!first) continue;
    const k = sentName(first[0]), e = by.get(k) || { n: 0, min: Infinity, max: 0 };
    e.n++; e.min = Math.min(e.min, first[1]); e.max = Math.max(e.max, first[1]);
    by.set(k, e);
  }
  if (!n) return "";
  const parts = [...by].sort((a, b) => b[1].n - a[1].n).map(([k, e]) => `${k} ${e.n}x (${e.min === e.max ? e.min : `${e.min}-${e.max}`} B)`);
  return `${n} drop(s)${parts.length ? ` - sent last: ${parts.join(", ")}` : ""}`;
}

// health.gsm_send (firmware 1.0.16): sends the modem refused or was slow to
// take, that went out all the same. Before 1.0.16 each ended the connection.
export function gsmSendLine(g) {
  if (!g || typeof g !== "object" || !(g.held > 0)) return "";
  const why = g.err ? ` (last refusal: ${g.err === 100 ? "no number" : `code ${g.err}`})` : "";
  return `${g.held} send(s) had to wait for the modem since boot and went out, longest ${((Number(g.ms) || 0) / 1000).toFixed(1)} s${why}`;
}
