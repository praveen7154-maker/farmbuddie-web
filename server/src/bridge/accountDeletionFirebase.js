import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { db, auth } from "../firebaseAdmin.js";
import { pool } from "./postgres.js";
import { deleteCredentials, disconnectClient } from "../tbmqClient.js";
import { normalizePhone } from "./accountDeletion.js";

// The Firestore / Postgres / Firebase Auth / TBMQ side of account deletion
// (accountDeletion.js). Every step can run twice: an approval that stopped
// part-way is approved again and finishes. Links (phoneIndex) go last, so a
// second run still finds the farm.

const REQUESTS = "accountDeletionRequests";
const LOG = "accountDeletionLog";

// The farm's history on this server, by farm id.
export const FARM_TABLES = [
  "device_events", "device_failures", "cmd_replies", "farm_config_cache", "report_days",
  "ndvi_farm_scenes", "ndvi_history", "ndvi_maps", "ndvi_status", "ndvi_weather", "ndvi_zones"
];

export const firestoreDeletionStore = {
  async get(phone) {
    const s = await db.collection(REQUESTS).doc(phone).get();
    return s.exists ? s.data() : null;
  },
  async put(phone, req) { await db.collection(REQUESTS).doc(phone).set(req); },
  async remove(phone) { await db.collection(REQUESTS).doc(phone).delete(); },
  async list() {
    const s = await db.collection(REQUESTS).get();
    return s.docs.map((d) => d.data());
  },
  async addLog(entry) { await db.collection(LOG).add(entry); },
  async listLog(limit) {
    const s = await db.collection(LOG).orderBy("approvedAt", "desc").limit(limit).get();
    return s.docs.map((d) => d.data());
  }
};

/** The phones that sign in to a farm: its main farmer and its app users. */
export function phonesOfFarmer(farmer) {
  const out = new Set();
  const main = normalizePhone(farmer?.primaryMobile);
  if (main) out.add(main);
  for (const u of Array.isArray(farmer?.appUsers) ? farmer.appUsers : []) {
    const p = normalizePhone(u?.mobile);
    if (p) out.add(p);
  }
  return [...out];
}

/** phoneIndex/<phone>.farms with each farm's name and how many other phones use it. */
export async function readPhoneFarms(phone) {
  const snap = await db.collection("phoneIndex").doc(phone).get();
  const farms = snap.exists && snap.data().farms && typeof snap.data().farms === "object" ? snap.data().farms : {};
  const out = [];
  for (const [farmId, e] of Object.entries(farms)) {
    let farmName = e?.name || "";
    let otherPhones = 0;
    if (e?.farmerDocId) {
      const f = await db.collection("farmers").doc(e.farmerDocId).get();
      if (f.exists) {
        const d = f.data();
        farmName = d.farmName || d.name || farmName;
        otherPhones = phonesOfFarmer(d).filter((p) => p !== phone).length;
      }
    }
    out.push({ farmId, role: e?.role === "main" ? "main" : "appUser", farmerDocId: e?.farmerDocId || null,
      farmName, enabled: e?.enabled !== false, otherPhones });
  }
  return out.sort((a, b) => a.farmId.localeCompare(b.farmId));
}

async function removePhoneFarm(phone, farmId) {
  const ref = db.collection("phoneIndex").doc(phone);
  const s = await ref.get();
  if (!s.exists) return;
  const farms = { ...(s.data().farms || {}) };
  if (!(farmId in farms)) return;
  delete farms[farmId];
  if (Object.keys(farms).length === 0) await ref.delete();
  else await ref.update(new FieldPath("farms", farmId), FieldValue.delete());
}

async function deleteFarmRows(farmId, steps) {
  for (const t of FARM_TABLES) {
    try {
      const r = await pool.query(`DELETE FROM ${t} WHERE farm_id = $1`, [farmId]);
      if (r.rowCount) steps.push(`${t}: ${r.rowCount} row(s)`);
    } catch (err) {
      if (err.code !== "42P01") throw err;   // table not created on this server (e.g. no NDVI yet)
    }
  }
}

/** A main farmer's farm: its history, settings, push targets, devices back to stock, its record, then its links. */
async function deleteFarm(farmId, farmerDocId, steps) {
  const farmerRef = farmerDocId ? db.collection("farmers").doc(farmerDocId) : null;
  const farmerSnap = farmerRef ? await farmerRef.get() : null;
  const farmer = farmerSnap?.exists ? farmerSnap.data() : null;

  await deleteFarmRows(farmId, steps);

  await db.collection("farmMotorNames").doc(farmId).delete();
  await db.collection("farmValveSequences").doc(farmId).delete();
  const presets = await db.collection("farmCyclicPresets")
    .where(FieldPath.documentId(), ">=", `${farmId}_`).where(FieldPath.documentId(), "<", `${farmId}_\uf8ff`).get();
  for (const d of presets.docs) await d.ref.delete();

  // Nobody gets this farm's alerts any more.
  const toks = await db.collection("fcmTokens").where("farmIds", "array-contains", farmId).get();
  for (const d of toks.docs) {
    const left = (d.data().farmIds || []).filter((f) => f !== farmId);
    if (left.length) await d.ref.update({ farmIds: left });
    else await d.ref.delete();
  }

  // The controller and nodes go back to stock, as the web panel's Delete farmer does.
  const uniqueId = farmer?.controller?.uniqueId || farmId;
  const ctrls = await db.collection("controllers").where("uniqueId", "==", uniqueId).get();
  for (const d of ctrls.docs) {
    await d.ref.update({ status: "available", farmerId: null, farmerDocId: null, assignedAt: null });
    steps.push(`controller ${d.data().serialNumber || d.id} back to available`);
  }
  for (const n of Array.isArray(farmer?.nodes) ? farmer.nodes : []) {
    if (!n?.serialNumber) continue;
    const ref = db.collection("nodes").doc(n.serialNumber);
    const s = await ref.get();
    if (s.exists && s.data().farmerDocId === farmerDocId) {
      await ref.update({ status: "available", farmerDocId: null, farmerId: null, assignedAt: null, updatedAt: FieldValue.serverTimestamp() });
    }
  }

  const phones = farmer ? phonesOfFarmer(farmer) : [];
  if (farmerRef) await farmerRef.delete();
  steps.push(`farm ${farmId} deleted`);

  // Last: every phone's link to it (their app logins follow - appRulesSync.js).
  for (const p of phones) await removePhoneFarm(p, farmId);
}

/** An app user on someone else's farm: off its app-user list and its links; the farm stays. */
async function leaveFarm(phone, farmId, farmerDocId, steps) {
  if (farmerDocId) {
    const ref = db.collection("farmers").doc(farmerDocId);
    const s = await ref.get();
    if (s.exists) {
      const users = Array.isArray(s.data().appUsers) ? s.data().appUsers : [];
      const keep = users.filter((u) => normalizePhone(u?.mobile) !== phone);
      if (keep.length !== users.length) await ref.update({ appUsers: keep });
    }
  }
  steps.push(`removed from farm ${farmId}`);
}

/** The phone itself: its app logins, push tokens, read marks, links and Firebase login. */
async function deletePhone(phone, instanceId, steps) {
  const creds = await db.collection("appMqttCredentials").where("phone", "==", phone).get();
  for (const d of creds.docs) {
    const { credentialsId, username } = d.data();
    try {
      if (username) await disconnectClient(username).catch(() => {});
      if (credentialsId) await deleteCredentials(credentialsId);
    } catch (err) {
      if (!/404|not found/i.test(String(err.message))) throw err;
    }
    await d.ref.delete();
  }
  if (creds.size) steps.push(`${creds.size} app login(s) removed`);

  const toks = await db.collection("fcmTokens").where("phone", "==", phone).get();
  for (const d of toks.docs) await d.ref.delete();
  if (instanceId) await db.collection("fcmTokens").doc(instanceId).delete();

  try {
    await pool.query("DELETE FROM announcement_reads WHERE phone = $1", [phone]);
  } catch (err) {
    if (err.code !== "42P01") throw err;
  }

  await db.collection("phoneIndex").doc(phone).delete();

  try {
    const user = await auth.getUserByPhoneNumber(`+91${phone}`);
    await auth.deleteUser(user.uid);
    steps.push("phone login deleted");
  } catch (err) {
    if (err.code !== "auth/user-not-found") throw err;
  }
}

export async function performDeletion({ phone, request, farms }) {
  const steps = [];
  const deletedFarms = [];
  const leftFarms = [];
  for (const f of farms) {
    if (f.action === "delete_farm") {
      await deleteFarm(f.farmId, f.farmerDocId, steps);
      deletedFarms.push(f.farmId);
    } else {
      await leaveFarm(phone, f.farmId, f.farmerDocId, steps);
      await removePhoneFarm(phone, f.farmId);
      leftFarms.push(f.farmId);
    }
  }
  await deletePhone(phone, request?.instanceId || null, steps);
  return { deletedFarms, leftFarms, steps, errors: [] };
}
