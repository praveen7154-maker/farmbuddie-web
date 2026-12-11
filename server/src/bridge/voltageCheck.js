// Supply voltage as a motor's unit measured it - see farmReport.js
// voltageCheck() for the farm report, and failureDetect.js for the live
// "voltage_spike" failure row.
//
// A one-phase jump to ~1.73x normal that comes and goes is the sensor
// reading phase-to-phase (its neutral / reference wire, or a glitch on its
// I2C converter - motor-node vi_sensor.cpp), not the supply: a real surge
// lifts every phase, and Motor 1 on the same supply would see it too. A
// jump shorter than the trip delay never trips the motor, so only these
// show it (farm 0002, Motor 2, Dec 2026: ~400 V for a moment, then 230).

export const PH = ["r", "y", "b"];
export const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

/** A reading this far above the phase's normal (and over 280 V) is a spike. */
export const SPIKE_RATIO = 1.25;
export const SPIKE_MIN_V = 280;

/**
 * rows: [{ at: ms, v: [r, y, b] }] of one motor, oldest first; ref: the same
 * for Motor 1 (or null). Returns its normal per phase, the spikes, and how
 * many statuses differed over 20% from Motor 1 within 90 s.
 */
export function analyseVoltage(rows, ref) {
  const med = PH.map((_, k) => median(rows.map((r) => r.v[k]).filter((x) => x > 150)));
  const spikes = [];
  for (const r of rows) {
    const high = PH.map((_, k) => med[k] && r.v[k] > SPIKE_MIN_V && r.v[k] > med[k] * SPIKE_RATIO);
    if (!high.some(Boolean)) continue;
    const k = r.v.indexOf(Math.max(...r.v.filter((_, j) => high[j])));
    spikes.push({ at: r.at, phase: k, v: r.v[k], ratio: r.v[k] / med[k], allPhases: high.every(Boolean) });
  }
  let compared = 0, differ = 0, worst = null;
  if (ref && ref.length) {
    let j = 0;
    for (const r of rows) {
      while (j + 1 < ref.length && Math.abs(ref[j + 1].at - r.at) <= Math.abs(ref[j].at - r.at)) j++;
      const m = ref[j];
      if (!m || Math.abs(m.at - r.at) > 90000) continue;
      compared++;
      let d = 0, dk = 0;
      for (let k = 0; k < 3; k++) {
        if (m.v[k] < 150 || r.v[k] < 150) continue;
        const x = Math.abs(r.v[k] - m.v[k]) / m.v[k];
        if (x > d) { d = x; dk = k; }
      }
      if (d > 0.2) { differ++; if (!worst || d > worst.d) worst = { d, k: dk, v: r.v[dk], m: m.v[dk], at: r.at }; }
    }
  }
  return { med, spikes, compared, differ, worst };
}
