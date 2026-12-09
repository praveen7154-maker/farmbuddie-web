// How long a farm's device takes to answer a command, timed here: from the
// moment this bridge sees the command on the broker (its own echo of the cmd
// topic - the app's taps, the app's get_status keepalive every 60 s while
// it's on screen, and this server's own set_time / event log reads) to the
// device's reply on the response topic with the same "id". Every command
// handled by the hub (Motor 1) or relayed to a motor node is answered - a
// refusal too ("ok": false) - so no answer means the farmer saw nothing.
//
// Pure and in memory (see cmdLog.js for the storage): the farm report
// (scripts/farmReport.js) reads what cmdLog.js stored.

/** A command with no reply this long after it was seen is recorded as unanswered. */
export const CMD_NO_REPLY_MS = 5 * 60 * 1000;
// Commands waiting for a reply, at most - the oldest goes first beyond this.
const MAX_PENDING = 5000;

/**
 * sent(farmId, motor, payload, atMs)   - a command seen on farm/<id>/<node>/motor/<n>/cmd
 * replied(farmId, motor, payload, atMs) - a message on .../motor/<n>/response; returns the
 *     finished record when it answers a pending command, else null
 * expired(nowMs)                        - records of commands unanswered for CMD_NO_REPLY_MS
 *
 * A record: { farmId, motor, cmd, src: "app" | "server", atMs, replyMs (null = no answer),
 *             ok, error, appDelayS (phone's sent_at to here, phone clock; null if not stamped) }
 */
export function createCmdTimer({ noReplyMs = CMD_NO_REPLY_MS, maxPending = MAX_PENDING } = {}) {
  const pending = new Map();
  const key = (farmId, motor, id) => `${farmId}/${motor}/${id}`;
  const idOf = (payload) => {
    if (!payload || typeof payload !== "object") return null;
    const id = payload.id;
    if ((typeof id !== "number" && typeof id !== "string") || id === 0 || id === "" || id === "0") return null;
    return String(id);
  };

  return {
    sent(farmId, motor, payload, atMs) {
      const id = idOf(payload);
      const cmd = payload && typeof payload.cmd === "string" ? payload.cmd : "";
      if (!id || !cmd) return;
      const k = key(farmId, motor, id);
      if (pending.has(k)) return;   // a QoS1 resend: the first sighting is when it was sent
      if (pending.size >= maxPending) pending.delete(pending.keys().next().value);
      const sentAt = Number(payload.sent_at);
      pending.set(k, {
        farmId, motor: Number(motor) || 1, cmd,
        // The app stamps sent_at (Irrigo PumpRepository.send()); this server's own commands don't.
        src: Number.isFinite(sentAt) && sentAt > 0 ? "app" : "server",
        atMs,
        appDelayS: Number.isFinite(sentAt) && sentAt > 1_600_000_000 ? Math.round(atMs / 1000 - sentAt) : null,
      });
    },

    replied(farmId, motor, payload, atMs) {
      const id = idOf(payload);
      if (!id) return null;
      const k = key(farmId, motor, id);
      const p = pending.get(k);
      if (!p) return null;
      pending.delete(k);
      return {
        ...p,
        replyMs: Math.max(0, atMs - p.atMs),
        ok: typeof payload.ok === "boolean" ? payload.ok : null,
        error: typeof payload.error === "string" && payload.error ? payload.error.slice(0, 40) : null,
      };
    },

    expired(nowMs) {
      const out = [];
      for (const [k, p] of pending) {
        if (nowMs - p.atMs < noReplyMs) break;   // insertion order = time order
        pending.delete(k);
        out.push({ ...p, replyMs: null, ok: null, error: null });
      }
      return out;
    },

    size: () => pending.size,
  };
}
