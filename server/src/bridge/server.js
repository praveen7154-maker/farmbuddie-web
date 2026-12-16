import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import { config } from "../config.js";
import { verifyFirebaseToken } from "../middleware/verifyFirebaseToken.js";
import { canAccessFarm } from "./ownership.js";
import { isAdmin } from "../adminAuth.js";
import { publishCommand, isBridgeConnected } from "./mqttBridge.js";
import { queryEvents, queryAlerts, checkPostgresHealth } from "./postgres.js";
import { getFleetStatus } from "./fleetStatus.js";
import { issueDeviceCredentialByFarmId } from "../deviceProvisioning.js";
import { buildDeviceQrPng } from "./qrPayload.js";
import { createOtaModule } from "./ota.js";
import { createEventLogModule } from "./eventLog.js";
import { pgOtaStore } from "./otaStore.js";
import { publishJson } from "./mqttBridge.js";
import { normalizeFarmElectrical } from "./farmElectrical.js";
import { isMainFarmer } from "./farmSms.js";
import { validateSequences, loadValveSequences, saveValveSequences } from "./valveSequences.js";
import { validateMotorNames, loadMotorNames, saveMotorNames } from "./motorNames.js";
import { validPump, validatePresets, loadCyclicPresets, saveCyclicPresets } from "./cyclicPresets.js";
import { db } from "../firebaseAdmin.js";
import { createAnnouncementsModule } from "./announcements.js";
import { pgAnnouncementStore } from "./announcementStore.js";
import { loadAudience, phoneFarmIds, sendPush, removeDevices } from "./announcementsFirebase.js";
import { createReportService } from "./reportService.js";
import { dayKey } from "./reports.js";
import { createNdviRouter } from "./ndviRoutes.js";
import { createNdviStore } from "./ndviStore.js";
import { pgReportStore } from "./reportStore.js";
import { MOTOR_NUMBERS } from "./motorNumbers.js";
import { ALERTS_PAGE, alertsSince, alertPage } from "./alertHistory.js";
import { createDistributorModule, TOKEN_PREFIX } from "./distributors.js";
import { pgDistributorStore } from "./distributorStore.js";
import { findDistributor, distributorFarms, loadReferrals, loadRedemptions } from "./distributorsFirebase.js";
import { requireAdmin } from "../adminAuth.js";
import { createProductionModule, PROD_TOKEN_PREFIX } from "./production.js";
import { pgProductionStore } from "./productionStore.js";
import { firestoreControllers, firestoreNodes, firebaseTeamAuth } from "./productionFirebase.js";
import { createPricingModule } from "./pricing.js";
import { createBackupModule } from "./backup.js";
import { pool as bridgePool } from "./postgres.js";
import { pgPricingStore } from "./pricingStore.js";
import { createAdminGateModule } from "./adminGate.js";
import { pgAdminGateStore } from "./adminGateStore.js";

export const app = express();
// nginx (on the host) is the only caller - the port is published on
// 127.0.0.1 only - and Docker's port forwarding makes nginx appear as the
// Docker network gateway (a private address), not loopback. Trust
// X-Forwarded-For from those so the rate limit below counts each real
// client on its own. Without this every admin/app request shared one
// 60/min bucket (nginx's address), and express-rate-limit logged
// ERR_ERL_UNEXPECTED_X_FORWARDED_FOR.
app.set("trust proxy", ["loopback", "uniquelocal"]);
app.use(express.json());

// Reports the bridge's OWN MQTT session + Postgres reachability, not just
// "this HTTP process is alive" - GET /provision/status (see routes/
// status.js on the provision-api side) fetches this internally over the
// docker network to build the admin panel's "VPS & TBMQ" status page.
app.get("/healthz", async (req, res) => {
  const postgres = await checkPostgresHealth();
  res.json({ ok: true, mqttConnected: isBridgeConnected(), postgres });
});

// Web-panel OTA (admin > OTA) - see ota.js. The firmware download route is
// public (hubs have no login; the signed SHA-256 is what they trust) and so
// sits before the auth middleware below; everything else is admin-only.
export const ota = createOtaModule({
  store: pgOtaStore,
  publish: publishJson,
  listFleet: async () => (await getFleetStatus())
    .filter((f) => f.farmId)
    .map((f) => ({
      farmId: f.farmId,
      nodeId: f.nodeId || "MOTOR_1",
      farmerName: f.farmerName,
      online: f.online,
      fwVersion: f.deviceStatus?.health?.fw_version || null,
      board: f.deviceStatus?.health?.board || null,   // "v1" | "v2-s3" | "v3-s3" - see ota.js boardChip()
      units: f.units,
      motorNodeLabels: f.motorNodeLabels || [],
      // Each motor unit's board, from its own status ("v1" | "v2-s3" | "v3-s3").
      motorNodeBoards: [...new Set(Object.entries(f.deviceStatus || {})
        .filter(([k, v]) => /^motor([2-9]|\d{2,})$/.test(k) && v && typeof v.board === "string")
        .map(([, v]) => v.board))]
    })),
  publicBaseUrl: config.otaPublicBaseUrl
});
app.use("/ota/firmware", ota.publicRouter);

// Distributor logins for the Irrigo Admin app - see distributors.js. Sign-in
// sits before the auth below (it's how a distributor gets a token), with its
// own tight per-address limit on top of the per-ID lockout inside.
export const distributors = createDistributorModule({
  store: pgDistributorStore, findDistributor, distributorFarms, loadReferrals, loadRedemptions
});
const distributorLoginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
app.use("/distributor/login", distributorLoginLimiter);
app.use("/distributor", cors({ origin: (origin, cb) => cb(null, true) }), distributors.publicRouter);

// Irrigo Admin's admin access code (the 6-digit step before the admin
// email/password form) - see adminGate.js. Checking it happens before any
// login, so it sits here with its own tight per-address limit.
const adminGate = createAdminGateModule({ store: pgAdminGateStore });
const adminGateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: "Too many tries - wait 15 minutes and try again" }
});
app.use("/admin-gate/check", adminGateLimiter);
app.use("/admin-gate/status", rateLimit({ windowMs: 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false }));
app.use("/admin-gate", cors({ origin: (origin, cb) => cb(null, true) }), adminGate.publicRouter);

// Production team logins (web panel > Production) - see production.js.
// Sign-in sits before the auth below, rate limited like the distributors'.
export const production = createProductionModule({ store: pgProductionStore, controllers: firestoreControllers, nodes: firestoreNodes, teamAuth: firebaseTeamAuth });
app.use("/production/login", rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false }));
app.use("/production", cors({ origin: (origin, cb) => cb(null, true) }), production.publicRouter);

// Every route below: a Firebase login (admin web panel / Irrigo Admin, or a
// farmer's Irrigo app), or a distributor's session token ("fbd_..."). A
// distributor still on their first password may only set a new one.
const MUST_CHANGE_ALLOWED = new Set(["/distributor/me", "/distributor/password", "/distributor/logout"]);
async function verifyCaller(req, res, next) {
  const m = (req.headers.authorization || "").match(/^Bearer (.+)$/);
  // A production team member's session ("fbp_...") reaches /production and
  // nothing else on this server.
  if (m && m[1].startsWith(PROD_TOKEN_PREFIX)) {
    if (req.path !== "/production" && !req.path.startsWith("/production/")) {
      return res.status(403).json({ error: "Production access only" });
    }
    const who = await production.authenticate(m[1]).catch((err) => {
      console.error("[production] session check failed:", err);
      return null;
    });
    if (!who) return res.status(401).json({ error: "Signed out - please sign in again", code: "signed_out" });
    req.decodedToken = who;
    return next();
  }
  if (m && m[1].startsWith(TOKEN_PREFIX)) {
    const who = await distributors.authenticate(m[1]).catch((err) => {
      console.error("[distributor] session check failed:", err);
      return null;
    });
    if (!who) return res.status(401).json({ error: "Signed out - please sign in again", code: "signed_out" });
    if (who.mustChange && !MUST_CHANGE_ALLOWED.has(req.path)) {
      return res.status(403).json({ error: "Set a new password first", code: "password_change_required" });
    }
    req.decodedToken = who;
    return next();
  }
  return verifyFirebaseToken(req, res, next);
}

// Both the admin panel (browser, has an origin to restrict) and the
// Irrigo app (native, no origin) call these — CORS just narrows what a
// browser will allow; canAccessFarm() is the real gate either way.
const corsOptions = { origin: (origin, cb) => cb(null, true) };
const limiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false });

app.use(cors(corsOptions), limiter, verifyCaller);

app.use("/distributor", distributors.router);
app.use("/distributors", requireAdmin, distributors.adminRouter);
app.use("/admin-gate", requireAdmin, adminGate.adminRouter);
app.use("/production", production.router);
app.use("/production-users", requireAdmin, production.adminRouter);
app.use("/team-users", requireAdmin, production.adminRouter);      // web panel > User Roles (same accounts)

// Module Pricing (web panel > Module Pricing, Irrigo Admin > Price List /
// Price Calculator) - see pricing.js. Its own role checks inside.
export const pricing = createPricingModule({ store: pgPricingStore, findDistributor });
app.use("/pricing", pricing.router);

app.use("/ota", ota.adminRouter);

// Event Log (admin panel > Event Log): a hub's EEPROM black box, read on
// request over its command topic - see eventLog.js.
export const eventLog = createEventLogModule({ publishCommand });
app.use("/event-log", requireAdmin, eventLog.adminRouter);

// Server backup from the admin panel's VPS page - see backup.js.
const backup = createBackupModule({ pgUrl: config.bridgePgConnectionString(), pool: bridgePool, firestore: db,
  adminEmailsSet: config.adminEmails.length > 0 });
app.use("/backup", requireAdmin, backup.router);

// Message Broadcast (admin panel > Message Broadcast) and each phone's
// "Farm Buddie Official" feed in the Irrigo app - see announcements.js.
export const broadcast = createAnnouncementsModule({
  store: pgAnnouncementStore, loadAudience, phoneFarmIds, sendPush, removeDevices,
  // Distributors (Irrigo Admin app) - see distributors.js.
  distributorFarms,
  distributorDevices: () => pgDistributorStore.devices(),
  removeDistributorDevices: (tokens) => pgDistributorStore.removeDevices(tokens)
});
app.use("/broadcast", broadcast.adminRouter);
app.use("/announcements", broadcast.farmerRouter);

/**
 * POST /command/device
 * body: { farmId, nodeId, motorNum: "1"|"2", cmd, ...params }
 * Relays a command to the device's cmd topic. motorNum: "1" is the hub's
 * own directly-wired motor, "2" is a linked Motor_2 over the mesh (motor
 * NUMBER, not a "pumpA/pumpB" letter — verified against the firmware's
 * real topic-building code, not its README). Fire-and-forget at the HTTP
 * layer — QoS1 covers delivery, but this doesn't wait for the device's
 * own ack/nack on its response topic (no request/response correlation in
 * this v1 — the caller watches Firestore/telemetry for the result same as
 * it already does for any other status change).
 */
app.post("/command/device", async (req, res) => {
  const { farmId, nodeId, motorNum, cmd, ...params } = req.body || {};

  if (!farmId || !nodeId || !cmd) {
    return res.status(400).json({ error: "farmId, nodeId, and cmd are required" });
  }
  // They become MQTT topic levels - no "/", "+" or "#" sneaking in.
  if (!/^\d{1,6}$/.test(String(farmId)) || !/^[A-Za-z0-9_-]{1,32}$/.test(String(nodeId))) {
    return res.status(400).json({ error: "Invalid farmId or nodeId" });
  }

  try {
    const allowed = await canAccessFarm(req.decodedToken, farmId);
    if (!allowed) {
      return res.status(403).json({ error: "Not authorized for this farm" });
    }

    await publishCommand(farmId, nodeId, motorNum, { cmd, ...params });
    return res.json({ ok: true });
  } catch (err) {
    console.error("command/device error:", err);
    return res.status(500).json({ error: "Failed to relay command" });
  }
});

/**
 * GET /fleet/status
 * Every farm with a controller assigned, plus its live deviceStatus/online
 * state - admin-only (email-authenticated), unlike the per-farm endpoints
 * above which a farmer's own phone identity can also reach. Built for the
 * Irrigo Admin app's Fleet Monitoring screen: one REST call against the
 * VPS instead of that app holding its own MQTT session or Firestore
 * listener open just to show who's online right now.
 */
app.get("/fleet/status", async (req, res) => {
  const distributorId = req.decodedToken.distributorId || null;
  if (!isAdmin(req.decodedToken) && !distributorId) {
    return res.status(403).json({ error: "Admin identity required" });
  }

  try {
    // A distributor sees only the farmers they onboarded.
    const farms = (await getFleetStatus()).filter((f) => !distributorId || f.distributorId === distributorId);
    return res.json({ farms, checkedAt: new Date().toISOString() });
  } catch (err) {
    console.error("fleet/status error:", err);
    return res.status(500).json({ error: "Failed to fetch fleet status" });
  }
});

/**
 * GET /fleet/device/:farmId/credentials
 * Admin-only. Hands back this farm's already-issued MQTT credentials
 * (broker host/port, client ID/username, plaintext password) so the
 * Irrigo Admin app can open a single, on-demand MQTT connection to the
 * one device a founder is actually viewing - reuses issueDeviceCredentialByFarmId()
 * with rotate:false, the exact same "view, don't mutate" call the web
 * panel's own credential reveal already makes (see deviceProvisioning.js).
 */
app.get("/fleet/device/:farmId/credentials", async (req, res) => {
  if (!isAdmin(req.decodedToken)) {
    return res.status(403).json({ error: "Admin identity required" });
  }

  try {
    const result = await issueDeviceCredentialByFarmId(req.params.farmId, { rotate: false });
    return res.json(result);
  } catch (err) {
    if (err && err.status) {
      const { status, message, ...rest } = err;
      return res.status(status).json({ error: message, ...rest });
    }
    console.error("fleet/device/credentials error:", err);
    return res.status(500).json({ error: "Failed to fetch device credentials" });
  }
});

/**
 * GET /fleet/device/:farmId/info
 * Who/what a farm is - farmerName, farmBuddieId, nodeId - for Irrigo
 * Admin's Device Detail header (it controls the hub through /live, so it
 * needs no MQTT credentials). Admins, or the distributor who onboarded
 * this farmer.
 */
app.get("/fleet/device/:farmId/info", async (req, res) => {
  const { farmId } = req.params;
  if (!/^\d{1,6}$/.test(farmId)) return res.status(400).json({ error: "Invalid farmId" });
  try {
    if (!(isAdmin(req.decodedToken) || (req.decodedToken.distributorId && await canAccessFarm(req.decodedToken, farmId)))) {
      return res.status(403).json({ error: "Not authorized for this farm" });
    }
    const snap = await db.collection("farmers").where("controller.uniqueId", "==", farmId).limit(1).get();
    if (snap.empty) return res.status(404).json({ error: "No farm record for this farmId" });
    const f = snap.docs[0].data();
    return res.json({
      farmId,
      nodeId: f.deviceStatus?.nodeId || "MOTOR_1",
      farmerName: f.name || null,
      farmBuddieId: f.farmBuddieId || null
    });
  } catch (err) {
    console.error("fleet/device/info error:", err);
    return res.status(500).json({ error: "Failed to load the farm" });
  }
});

/**
 * GET /fleet/device/:farmId/qr
 * Admin-only. Re-renders this farm's already-issued MQTT setup QR as a
 * PNG - the same encrypted payload the web admin panel shows at
 * credential-issue time (see provisioning.js), regenerated on demand so
 * the Irrigo Admin app's Farmer QR screen can pull up and share any
 * already-onboarded farmer's QR without needing the web panel open.
 * rotate:false - viewing/sharing, never mutates the credential.
 */
app.get("/fleet/device/:farmId/qr", async (req, res) => {
  // Admins, or the distributor who onboarded this farmer.
  const allowed = isAdmin(req.decodedToken) ||
    (req.decodedToken.distributorId && /^\d{1,6}$/.test(req.params.farmId) && await canAccessFarm(req.decodedToken, req.params.farmId).catch(() => false));
  if (!allowed) {
    return res.status(403).json({ error: "Admin identity required" });
  }

  try {
    const creds = await issueDeviceCredentialByFarmId(req.params.farmId, { rotate: false });
    const png = await buildDeviceQrPng({
      farmerName: creds.farmerName,
      brokerUrl: creds.brokerUrl,
      port: creds.port,
      username: creds.username,
      password: creds.password,
      farmId: creds.farmId,
      nodeId: creds.nodeId
    });
    res.set("Content-Type", "image/png");
    return res.send(png);
  } catch (err) {
    if (err && err.status) {
      const { status, message } = err;
      return res.status(status).json({ error: message });
    }
    console.error("fleet/device/qr error:", err);
    return res.status(500).json({ error: "Failed to generate QR" });
  }
});

/**
 * GET /farm/:farmId/electrical
 * The farm's Motor / TNEB configuration (pumps with HP and service, services
 * with sanctioned HP) for the Irrigo app's TNEB load limit - see
 * farmElectrical.js. Same access rule as telemetry: admins, or a phone with
 * an enabled phoneIndex entry for this farm.
 */
app.get("/farm/:farmId/electrical", async (req, res) => {
  const { farmId } = req.params;
  if (!/^\d{1,6}$/.test(farmId)) return res.status(400).json({ error: "Invalid farmId" });
  try {
    if (!(await canAccessFarm(req.decodedToken, farmId))) {
      return res.status(403).json({ error: "Not authorized for this farm" });
    }
    const snap = await db.collection("farmers").where("controller.uniqueId", "==", farmId).limit(1).get();
    if (snap.empty) return res.status(404).json({ error: "No farm record for this farmId" });
    return res.json(normalizeFarmElectrical(farmId, snap.docs[0].data()));
  } catch (err) {
    console.error("farm electrical error:", err);
    return res.status(500).json({ error: "Failed to load the farm's electrical setup" });
  }
});

/**
 * GET /firmware/latest
 * The newest firmware released from the web OTA page for each product
 * ({ hub, "motor-node", valve, "filter-backwash", "butterfly-valve" }) - the Irrigo app's node
 * cards show "Update available" when a node reports an older version. Any
 * signed-in user; versions only, nothing farm-specific.
 */
app.get("/firmware/latest", async (req, res) => {
  try {
    return res.json(await pgOtaStore.latestReleaseVersions());
  } catch (err) {
    console.error("latest firmware error:", err);
    return res.status(500).json({ error: "Failed to load firmware versions" });
  }
});

/**
 * PUT /farm/:farmId/sms-alerts   body: { enabled: true|false }
 * The main farmer's SMS alert switch (Irrigo Profile screen). Saved on the
 * farm record; the hub's SMS number follows it (empty = no SMS) - see
 * farmSms.js. Only the main farmer's own login may change it.
 */
app.put("/farm/:farmId/sms-alerts", async (req, res) => {
  const { farmId } = req.params;
  if (!/^\d{1,6}$/.test(farmId)) return res.status(400).json({ error: "Invalid farmId" });
  if (typeof req.body?.enabled !== "boolean") return res.status(400).json({ error: "enabled must be true or false" });
  try {
    if (!(await canAccessFarm(req.decodedToken, farmId))) {
      return res.status(403).json({ error: "Not authorized for this farm" });
    }
    const snap = await db.collection("farmers").where("controller.uniqueId", "==", farmId).limit(1).get();
    if (snap.empty) return res.status(404).json({ error: "No farm record for this farmId" });
    const doc = snap.docs[0];
    if (!isMainFarmer(req.decodedToken, doc.data())) {
      return res.status(403).json({ error: "Only the main farmer can change SMS alerts" });
    }
    await doc.ref.update({ smsAlertsEnabled: req.body.enabled });
    return res.json(normalizeFarmElectrical(farmId, { ...doc.data(), smsAlertsEnabled: req.body.enabled }));
  } catch (err) {
    console.error("sms alerts save error:", err);
    return res.status(500).json({ error: "Failed to save the SMS setting" });
  }
});

/**
 * GET /farm/:farmId/valve-sequences
 * PUT /farm/:farmId/valve-sequences   body: { sequences: [{ name, steps: [{ valve, duration_sec }], stop_mode, stop_value }] }
 * The farm's saved Motor + Valve Mode sequences, shared by every phone on
 * the farm - see valveSequences.js. PUT replaces the whole list (the app
 * always sends all of them). Same access rule as /electrical.
 */
app.get("/farm/:farmId/valve-sequences", async (req, res) => {
  const { farmId } = req.params;
  if (!/^\d{1,6}$/.test(farmId)) return res.status(400).json({ error: "Invalid farmId" });
  try {
    if (!(await canAccessFarm(req.decodedToken, farmId))) {
      return res.status(403).json({ error: "Not authorized for this farm" });
    }
    return res.json(await loadValveSequences(db, farmId));
  } catch (err) {
    console.error("valve sequences load error:", err);
    return res.status(500).json({ error: "Failed to load valve sequences" });
  }
});

app.put("/farm/:farmId/valve-sequences", async (req, res) => {
  const { farmId } = req.params;
  if (!/^\d{1,6}$/.test(farmId)) return res.status(400).json({ error: "Invalid farmId" });
  try {
    if (!(await canAccessFarm(req.decodedToken, farmId))) {
      return res.status(403).json({ error: "Not authorized for this farm" });
    }
    const sequences = validateSequences(req.body?.sequences);
    const who = req.decodedToken?.phone_number || req.decodedToken?.uid || null;
    return res.json(await saveValveSequences(db, farmId, sequences, who));
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error("valve sequences save error:", err);
    return res.status(500).json({ error: "Failed to save valve sequences" });
  }
});

/**
 * GET /farm/:farmId/motor-names
 * PUT /farm/:farmId/motor-names   body: { names: { "1": "Well", "2": "Pond" } }
 * The farm's short motor names, shown by every phone on the farm instead of
 * "Motor 1".."Motor 4" - see motorNames.js. PUT replaces them all (a motor
 * left out, or blank, shows "Motor N" again). Same access rule as
 * /valve-sequences.
 */
app.get("/farm/:farmId/motor-names", async (req, res) => {
  const { farmId } = req.params;
  if (!/^\d{1,6}$/.test(farmId)) return res.status(400).json({ error: "Invalid farmId" });
  try {
    if (!(await canAccessFarm(req.decodedToken, farmId))) {
      return res.status(403).json({ error: "Not authorized for this farm" });
    }
    return res.json(await loadMotorNames(db, farmId));
  } catch (err) {
    console.error("motor names load error:", err);
    return res.status(500).json({ error: "Failed to load motor names" });
  }
});

app.put("/farm/:farmId/motor-names", async (req, res) => {
  const { farmId } = req.params;
  if (!/^\d{1,6}$/.test(farmId)) return res.status(400).json({ error: "Invalid farmId" });
  try {
    if (!(await canAccessFarm(req.decodedToken, farmId))) {
      return res.status(403).json({ error: "Not authorized for this farm" });
    }
    const names = validateMotorNames(req.body?.names);
    const who = req.decodedToken?.phone_number || req.decodedToken?.uid || null;
    return res.json(await saveMotorNames(db, farmId, names, who));
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error("motor names save error:", err);
    return res.status(500).json({ error: "Failed to save motor names" });
  }
});

/**
 * GET /farm/:farmId/cyclic-presets/:pump
 * PUT /farm/:farmId/cyclic-presets/:pump   body: { presets: [{ name, on_sec, off_sec, stop_mode, stop_value, use_valve }] }
 * The farm's saved Motor Only cyclic programs for one motor (pump "A" or
 * "B"), shared by every phone on the farm - see cyclicPresets.js. PUT
 * replaces the whole list. Same access rule as /valve-sequences.
 */
app.get("/farm/:farmId/cyclic-presets/:pump", async (req, res) => {
  const { farmId, pump } = req.params;
  if (!/^\d{1,6}$/.test(farmId) || !validPump(pump)) return res.status(400).json({ error: "Invalid farmId or pump" });
  try {
    if (!(await canAccessFarm(req.decodedToken, farmId))) {
      return res.status(403).json({ error: "Not authorized for this farm" });
    }
    return res.json(await loadCyclicPresets(db, farmId, pump));
  } catch (err) {
    console.error("cyclic presets load error:", err);
    return res.status(500).json({ error: "Failed to load cyclic presets" });
  }
});

app.put("/farm/:farmId/cyclic-presets/:pump", async (req, res) => {
  const { farmId, pump } = req.params;
  if (!/^\d{1,6}$/.test(farmId) || !validPump(pump)) return res.status(400).json({ error: "Invalid farmId or pump" });
  try {
    if (!(await canAccessFarm(req.decodedToken, farmId))) {
      return res.status(403).json({ error: "Not authorized for this farm" });
    }
    const presets = validatePresets(req.body?.presets);
    const who = req.decodedToken?.phone_number || req.decodedToken?.uid || null;
    return res.json(await saveCyclicPresets(db, farmId, pump, presets, who));
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error("cyclic presets save error:", err);
    return res.status(500).json({ error: "Failed to save cyclic presets" });
  }
});

/**
 * GET /reports/:farmId?motor=1&from=YYYY-MM-DD&to=YYYY-MM-DD
 * The Irrigo app's Reports screen: day-by-day motor runs (start / end /
 * mode / why it stopped), run time, starts, estimated energy, 3-phase power
 * hours, valve watering, faults and supply voltage - see reports.js. Days
 * are India local days; `to` defaults to today, `from` to 6 days before.
 * Same access rule as /telemetry.
 */
export const reports = createReportService({ store: pgReportStore });
app.get("/reports/:farmId", async (req, res) => {
  const { farmId } = req.params;
  const motor = String(req.query.motor || "1");
  if (!/^\d{1,6}$/.test(farmId) || !MOTOR_NUMBERS.includes(motor)) {
    return res.status(400).json({ error: "Invalid farmId or motor" });
  }
  try {
    if (!(await canAccessFarm(req.decodedToken, farmId))) {
      return res.status(403).json({ error: "Not authorized for this farm" });
    }
    const { from, to } = reports.parseRange(req.query);
    return res.json(await reports.getReport(farmId, motor, from, to));
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error("reports error:", err);
    return res.status(500).json({ error: "Failed to build the report" });
  }
});

/**
 * Crop health (NDVI) - /api/farms/:farmId/ndvi, /api/fields/:fieldId/ndvi-map,
 * /api/zones/:zoneId/ndvi(-history), /api/farms/:farmId/satellite-status and
 * the zone / crop saves; see ndviRoutes.js. The water each valve got (for the
 * advice) comes from Reports, summed over the farm's motors.
 */
async function waterByValve(farmId, days, endMs = Date.now()) {
  const to = dayKey(endMs);
  const from = dayKey(endMs - (days - 1) * 86400000);
  const total = new Map();
  let seen = false;
  for (const motor of MOTOR_NUMBERS) {
    const rep = await reports.getReport(farmId, motor, from, to);
    if (rep.totals?.daysWithData) seen = true;
    for (const v of rep.totals?.valves || []) total.set(v.valve, (total.get(v.valve) || 0) + (v.waterSec || 0));
  }
  return seen ? total : null;
}
app.use("/api", createNdviRouter({ store: createNdviStore(), canAccessFarm, water: waterByValve }));

/**
 * GET /alerts/:farmId?since=<epoch ms>
 * The controller's alerts (faults, power cuts and restores, starts and
 * stops, cyclic and valve events - every motor) recorded after `since`,
 * oldest first, up to 500 a call - so the Irrigo app's Notifications list
 * catches up on what happened while the app was closed. Continue from
 * `until` while `more` is true; see alertHistory.js. Same access rule as
 * /telemetry.
 */
app.get("/alerts/:farmId", async (req, res) => {
  const { farmId } = req.params;
  if (!/^\d{1,6}$/.test(farmId)) {
    return res.status(400).json({ error: "Invalid farmId" });
  }
  try {
    if (!(await canAccessFarm(req.decodedToken, farmId))) {
      return res.status(403).json({ error: "Not authorized for this farm" });
    }
    const nowMs = Date.now();
    const sinceMs = alertsSince(req.query.since, nowMs);
    const rows = await queryAlerts(farmId, new Date(sinceMs), ALERTS_PAGE);
    return res.json(alertPage(rows, sinceMs, nowMs));
  } catch (err) {
    console.error("alerts error:", err);
    return res.status(500).json({ error: "Failed to load alerts" });
  }
});

/**
 * GET /telemetry/:farmId?since=<ISO timestamp>
 * Returns the newest 5000 (at most) device_events rows since `since`, oldest
 * first (status/response/ota), for
 * charts/reports. `since` defaults to 24h ago; the 15-day retention job
 * is what actually bounds how far back this can ever reach.
 */
app.get("/telemetry/:farmId", async (req, res) => {
  const { farmId } = req.params;
  const since = req.query.since ? new Date(req.query.since) : new Date(Date.now() - 24 * 60 * 60 * 1000);

  if (Number.isNaN(since.getTime())) {
    return res.status(400).json({ error: "Invalid since timestamp" });
  }

  try {
    const allowed = await canAccessFarm(req.decodedToken, farmId);
    if (!allowed) {
      return res.status(403).json({ error: "Not authorized for this farm" });
    }

    const rows = await queryEvents(farmId, since);
    return res.json({ farmId, since: since.toISOString(), events: rows });
  } catch (err) {
    console.error("telemetry error:", err);
    return res.status(500).json({ error: "Failed to fetch telemetry" });
  }
});
