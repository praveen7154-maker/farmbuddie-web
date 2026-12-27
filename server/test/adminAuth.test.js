import { test } from "node:test";
import assert from "node:assert/strict";

// Each test file runs in its own process, so the env set here is what
// config.js reads when adminAuth.js is first imported.
process.env.ADMIN_EMAILS = "Admin@FarmBuddie.com, ops@farmbuddie.com";
const { isAdmin, requireAdmin } = await import("../src/adminAuth.js");
const { validateSequences } = await import("../src/bridge/valveSequences.js");

test("only the listed email accounts are admins", () => {
  assert.equal(isAdmin({ email: "admin@farmbuddie.com" }), true);     // case doesn't matter
  assert.equal(isAdmin({ email: "OPS@farmbuddie.com" }), true);
  assert.equal(isAdmin({ email: "stranger@gmail.com" }), false);
  assert.equal(isAdmin({ phone_number: "+919000000001" }), false);   // a farmer's phone login
  assert.equal(isAdmin(undefined), false);
});

test("requireAdmin answers 403 for anyone else", () => {
  let status = null;
  let passed = false;
  const res = { status(s) { status = s; return { json() {} }; } };
  requireAdmin({ decodedToken: { email: "stranger@gmail.com" } }, res, () => { passed = true; });
  assert.equal(status, 403);
  assert.equal(passed, false);
  requireAdmin({ decodedToken: { email: "admin@farmbuddie.com" } }, res, () => { passed = true; });
  assert.equal(passed, true);
});

test("a valve sequence may use valves up to 64 (the hub's limit)", () => {
  const seq = (valve) => [{ name: "A", steps: [{ valve, duration_sec: 60 }] }];
  assert.equal(validateSequences(seq(64))[0].steps[0].valve, 64);
  assert.throws(() => validateSequences(seq(65)));
});

test("a 48-hour (or longer) ON time and step is kept - one of them used to get the whole list refused", async () => {
  const { validatePresets } = await import("../src/bridge/cyclicPresets.js");
  const day = 24 * 3600;
  assert.equal(validatePresets([{ name: "48 h", on_sec: 2 * day, off_sec: 600 }, { name: "Week", on_sec: 7 * day, off_sec: 0 }])[1].on_sec, 7 * day);
  assert.throws(() => validatePresets([{ name: "A", on_sec: 0, off_sec: 600 }]));
  assert.equal(validateSequences([{ name: "A", steps: [{ valve: 1, duration_sec: 2 * day }, { valve: 2, duration_sec: 10 * day }] }])[0].steps[1].duration_sec, 10 * day);
  assert.throws(() => validateSequences([{ name: "A", steps: [{ valve: 1, duration_sec: 46 * day }] }]));
});
