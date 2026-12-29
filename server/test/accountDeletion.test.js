// node --test server/test  (from the repo root) - Account deletion.
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {
  createAccountDeletionModule, addWorkingDays, farmsToDelete, maskPhone, normalizePhone, WORKING_DAYS
} from "../src/bridge/accountDeletion.js";

const NOW = new Date("2026-12-29T05:30:00Z");   // Tuesday 11:00 India time

test("working days skip weekends (India time)", () => {
  assert.equal(WORKING_DAYS, 15);
  // Tue 29 Dec + 15 working days = Tue 19 Jan.
  assert.equal(addWorkingDays(NOW, 15).toISOString(), "2027-01-19T05:30:00.000Z");
  // Friday evening + 1 = Monday.
  assert.equal(addWorkingDays(new Date("2027-01-01T13:00:00Z"), 1).toISOString(), "2027-01-04T13:00:00.000Z");
  // 20:00 UTC Saturday is 01:30 Sunday in India: + 1 = 01:30 Monday India time (still Sunday in UTC).
  assert.equal(addWorkingDays(new Date("2027-01-02T20:00:00Z"), 1).toISOString(), "2027-01-03T20:00:00.000Z");
  assert.equal(maskPhone("9876543210"), "••••••3210");
  assert.equal(normalizePhone("+91 98765 43210"), "9876543210");
  assert.equal(normalizePhone("123"), "");
});

test("approval acts on today's farms plus any the request had that are already unlinked", () => {
  const fresh = [{ farmId: "farm0002", role: "appUser", farmerDocId: "B" }];
  const requested = [{ farmId: "farm0001", role: "main", farmerDocId: "A" }, { farmId: "farm0002", role: "appUser", farmerDocId: "B" }];
  const plan = farmsToDelete(fresh, requested);
  assert.deepEqual(plan.map((f) => [f.farmId, f.action]), [["farm0002", "remove_user"], ["farm0001", "delete_farm"]]);
});

function fakeStore() {
  const reqs = new Map();
  const log = [];
  return {
    reqs, log,
    async get(p) { return reqs.has(p) ? structuredClone(reqs.get(p)) : null; },
    async put(p, r) { reqs.set(p, structuredClone(r)); },
    async remove(p) { reqs.delete(p); },
    async list() { return [...reqs.values()].map((r) => structuredClone(r)); },
    async addLog(e) { log.unshift(e); },
    async listLog(n) { return log.slice(0, n); }
  };
}

async function serve(mod, who) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.decodedToken = who.current; next(); });
  app.use("/account-deletion", mod.farmerRouter);
  app.use("/account-deletions", mod.adminRouter);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, body: await res.json() };
  };
  return { call, close: () => server.close() };
}

test("a farmer asks, sees the date, cancels; an admin declines; then approves", async () => {
  const store = fakeStore();
  let farms = [
    { farmId: "farm0001", role: "main", farmerDocId: "docA", farmName: "Murugan's farm", enabled: true, otherPhones: 2 },
    { farmId: "farm0009", role: "appUser", farmerDocId: "docB", farmName: "Selvi's farm", enabled: true, otherPhones: 1 }
  ];
  const deletions = [];
  let failOnce = false;
  const mod = createAccountDeletionModule({
    store,
    readPhoneFarms: async () => farms,
    performDeletion: async (args) => {
      deletions.push(args);
      if (failOnce) { failOnce = false; farms = farms.filter((f) => f.farmId !== "farm0001"); throw new Error("Firestore unavailable"); }
      return { deletedFarms: args.farms.filter((f) => f.action === "delete_farm").map((f) => f.farmId),
        leftFarms: args.farms.filter((f) => f.action === "remove_user").map((f) => f.farmId), steps: [], errors: [] };
    },
    now: () => NOW
  });
  const farmer = { phone_number: "+919876543210", uid: "u1" };
  const admin = { email: "admin@farmbuddie.com", uid: "a1" };
  const who = { current: farmer };
  const s = await serve(mod, who);
  try {
    // An email (admin) login has no phone: the farmer routes refuse it.
    who.current = admin;
    assert.equal((await s.call("GET", "/account-deletion")).status, 403);
    who.current = farmer;

    assert.deepEqual((await s.call("GET", "/account-deletion")).body, { request: null, workingDays: 15 });

    let r = await s.call("POST", "/account-deletion", { instanceId: "inst-ios-12345", platform: "ios", appVersion: "1.0 (1)", reason: "Sold the farm" });
    assert.equal(r.status, 201);
    assert.equal(r.body.request.status, "pending");
    assert.equal(r.body.request.dueBy, "2027-01-19T05:30:00.000Z");
    assert.deepEqual(r.body.request.farms.map((f) => [f.farmId, f.action, f.otherPhones]),
      [["farm0001", "delete_farm", 2], ["farm0009", "remove_user", 1]]);
    assert.equal(r.body.request.farms[0].farmerDocId, undefined, "internal ids stay on the server");
    assert.equal(store.reqs.get("9876543210").instanceId, "inst-ios-12345");

    // Asking again keeps the first date.
    r = await s.call("POST", "/account-deletion", {});
    assert.equal(r.status, 200);
    assert.equal(r.body.request.requestedAt, NOW.toISOString());

    // Cancel, then ask again.
    assert.equal((await s.call("DELETE", "/account-deletion")).body.request, null);
    assert.equal(store.reqs.size, 0);
    await s.call("POST", "/account-deletion", { instanceId: "inst-ios-12345", platform: "ios" });

    // Admin: list, preview, decline (needs a reason).
    who.current = admin;
    let list = await s.call("GET", "/account-deletions");
    assert.equal(list.body.requests.length, 1);
    assert.equal(list.body.requests[0].phone, "9876543210");
    assert.equal((await s.call("GET", "/account-deletions/9876543210/preview")).body.farms.length, 2);
    assert.equal((await s.call("POST", "/account-deletions/9876543210/reject", {})).status, 400);
    assert.equal((await s.call("POST", "/account-deletions/9876543210/reject", { note: "Please call us about the controller first" })).status, 200);
    assert.equal((await s.call("POST", "/account-deletions/9876543210/approve")).status, 409);

    // The farmer sees why, and can ask again.
    who.current = farmer;
    r = await s.call("GET", "/account-deletion");
    assert.equal(r.body.request.status, "rejected");
    assert.equal(r.body.request.note, "Please call us about the controller first");
    r = await s.call("POST", "/account-deletion", { instanceId: "inst-ios-12345" });
    assert.equal(r.body.request.status, "pending");

    // Approve: the first try stops part-way after unlinking farm0001; approving again still deletes it.
    who.current = admin;
    failOnce = true;
    r = await s.call("POST", "/account-deletions/9876543210/approve");
    assert.equal(r.status, 500);
    assert.match(r.body.error, /approve again/);
    assert.equal(store.reqs.get("9876543210").status, "pending");
    r = await s.call("POST", "/account-deletions/9876543210/approve");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.deletedFarms, ["farm0001"]);
    assert.deepEqual(r.body.leftFarms, ["farm0009"]);
    assert.equal(deletions[1].phone, "9876543210");
    assert.equal(deletions[1].request.instanceId, "inst-ios-12345");
    assert.equal(deletions[1].admin, "admin@farmbuddie.com");

    // Done: no request left, and the record keeps only the last 4 digits.
    assert.equal(store.reqs.size, 0);
    list = await s.call("GET", "/account-deletions");
    assert.equal(list.body.requests.length, 0);
    assert.equal(list.body.log[0].phoneMasked, "••••••3210");
    assert.equal(JSON.stringify(list.body.log).includes("9876543210"), false);
    assert.equal((await s.call("POST", "/account-deletions/9876543210/approve")).status, 404);
  } finally {
    s.close();
  }
});
