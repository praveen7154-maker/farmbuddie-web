// A farm's short names for its motors ("Well", "Pond" instead of "Motor 1",
// "Motor 2"), set in the Irrigo app (Nodes > Motor Node) and shown by every
// phone on the farm. Display only - commands, topics and the hub still use
// the motor numbers. One Firestore doc per farm: farmMotorNames/<farmId>,
// like farmValveSequences.

export const MAX_NAME_LEN = 7;   // as long as "Motor 1" - fits wherever that label sits
const MOTORS = ["1", "2", "3", "4"];

// Returns { "1": "Well", ... } with only the motors given a name, or throws
// { status: 400, message } on bad input. An empty / blank name clears it
// (the app shows "Motor N" again).
export function validateMotorNames(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw { status: 400, message: "names must be an object" };
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (!MOTORS.includes(k)) throw { status: 400, message: `Unknown motor "${k}" - 1 to 4` };
    if (v === null || v === undefined) continue;
    if (typeof v !== "string") throw { status: 400, message: `Motor ${k}: name must be text` };
    // Letters, digits and spaces as typed; no control characters; runs of
    // spaces folded.
    const name = v.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
    if (!name) continue;
    if ([...name].length > MAX_NAME_LEN) throw { status: 400, message: `Motor ${k}: at most ${MAX_NAME_LEN} characters` };
    out[k] = name;
  }
  return out;
}

export async function loadMotorNames(db, farmId) {
  const snap = await db.collection("farmMotorNames").doc(farmId).get();
  if (!snap.exists) return { farmId, names: {}, updatedAt: null };
  const d = snap.data();
  return { farmId, names: d.names && typeof d.names === "object" ? d.names : {}, updatedAt: d.updatedAt || null };
}

export async function saveMotorNames(db, farmId, names, updatedBy) {
  const updatedAt = new Date().toISOString();
  await db.collection("farmMotorNames").doc(farmId).set({ names, updatedAt, updatedBy: updatedBy || null });
  return { farmId, names, updatedAt };
}
