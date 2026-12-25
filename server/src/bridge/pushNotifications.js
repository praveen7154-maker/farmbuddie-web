import { db, messaging } from "../firebaseAdmin.js";
import { config } from "../config.js";
import { normalizeMotorNum } from "./motorNumbers.js";

// Which device alerts are worth a push - mirrors the Irrigo app's own
// PumpCodes.isPushWorthy() (and the EVENT_* codes in the Motor firmware's
// config.h). Kept as a plain list so the server doesn't wake phones for
// routine cyclic/valve-sequence chatter; the app makes the final call and
// also collapses repeats (one notification per fault, one per recovery -
// see its NotificationGate), so a code listed here that the app then
// suppresses costs nothing but a silent data message. Update both together.
const PUSH_EVENTS = new Set([
  11, 12,          // power outage / power restored
  16, 29,          // motor started / stopped manually at the panel
  17,              // fault cleared
  22,              // stop not confirmed (unexpected motor state)
  24, 64,          // phase restored / voltage restored
  25, 34, 35,      // dry-run auto-restart, auto-clear limit reached (dry run / overload)
  30, 47,          // cyclic / valve-cyclic paused by a manual stop - needs a decision
  48, 49,          // valve opened / closed (standalone action)
  51, 54, 55, 57,  // valve-gated start failed, no valve responded, two valves open, valve closed mid-run
  65,              // controller restarted while the motor was running
  66, 67,          // TNEB load limit: motor stopped / start refused (sanctioned HP)
  68,              // a due schedule could not start - another program was running
  69,              // manual valve switch: the new valve did not open, the old one was kept open
  70,              // a sequence valve did not open (tried twice) - skipped, others continue
  71,              // phase order fault released - the order is right again (phase reversal protection)
  72,              // a butterfly valve did not reach the end it was sent to (no feedback), or can't be driven
  60, 62,          // filter backwash: its valves did not respond / filter still dirty after the flush
  73, 74, 75,      // filter backwash: filter valves failed (motor stopped), backwash valves didn't close, flush motor didn't start
  77, 78,          // AUTO RESTART: the motor started again by itself / gave up after 3 tries
  79,              // dry-run recovery gave up - the well was still dry after 5 restarts, the motor stays off
  80,              // started at the panel but no valve opened in 20 s - the motor was stopped
  81,              // a motor node with mapped valves stopped itself - 15 min without the master unit
  82,              // Motor 1 changeover: the pump was switched (Pump 1A / 1B)
  83               // a tank / well: Low (< 25 %), up into Sufficient (75 %), Full (95 %)
]);
const LEGACY_VOLTAGE_RESTORED = 10; // older firmware - same value as FAULT_POWER_OUTAGE, told apart by fault == 0

// A fault trip is sent with the fault code as its event (1-8, or 10 for a
// power outage). "fault" is the motor's fault at send time, which can still
// be an earlier one (phase loss tripping while phase-reversed is active) -
// so a 1-8 event is a trip of that fault whatever "fault" says.
function trippedFault(payload) {
  const { event, fault } = payload;
  if (typeof event !== "number") return 0;
  if (event >= 1 && event <= 8) return event;   // 8 = the motor did not start (no current after START)
  if (typeof fault === "number" && fault !== 0 && event === fault) return fault;
  return 0;
}

export function isPushWorthy(payload) {
  const { event, fault } = payload;
  if (typeof event !== "number") return false;
  if (trippedFault(payload)) return true; // a fault tripping
  if (event === LEGACY_VOLTAGE_RESTORED && fault === 0) return true;
  // A schedule's start that took over a motor the farmer was running by hand.
  if (payload.took_over_manual === true) return true;
  return PUSH_EVENTS.has(event);
}

// Only for notification-style pushes (PUSH_DATA_ONLY off) - what older app
// builds display as-is, straight from the system tray (the app itself never
// gets to word it). Plain sentences, same meaning as the app's own
// PumpCodes texts - "Alert (code 11)" told a farmer nothing.
const FAULT_TEXT = {
  1: "Dry run - the motor was stopped (no water / low current)",
  2: "Overload - the motor was stopped (current too high)",
  3: "Low voltage - the motor was stopped",
  4: "High voltage - the motor was stopped",
  5: "Phase loss - a phase is missing, the motor was stopped",
  6: "Phase imbalance - the motor was stopped",
  7: "Phase order reversed - the motor will not start. Swap any two phases at the panel",
  8: "Motor did not start - no current after the START signal, though the supply is fine. Check the starter (contactor and coil, overload relay or SPP tripped, START wiring), then press Clear in the app",
  10: "Power outage - no supply on any phase"
};
const EVENT_TEXT = {
  11: "Power outage - no supply on any phase",
  12: "Power restored",
  16: "Motor was started manually at the panel",
  17: "Fault cleared - the motor is back to normal",
  22: "Motor OFF was commanded but current is still flowing - please check the panel",
  24: "The missing phase is back - the motor can run normally again",
  25: "Dry-run fault auto-cleared and a restart was attempted",
  29: "Motor was stopped manually at the panel",
  30: "Cyclic run paused - stopped at the panel. Open the app to resume or stop it",
  34: "Dry run has auto-cleared 3 times - it now needs a manual clear",
  35: "Overload has auto-cleared 3 times - it now needs a manual clear",
  47: "Cyclic irrigation paused - stopped at the panel. Open the app to resume or stop it",
  48: "Valve opened",
  49: "Valve closed",
  51: "Motor not started - the valve did not open in time",
  54: "Cyclic irrigation stopped - no valve responded",
  55: "Two valves were open at once - the motor was stopped for safety",
  57: "A valve was closed while running - the motor was stopped for safety",
  64: "Voltage restored",
  65: "Controller restarted while the motor was running - it is being monitored again",
  66: "Motor stopped - the running motors together exceed the sanctioned HP",
  67: "Motor not started - the sanctioned HP is already in use by the other motors",
  68: "A scheduled cyclic could not start - another cyclic program was already running",
  69: "The new valve did not open - the previous valve was kept open and the motor keeps running",
  70: "A valve did not open (tried twice) - skipped, the other valves continue. Please check it",
  71: "Phase order is correct again - the motor can start",
  72: "A valve did not move as commanded - please check it",
  60: "Filter backwash could not start - its valves did not respond. Irrigation carries on; please check the backwash node",
  62: "Filter pressure is still high after the backwash - please check and clean the filter",
  73: "Filter backwash: the filter valves did not respond - the motor was stopped to protect the pump. Check the backwash node, then resume or stop the program",
  74: "Filter backwash: the backwash valves did not close - water may still be draining. Please check the backwash node",
  75: "Filter backwash could not start - the motor did not start for the flush. Irrigation carries on",
  79: "Dry run - the well was still dry after 5 restarts. The motor stays off: press Clear and start it when the water is back",
  80: "Started at the panel but no valve opened - the motor was stopped to protect the pump. Please check the valve unit",
  81: "Stopped itself - no contact with the master unit for 15 minutes, so its valves could not be checked. Check the master unit and the valve unit, then start it again"
};

// EVENT_VALVE_STUCK (72): "action" open/close, "reason" no_feedback/not_drivable.
function valveStuckText(valve, payload) {
  if (payload.reason === "not_drivable") {
    return `Valve ${valve} can't be operated by its valve unit - please check the unit`;
  }
  if (payload.action === "open") {
    return `Valve ${valve} did not open - no open signal from the valve in 30 s. Please check Valve ${valve}`;
  }
  return `Valve ${valve} did not close - no closed signal from the valve in 30 s, it may still be open. Please check Valve ${valve}`;
}

// EVENT_AUTO_RESTARTED (77): "cause" is the fault that had stopped the motor.
function autoRestartText(p) {
  const why = {
    10: "power is back", 255: "power is back",
    3: "the voltage is normal again", 4: "the voltage is normal again",
    5: "the phases are normal again", 6: "the phases are normal again", 7: "the phases are normal again",
    2: "after an overload"
  }[p.cause];
  if (typeof p.cause !== "number") return "AUTO RESTART - starting the motor again by itself";
  return `AUTO RESTART - starting the motor again (${why || "the fault was cleared"})`;
}

// EVENT_SMS_COMMAND (76): a motor command received by SMS (SMS fallback).
function smsCommandText(p) {
  const act = p.sms_action || "";
  const res = p.sms_result || "";
  if (act === "sos") {
    return res === "done" || res === "already"
      ? "SOS by SMS - all motors switched off"
      : "SOS by SMS - not every motor confirmed it stopped, please check";
  }
  if (act === "status") return "Status asked by SMS - the reply was sent";
  const m = typeof p.motor === "number" && p.motor > 0 ? p.motor : null;
  const what = m ? `Motor ${m} ${act === "on" ? "ON" : "OFF"} by SMS` : "Command by SMS";
  const how = {
    done: "done",
    already: act === "on" ? "it was already running" : "it was already off",
    failed: act === "on" ? "the motor did not start" : "the motor did not stop - check the panel",
    refused: "refused (a fault or a safety limit stands)",
    offline: "the motor was not reachable",
    stale: "not done - the SMS arrived too late",
    disabled: "ignored - SMS fallback is off for this farm",
    not_set_up: "this motor isn't set up on this farm"
  }[res] || res;
  return `${what} - ${how}`;
}

// Motor 1 with changeover (two pumps on one service): every alert carries
// "co" - the pump it is about - and the title says it.
function pumpSuffix(payload) {
  return payload.co === "1A" || payload.co === "1B" ? ` · Pump ${payload.co}` : "";
}

// EVENT_WATER_LEVEL (83): "band" 0 Low, 2 Sufficient, 3 Full; "pct"; "unit".
function waterLevelText(p) {
  const at = typeof p.pct === "number" ? ` - ${p.pct} %` : "";
  switch (p.band) {
    case 0: return `Water level LOW${at} - under 25 %`;
    case 2: return `Water level sufficient${at}`;
    case 3: return `Water level FULL${at}`;
    default: return `Water level changed${at}`;
  }
}

export function buildNotification(nodeId, motorNum, payload) {
  const motorLabel = `Motor ${normalizeMotorNum(motorNum)}${pumpSuffix(payload)}`;
  const { event } = payload;
  if (event === 83) {
    // The tank's own name lives on the phone - the new app shows it; this
    // text is for older app builds (notification-style pushes).
    return { title: typeof payload.unit === "string" && payload.unit ? `Water level (${payload.unit})` : "Water level", body: waterLevelText(payload) };
  }
  if (event === 82) {
    const co = payload.co === "1A" || payload.co === "1B" ? payload.co : null;
    return {
      title: motorLabel,
      body: co ? `Changeover - switched to Pump ${co}. Motor 1 runs Pump ${co} from now on` : "Changeover - the pump was switched"
    };
  }
  const tripped = trippedFault(payload);
  if (tripped === 5 && payload.loss_on === "motor") {
    return { title: motorLabel, body: "Phase loss on the motor side - the supply is fine but one phase had no current. Check the contactor, terminals and motor cable, then press Clear in the app" };
  }
  if (tripped) {
    return { title: motorLabel, body: FAULT_TEXT[tripped] || "Fault - the motor was stopped" };
  }
  const valve = typeof payload.valve === "number" && payload.valve > 0 ? payload.valve : null;
  if (valve && (event === 48 || event === 49)) {
    return { title: motorLabel, body: `Valve ${valve} ${event === 48 ? "opened" : "closed"}` };
  }
  const previous = typeof payload.previous_valve === "number" && payload.previous_valve > 0 ? payload.previous_valve : null;
  if (valve && previous && event === 69) {
    return { title: motorLabel, body: `Valve ${valve} did not open - Valve ${previous} was kept open and the motor keeps running` };
  }
  if (valve && event === 72) {
    return { title: motorLabel, body: valveStuckText(valve, payload) };
  }
  if (valve && event === 80) {
    return { title: motorLabel, body: `Started at the panel but Valve ${valve} did not open - the motor was stopped to protect the pump. Please check the valve unit` };
  }
  if (valve && event === 70) {
    return { title: motorLabel, body: `Valve ${valve} did not open (tried twice) - skipped, the other valves continue. Please check Valve ${valve}` };
  }
  if (event === 77) {
    return { title: motorLabel, body: autoRestartText(payload) };
  }
  if (event === 78) {
    return { title: motorLabel, body: "AUTO RESTART stopped - the motor did not run after 3 tries. Check it and start it yourself" };
  }
  if (event === 76) {
    return { title: motorLabel, body: smsCommandText(payload) };
  }
  if (payload.took_over_manual === true) {
    return { title: motorLabel, body: "Scheduled cyclic started - your manual run was switched to this schedule" };
  }
  return { title: motorLabel, body: EVENT_TEXT[event] || "New alert - open the Irrigo app for details" };
}

// One id per alert, shared with the iPhone app (IrrigoCore
// AlertNotificationContent.notificationId): the notification it shows itself
// for an alert that came over its live connection uses the same id, so iOS
// replaces one with the other instead of showing the alert twice. APNs
// takes at most 64 bytes - a longer farm id just goes without one.
export function alertNotificationId(farmId, motorNum, payload) {
  const int = (x) => (Number.isFinite(x) ? Math.trunc(x) : 0);
  const valve = typeof payload.valve === "number" && payload.valve > 0 ? Math.trunc(payload.valve) : 0;
  const id = `a-${farmId}-${normalizeMotorNum(motorNum)}-${int(payload.event)}-${int(payload.fault)}-${int(payload.ts)}-${valve}`;
  return Buffer.byteLength(id) <= 64 ? id : null;
}

// iPhones only (FCM sends this block to APNs; Android never sees it, its
// pushes stay as they are). iOS won't show a data-only push while the app
// is closed, so APNs gets a visible alert with the same text as
// buildNotification(), grouped by farm. A fault that stopped the motor is
// time-sensitive, so it gets through Focus modes. mutable-content lets a
// later app build reword it on the phone (Notification Service Extension).
export function apnsConfig(farmId, nodeId, motorNum, payload) {
  const { title, body } = buildNotification(nodeId, motorNum, payload);
  const id = alertNotificationId(farmId, motorNum, payload);
  return {
    headers: { "apns-priority": "10", "apns-push-type": "alert", ...(id ? { "apns-collapse-id": id } : {}) },
    payload: {
      aps: {
        alert: { title, body },
        sound: "default",
        "thread-id": farmId,
        "mutable-content": 1,
        "interruption-level": trippedFault(payload) ? "time-sensitive" : "active"
      }
    }
  };
}

async function tokensForFarmId(farmId) {
  // fcmTokens/{instanceId} - one doc per (phone, app install), same
  // instanceId concept as appMqttCredentials/{instanceId} (see
  // routes/provisionApp.js) and routes/fcmToken.js, which is what writes
  // these, storing every farmId that phone has enabled access to
  // (phoneIndex/{phone}.farms - see phone-auth.js's fullPhoneSync()).
  // Every phone linked to this farm (main farmer + whatever extra
  // numbers were added via appUsers, regardless of which identity owns
  // which farm) gets its own token here, so all of them get notified.
  const snap = await db.collection("fcmTokens").where("farmIds", "array-contains", farmId).get();
  return snap.docs.map((d) => ({ instanceId: d.id, token: d.data().token }));
}

/**
 * Fire-and-forget FCM push for a device-originated alert - called from
 * mqttBridge.js whenever an incoming motor/status payload turns out to be
 * an alert (shares the status topic with plain telemetry - see
 * mqttBridge.js's own comment - distinguished by payload.event being
 * present, same discriminator the app's own PumpRepository uses).
 * Deliberately never throws into its caller - a notification failing to
 * send must never affect the Postgres/Firestore write path it runs
 * alongside.
 */
export async function sendAlertPush(farmId, nodeId, motorNum, payload) {
  try {
    if (!isPushWorthy(payload)) return;

    const tokens = await tokensForFarmId(farmId);
    if (tokens.length === 0) return;

    // Data-only (PUSH_DATA_ONLY=true): the app builds the (localised,
    // detailed) notification itself and de-duplicates it against the same
    // alert arriving over its own MQTT connection - see the app's
    // IrrigoFcmService. Until then, a notification block the system shows
    // by itself, as older app builds expect. High priority so it's delivered
    // promptly to a phone in Doze / an app that's closed. iPhones always get
    // a visible alert (apnsConfig) - iOS doesn't show data-only pushes.
    const response = await messaging.sendEachForMulticast({
      tokens: tokens.map((t) => t.token),
      android: { priority: "high" },
      apns: apnsConfig(farmId, nodeId, motorNum, payload),
      ...(config.pushDataOnly ? {} : { notification: buildNotification(nodeId, motorNum, payload) }),
      data: {
        farmId,
        nodeId,
        motorNum: motorNum || "",
        payload: JSON.stringify(payload)
      }
    });

    // Standard FCM housekeeping - a token that's been uninstalled/expired
    // comes back as registration-token-not-registered on every future send
    // otherwise, silently wasting a lookup forever.
    response.responses.forEach((r, i) => {
      if (!r.success && r.error?.code === "messaging/registration-token-not-registered") {
        db.collection("fcmTokens").doc(tokens[i].instanceId).delete().catch(() => {});
      }
    });
  } catch (err) {
    console.error("[bridge] push notification failed:", err);
  }
}
