// How long a farm could be reached, from the times its hub's health reports
// came in (one every 5 min). A gap over 7 min is time the farmer couldn't
// reach it: link down, power off, restarting.
const EVERY_MIN = 5;
const GAP_MIN = 7;

/**
 * timesMs: when each health report came in, oldest first - the last one before
 * the window too, if there is one, so a farm that was already away when the
 * window began counts as away from its start.
 * Up to now, not up to the last report: a farm that is silent now is down now.
 * Returns null with nothing to go by.
 */
export function reachability(timesMs, { fromMs, nowMs }) {
  if (!timesMs.length) return null;
  const startMs = Math.max(timesMs[0], fromMs);
  const spanMin = (nowMs - startMs) / 60000;
  if (spanMin <= 0) return null;
  let downMin = 0, gaps = 0, longestMin = 0, downNow = false;
  for (let i = 0; i < timesMs.length; i++) {
    const last = i === timesMs.length - 1;
    const end = last ? nowMs : timesMs[i + 1];
    if ((end - timesMs[i]) / 60000 <= GAP_MIN || end <= startMs) continue;
    // Reachable until its next report was due, inside the window only.
    const down = (end - Math.max(timesMs[i] + EVERY_MIN * 60000, startMs)) / 60000;
    if (down <= 0) continue;
    downMin += down;
    gaps++;
    longestMin = Math.max(longestMin, (end - Math.max(timesMs[i], startMs)) / 60000);
    if (last) downNow = true;
  }
  return { pct: 100 * (1 - Math.min(downMin, spanMin) / spanMin), gaps, downMin, longestMin, downNow };
}
