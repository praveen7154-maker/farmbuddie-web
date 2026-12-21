import { motorImageFor, motorImageHtml, openMotorImagePicker } from "/js/motor-images.js";
/**
 * Shared rendering for a device's live deviceStatus (motor state/fault,
 * phase voltage/current, valves) - pulled out of device-view.js so the
 * new fleet control panel (analytics.js) doesn't reimplement the same
 * ~150 lines a second time. Mirrors Irrigo app's PumpCodes.kt (its
 * STATE_ and FAULT_ constants) - a small, stable enum, safe to keep in sync here
 * without the drift risk a much larger mapping (e.g. the alert EVENT_*
 * codes) would carry. See that file if the firmware ever adds a new
 * state/fault code.
 */

export const STATE_LABELS = {
  0: "Stopped",
  1: "Running",
  2: "Starting",
  3: "Stopping",
  4: "Fault",
  5: "Changeover",
};

export const FAULT_LABELS = {
  0: null, // no fault - nothing to show
  1: "Dry Run",
  2: "Overload",
  3: "Voltage Low",
  4: "Voltage High",
  5: "Phase Loss",
  6: "Phase Imbalance",
  7: "Phase Order Reversed",
  8: "Motor Did Not Start",
  10: "Power Outage",
};

export function formatDurationShort(totalSec) {
  if (totalSec == null) return "-";
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = Math.floor(totalSec % 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

/** Online: a report within 25 min (lastSeen is refreshed at least every 20 min) and not marked offline since (offlineAt - written 11 min after the last report). Same rule as server/src/bridge/fleetStatus.js. */
// The server writes status to Firestore only now and then (to stay inside
// Firebase's free limits): lastSeen at least every 20 min while the hub is
// online, and offlineAt the moment it goes quiet (11 min without a report).
const toDate = (v) => v?.toDate?.() || (v ? new Date(v) : null);
export function isDeviceOnline(deviceStatus) {
  const lastSeen = toDate(deviceStatus?.lastSeen);
  if (!lastSeen) return false;
  const offlineAt = toDate(deviceStatus?.offlineAt);
  if (offlineAt && offlineAt >= lastSeen) return false;
  return (Date.now() - lastSeen.getTime()) / 1000 < 25 * 60;
}

/**
 * Motor nodes (motor "2".."4") the hub reports as paired, and whether each
 * is online - from the hub's own status (motor1.motor_nodes: {"2": true,
 * "3": false}; motor2_online on hub firmware from before that field).
 * A node's own relayed status (deviceStatus.motor<N>) stays in Firestore
 * after it stops reporting, so it can't tell either of these.
 */
export function motorNodeFlags(deviceStatus) {
  const hub = deviceStatus?.motor1 || {};
  if (hub.motor_nodes && typeof hub.motor_nodes === "object") return { ...hub.motor_nodes };
  if (typeof hub.motor2_online === "boolean") return { "2": hub.motor2_online };
  return {};
}

/** Online = the hub is online AND it reports this motor node online. "1" is the hub itself. */
export function isMotorOnline(deviceStatus, motorNum) {
  if (!isDeviceOnline(deviceStatus)) return false;
  return String(motorNum) === "1" || motorNodeFlags(deviceStatus)[String(motorNum)] === true;
}

/**
 * Real shape: deviceStatus.motor1/motor2, the firmware's raw `status`
 * topic payload (state/fault are integer codes, v/i are {r,y,b} phase
 * readings) - see Irrigo app's model/PumpModels.kt PumpStatus. motor2..
 * motor4 only exist here once that motor node has ever published a status
 * (i.e. it's paired).
 */
// farmId: the motors' pictures are the ones picked for this farm (double-click one to change it - see motor-images.js).
export function renderMotorsInto(grid, data, hubOnline, farmId = null) {
  grid.innerHTML = "";

  // Motor 1 = the hub's own; motor2..motor4 = motor nodes (see the bridge's
  // motorNumbers.js) - a card only for those the hub reports as paired.
  const paired = motorNodeFlags(data);
  ["motor1", "motor2", "motor3", "motor4"].forEach((key, index) => {

    const num = String(index + 1);
    if (num !== "1" && !(num in paired)) return; // not paired (or removed) - no card
    if (!(key in data) && num === "1") return;

    const motor = data[key] || {};
    // A node card is live only while the hub says that node is online.
    const isOnline = hubOnline && (num === "1" || paired[num] === true);

    const stateLabel = isOnline ? (STATE_LABELS[motor.state] ?? `Code ${motor.state}`) : "--";
    const faultLabel = isOnline ? FAULT_LABELS[motor.fault] : null;

    const v = isOnline ? (motor.v || {}) : {};
    const i = isOnline ? (motor.i || {}) : {};
    const vR = v.r ?? "--", vY = v.y ?? "--", vB = v.b ?? "--";
    const iR = i.r ?? "--", iY = i.y ?? "--", iB = i.b ?? "--";

    const runSec = isOnline ? formatDurationShort(motor.run_sec) : "--";
    const cyclic = isOnline ? (motor.cyclic_running ? "Yes" : "No") : "--";
    const light = isOnline ? (motor.light_on ? "ON" : "OFF") : "--";
    const lightIcon = motor.light_on ? "💡" : "🔌";

    const motorNumber = index + 1;
    const running = isOnline && motor.state === 1;   // the moving picture while it runs

    const div = document.createElement("div");
    div.className = "motor-card";

    div.innerHTML = `
      <div class="motor-left">

        <div class="motor-header">
          <strong>Motor ${index + 1}</strong>
          <span class="status-pill ${isOnline ? "status-online" : "status-offline"}">
            ${isOnline ? "ONLINE" : "OFFLINE"}
          </span>
        </div>

        <div class="motor-info">
          State: ${stateLabel}${faultLabel ? ` (${faultLabel})` : ""} | Run: ${runSec} | Cyclic: ${cyclic}
        </div>

        <div class="motor-light">
          ${lightIcon} Light: ${light}
        </div>

        <br>

        <div class="phase-inline">
          <div class="phase-r">R: ${vR}V / ${iR}A</div>
          <div class="phase-y">Y: ${vY}V / ${iY}A</div>
          <div class="phase-b">B: ${vB}V / ${iB}A</div>
        </div>

      </div>

      <div class="motor-visual" data-motor="${motorNumber}" title="Double-click to change the picture">
        ${motorImageHtml(motorImageFor(farmId, motorNumber), running, `Motor ${motorNumber}`)}
      </div>
    `;
    // Double-click the picture: pick another (the app's seven) - this browser, this farm.
    const visual = div.querySelector(".motor-visual");
    visual.addEventListener("dblclick", (e) => {
      e.preventDefault();
      openMotorImagePicker(farmId, motorNumber, `Motor ${motorNumber}`, (key) => {
        // The card may have been redrawn by a status update meanwhile - change the one on screen.
        const now = grid.querySelector(`.motor-visual[data-motor="${motorNumber}"]`) || visual;
        now.innerHTML = motorImageHtml(key, running, `Motor ${motorNumber}`);
      }, visual);
    });

    grid.appendChild(div);
  });
}

/**
 * `valves` is a plain open/closed boolean array (index 0 = valve 1), only
 * present at all when valve mesh mode is on for this farm - null/absent
 * means "no valve mesh configured", not "everything closed".
 */
/**
 * Open/online/paired lists (index 0 = valve 1) from the hub's valves-topic
 * snapshot (deviceStatus.valves - hex bit masks, bit v-1 = valve v, up to
 * 64 valves), or null when there is none (older firmware or valve mode off).
 * `paired`: valves of a unit the hub knows (units[]: o = offset, n = valve
 * count) - online or not. A unit that loses power (a power cut, its supply
 * phase gone) or its radio link goes offline but its valves are still there.
 */
export function valveListsFromSnapshot(snapshot) {
  if (!snapshot || typeof snapshot.open !== "string") return null;
  const max = Number.isInteger(snapshot.max) ? Math.min(snapshot.max, 64) : 64;
  const mask = (hex) => {
    try { return BigInt("0x" + (hex || "0")); } catch { return 0n; }
  };
  const open = mask(snapshot.open);
  const online = mask(snapshot.online);
  const valves = [];
  const valvesOnline = [];
  for (let v = 1; v <= max; v++) {
    const bit = 1n << BigInt(v - 1);
    valves.push((open & bit) !== 0n);
    valvesOnline.push((online & bit) !== 0n);
  }
  let valvesPaired = null;
  if (Array.isArray(snapshot.units)) {
    valvesPaired = new Array(max).fill(false);
    for (const u of snapshot.units) {
      const o = Number(u?.o), n = Number(u?.n);
      if (!Number.isInteger(o) || !Number.isInteger(n) || o < 0 || n <= 0) continue;
      for (let i = o; i < Math.min(o + n, max); i++) valvesPaired[i] = true;
    }
  }
  // Valve -> motor map (installer, in the Irrigo app): own = {"2": hexmask, ...}
  // only once a valve feeds a motor node; every other valve is Motor 1's.
  let valveOwners = null;
  if (snapshot.own && typeof snapshot.own === "object" && Object.keys(snapshot.own).length) {
    valveOwners = new Array(max).fill(1);
    for (const [motor, hex] of Object.entries(snapshot.own)) {
      const m = mask(hex);
      for (let v = 1; v <= max; v++) if ((m & (1n << BigInt(v - 1))) !== 0n) valveOwners[v - 1] = Number(motor) || 1;
    }
  }
  return { valves, valvesOnline, valvesPaired, valveOwners };
}

export function renderValvesInto(grid, valves, isOnline, valvesOnline, valvesPaired, valveOwners = null) {
  grid.innerHTML = "";

  // Every valve of a unit the hub knows (valvesPaired), online or not - a
  // unit that loses power or its link used to vanish from here, leaving
  // only a valve whose last report said open (a 6-valve farm showed just
  // "V1 OPEN" through a power cut). Without the unit list (older firmware):
  // the valves that report (valves_online), and any still marked open.
  const paired = (valves || []).map((open, idx) => ({ open, idx }))
    .filter(({ open, idx }) =>
      (Array.isArray(valvesPaired) && valvesPaired[idx]) ||
      !Array.isArray(valvesOnline) || valvesOnline[idx] || open);

  if (paired.length === 0) {
    grid.innerHTML = `<div class="valve-box">No valves paired</div>`;
    return;
  }

  paired.forEach(({ open, idx }) => {

    const div = document.createElement("div");
    div.className = "valve-box";
    const reporting = !Array.isArray(valvesOnline) || valvesOnline[idx];
    // Which motor it feeds, on a farm whose valves are mapped to motors.
    const motorTag = Array.isArray(valveOwners) ? `<br><span class="valve-last">Motor ${valveOwners[idx] || 1}</span>` : "";

    if (!isOnline) {
      div.innerHTML = `V${idx + 1}<br><span class="valve-unknown">--</span>${motorTag}`;
    } else if (!reporting) {
      // Its unit is offline: what it last said, not what it is now.
      div.innerHTML = `
        V${idx + 1}<br>
        <span class="valve-offline">OFFLINE</span>
        ${open ? `<br><span class="valve-last">last: open</span>` : ""}${motorTag}
      `;
    } else {
      div.innerHTML = `
        V${idx + 1}<br>
        <span class="${open ? "valve-open" : "valve-closed"}">
          ${open ? "OPEN" : "CLOSED"}
        </span>${motorTag}
      `;
    }

    grid.appendChild(div);
  });
}
