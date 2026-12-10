import { Router } from "express";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../firebaseAdmin.js";
import { replaceUpdate } from "../settingsBackup.js";

export const provisionReplaceRouter = Router();

/**
 * POST /provision/replace   body: { controllerDocId }
 *
 * "Replace master unit" (admin panel, Controller Database): a farm's board
 * died and a new one, flashed with the same farm ID, goes in. Clears the
 * farm's device-key binding (deviceBinding.js) so the new board's first
 * bootstrap binds it - the same as scripts/resetDeviceBinding.js - and, when
 * the old board left a settings copy (settingsBackup.js), marks it to be sent
 * to that new board: its safety limits, schedules, changeover, valve mapping
 * and the farm radio key come back, so the valves and motor units talk to it
 * at once. Logged on the controller doc (replacements).
 *
 * Until the new board bootstraps, the farm can be claimed by any board
 * holding the fleet provisioning secret - press it when the new board is
 * ready to go in.
 *
 * 200 { ok, farmId, hasBackup, backupAt, settings }
 */
provisionReplaceRouter.post("/", async (req, res) => {
  const { controllerDocId } = req.body || {};
  if (!controllerDocId || typeof controllerDocId !== "string") {
    return res.status(400).json({ error: "controllerDocId is required" });
  }
  try {
    const ref = db.collection("controllers").doc(controllerDocId);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: "Controller not found" });
    const data = snap.data() || {};
    const by = req.decodedToken?.email || req.decodedToken?.uid || "admin";
    const r = replaceUpdate(data, by);
    await ref.update({
      ...r.update,
      deviceKeyHash: FieldValue.delete(),
      deviceBoundAt: FieldValue.delete(),
      deviceBoundVia: FieldValue.delete(),
      replacements: FieldValue.arrayUnion({ at: r.update.replacedAt, by, hadBackup: r.hasBackup, backupAt: r.backupAt })
    });
    console.log(`provision/replace: farmId ${data.uniqueId} - unbound by ${by}${r.hasBackup ? `, settings backup of ${r.backupAt} waiting for the new board` : ", no settings backup"}`);
    return res.json({ ok: true, farmId: data.uniqueId || null, hasBackup: r.hasBackup, backupAt: r.backupAt, settings: r.settings });
  } catch (err) {
    console.error("provision/replace error:", err);
    return res.status(500).json({ error: "Failed to replace the master unit" });
  }
});
