import { test } from "node:test";
import assert from "node:assert/strict";
import { syncAppRules, rulesForPhoneFarms, phoneOfAppCredential } from "../src/appRulesSync.js";
import { appAuthRules, lockedAuthRules } from "../src/mqttAuthRules.js";

function fakeTbmq(creds) {
  const updates = [], kicked = [];
  return {
    updates, kicked,
    deps: (phones, failPhone) => ({
      listPage: async (p) => ({ data: p === 0 ? creds.map((c) => ({ id: c.id, name: c.name, credentialsType: "MQTT_BASIC" })) : [], hasNext: false }),
      getFull: async (id) => {
        const c = creds.find((x) => x.id === id);
        return { id, name: c.name, credentialsValue: JSON.stringify({ clientId: c.name, authRules: c.rules }) };
      },
      phoneFarms: async (phone) => { if (phone === failPhone) throw new Error("firestore down"); return phone in phones ? phones[phone] : null; },
      update: async (cred, rules) => { updates.push([cred.name, rules]); },
      disconnect: async (id) => { kicked.push(id); return true; }
    })
  };
}

test("app login names and rules from a phone's farm list", () => {
  assert.equal(phoneOfAppCredential("app-9000000099-4c87-f0001"), "9000000099");
  assert.equal(phoneOfAppCredential("FBIRG0001"), null);
  assert.equal(phoneOfAppCredential("monitor-x"), null);
  assert.deepEqual(rulesForPhoneFarms({ "0002": { enabled: true }, "0001": { enabled: true } }), appAuthRules(["0001", "0002"]));
  assert.deepEqual(rulesForPhoneFarms({ "0002": { enabled: false } }), lockedAuthRules());
  assert.deepEqual(rulesForPhoneFarms(null), lockedAuthRules());
});

test("farm 0001 enabled later reaches the login; a removed user is locked out; others untouched", async () => {
  const t = fakeTbmq([
    { id: "a", name: "app-9000000099-inst-f0001", rules: appAuthRules(["0002"]) },          // farm 0001 enabled later
    { id: "b", name: "app-9000000001-inst-f0003", rules: appAuthRules(["0003"]) },          // correct already
    { id: "c", name: "app-9000000002-inst-f0003", rules: appAuthRules(["0003"]) },          // disabled on 0003
    { id: "d", name: "FBIRG0001", rules: { pubAuthRulePatterns: ["x"], subAuthRulePatterns: ["y"] } }   // a hub - never touched
  ]);
  const phones = {
    "9000000099": { "0001": { enabled: true }, "0002": { enabled: true } },
    "9000000001": { "0003": { enabled: true } },
    "9000000002": { "0003": { enabled: false } }
  };
  const dry = await syncAppRules(t.deps(phones), { apply: false });
  assert.equal(dry.changed.length, 2);
  assert.equal(t.updates.length, 0, "dry run changes nothing");
  const r = await syncAppRules(t.deps(phones), { apply: true });
  assert.deepEqual(t.updates.map((u) => u[0]), ["app-9000000099-inst-f0001", "app-9000000002-inst-f0003"]);
  assert.deepEqual(t.updates[0][1], appAuthRules(["0001", "0002"]));
  assert.deepEqual(t.updates[1][1], lockedAuthRules());
  assert.deepEqual(t.kicked, ["app-9000000099-inst-f0001", "app-9000000002-inst-f0003"]);
  assert.equal(r.unchanged, 1);
});

test("a farm list that can't be read leaves the login as it is", async () => {
  const t = fakeTbmq([{ id: "a", name: "app-9000000099-inst-f0001", rules: appAuthRules(["0002"]) }]);
  const r = await syncAppRules(t.deps({}, "9000000099"), { apply: true });
  assert.equal(r.errors, 1);
  assert.equal(t.updates.length, 0);
});
