import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createPartCollector, backupUpdate, restoreForBootstrap, replaceUpdate, seal, unseal, parsePlain, decryptPart,
  MAX_RESTORE_SENDS
} from "../src/settingsBackup.js";

// Real master unit payloads (Motor tools/farm_sim BK1 / BK2 with BK_DUMP),
// made with the firmware's example provisioning secret.
const SECRET = "CHANGE_ME";
const lines = (f) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const ONE = lines("hub-backup-0001.jsonl");
const TWO = lines("hub-backup-0001-2parts.jsonl");

test("the bridge reads exactly what the master unit sends - one part", () => {
  const c = createPartCollector({ secret: () => SECRET });
  const copy = c.add("0001", ONE[0]);
  assert.ok(copy);
  assert.equal(copy.n, 54);
  assert.equal(copy.plain.length, ONE[0].len);
  const keys = parsePlain(copy.plain).map((e) => `${e.ns}/${e.key}`);
  assert.ok(keys.includes("valve_mesh/mk"), "the farm radio key is in it");
  assert.ok(keys.includes("protA/auto_rs") && keys.includes("chgover/b") && keys.includes("smsctl/on"));
  assert.ok(!keys.some((k) => k.startsWith("motor/") || k === "net/mqtt_pass" || k === "net/dev_key" || k.startsWith("vi_cal/")),
    "no farm ID, login, device key or calibration");
});

test("two parts in any order make the copy; one missing makes nothing", () => {
  const c = createPartCollector({ secret: () => SECRET });
  assert.equal(c.add("0001", TWO[0]), null);
  const copy = c.add("0001", TWO[1]);
  assert.ok(copy && copy.parts === 2 && copy.plain.length === TWO[0].len);
  const c2 = createPartCollector({ secret: () => SECRET });
  assert.equal(c2.add("0001", TWO[1]), null);
});

test("refused: another farm's key, a changed byte, a wrong secret", () => {
  assert.throws(() => createPartCollector({ secret: () => SECRET }).add("0002", ONE[0]));
  const bad = { ...ONE[0], ct: "A" + ONE[0].ct.slice(1) };
  assert.throws(() => createPartCollector({ secret: () => SECRET }).add("0001", bad));
  assert.throws(() => createPartCollector({ secret: () => "other" }).add("0001", ONE[0]));
  assert.throws(() => decryptPart({ ...ONE[0], iv: "00" }, "0001", SECRET));
});

test("kept sealed with the server's own key; the same copy again changes nothing", () => {
  const copy = createPartCollector({ secret: () => SECRET }).add("0001", ONE[0]);
  const u = backupUpdate({}, copy, SECRET, new Date("2026-12-10T10:00:00Z"));
  assert.equal(u.settingsBackup.sha, copy.sha);
  assert.equal(u.settingsBackup.n, 54);
  assert.ok(!JSON.stringify(u).includes(ONE[0].ct), "not the hub's ciphertext - sealed again");
  assert.deepEqual(unseal(u.settingsBackup, SECRET), copy.plain);
  assert.equal(backupUpdate({ settingsBackup: u.settingsBackup }, copy, SECRET), null);
  // A newer copy keeps the previous one too.
  const other = { ...copy, sha: "0000000000000000" };
  const u2 = backupUpdate({ settingsBackup: u.settingsBackup }, other, SECRET);
  assert.equal(u2.settingsBackupPrev.sha, copy.sha);
  // While a Replace waits, a copy from before the restore was sent (the old
  // board still on line, or the new one before its bootstrap) is not kept.
  assert.equal(backupUpdate({ settingsBackup: u.settingsBackup, restorePending: true }, other, SECRET), null);
});

test("Replace, then the new board's bootstrap gets the old copy - only that board, until it confirms", () => {
  const copy = createPartCollector({ secret: () => SECRET }).add("0001", ONE[0]);
  const kept = backupUpdate({}, copy, SECRET).settingsBackup;
  const r = replaceUpdate({ settingsBackup: kept, deviceBoundAt: "2026-01-02T00:00:00Z" }, "admin@example.com");
  assert.equal(r.hasBackup, true);
  assert.equal(r.settings, 54);
  assert.equal(r.update.restorePending, true);
  assert.equal(r.update.previousDeviceBoundAt, "2026-01-02T00:00:00Z");
  let ctl = { settingsBackup: kept, ...r.update };
  const b = restoreForBootstrap(ctl, "bound", SECRET, new Date("2026-12-10T10:00:00Z"));
  assert.ok(b);
  assert.deepEqual(Buffer.from(b.restore, "base64"), copy.plain);
  assert.equal(b.update.restoreSends, 1);
  assert.equal(b.update.restorePending, undefined, "still waiting for the board to confirm");
  ctl = { ...ctl, ...b.update };
  assert.equal(restoreForBootstrap(ctl, null, SECRET), null, "keyless (old firmware): nothing");
  assert.equal(restoreForBootstrap({ ...ctl, restorePending: false }, "bound", SECRET), null, "no Replace pressed: nothing");
  // The board lost the reply and tries again (same key now - "verified"): sent again.
  const again = restoreForBootstrap(ctl, "verified", SECRET);
  assert.ok(again && again.update.restoreSends === 2);
  // ... but not for ever: after MAX_RESTORE_SENDS it gets credentials only.
  assert.equal(restoreForBootstrap({ ...ctl, restoreSends: MAX_RESTORE_SENDS }, "verified", SECRET), null);
  // The restored board's first copy (the same settings) ends the wait, the kept copy unchanged.
  const done = backupUpdate(ctl, copy, SECRET, new Date("2026-12-10T10:05:00Z"));
  assert.equal(done.restorePending, false);
  assert.equal(done.restoredSha, kept.sha);
  assert.equal(done.restoredAt, "2026-12-10T10:05:00.000Z");
  assert.equal(done.settingsBackup, undefined);
  ctl = { ...ctl, ...done };
  assert.equal(restoreForBootstrap(ctl, "verified", SECRET), null, "the farm's own board re-bootstrapping later: nothing");
  // A copy that differs (the board added its own defaults) is kept, the old one as the previous.
  const diff = backupUpdate({ ...ctl, restorePending: true }, { ...copy, sha: "1111111111111111" }, SECRET);
  assert.equal(diff.restorePending, false);
  assert.equal(diff.settingsBackupPrev.sha, kept.sha);
  // Replace again starts the count over.
  const r2 = replaceUpdate(ctl, "a");
  assert.equal(r2.update.restoreSends, 0);
  assert.equal(r2.update.restoreSentAt, null);
  assert.equal(replaceUpdate({}, "a").hasBackup, false);
  assert.equal(replaceUpdate({}, "a").update.restorePending, false);
});

test("seal / unseal round trip and tamper check", () => {
  const plain = Buffer.from("IRB1hello");
  const s = seal(plain, SECRET);
  assert.deepEqual(unseal(s, SECRET), plain);
  assert.throws(() => unseal({ ...s, tag: "00".repeat(16) }, SECRET));
});
