import { test } from "node:test";
import assert from "node:assert/strict";
import { validateMotorNames, loadMotorNames, saveMotorNames, MAX_NAME_LEN } from "../src/bridge/motorNames.js";

test("motor names: short names kept, blanks cleared, tidy spacing", () => {
  assert.deepEqual(validateMotorNames({ 1: "Well", 2: "  Pond  ", 3: "", 4: null }), { 1: "Well", 2: "Pond" });
  assert.deepEqual(validateMotorNames({ 2: "Big  pit" }), { 2: "Big pit" });
  assert.deepEqual(validateMotorNames({ 1: "Ka\u0007ru" }), { 1: "Karu" });   // control characters dropped
  assert.deepEqual(validateMotorNames({}), {});
  // As long as "Motor 1" - counted in characters, so Tamil/Hindi names fit the same way.
  assert.equal(MAX_NAME_LEN, 7);
  assert.deepEqual(validateMotorNames({ 1: "Motor 1", 2: "கிணறு" }), { 1: "Motor 1", 2: "கிணறு" });
});

test("motor names: rejected input", () => {
  // The store throws { status: 400, message } (the route answers with it).
  const rejects = (input, re) => assert.throws(() => validateMotorNames(input), (e) => e.status === 400 && re.test(e.message));
  rejects({ 1: "Eightchr" }, /at most 7/);
  rejects({ 2: "Big well" }, /at most 7/);
  rejects({ 5: "Well" }, /Unknown motor/);
  rejects({ 1: 42 }, /must be text/);
  rejects(["Well"], /must be an object/);
  rejects(null, /must be an object/);
});

test("motor names: saved per farm and read back; a farm with none reads empty", async () => {
  const docs = new Map();
  const db = { collection: (c) => ({ doc: (id) => ({
    get: async () => ({ exists: docs.has(`${c}/${id}`), data: () => docs.get(`${c}/${id}`) }),
    set: async (v) => { docs.set(`${c}/${id}`, v); },
  }) }) };
  assert.deepEqual(await loadMotorNames(db, "0002"), { farmId: "0002", names: {}, updatedAt: null });
  const saved = await saveMotorNames(db, "0002", { 1: "Well", 2: "Pond" }, "+910000000000");
  assert.deepEqual(saved.names, { 1: "Well", 2: "Pond" });
  const back = await loadMotorNames(db, "0002");
  assert.deepEqual(back.names, { 1: "Well", 2: "Pond" });
  assert.equal(back.updatedAt, saved.updatedAt);
  assert.deepEqual((await loadMotorNames(db, "0003")).names, {});
});
