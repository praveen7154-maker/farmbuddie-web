// Which kinds of node a farm has - for the OTA page, so a motor-node /
// valve / butterfly / filter-backwash / DC valve / water level image is only
// offered to (and only sent to) farms
// that actually have that kind of unit.
//
// Two sources, either one is enough:
//   - farmers/{id}.pairedUnits (written by the Irrigo app when a unit is
//     paired or removed - see its PairedUnitsRepository). A Filter-Backwash-
//     Node pairs as a valve unit with hasPressureSensors = true.
//   - what the hub itself reports: motor_nodes in Motor 1's status (every
//     motor node paired to the hub), the valves topic's units list, and the
//     backwash block's pressure_data_online. (Not a motorN status left in
//     the record - that can outlive the node.)
// The hub's valves list doesn't say which unit is the backwash node, so a
// farm whose app never synced pairedUnits counts its backwash node as a
// valve unit there - harmless: a valve image sent to it is refused by the
// unit itself (wrong_product).

// A unit paired at or before its removal note is a removed one that a phone
// on an old app version uploaded again (Irrigo PairedUnitsRepository.removedAt()).
function livePaired(paired, kind, labelKey) {
  const removed = paired.removed?.[kind] || {};
  return Object.values(paired[kind] || {}).filter((u) => {
    const at = removed[u?.[labelKey]];
    return !(typeof at === "number" && (u?.provisionedAtMs || 0) <= at);
  });
}

// Unit kinds. The app stores each valve-family unit's kind as valveType
// (Irrigo UnitKinds.kt: "solenoid", "butterfly", "dc_latching", "level";
// none on units paired before kinds - solenoid). The hub's valves/sensors
// units say it as "k" (master 1.0.4+: "solenoid", "butterfly", "dc",
// "backwash", "level"; none on older hubs).
const PAIRED_KIND = { butterfly: "butterflyValves", dc_latching: "dcValves", level: "levels" };
const LIVE_KIND = { butterfly: "butterflyValves", dc: "dcValves", level: "levels", backwash: "backwash", solenoid: "valves" };

export function farmUnitCounts(farmer) {
  const paired = farmer?.pairedUnits || {};
  const status = farmer?.deviceStatus || {};
  const motor1 = status.motor1 || {};

  const pairedMotor = livePaired(paired, "motorNodes", "nodeLabel").length;
  const reportedMotor = motor1.motor_nodes && typeof motor1.motor_nodes === "object"
    ? Object.keys(motor1.motor_nodes).length
    : (typeof motor1.motor2_online === "boolean" ? 1 : 0);

  // Paired in the app, by kind.
  const p = { valves: 0, butterflyValves: 0, dcValves: 0, levels: 0, backwash: 0 };
  for (const u of livePaired(paired, "valves", "unitLabel")) {
    if (u && u.hasPressureSensors === true) p.backwash++;
    else p[PAIRED_KIND[u?.valveType] || "valves"]++;
  }
  // What the hub reports, by kind; units without a kind (older hub) apart.
  const l = { valves: 0, butterflyValves: 0, dcValves: 0, levels: 0, backwash: 0 };
  let liveNoKind = 0;
  const liveUnits = [
    ...(Array.isArray(status.valves?.units) ? status.valves.units : []),
    ...(Array.isArray(status.sensors?.units) ? status.sensors.units : [])
  ];
  for (const u of liveUnits) {
    const key = LIVE_KIND[u?.k];
    if (key) l[key]++;
    else liveNoKind++;
  }
  // A unit without a kind is a solenoid valve unit - unless the app paired a
  // backwash node (the hub's list doesn't tell them apart then).
  const liveValves = l.valves + Math.max(liveNoKind - p.backwash, 0);

  return {
    motorNodes: Math.max(pairedMotor, reportedMotor),
    valves: Math.max(p.valves, liveValves),
    butterflyValves: Math.max(p.butterflyValves, l.butterflyValves),
    dcValves: Math.max(p.dcValves, l.dcValves),
    levels: Math.max(p.levels, l.levels),
    backwash: Math.max(p.backwash, l.backwash, motor1.backwash?.pressure_data_online === true ? 1 : 0)
  };
}

// The motor nodes a farm is expected to have, by label ("MOTOR_2"...): the
// ones paired in the app plus every one the hub reports in motor_nodes. The
// OTA page lists any of these that never reported as "not reached" - a
// unit that is offline says nothing, so without this list it just wasn't
// shown and the release looked complete.
export function farmMotorNodeLabels(farmer, liveMotor1 = null) {
  const paired = farmer?.pairedUnits || {};
  const motor1 = liveMotor1 || farmer?.deviceStatus?.motor1 || {};
  const labels = new Set(
    livePaired(paired, "motorNodes", "nodeLabel").map((u) => u?.nodeLabel).filter((l) => typeof l === "string" && l)
  );
  if (motor1.motor_nodes && typeof motor1.motor_nodes === "object") {
    for (const k of Object.keys(motor1.motor_nodes)) if (/^\d+$/.test(k)) labels.add(`MOTOR_${k}`);
  } else if (typeof motor1.motor2_online === "boolean") {
    labels.add("MOTOR_2");
  }
  return [...labels].sort();
}

// The count that matters for an OTA product (null = the hub itself).
export function unitsForProduct(units, product) {
  const key = { "motor-node": "motorNodes", valve: "valves", "butterfly-valve": "butterflyValves",
    "filter-backwash": "backwash", "dc-valve": "dcValves", "water-level": "levels" }[product];
  return key ? units?.[key] || 0 : null;
}

// One farm as the OTA page and release check see it (ota.js listFleet),
// from a getFleetStatus() entry. motorNodeBoards: each motor unit's board
// from its own status ("v1" | "v2-s3" | "v3-s3") - otaTargets.js.
export function otaFleetEntry(f) {
  return {
    farmId: f.farmId,
    nodeId: f.nodeId || "MOTOR_1",
    farmerName: f.farmerName,
    online: f.online,
    fwVersion: f.deviceStatus?.health?.fw_version || null,
    board: f.deviceStatus?.health?.board || null,   // "v1" | "v2-s3" | "v3-s3" - see ota.js boardChip()
    units: f.units,
    motorNodeLabels: f.motorNodeLabels || [],
    motorNodeBoards: [...new Set(Object.entries(f.deviceStatus || {})
      .filter(([k, v]) => /^motor([2-9]|\d{2,})$/.test(k) && v && typeof v.board === "string")
      .map(([, v]) => v.board))]
  };
}
