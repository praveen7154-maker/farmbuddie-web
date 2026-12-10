import { test } from "node:test";
import assert from "node:assert/strict";
import { FieldValue } from "firebase-admin/firestore";
import { replaceMasterUnit } from "../src/replaceMasterUnit.js";

// The web admin's button (routes/provisionReplace.js) and the VPS command
// (scripts/resetDeviceBinding.js --apply) both call this - one update.
function fakeRef() {
  const ref = { updates: [], async update(u) { ref.updates.push(u); } };
  return ref;
}

test("with a settings copy: unbinds, queues the copy, logs the replacement", async () => {
  const ref = fakeRef();
  const data = {
    uniqueId: "0001", deviceKeyHash: "abc", deviceBoundAt: "2026-11-13T19:05:00Z", deviceBoundVia: "bootstrap",
    settingsBackup: { sha: "1111111111111111", n: 54, fw: "1.0.4", at: "2026-12-10T10:00:00.000Z" }
  };
  const r = await replaceMasterUnit(ref, data, "vps-script");
  assert.deepEqual(r, { hasBackup: true, backupAt: "2026-12-10T10:00:00.000Z", settings: 54 });
  assert.equal(ref.updates.length, 1);
  const u = ref.updates[0];
  for (const k of ["deviceKeyHash", "deviceBoundAt", "deviceBoundVia"]) assert.ok(u[k].isEqual(FieldValue.delete()), `${k} deleted`);
  assert.equal(u.restorePending, true);
  assert.equal(u.restoreSends, 0);
  assert.equal(u.restoreSentAt, null);
  assert.equal(u.replacedBy, "vps-script");
  assert.equal(u.previousDeviceBoundAt, "2026-11-13T19:05:00Z");
  assert.ok(u.replacements instanceof FieldValue, "replacement logged (arrayUnion)");
});

test("without a copy: unbinds only, nothing queued", async () => {
  const ref = fakeRef();
  const r = await replaceMasterUnit(ref, { uniqueId: "0002", deviceKeyHash: "abc" }, "admin@example.com");
  assert.equal(r.hasBackup, false);
  assert.equal(ref.updates[0].restorePending, false);
  assert.ok(ref.updates[0].deviceKeyHash.isEqual(FieldValue.delete()));
});
