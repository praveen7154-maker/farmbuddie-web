import { test } from "node:test";
import assert from "node:assert/strict";
import { isRetainedReplay, dropReplay } from "../src/bridge/retainedReplay.js";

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
