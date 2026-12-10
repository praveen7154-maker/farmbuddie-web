import { FieldValue } from "firebase-admin/firestore";
import { replaceUpdate } from "./settingsBackup.js";

/**
 * "Replace master unit" - one place for the web admin's button
 * (routes/provisionReplace.js) and the VPS command
 * (scripts/resetDeviceBinding.js --apply), so both do exactly the same:
 * clears the farm's device-key binding (the dead board is cut off, the next
 * board to bootstrap binds the farm) and, when the old board left a settings
 * copy, queues it for that new board (settingsBackup.js). Logged on the
 * controller doc (replacements).
 *
 * Returns { hasBackup, backupAt, settings }.
 */
export async function replaceMasterUnit(ref, data, by) {
  const r = replaceUpdate(data, by);
  await ref.update({
    ...r.update,
    deviceKeyHash: FieldValue.delete(),
    deviceBoundAt: FieldValue.delete(),
    deviceBoundVia: FieldValue.delete(),
    replacements: FieldValue.arrayUnion({ at: r.update.replacedAt, by, hadBackup: r.hasBackup, backupAt: r.backupAt })
  });
  return { hasBackup: r.hasBackup, backupAt: r.backupAt, settings: r.settings };
}
