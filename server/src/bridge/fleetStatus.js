import { db } from "../firebaseAdmin.js";
import { MOTOR_NUMBERS } from "./motorNumbers.js";
import { farmUnitCounts, farmMotorNodeLabels } from "./farmUnits.js";
import { liveSnapshot } from "./firestoreMirror.js";
import { lastSensorsPayload } from "./liveGateway.js";

// Same "still talking to the broker" threshold as the web admin panel's
// own isDeviceOnline() (public/js/device-status-render.js) and device-view.js
// - kept in sync manually since those are browser JS and this is Node.
// An idle hub with no app open sends status only every 10 min (see the Motor
// firmware's STATUS_INTERVAL_SLEEP_MS) but health every 5 min, so 11 min
// rides out one lost health report.
// Firestore's lastSeen is refreshed at least every 20 min while a hub is
// online (statusThrottle.js HEARTBEAT_MS); going quiet writes offlineAt.
const ONLINE_THRESHOLD_MS = 25 * 60 * 1000;

function toMillis(lastSeen) {
  if (!lastSeen) return null;
  if (typeof lastSeen.toDate === "function") return lastSeen.toDate().getTime();
  const d = new Date(lastSeen);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

/**
 * Every farm with a controller assigned, plus its live deviceStatus - the
 * same data the web admin panel's Analytics fleet panel already reads via
 * its own Firestore listener, exposed here as a plain authenticated REST
 * call instead. Built for the Irrigo Admin app: it has no reason to hold
 * a Firestore SDK session (or an MQTT one) open just to answer "what's my
 * fleet's status right now" - one HTTPS call to the VPS it already has to
 * trust for commands covers it, at whatever cadence it chooses to poll.
 */
export async function getFleetStatus() {
  const snap = await db.collection("farmers").where("controller.uniqueId", "!=", null).get();

  return snap.docs.map((doc) => {
    const f = doc.data();
    // What this server heard last (memory) beats Firestore, which is only
    // written now and then (see statusThrottle.js); Firestore after a restart.
    const live = liveSnapshot(f.controller?.uniqueId);
    const deviceStatus = live ? { ...(f.deviceStatus || {}), ...live.latest, nodeId: live.nodeId } : (f.deviceStatus || null);
    const lastSeenMs = live ? live.lastMsgAt : toMillis(deviceStatus?.lastSeen);
    const offlineAtMs = live ? null : toMillis(f.deviceStatus?.offlineAt);
    const online = live ? live.online
      : lastSeenMs != null && Date.now() - lastSeenMs < ONLINE_THRESHOLD_MS && !(offlineAtMs && offlineAtMs >= lastSeenMs);

    return {
      farmId: f.controller?.uniqueId || null,
      nodeId: deviceStatus?.nodeId || null,
      farmerName: f.name || null,
      farmBuddieId: f.farmBuddieId || null,
      distributorId: f.leadSource?.distributorId || null,   // who onboarded this farmer (Lead Source)
      online,
      lastSeen: lastSeenMs,
      // { motorNodes, valves, butterflyValves, dcValves, levels, backwash } - see farmUnits.js.
      // Water level units are in the sensors snapshot (memory only).
      units: farmUnitCounts({ ...f, deviceStatus: { ...(f.deviceStatus || {}), sensors: lastSensorsPayload(f.controller?.uniqueId) } }),
      motorNodeLabels: farmMotorNodeLabels(f, deviceStatus?.motor1),   // ["MOTOR_2", ...] - see farmUnits.js
      deviceStatus: deviceStatus
        ? {
            ...Object.fromEntries(MOTOR_NUMBERS.map((n) => [`motor${n}`, deviceStatus[`motor${n}`] || null])),
            health: deviceStatus.health || null,
          }
        : null,
    };
  });
}
