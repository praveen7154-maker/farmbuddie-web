import { test } from "node:test";
import assert from "node:assert/strict";
import { isRetainedReplay, dropReplay, snapshotSource } from "../src/bridge/retainedReplay.js";

test("a retained copy right after subscribing is a replay; live messages and later ones are not", () => {
  const sub = 1_000_000;
  assert.equal(isRetainedReplay({ retain: true }, sub, sub + 2000), true);
  assert.equal(isRetainedReplay({ retain: true }, sub, sub + 14999), true);
  // Some brokers keep the retain flag on live forwards - only right after subscribing counts.
  assert.equal(isRetainedReplay({ retain: true }, sub, sub + 15000), false);
  assert.equal(isRetainedReplay({ retain: false }, sub, sub + 2000), false);
  assert.equal(isRetainedReplay(undefined, sub, sub + 2000), false);
});

test("farm 0003: the replayed health is dropped; the valves copy still refreshes phones", () => {
  // The hub sends health and valves retained. Health replayed at a bridge
  // restart is the last report of a farm that may be off - dropped.
  assert.equal(dropReplay("health"), true);
  assert.equal(dropReplay("motor"), true);
  assert.equal(dropReplay("ota"), true);
  assert.equal(dropReplay("valves"), false);
});

test("farm 0002, 28 Dec: a silent farm's old valves copy after a server restart is no new message", () => {
  const now = Date.parse("2026-12-28T13:03:49+05:30");
  const ts = Math.floor(Date.parse("2026-12-28T02:15:00+05:30") / 1000);
  const at = { subscribedAtMs: now - 300, sessionResumedAtMs: now - 400 };   // the broker kept the bridge's session
  // The retained copy: refreshes the phones' copy, not stored - its old "ts" doesn't make it a kept message.
  assert.equal(snapshotSource({ retain: true }, { ts }, at, now), "retained");
  // Sent while the bridge was away, delivered from its session (no retain flag): history.
  assert.equal(snapshotSource({ retain: false }, { ts }, at, now), "kept");
  assert.equal(snapshotSource({ retain: false }, { ts: Math.floor(now / 1000) }, at, now), "live");
  // A new session (nothing kept), a turned-off valve mode (empty message).
  assert.equal(snapshotSource({ retain: true }, { ts }, { subscribedAtMs: now - 300, sessionResumedAtMs: 0 }, now), "retained");
  assert.equal(snapshotSource({ retain: false }, null, at, now), "live");
  // Later on, the flag alone means nothing.
  assert.equal(snapshotSource({ retain: true }, { ts: Math.floor(now / 1000) }, { subscribedAtMs: now - 3600_000, sessionResumedAtMs: now - 3600_000 }, now), "live");
});
