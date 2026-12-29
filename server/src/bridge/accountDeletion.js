import { Router } from "express";

// Account deletion - a farmer asks in the Irrigo app (Profile > Delete
// account; the App Store requires it), the request waits in the web panel's
// Account Deletion page, and an admin approves it: then this phone's login
// and its farms are deleted for good (see accountDeletionFirebase.js for what
// that removes). The app tells the farmer it's done within WORKING_DAYS
// working days of the request.
//
// Routes (bridge server, behind verifyCaller):
//   farmer (Irrigo app, phone login):  GET / POST / DELETE  /account-deletion
//   admin (web panel, requireAdmin):   GET /account-deletions,
//                                      POST /account-deletions/:phone/approve | /reject
//
// deps:
//   store          - { get(phone), put(phone, req), remove(phone), list(), addLog(entry), listLog(limit) }
//   readPhoneFarms - async (phone10) => [{ farmId, role: "main"|"appUser", farmerDocId, farmName, enabled, otherPhones }]
//   performDeletion- async ({ phone, request, farms, admin }) => { deletedFarms, leftFarms, steps, errors }
//   now            - () => Date

export const WORKING_DAYS = 15;
const NOTE_MAX = 300;
const REASON_MAX = 500;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function normalizePhone(p) {
  const d = String(p || "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : "";
}

export const maskPhone = (p) => (p && p.length >= 4 ? `••••••${p.slice(-4)}` : "••••");

/**
 * `n` working days (Monday-Friday, India time) after `date`: the day the
 * farmer is told it will be done by. Public holidays aren't counted out -
 * the promise is "within", and an admin approves well before.
 */
export function addWorkingDays(date, n) {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  let left = n;
  while (left > 0) {
    ist.setUTCDate(ist.getUTCDate() + 1);
    const wd = ist.getUTCDay();
    if (wd !== 0 && wd !== 6) left -= 1;
  }
  return new Date(ist.getTime() - IST_OFFSET_MS);
}

/** What approving does to each farm: a main farmer's farm is deleted, an app user only leaves it. */
export function planFor(farms) {
  return farms.map((f) => ({ ...f, action: f.role === "main" ? "delete_farm" : "remove_user" }));
}

/**
 * The farms to act on when approving: the phone's farms now, plus any from
 * the request that are no longer linked - an approval that stopped part-way
 * has already unlinked them, and approving again must still finish them.
 */
export function farmsToDelete(fresh, requested = []) {
  const seen = new Set(fresh.map((f) => f.farmId));
  const rest = requested.filter((f) => f.farmId && f.farmerDocId && !seen.has(f.farmId));
  return planFor([...fresh, ...rest]);
}

const farmView = (f) => ({ farmId: f.farmId, name: f.farmName || "", role: f.role, action: f.role === "main" ? "delete_farm" : "remove_user",
  otherPhones: f.otherPhones || 0 });

/** The farmer's view of their request. */
function farmerView(r) {
  if (!r) return null;
  return {
    status: r.status, requestedAt: r.requestedAt, dueBy: r.dueBy,
    note: r.status === "rejected" ? r.note || "" : undefined,
    farms: (r.farms || []).map(farmView)
  };
}

const iso = (d) => d.toISOString();

export function createAccountDeletionModule({ store, readPhoneFarms, performDeletion, now = () => new Date() }) {
  const phoneOf = (req) => normalizePhone(req.decodedToken?.phone_number);

  const farmerRouter = Router();

  farmerRouter.use((req, res, next) => {
    if (!phoneOf(req)) return res.status(403).json({ error: "Sign in with your phone number to manage your account" });
    next();
  });

  farmerRouter.get("/", async (req, res) => {
    try {
      const r = await store.get(phoneOf(req));
      res.json({ request: farmerView(r), workingDays: WORKING_DAYS });
    } catch (err) {
      console.error("[account-deletion] read failed:", err);
      res.status(500).json({ error: "Couldn't load your request - try again" });
    }
  });

  // Asking again while a request is pending returns it unchanged (the date
  // the farmer was promised doesn't move); after a decline it starts afresh.
  farmerRouter.post("/", async (req, res) => {
    const phone = phoneOf(req);
    const body = req.body || {};
    const instanceId = typeof body.instanceId === "string" && /^[a-zA-Z0-9_-]{8,64}$/.test(body.instanceId) ? body.instanceId : null;
    const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, REASON_MAX) : "";
    try {
      const existing = await store.get(phone);
      if (existing && existing.status === "pending") return res.json({ request: farmerView(existing), workingDays: WORKING_DAYS });
      const farms = await readPhoneFarms(phone);
      const at = now();
      const request = {
        phone, status: "pending", requestedAt: iso(at), dueBy: iso(addWorkingDays(at, WORKING_DAYS)),
        farms: farms.map((f) => ({ farmId: f.farmId, farmName: f.farmName || "", role: f.role, farmerDocId: f.farmerDocId || null,
          otherPhones: f.otherPhones || 0 })),
        instanceId,
        platform: body.platform === "ios" || body.platform === "android" ? body.platform : "unknown",
        appVersion: typeof body.appVersion === "string" ? body.appVersion.slice(0, 32) : "",
        reason
      };
      await store.put(phone, request);
      console.log(`[account-deletion] requested by ${maskPhone(phone)} (${request.farms.length} farm(s))`);
      res.status(201).json({ request: farmerView(request), workingDays: WORKING_DAYS });
    } catch (err) {
      console.error("[account-deletion] request failed:", err);
      res.status(500).json({ error: "Couldn't send your request - try again" });
    }
  });

  // The farmer changed their mind - only before an admin approved it.
  farmerRouter.delete("/", async (req, res) => {
    try {
      const phone = phoneOf(req);
      const r = await store.get(phone);
      if (!r) return res.json({ ok: true, request: null });
      await store.remove(phone);
      console.log(`[account-deletion] cancelled by ${maskPhone(phone)}`);
      res.json({ ok: true, request: null });
    } catch (err) {
      console.error("[account-deletion] cancel failed:", err);
      res.status(500).json({ error: "Couldn't cancel - try again" });
    }
  });

  const adminRouter = Router();

  adminRouter.get("/", async (_req, res) => {
    try {
      const [requests, log] = await Promise.all([store.list(), store.listLog(50)]);
      // Pending first, oldest first - the one closest to its promised date on top.
      requests.sort((a, b) => (a.status === b.status ? String(a.requestedAt).localeCompare(String(b.requestedAt)) : a.status === "pending" ? -1 : 1));
      res.json({ requests, log, workingDays: WORKING_DAYS });
    } catch (err) {
      console.error("[account-deletion] admin list failed:", err);
      res.status(500).json({ error: "Couldn't load the requests" });
    }
  });

  // What approving would do right now (farms can change after the request).
  adminRouter.get("/:phone/preview", async (req, res) => {
    const phone = normalizePhone(req.params.phone);
    try {
      const r = phone && await store.get(phone);
      if (!r) return res.status(404).json({ error: "No request for this number" });
      const farms = farmsToDelete(await readPhoneFarms(phone), r.farms);
      res.json({ request: r, farms: farms.map(farmView) });
    } catch (err) {
      console.error("[account-deletion] preview failed:", err);
      res.status(500).json({ error: "Couldn't read this farmer's farms" });
    }
  });

  adminRouter.post("/:phone/approve", async (req, res) => {
    const phone = normalizePhone(req.params.phone);
    const admin = req.decodedToken?.email || "admin";
    try {
      const r = phone && await store.get(phone);
      if (!r) return res.status(404).json({ error: "No request for this number - it may have been cancelled or done already" });
      if (r.status !== "pending") return res.status(409).json({ error: "Only a pending request can be approved" });
      const farms = farmsToDelete(await readPhoneFarms(phone), r.farms);
      const result = await performDeletion({ phone, request: r, farms, admin });
      const at = iso(now());
      // Kept for the record: no phone number, only its last 4 digits.
      await store.addLog({
        phoneMasked: maskPhone(phone), requestedAt: r.requestedAt, dueBy: r.dueBy, approvedAt: at, approvedBy: admin,
        platform: r.platform || "unknown",
        deletedFarms: result.deletedFarms || [], leftFarms: result.leftFarms || [],
        errors: result.errors || []
      });
      await store.remove(phone);
      console.log(`[account-deletion] ${maskPhone(phone)} deleted by ${admin}: farms ${JSON.stringify(result.deletedFarms)}, left ${JSON.stringify(result.leftFarms)}${result.errors?.length ? `, errors ${result.errors.length}` : ""}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      console.error("[account-deletion] approve failed:", err);
      res.status(500).json({ error: `Deletion stopped part-way: ${err.message || err}. Nothing more was removed - approve again to finish.` });
    }
  });

  adminRouter.post("/:phone/reject", async (req, res) => {
    const phone = normalizePhone(req.params.phone);
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, NOTE_MAX) : "";
    if (!note) return res.status(400).json({ error: "Say why, so the farmer knows what to do" });
    try {
      const r = phone && await store.get(phone);
      if (!r) return res.status(404).json({ error: "No request for this number" });
      await store.put(phone, { ...r, status: "rejected", note, decidedAt: iso(now()), decidedBy: req.decodedToken?.email || "admin" });
      res.json({ ok: true });
    } catch (err) {
      console.error("[account-deletion] reject failed:", err);
      res.status(500).json({ error: "Couldn't save - try again" });
    }
  });

  return { farmerRouter, adminRouter };
}
