import { auth, db } from "/js/firebase-init.js";
import { initDeviceControl, updateDeviceControl } from "/js/device-control.js";
import { doc, onSnapshot } from "https://www.gstatic.com/firebasejs/12.8.0/firebase-firestore.js";
import { formatDurationShort, isDeviceOnline, renderMotorsInto, renderValvesInto, valveListsFromSnapshot } from "/js/device-status-render.js";
import { fmtTime } from "/js/time-format.js";

/* =====================================================
   GET FARMER ID
===================================================== */

const urlParams = new URLSearchParams(window.location.search);
const farmerId = urlParams.get("id");

if (!farmerId) {
  alert("Invalid Device ID");
  window.location.href = "/admin/analytics.html";
}

const farmerRef = doc(db, "farmers", farmerId);

initDeviceControl(auth);

/* =====================================================
   REALTIME LISTENER
===================================================== */

onSnapshot(farmerRef, (snap) => {
  if (!snap.exists()) return;

  const farmerData = snap.data();
  const data = farmerData.deviceStatus || {};

  document.getElementById("farmId").innerText =
    farmerData.farmBuddieId || "-";

  document.getElementById("uniqueId").innerText =
    farmerData.controller?.uniqueId || "-";

  // This hub's black box (admin > Event Log), for the farm it's on.
  const hubFarmId = farmerData.controller?.uniqueId;
  const eventLogLink = document.getElementById("eventLogLink");
  if (eventLogLink && hubFarmId) {
    eventLogLink.href = `/admin/event-log.html?farm=${encodeURIComponent(hubFarmId)}`;
    eventLogLink.hidden = false;
  }

  const isOnline = updateStatusSection(data);

  renderMotorsInto(document.getElementById("motorGrid"), data, isOnline, hubFarmId);
  // The valves-topic snapshot covers all 64 valves; the motor status's own
  // lists stop at 28 (kept for older app versions).
  const valveLists = valveListsFromSnapshot(data.valves);
  renderValvesInto(
    document.getElementById("valveGrid"),
    valveLists ? valveLists.valves : data.motor1?.valves,
    isOnline,
    valveLists ? valveLists.valvesOnline : data.motor1?.valves_online,
    valveLists ? valveLists.valvesPaired : null,
    valveLists ? valveLists.valveOwners : null
  );
  updateDeviceControl(farmerData);
});

/* =====================================================
   UPDATE STATUS SECTION
   deviceStatus.health mirrors the device's `health` topic (see
   farmbuddie-web's server/src/bridge/firestoreMirror.js mirrorHealth() -
   NOT the per-motor `status` topic (deviceStatus.motor1/motor2), a
   separate message on its own cadence with its own field shape (see
   Irrigo app's model/PumpModels.kt HealthStatus).
===================================================== */

function updateStatusSection(data) {

  let isOnline = false;

  /* ================= CHECK ONLINE STATUS ================= */

  if (data.lastSeen?.toDate) {
    const lastSeen = data.lastSeen.toDate();
    // Same rule as everywhere else - see isDeviceOnline() (device-status-render.js).
    isOnline = isDeviceOnline(data);

    document.getElementById("lastSeenTime").innerText =
      fmtTime(lastSeen, { seconds: true });
  } else {
    document.getElementById("lastSeenTime").innerText = "-";
  }

  /* ================= STATUS BADGE ================= */

  document.getElementById("statusText").innerText =
    isOnline ? "Online" : "Offline";

  const badge = document.getElementById("deviceStatusBadge");
  badge.innerText = isOnline ? "Online" : "Offline";
  badge.className =
    "status-pill " + (isOnline ? "status-online" : "status-offline");

  /* ================= HEALTH DISPLAY ================= */

  const health = data.health || {};

  // Firmware version is worth showing even offline (static info, not a
  // live reading) - same reasoning the old version kept `fw` visible
  // while offline.
  document.getElementById("fw").innerText = health.fw_version ?? "-";

  if (!isOnline) {
    document.getElementById("transport").innerText = "--";
    document.getElementById("signal").innerText = "--";
    document.getElementById("mqttUptime").innerText = "--";
    document.getElementById("deviceUptime").innerText = "--";
    document.getElementById("resetReason").innerText = "--";
  } else {
    document.getElementById("transport").innerText =
      health.transport ?? "-";
    document.getElementById("signal").innerText =
      health.signal_pct != null ? `${health.signal_pct}%` : "-";
    document.getElementById("mqttUptime").innerText =
      formatDurationShort(health.uptime_sec);
    document.getElementById("deviceUptime").innerText =
      formatDurationShort(health.device_uptime_sec);
    // restart_cause names which of the hub's own reboots it was - after a
    // task watchdog reset, which task froze ("wdt_loop", "wdt_safety"...).
    document.getElementById("resetReason").innerText =
      (health.reset_reason ?? "-") + (health.restart_cause ? ` (${health.restart_cause})` : "");
  }

  return isOnline;   // 🔥 VERY IMPORTANT
}
