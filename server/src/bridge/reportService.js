import { buildDays, dayKey, dayKeysBetween, dayStartMs, samplesOf, totalsOf, DEFAULT_TZ_OFFSET_MIN } from "./reports.js";

// Reports for the app (see reports.js for what's in one): finished days come
// from report_days when already computed; today, and any day not computed
// yet, from the raw status stream - and a finished day is then saved, so it
// survives the 15-day raw retention. A roll-up also saves yesterday for
// every active motor once an hour, so no farm's history depends on someone
// opening Reports in time.

// 2: run and watering time through a server outage (days with their raw
// rows still there are computed again, older saved ones stay as they are).
export const REPORT_VERSION = 2;
export const RAW_RETENTION_DAYS = 15;   // postgres.js RETENTION_DAYS
export const MAX_RANGE_DAYS = 62;
const CONTEXT_MS = 35 * 60000;         // a little before midnight, to know the state at 00:00
// ...and after it: a night run (or a server outage) across midnight is only
// known from the reports that follow. A day is saved once these are in.
const SETTLE_MS = 3 * 3600000;
// A server link gone for longer than that: the motor's messages on its other
// side say how long it ran meanwhile (the hub's run counter). A day saved
// before they came is marked "open" and computed again once they are there -
// a 50 h run with a day's outage in it used to stay a 22 h one for good.
const EDGE_MS = 10 * 60000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function createReportService({ store, now = () => Date.now(), offsetMin = DEFAULT_TZ_OFFSET_MIN, log = console }) {
  // Every motor reads the hub's valve snapshots: Motor 1 owns every valve
  // unless an installer mapped some to a motor node (valve -> motor map).
  const eventTypes = (motor) => [`motor${motor}_status`, "valves_status"];

  const settled = (day) => now() >= dayStartMs(day, offsetMin) + 86400000 + SETTLE_MS;

  async function compute(farmId, motor, keys) {
    if (keys.length === 0) return [];
    const begin = dayStartMs(keys[0], offsetMin);
    const end = dayStartMs(keys[keys.length - 1], offsetMin) + 86400000;
    const types = eventTypes(motor);
    let rows = await store.samples(farmId, types, begin - CONTEXT_MS, end + SETTLE_MS);
    const own = rows.filter((r) => r.event_type === types[0]).map((r) => new Date(r.recorded_at).getTime());
    const noneBefore = !own.some((t) => t < begin);
    const noneAfter = end <= now() && !own.some((t) => t >= end);
    if (noneBefore || noneAfter) {
      const edge = await store.edgeTimes(farmId, types[0], noneBefore ? begin - CONTEXT_MS : null, noneAfter ? end + SETTLE_MS : null);
      if (edge.before !== null) rows = [...await store.samples(farmId, types, edge.before - EDGE_MS, edge.before + 1), ...rows];
      if (edge.after !== null) {
        own.push(edge.after);
        rows = [...rows, ...await store.samples(farmId, types, edge.after, edge.after + EDGE_MS)];
      }
    }
    const lastMs = own.length ? own[own.length - 1] : 0;
    const { samples, valveSamples } = samplesOf(rows, motor);
    return buildDays({ dayKeys: keys, samples, valveSamples, nowMs: now(), offsetMin })
      .map((d) => ({ ...d, v: REPORT_VERSION, ...(lastMs < d.dayStartMs + 86400000 ? { open: true } : {}) }));
  }
  const done = (d) => d !== undefined && d.v === REPORT_VERSION && !d.open;

  async function getReport(farmId, motor, fromKey, toKey) {
    const today = dayKey(now(), offsetMin);
    const oldestRaw = dayKey(now() - RAW_RETENTION_DAYS * 86400000, offsetMin);
    const keys = dayKeysBetween(fromKey, toKey <= today ? toKey : today);
    const saved = await store.savedDays(farmId, motor, keys.filter((k) => k < today));
    // The oldest raw day is already being deleted: what was saved is better.
    const need = keys.filter((k) => k >= oldestRaw && (k >= today || !(done(saved.get(k)) || (k === oldestRaw && saved.has(k)))));
    const fresh = await compute(farmId, motor, need);
    const toSave = fresh.filter((d) => settled(d.day));
    if (toSave.length) store.saveDays(farmId, motor, toSave).catch((err) => log.error("[reports] save failed:", err));
    const freshByDay = new Map(fresh.map((d) => [d.day, d]));
    const days = keys.map((k) =>
      freshByDay.get(k) || (saved.has(k) ? saved.get(k) : { day: k, dayStartMs: dayStartMs(k, offsetMin), hasData: false }));
    return {
      farmId,
      motor,
      from: fromKey,
      to: keys[keys.length - 1],
      tzOffsetMin: offsetMin,
      generatedAt: new Date(now()).toISOString(),
      rawRetentionDays: RAW_RETENTION_DAYS,
      totals: totalsOf(days),
      days
    };
  }

  // Saves yesterday and the day before for every motor that reported then,
  // and any earlier day still open.
  async function rollUp() {
    const today = dayKey(now(), offsetMin);
    const yesterday = dayKey(now() - 86400000, offsetMin);
    const dayBefore = dayKey(now() - 2 * 86400000, offsetMin);
    const recent = dayKeysBetween(dayKey(now() - (RAW_RETENTION_DAYS - 1) * 86400000, offsetMin), yesterday);
    const motors = await store.activeMotors(dayStartMs(dayBefore, offsetMin), dayStartMs(today, offsetMin));
    let saved = 0;
    for (const { farmId, motor } of motors) {
      const have = await store.savedDays(farmId, motor, recent);
      const missing = recent.filter((k) => settled(k) && (k >= dayBefore ? !done(have.get(k)) : have.get(k)?.open));
      if (missing.length === 0) continue;
      const days = await compute(farmId, motor, missing);
      await store.saveDays(farmId, motor, days);
      saved += days.length;
    }
    if (saved) log.log(`[reports] rolled up ${saved} day(s)`);
  }

  let timer = null;
  return {
    getReport,
    rollUp,
    startRollUp(intervalMs = 60 * 60000) {
      if (timer) return;
      timer = setInterval(() => rollUp().catch((err) => log.error("[reports] roll-up failed:", err)), intervalMs);
      setTimeout(() => rollUp().catch((err) => log.error("[reports] roll-up failed:", err)), 60000);
    },
    // Request checks - throws a 400-status Error.
    parseRange(query) {
      const today = dayKey(now(), offsetMin);
      const to = DAY_RE.test(query.to || "") ? query.to : today;
      const from = DAY_RE.test(query.from || "") ? query.from : dayKey(now() - 6 * 86400000, offsetMin);
      if (from > to) throw Object.assign(new Error("'from' is after 'to'"), { status: 400 });
      if (dayKeysBetween(from, to).length > MAX_RANGE_DAYS) {
        throw Object.assign(new Error(`At most ${MAX_RANGE_DAYS} days at a time`), { status: 400 });
      }
      return { from, to };
    }
  };
}
