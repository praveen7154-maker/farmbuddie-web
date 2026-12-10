// Replace master unit from the VPS - the same as the web admin's "Replace
// Master Unit" button (both go through src/replaceMasterUnit.js): clears the
// farm's device-key binding (controllers/{id}.deviceKeyHash - see
// src/deviceBinding.js) so the NEXT board to bootstrap for that farm binds
// itself, and, when the old board left a settings copy (src/settingsBackup.js),
// queues it for that new board - its settings and farm radio key come back.
//
// Needed when a farm's master unit is replaced, or its flash/NVS was wiped:
// the board then has a new key, and bootstrap refuses it with 403
// device_mismatch until the old binding is cleared.
//
// Only run it when you know the farm's genuine hardware changed - until the
// new board bootstraps, that farm is claimable by anyone holding the fleet
// provisioning secret, same as before binding existed.
//
// Usage on the VPS (the web admin shows both lines with the farm ID filled in):
//   docker exec provision-api node scripts/resetDeviceBinding.js 0005            # check - changes nothing
//   docker exec provision-api node scripts/resetDeviceBinding.js 0005 --apply    # replace
import { findControllerByFarmId } from "../src/deviceBinding.js";
import { replaceMasterUnit } from "../src/replaceMasterUnit.js";

const farmId = process.argv[2];
const apply = process.argv.includes("--apply");

if (!farmId || !/^\d{4}$/.test(farmId)) {
  console.error("Usage: node scripts/resetDeviceBinding.js <farmId - 4 digits, e.g. 0005> [--apply]");
  process.exit(1);
}

const { ref, data } = await findControllerByFarmId(farmId).catch((err) => {
  console.error(`farmId ${farmId}: ${err.message || err}`);
  process.exit(1);
});

const b = data.settingsBackup;
console.log(`farmId ${farmId}: ${data.deviceKeyHash
  ? `bound ${data.deviceBoundAt || "?"} via ${data.deviceBoundVia || "?"} (key hash ${data.deviceKeyHash.slice(0, 12)}...)`
  : "not bound to a board - the next board to connect takes this farm"}`);
console.log(`farmId ${farmId}: settings backup ${b ? `kept ${b.at} - ${b.n} settings (firmware ${b.fw || "?"})` : "none (its board never ran firmware 1.0.4) - the new board starts blank"}`);
if (data.restorePending) console.log(`farmId ${farmId}: a Replace is already waiting for the new board (since ${data.replacedAt || "?"})`);
if (!apply) {
  console.log("Check only - nothing changed. Re-run with --apply to replace the master unit.");
  process.exit(0);
}

const r = await replaceMasterUnit(ref, data, "vps-script");
console.log(`farmId ${farmId}: replaced - the old board is cut off; the next board to connect with farm ID ${farmId} takes the farm` +
  (r.hasBackup ? ` and gets its ${r.settings} settings.` : " (no settings copy - set the farm up again after the swap)."));
process.exit(0);
