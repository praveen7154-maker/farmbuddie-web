// The hub's record of GSM being off for over 3 min (health "gsm_off", hub
// 1.0.14 - Motor include/gsm_off.h): { at, s, open | by, last, tries: { reason:
// failed attempts }, restarts, power_ons, resets }.

const TEXT = {
  no_modem: "modem not answering",
  no_sim: "SIM not found",
  no_net: "no operator network",
  no_data: "network there, no data connection",
};
const BY = {
  retry: "a new try",
  modem_reset: "a modem reset",
  restart: "a restart of the master unit",
  power_on: "power off and on",
};

// The reason most of its attempts failed for (the last one, if it sent no counts).
export function gsmOffWhy(g) {
  const n = g.tries && typeof g.tries === "object" ? Object.entries(g.tries).filter(([, v]) => Number.isFinite(v)) : [];
  if (!n.length) return g.last ?? null;
  return n.reduce((a, b) => (b[1] > a[1] ? b : a))[0];
}

// The farm report's line.
export function gsmOffLine(g, ist, dur) {
  const why = gsmOffWhy(g);
  const others = g.tries && typeof g.tries === "object" ? Object.entries(g.tries).filter(([k]) => k !== why) : [];
  const parts = [`${g.tries?.[why] ?? "?"} tries`, ...others.map(([k, v]) => `${v} with ${TEXT[k] ?? k}`)];
  if (g.restarts) parts.push(`${g.restarts} restart(s) of the master unit`);
  if (g.resets) parts.push(`${g.resets >= 255 ? "255+" : g.resets} modem reset(s)`);
  if (g.power_ons) parts.push(`${g.power_ons} power off/on`);
  const since = g.at ? ist(new Date(g.at * 1000)) : "?";
  const check = why === "no_modem" ? "   <-- modem supply / wiring"
    : why === "no_sim" ? "   <-- SIM card / holder"
      : why === "no_data" ? "   <-- SIM plan" : "";
  return `${since}, ${dur(g.s)}${g.open ? " so far" : ""} - ${TEXT[why] ?? why ?? "reason unknown"} (${parts.join(", ")})` +
    `${g.open ? "" : `, back by ${BY[g.by] ?? g.by ?? "?"}`}${check}`;
}
