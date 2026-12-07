// Retained messages the broker re-sends because this bridge just
// (re)subscribed (a restart, a deploy, a broker reconnect). The hub sends two
// topics retained: valves (its valve grid) and health. Either copy is the
// farm's LAST report - from a hub that may have been off for hours - not a
// new message.
//
// Farm 0003, 7 Dec 2026: off since 14:56 (R phase gone), yet after each
// bridge restart the web panel showed it Online for 11 minutes, "Last Seen"
// at the restart, with the uptime of 14:53 - the replayed health had been
// stored as a new message and marked the farm seen; the farm report counted
// it as its last message too.

const RETAINED_REPLAY_WINDOW_MS = 15 * 1000;

// The retain flag alone can't say so: some brokers keep it set on live
// forwards of a retained publish too. Only right after subscribing.
export function isRetainedReplay(packet, subscribedAtMs, now = Date.now()) {
  return packet?.retain === true && now - subscribedAtMs < RETAINED_REPLAY_WINDOW_MS;
}

// What a replayed copy is still used for: the valves snapshot refreshes the
// copy handed to phones on connect (handled in mqttBridge.js, never stored).
// Anything else - the health - is dropped: not stored, not sent to phones,
// not mirrored (that would mark the farm seen), no config sync from it.
export function dropReplay(category) {
  return category !== "valves";
}
