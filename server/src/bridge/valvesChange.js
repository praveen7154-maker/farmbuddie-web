// When a valves snapshot is worth mirroring to Firestore again before the
// throttle: anything the web admin shows changed. The valve -> motor map
// (own / nstart / m1_none) counts too, so a remap shows at once.
export function valvesChangeKey(p) {
  return JSON.stringify([p.open, p.online, p.start, p.last, p.units, p.backwash?.running, p.backwash?.phase,
    p.own ?? null, p.nstart ?? null, p.m1_none ?? null]);
}
