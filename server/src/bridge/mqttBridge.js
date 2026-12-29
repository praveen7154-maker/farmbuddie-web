import mqtt from "mqtt";
import { config } from "../config.js";
import { valvesChangeKey } from "./valvesChange.js";
import { insertEvent, isSnapshotStored } from "./postgres.js";
import { noteDeviceMessage } from "./failureLog.js";
import { noteCommandSent, noteCommandReply } from "./cmdLog.js";
import { mirrorStatus, mirrorHealth, mirrorValves } from "./firestoreMirror.js";
import { sendAlertPush } from "./pushNotifications.js";
import { broadcastToFarm, rememberValves, rememberSensors } from "./liveGateway.js";
import { setCachedConfigFromResponse } from "./farmConfigCache.js";
import { createTnebSync, loadFarmElectrical } from "./farmElectrical.js";
import { createSmsSync, loadMainFarmerNumber } from "./farmSms.js";
import { db } from "../firebaseAdmin.js";
import { normalizeMotorNum } from "./motorNumbers.js";
import { isRetainedReplay as isReplayAfterSubscribe, dropReplay, snapshotSource } from "./retainedReplay.js";
import { bridgeConnectOptions, isSessionReplay } from "./sessionReplay.js";
import { createPartCollector, backupUpdate } from "../settingsBackup.js";
import { findControllerByFarmId } from "../deviceBinding.js";

let client = null;
// When the bridge last (re)subscribed - see retainedReplay.js.
let subscribedAtMs = 0;
// When the broker last said it had kept this bridge's session (0 = it had
// not) - its kept messages follow; see sessionReplay.js.
let sessionResumedAtMs = 0;

// A message the broker kept while the bridge was away (a deploy, a
// restart): old by now - see sessionReplay.js.
function isKeptForUs(payload) {
  return isSessionReplay(payload, sessionResumedAtMs);
}
function peekJson(messageBuf) {
  try { return messageBuf.length ? JSON.parse(messageBuf.toString()) : null; } catch { return null; }
}

// A retained message the broker hands over because the bridge just
// (re)subscribed - the farm's last report, not a new event.
function isRetainedReplay(packet) {
  return isReplayAfterSubscribe(packet, subscribedAtMs);
}

/**
 * Real topic shape, verified directly against the firmware's own runtime
 * code (Connectivity::buildTopics() in connectivity.cpp — NOT the Motor
 * repo's README, which describes a stale/different design):
 *   farm/<farmId>/<nodeId>/motor/<motorNum>/cmd|status|response
 *   farm/<farmId>/<nodeId>/ota/cmd|status
 *   farm/<farmId>/<nodeId>/health
 * motorNum is "1" (this hub's own directly-wired motor) or "2".."4" (a linked
 * Motor_2 over the mesh) — motor NUMBERING, not the two-pump-changeover
 * "pumpA/pumpB" naming an earlier design used.
 * Returns null for anything that doesn't match, so callers can skip a
 * stray/malformed topic rather than crash on unexpected segments.
 */
function parseTopic(topic) {
  const parts = topic.split("/");
  if (parts[0] !== "farm") return null;

  const [, farmId, nodeId, ...rest] = parts;
  if (!farmId || !nodeId || rest.length === 0) return null;

  if (rest[0] === "motor" && rest.length === 3) {
    return { farmId, nodeId, category: "motor", motorNum: rest[1], leaf: rest[2] };
  }
  if (rest[0] === "ota" && rest.length === 2) {
    return { farmId, nodeId, category: "ota", motorNum: null, leaf: rest[1] };
  }
  if (rest[0] === "health" && rest.length === 1) {
    return { farmId, nodeId, category: "health", motorNum: null, leaf: "health" };
  }
  // farm/<farmId>/<nodeId>/valves/status - the hub's retained valve mesh
  // snapshot (see the Motor firmware's sendValves()).
  if (rest[0] === "valves" && rest.length === 2) {
    return { farmId, nodeId, category: "valves", motorNum: null, leaf: rest[1] };
  }
  // farm/<farmId>/<nodeId>/sensors/status - the hub's retained sensor units
  // snapshot (master unit 1.0.4 sendSensors(): Water-Level units, kind "level").
  if (rest[0] === "sensors" && rest.length === 2) {
    return { farmId, nodeId, category: "sensors", motorNum: null, leaf: rest[1] };
  }
  // farm/<farmId>/<nodeId>/backup - the hub's encrypted settings copy, in
  // parts (Motor firmware settings_backup.h; see ../settingsBackup.js).
  if (rest[0] === "backup" && rest.length === 1) {
    return { farmId, nodeId, category: "backup", motorNum: null, leaf: "backup" };
  }
  return null;
}

// The hub's settings copy: parts put together, then kept (sealed) on the
// farm's controller doc for "Replace master unit". Never stored as an event,
// never sent to phones.
const backupParts = createPartCollector({ secret: () => config.deviceProvisioningSecret() });
async function handleBackupMessage(farmId, messageBuf) {
  let copy;
  try {
    copy = backupParts.add(farmId, JSON.parse(messageBuf.toString()));
  } catch (err) {
    console.warn(`[bridge] farm ${farmId}: settings backup part refused (${err.message || err})`);
    return;
  }
  if (!copy) return;   // more parts to come
  try {
    const { ref, data } = await findControllerByFarmId(farmId);
    const update = backupUpdate(data, copy, config.deviceProvisioningSecret());
    if (!update) return;
    await ref.update(update);
    if (update.restorePending === false) console.log(`[bridge] farm ${farmId}: replacement board restored and running with the farm's settings`);
    if (update.settingsBackup) console.log(`[bridge] farm ${farmId}: settings backup kept (${copy.n} settings, ${copy.plain.length} B, fw ${copy.fw}, ${copy.parts} part(s))`);
  } catch (err) {
    console.error(`[bridge] farm ${farmId}: settings backup not kept:`, err.message || err);
  }
}

// Set by index.js - web-panel OTA (ota.js) records every hub's ota/status
// reply against the release that asked for it.
let otaStatusHandler = null;
// Pushes the farm's Motor / TNEB configuration to hubs whose health shows a
// different one - see farmElectrical.js createTnebSync().
const tnebSync = createTnebSync({
  loadConfig: (farmId) => loadFarmElectrical(db, farmId),
  publish: (topic, payload) => publishJson(topic, payload)
});
// Keeps each hub's SMS alert number on the farm's main farmer number - see farmSms.js.
const smsSync = createSmsSync({
  loadNumber: (farmId) => loadMainFarmerNumber(db, farmId),
  publish: (topic, payload) => publishJson(topic, payload)
});

export function setOtaStatusHandler(fn) {
  otaStatusHandler = fn;
}

// Set by index.js - a hub heard again gets the OTA releases it never
// answered sent once more (ota.js handleHubSeen()).
let hubSeenHandler = null;
export function setHubSeenHandler(fn) {
  hubSeenHandler = fn;
}

// Set by index.js - replies to commands the bridge itself sent and is
// waiting on (admin Event Log page, eventLog.js). Returns true when it
// took the message: it's then not stored or sent to the farm's phones.
let deviceReplyHandler = null;
export function setDeviceReplyHandler(fn) {
  deviceReplyHandler = fn;
}

/** Live MQTT connection state of the bridge's own persistent client - used by GET /healthz (see server.js) for the "VPS & TBMQ" admin status page. */
export function isBridgeConnected() {
  return client !== null && client.connected === true;
}

export function connectBridge() {
  // Persistent session (clean: false): what the hubs send at QoS 1 while the
  // bridge is away - alerts, command replies - waits at the broker instead
  // of being lost. See sessionReplay.js.
  client = mqtt.connect(config.bridgeMqttUrl, bridgeConnectOptions({
    username: config.bridgeMqttUsername(),
    password: config.bridgeMqttPassword()
  }));

  client.on("connect", (connack) => {
    sessionResumedAtMs = connack?.sessionPresent ? Date.now() : 0;
    keptValvesSeen.clear();
    console.log(connack?.sessionPresent
      ? "[bridge] connected to TBMQ - session kept, messages from while the bridge was away follow"
      : "[bridge] connected to TBMQ");
    subscribedAtMs = Date.now();   // retained replays can land before the SUBACK callback
    client.subscribe("farm/+/#", { qos: 1 }, (err) => {
      if (err) console.error("[bridge] subscribe failed:", err);
      else console.log("[bridge] subscribed to farm/+/#");
      subscribedAtMs = Date.now();
    });
  });

  client.on("reconnect", () => console.log("[bridge] reconnecting..."));
  client.on("error", (err) => console.error("[bridge] MQTT error:", err.message));

  // One bad message must never take the bridge down (an unhandled
  // rejection ends the process) - each step below has its own catch; this
  // is the net for anything unexpected.
  client.on("message", (topic, messageBuf, packet) => {
    handleMessage(topic, messageBuf, packet).catch((err) => console.error(`[bridge] message on ${topic} failed:`, err));
  });

  return client;
}

async function handleMessage(topic, messageBuf, packet) {
  const parsed = parseTopic(topic);
  if (!parsed) return;

  const { farmId, nodeId, category, motorNum, leaf } = parsed;

  if (category === "backup") {
    if (!isRetainedReplay(packet)) await handleBackupMessage(farmId, messageBuf);
    return;
  }

  // Valves topic: retained, so the broker replays every farm's last one
  // whenever this bridge (re)subscribes. That replay only refreshes the
  // copy handed to phones on connect - it isn't a new event to store.
  if (category === "valves") {
    const source = snapshotSource(packet, peekJson(messageBuf), { subscribedAtMs, sessionResumedAtMs });
    if (source === "live") await noteDeviceMessage(farmId, "valves_status", null);   // the hub is alive (failureLog.js)
    await handleValvesMessage(farmId, nodeId, topic, messageBuf, source === "retained", source === "kept");
    return;
  }

  // Sensors topic: retained like the valves one - the replay only refreshes
  // the copy handed to phones on connect. Stored as "sensors_status" (the
  // farm report's SENSOR UNITS).
  if (category === "sensors") {
    let payload = null;
    if (messageBuf.length) {
      try { payload = JSON.parse(messageBuf.toString()); } catch { console.warn(`[bridge] non-JSON payload on ${topic}, dropped`); return; }
    }
    // Kept by the broker while the bridge was away: history only - not the
    // copy handed to phones, not sent to them (sessionReplay.js).
    const source = snapshotSource(packet, payload, { subscribedAtMs, sessionResumedAtMs });
    const kept = source === "kept";
    if (!kept) rememberSensors(farmId, payload ? { topic, payload } : null);
    if (source === "retained") return;
    if (!kept) broadcastToFarm(farmId, { topic, payload });
    if (payload) {
      try {
        await insertEvent({ farmId, nodeId, eventType: "sensors_status", payload });
      } catch (err) {
        console.error("[bridge] postgres insert failed:", err);
      }
    }
    return;
  }

  // The bridge is itself subscribed to farm/+/#, which includes the
  // cmd topics it publishes to via publishCommand() below — MQTT
  // delivers a publisher its own message back when it's also a
  // subscriber to a matching topic. Skip cmd entirely: it's an echo of
  // our own outgoing publish, not a device-originated event worth a
  // history row. Its time is noted, though: the device's answer is timed
  // against it (cmdLog.js - the farm report's APP COMMANDS).
  if (leaf === "cmd") {
    if (category === "motor" && !isRetainedReplay(packet)) noteCommandSent(farmId, motorNum, messageBuf);
    return;
  }

  // The hub's retained health, re-sent because this bridge just subscribed:
  // its last report, maybe hours old (a switched-off farm showed Online after
  // every bridge restart) - not stored, not mirrored, see retainedReplay.js.
  if (isRetainedReplay(packet) && dropReplay(category)) return;

  let payload;
  try {
    payload = JSON.parse(messageBuf.toString());
  } catch {
    console.warn(`[bridge] non-JSON payload on ${topic}, storing raw`);
    payload = { raw: messageBuf.toString() };
  }

  // Not awaited: the reply goes on to the phones without waiting for this row.
  if (category === "motor" && leaf === "response") noteCommandReply(farmId, motorNum, payload);
  if (category === "motor" && leaf === "response" && deviceReplyHandler && deviceReplyHandler(farmId, nodeId, payload)) {
    return;
  }

  const eventType = motorNum ? `motor${motorNum}_${leaf}` : `${category}_${leaf}`;
  // Kept by the broker while the bridge was away (sessionReplay.js): stored,
  // an alert still pushed and sent to the phones, an OTA result recorded -
  // but not the farm's present: not marked seen, no live status / health
  // copy, no clock check, no config sync from it.
  const kept = isKeptForUs(payload);
  const isAlertPayload = category === "motor" && leaf === "status" && payload && typeof payload === "object" && payload.event !== undefined;

  // Fans this message out to every phone with a live WebSocket open on
  // this farm (see liveGateway.js) - the SAME message this bridge
  // already received on its one MQTT session, no new MQTT traffic. Never
  // awaited/guarded like the writes below: broadcastToFarm() is a
  // synchronous in-process Set iteration, not I/O, so there's nothing
  // here that can fail the way a Postgres/Firestore call can.
  if (!kept || isAlertPayload) broadcastToFarm(farmId, { topic, payload });

  // Reboots, crashes, link drops, silences - kept a year (failureLog.js).
  if (!isRetainedReplay(packet) && !kept) await noteDeviceMessage(farmId, eventType, payload);
  if (hubSeenHandler && !isRetainedReplay(packet) && !kept && (category === "health" || (category === "motor" && leaf === "status"))) {
    hubSeenHandler(farmId).catch((err) => console.error("[bridge] hub-seen handler failed:", err));
  }

  try {
    await insertEvent({ farmId, nodeId, eventType, payload });
  } catch (err) {
    console.error("[bridge] postgres insert failed:", err);
  }

  if (category === "motor" && leaf === "status") {
    // An alert shares the status topic but is not a status - mirroring it
    // would replace deviceStatus.motor1 with the alert's few fields.
    const isAlert = payload && typeof payload === "object" && payload.event !== undefined;
    if (!isAlert && !kept) {
      try {
        await mirrorStatus(farmId, nodeId, motorNum, payload);
      } catch (err) {
        console.error("[bridge] firestore mirror failed:", err);
      }
    }

    // Alerts share the status topic with plain telemetry (see
    // connectivity.cpp's publishAlert()) - an "event" key is what
    // distinguishes the two, same discriminator PumpRepository.kt uses
    // on the app side.
    if (payload && typeof payload === "object" && payload.event !== undefined) {
      await sendAlertPush(farmId, nodeId, motorNum, payload);
    }

    if (!kept) syncDeviceClockIfNeeded(farmId, nodeId, motorNum, payload);
  }

  // Config echoes share the response topic with plain command acks (see
  // PumpRepository.kt's own `type` discriminator) - opportunistically
  // refreshes farm_config_cache so the next WebSocket subscribe doesn't
  // have to wait on a live device round trip (see farmConfigCache.js).
  if (category === "motor" && leaf === "response") {
    try {
      await setCachedConfigFromResponse(farmId, motorNum, payload);
    } catch (err) {
      console.error("[bridge] config cache write failed:", err);
    }
  }

  if (category === "ota" && leaf === "status" && otaStatusHandler) {
    await otaStatusHandler(farmId, payload);
  }

  if (category === "health" && !kept) {
    try {
      await mirrorHealth(farmId, nodeId, payload);
    } catch (err) {
      console.error("[bridge] firestore health mirror failed:", err);
    }
    // Keep the hub's TNEB load-limit configuration in step with the admin panel.
    try {
      await tnebSync(farmId, nodeId, payload);
    } catch (err) {
      console.error("[bridge] tneb config sync failed:", err);
    }
    try {
      await smsSync(farmId, nodeId, payload);
    } catch (err) {
      console.error("[bridge] sms number sync failed:", err);
    }
  }
}

// Firestore mirror of the valves snapshot: a change (open/online/start
// valves/nodes/backwash phase) is written at once, the periodic resend at
// most once a minute - the hub sends it every 10s while an app is open.
const VALVES_MIRROR_MIN_MS = 60 * 1000;
const lastValvesMirror = new Map(); // farmId -> { key, at }


// A valves snapshot from before this bridge connected goes into the history
// once: not again when the broker hands over both its kept message and its
// retained copy, nor at every restart while the farm is silent. Over a day
// old (a farm away for weeks, its rows long cleaned up): never.
const KEPT_VALVES_MAX_AGE_MS = 24 * 3600 * 1000;
const keptValvesSeen = new Set(); // `${farmId}|${ts}` since the last connect
async function storeKeptValves(farmId, nodeId, payload) {
  const key = `${farmId}|${payload.ts}`;
  if (keptValvesSeen.has(key) || Date.now() - payload.ts * 1000 > KEPT_VALVES_MAX_AGE_MS) return;
  keptValvesSeen.add(key);
  try {
    if (await isSnapshotStored(farmId, "valves_status", payload.ts)) return;
    await insertEvent({ farmId, nodeId, eventType: "valves_status", payload });
  } catch (err) {
    console.error("[bridge] postgres insert failed:", err);
  }
}

async function handleValvesMessage(farmId, nodeId, topic, messageBuf, isRetainedReplay, kept = false) {
  // Zero-length retained publish = the hub turned valve mode off.
  if (messageBuf.length === 0) {
    rememberValves(farmId, null);
    lastValvesMirror.delete(farmId);
    if (!isRetainedReplay) {
      broadcastToFarm(farmId, { topic, payload: null });
      try {
        await mirrorValves(farmId, nodeId, null);
      } catch (err) {
        console.error("[bridge] firestore valves mirror failed:", err);
      }
    }
    return;
  }
  let payload;
  try {
    payload = JSON.parse(messageBuf.toString());
  } catch {
    console.warn(`[bridge] non-JSON payload on ${topic}, dropped`);
    return;
  }
  if (kept) {
    // Kept by the broker while the bridge was away: history only - the
    // phones and the mirror get the present (sessionReplay.js).
    await storeKeptValves(farmId, nodeId, payload);
    return;
  }
  if (isRetainedReplay) {
    rememberValves(farmId, { topic, payload }, { onlyIfNewer: true });
    // Some brokers leave the retain flag on what they kept for us too: then
    // this is the only copy of a change made while the bridge was away.
    if (isKeptForUs(payload)) await storeKeptValves(farmId, nodeId, payload);
    return;
  }
  rememberValves(farmId, { topic, payload });

  broadcastToFarm(farmId, { topic, payload });
  try {
    await insertEvent({ farmId, nodeId, eventType: "valves_status", payload });
  } catch (err) {
    console.error("[bridge] postgres insert failed:", err);
  }
  const key = valvesChangeKey(payload);
  const prev = lastValvesMirror.get(farmId);
  if (!prev || prev.key !== key || Date.now() - prev.at >= VALVES_MIRROR_MIN_MS) {
    lastValvesMirror.set(farmId, { key, at: Date.now() });
    try {
      await mirrorValves(farmId, nodeId, payload);
    } catch (err) {
      console.error("[bridge] firestore valves mirror failed:", err);
    }
  }
}

/**
 * Publishes a command to a device's cmd topic on the caller's behalf —
 * fire-and-forget from this function's point of view (QoS1 handles
 * delivery at the MQTT level; waiting for the device's own `response`
 * message back would need request/response correlation this v1 doesn't
 * do). Throws if the bridge isn't currently connected.
 */
/**
 * Publishes a JSON payload to any topic the bridge's broker login allows
 * (see mqttAuthRules.js bridgeAuthRules) - used by web-panel OTA for
 * farm/<id>/<node>/ota/cmd and the fleet broadcast topic. QoS1.
 */
export function publishJson(topic, payload) {
  if (!client || !client.connected) {
    return Promise.reject(new Error("Bridge is not connected to TBMQ"));
  }
  return new Promise((resolve, reject) => {
    client.publish(topic, JSON.stringify(payload), { qos: 1 }, (err) => (err ? reject(err) : resolve()));
  });
}

// A device keeps time on its own RTC: cyclic phases, schedules and the hub's
// "refuse a start command that arrives minutes late" check all run off it.
// The phones used to be its only time source, so a hub whose clock was
// wrong (an RTC once reset to the build PC's local time - 5.5 h ahead)
// stayed wrong until an app happened to resync it. Any status that says the
// clock isn't synced, or is more than CLOCK_SKEW_MAX_SEC off, gets a
// set_time from here - at most once per CLOCK_SYNC_MIN_GAP_MS per motor.
const CLOCK_SKEW_MAX_SEC = 120;
const CLOCK_SYNC_MIN_GAP_MS = 10 * 60 * 1000;
const lastClockSyncMs = new Map();

function syncDeviceClockIfNeeded(farmId, nodeId, motorNum, payload) {
  if (!payload || typeof payload !== "object" || typeof payload.ts !== "number") return;
  const nowSec = Math.floor(Date.now() / 1000);
  const skewed = Math.abs(payload.ts - nowSec) > CLOCK_SKEW_MAX_SEC;
  if (payload.time_synced !== false && !skewed) return;
  const key = `${farmId}/${nodeId}/${motorNum}`;
  const last = lastClockSyncMs.get(key) || 0;
  if (Date.now() - last < CLOCK_SYNC_MIN_GAP_MS) return;
  lastClockSyncMs.set(key, Date.now());
  console.log(`[bridge] ${key}: clock ${skewed ? `off by ${payload.ts - nowSec}s` : "not synced"} - sending set_time`);
  try {
    publishCommand(farmId, nodeId, motorNum, { cmd: "set_time", id: Date.now(), ts: nowSec })
      .catch((err) => console.error("[bridge] set_time publish failed:", err.message));
  } catch (err) {
    console.error("[bridge] set_time publish failed:", err.message);
  }
}

export function publishCommand(farmId, nodeId, motorNum, commandPayload) {
  if (!client || !client.connected) {
    throw new Error("Bridge is not connected to TBMQ");
  }

  const motor = normalizeMotorNum(motorNum);
  const topic = `farm/${farmId}/${nodeId}/motor/${motor}/cmd`;

  return new Promise((resolve, reject) => {
    client.publish(topic, JSON.stringify(commandPayload), { qos: 1 }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}
