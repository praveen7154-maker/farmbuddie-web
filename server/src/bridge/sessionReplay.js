// The bridge's MQTT session is persistent (clean: false, a fixed client id):
// while the bridge is away - a deploy, a restart, a crash - the broker keeps
// its subscription and holds every QoS 1 message published meanwhile, and
// hands them over when it reconnects. The hub sends at QoS 1 exactly what
// must not be lost: alerts, command replies, a changed valves / sensors
// snapshot, OTA results. With a clean session those went nowhere: an alert
// raised during a deploy was never stored and never pushed (field
// robustness campaign, 2026-12-09).
//
// What the broker kept is old by the time it arrives. It is stored, an alert
// is pushed and sent to the phones (late is better than never - and the app
// de-duplicates a push against the copy it got itself), an OTA result is
// recorded. But it is not the farm's present: it must not mark the farm
// seen now, nor overwrite the live status / health copy, nor make the
// clock check think the hub's clock is off. That is isSessionReplay().

// How long after a reconnect the broker's kept messages can still be
// arriving (they come first, in one burst).
export const SESSION_REPLAY_WINDOW_MS = 60 * 1000;
// Older than this (by the hub's own "ts") = kept for us, not live.
export const SESSION_REPLAY_MIN_AGE_MS = 2 * 60 * 1000;

export function bridgeConnectOptions({ username, password }) {
  return {
    clientId: username,   // fixed: the broker finds the session by it
    username,
    password,
    clean: false,         // keep the session (and its QoS 1 messages) while the bridge is away
    reconnectPeriod: 5000
  };
}

// sessionResumedAtMs: when the broker last answered a connect with "session
// present" (0 = it did not - a first connect, or the session was gone).
export function isSessionReplay(payload, sessionResumedAtMs, now = Date.now()) {
  if (!sessionResumedAtMs || now - sessionResumedAtMs >= SESSION_REPLAY_WINDOW_MS) return false;
  if (!payload || typeof payload !== "object") return false;
  // A hub whose clock isn't set can't say how old its message is: live.
  if (payload.time_synced === false) return false;
  const ts = Number(payload.ts);
  if (!Number.isFinite(ts) || ts <= 0) return false;
  return now - ts * 1000 >= SESSION_REPLAY_MIN_AGE_MS;
}
