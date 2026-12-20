import { BRIDGE_BASE_URL } from "/js/config.js";

async function authedFetch(auth, path, options = {}) {
  const idToken = await auth.currentUser.getIdToken();
  return fetch(`${BRIDGE_BASE_URL}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${idToken}`,
      ...(options.headers || {})
    }
  });
}

/**
 * POST /command/device on the bridge (see server/src/bridge/server.js) -
 * relays cmd/params to the device's cmd topic. Fire-and-forget at this
 * layer: resolves once the bridge has published it, not once the device
 * has acted on it or acknowledged - see fetchConfigReadback() below for
 * commands that need to read the device's actual reply.
 */
export async function sendDeviceCommand(auth, { farmId, nodeId, motorNum, cmd, ...params }) {
  const res = await authedFetch(auth, "/command/device", {
    method: "POST",
    body: JSON.stringify({ farmId, nodeId, motorNum, cmd, ...params })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Command failed (${res.status})`);
  return data;
}

/** GET /telemetry/:farmId - raw device_events rows from the last `sinceMs` milliseconds. */
export async function fetchDeviceEvents(auth, farmId, sinceMs = 10000) {
  const since = new Date(Date.now() - sinceMs).toISOString();
  const res = await authedFetch(auth, `/telemetry/${farmId}?since=${encodeURIComponent(since)}`);

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Telemetry fetch failed (${res.status})`);
  return data.events || [];
}

/**
 * Sends a "get_config_*"-style command, then polls /telemetry for the
 * device's reply instead of waiting on it directly - the bridge has no
 * push channel back to the browser (it relays MQTT one-way over plain
 * HTTP, see sendDeviceCommand() above), so a config readback (safety
 * limits, VI calibration, ...) can only be observed by re-reading recent
 * history after asking the device to publish it. Matches on
 * payload.type since a get_config_safety/get_vi_calibration response
 * both land as the same event_type (motor{N}_response) - see main.cpp's
 * sendConfigSafety()/sendConfigVi(), which set doc["type"] to
 * "config_safety"/"config_vi" for exactly this reason.
 */
// maxWaitMs: a GSM hub's round trip (command out, reply back, bridge
// insert) regularly takes longer than a few seconds.
// params: extra fields for getCmd (e.g. set_vi_calibration's new values).
// accept: optional check on the reply, so an older reply still inside the
// polling window isn't mistaken for the answer to this command.
export async function fetchConfigReadback(auth, { farmId, nodeId, motorNum, getCmd, params = {}, responseType, accept = () => true, maxWaitMs = 20000, pollIntervalMs = 1500 }) {
  await sendDeviceCommand(auth, { farmId, nodeId, motorNum, cmd: getCmd, ...params });

  const deadline = Date.now() + maxWaitMs;
  const eventType = `motor${motorNum}_response`;

  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, pollIntervalMs));

    const events = await fetchDeviceEvents(auth, farmId, maxWaitMs + 5000);
    const match = events
      .filter(e => e.event_type === eventType && e.payload?.type === responseType && accept(e.payload))
      .sort((a, b) => new Date(b.recorded_at) - new Date(a.recorded_at))[0];

    if (match) return match.payload;
  }

  throw new Error("Device did not respond in time - it may be offline.");
}

/**
 * Asks the device for its status and waits for the report it sends back,
 * read from /telemetry (the bridge stores every report as it arrives). The
 * farmer doc's deviceStatus can't be used for this: the bridge writes a
 * report whose only change is the readings to Firestore at most every 20
 * minutes (server statusThrottle.js), so it often shows old volts/amps.
 * A report counts only if it was stored after the newest one already there
 * when we asked - server times on both sides, so this PC's clock doesn't
 * matter. Resolves { payload, at } (at: when the bridge got it).
 */
export async function fetchFreshStatus(auth, { farmId, nodeId, motorNum, maxWaitMs = 25000, pollIntervalMs = 1500 }) {
  const eventType = `motor${motorNum}_status`;
  // Wide window: only the newest report matters, and a PC clock running a
  // little fast must not push "since" past the report we're waiting for.
  const windowMs = maxWaitMs + 2 * 60 * 1000;
  const newestStatus = async () => {
    const events = await fetchDeviceEvents(auth, farmId, windowMs);
    let newest = null;
    for (const e of events) {
      // An alert shares the status topic - "event" is what marks it.
      if (e.event_type !== eventType || !e.payload || typeof e.payload !== "object" || e.payload.event !== undefined) continue;
      if (!newest || new Date(e.recorded_at) > new Date(newest.recorded_at)) newest = e;
    }
    return newest;
  };

  const before = await newestStatus();
  await sendDeviceCommand(auth, { farmId, nodeId, motorNum, cmd: "get_status" });

  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, pollIntervalMs));
    const latest = await newestStatus();
    if (latest && (!before || new Date(latest.recorded_at) > new Date(before.recorded_at))) {
      return { payload: latest.payload, at: new Date(latest.recorded_at) };
    }
  }

  throw new Error("The device did not send a fresh reading in time - it may be offline.");
}

/**
 * Sends a command with its own id, then polls /telemetry for the device's
 * ack carrying that id (motor{N}_response with cmd/id/ok). For a motor node
 * the hub resends over the mesh and reports ok:false / motor_node_no_ack if
 * the node never answered. Resolves with the ack payload - check .ok.
 */
export async function sendCommandAwaitAck(auth, { farmId, nodeId, motorNum, cmd, maxWaitMs = 20000, pollIntervalMs = 1500, ...params }) {
  const id = Date.now();
  await sendDeviceCommand(auth, { farmId, nodeId, motorNum, cmd, id, ...params });

  const deadline = Date.now() + maxWaitMs;
  const eventType = `motor${motorNum}_response`;

  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, pollIntervalMs));

    const events = await fetchDeviceEvents(auth, farmId, maxWaitMs + 5000);
    const ack = events.find(e => e.event_type === eventType && Number(e.payload?.id) === id && e.payload?.cmd);
    if (ack) return ack.payload;
  }

  throw new Error("No reply from the device - it may be offline. Check the device before retrying.");
}

/**
 * After a restart command: waits for the controller's first report from
 * after the restart - a report whose own uptime (device_uptime_sec) began
 * after `sentAt`. Motor 1 (the master unit): its health report, sent as
 * soon as it is back on GSM/MQTT; a motor unit: its status. Returns
 * { payload, at } or null if none came within maxWaitMs.
 */
export async function awaitRestartedReport(auth, { farmId, motorNum, sentAt, maxWaitMs = 120000, pollIntervalMs = 4000 }) {
  const eventType = Number(motorNum) === 1 ? "health_health" : `motor${motorNum}_status`;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, pollIntervalMs));
    let events;
    try { events = await fetchDeviceEvents(auth, farmId, Date.now() - sentAt + 60000); } catch { continue; }
    for (const e of events) {
      const p = e.payload;
      if (e.event_type !== eventType || !p || typeof p !== "object" || p.event !== undefined) continue;
      const at = new Date(e.recorded_at).getTime();
      const up = Number(p.device_uptime_sec);
      // Booted after the command (2 s slack for the ack gap / clock skew).
      if (Number.isFinite(up) && at > sentAt && at - up * 1000 >= sentAt - 2000) return { payload: p, at };
      // Firmware without the uptime field: a report well after the restart.
      if (!Number.isFinite(up) && at > sentAt + 15000) return { payload: p, at };
    }
  }
  return null;
}
