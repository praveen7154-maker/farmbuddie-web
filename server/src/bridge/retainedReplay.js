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

import { isSessionReplay } from "./sessionReplay.js";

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

// Where a valves / sensors snapshot comes from:
//   "retained"  the broker's copy of the farm's last snapshot, handed over
//               because this bridge just subscribed: refreshes the copy for
//               phones, is no new event
//   "kept"      sent while the bridge was away (sessionReplay.js): history
//               only, not the present
//   "live"      sent now
// Retained is asked first. Its "ts" is old too, so after a restart it used to
// pass for a kept one: farm 0002, 28 Dec 2026, silent since 02:15 - stored
// again at the 13:03 restart, the farm report's "last message" 13:03, and the
// phones got no copy at all.
export function snapshotSource(packet, payload, { subscribedAtMs, sessionResumedAtMs }, now = Date.now()) {
  if (isRetainedReplay(packet, subscribedAtMs, now)) return "retained";
  return isSessionReplay(payload, sessionResumedAtMs, now) ? "kept" : "live";
}
