import { test } from "node:test";
import assert from "node:assert/strict";
import { reachability } from "../src/bridge/reachable.js";

const MIN = 60000, H = 60 * MIN;
const every5 = (from, to) => { const t = []; for (let x = from; x <= to; x += 5 * MIN) t.push(x); return t; };
const near = (a, b, eps = 0.01) => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);

test("a farm heard all the time is 100 % reachable", () => {
  const now = 100 * 24 * H;
  const r = reachability(every5(now - 49 * H, now - MIN), { fromMs: now - 48 * H, nowMs: now });
  near(r.pct, 100); assert.equal(r.gaps, 0); assert.equal(r.downNow, false);
});

test("farm 0002, 28 Dec: silent since 02:15, asked at 14:04 - away now, not 99.39 %", () => {
  const now = Date.parse("2026-12-28T14:04:18+05:30"), last = Date.parse("2026-12-28T02:15:25+05:30");
  const r = reachability(every5(last - 60 * H, last), { fromMs: now - 48 * H, nowMs: now });
  const down = (now - last) / MIN - 5;
  near(r.downMin, down); assert.equal(r.gaps, 1); assert.equal(r.downNow, true);
  near(r.pct, 100 * (1 - down / (48 * 60)));
  assert.ok(r.pct > 75 && r.pct < 76, `${r.pct}`);
});

test("one gap in between counts from when the next report was due", () => {
  const now = 100 * 24 * H, from = now - 24 * H;
  const t = [...every5(from - 10 * MIN, from + 6 * H), ...every5(from + 6 * H + 20 * MIN, now - MIN)];
  const r = reachability(t, { fromMs: from, nowMs: now });
  assert.equal(r.gaps, 1); near(r.downMin, 15); near(r.longestMin, 20); assert.equal(r.downNow, false);
  near(r.pct, 100 * (1 - 15 / 1440));
});

test("away before the window began, and all through it", () => {
  const now = 100 * 24 * H, from = now - 24 * H;
  const back = reachability([from - 5 * H, ...every5(from + 2 * H, now - MIN)], { fromMs: from, nowMs: now });
  assert.equal(back.gaps, 1); near(back.downMin, 120); near(back.longestMin, 120);
  const never = reachability([from - 5 * H], { fromMs: from, nowMs: now });
  near(never.pct, 0); assert.equal(never.downNow, true); near(never.downMin, 1440);
});

test("a new farm counts from its first report; none at all says nothing", () => {
  const now = 100 * 24 * H;
  const r = reachability(every5(now - 3 * H, now - MIN), { fromMs: now - 24 * H, nowMs: now });
  near(r.pct, 100); assert.equal(r.gaps, 0);
  assert.equal(reachability([], { fromMs: now - H, nowMs: now }), null);
});
