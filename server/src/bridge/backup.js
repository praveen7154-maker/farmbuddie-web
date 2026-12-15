// Server backup from the admin panel (VPS & TBMQ page > "Back up server data").
//
// One file of today's data, farmbuddie-data-YYYY-MM-DD-HHMM.tar.gz, holding:
//   manifest.json          when, who, what's inside, row/document counts, SHA-256 of each part
//   postgres.dump          the bridge's whole Postgres database (pg_dump custom format -
//                          restore with pg_restore, see scripts/restoreBackup.js)
//   firestore.ndjson.gz    every Firestore document, one JSON line each ({ path, data }),
//                          sub-collections included, Timestamps / GeoPoints / references kept
//
// The page asks for a backup (POST /backup), watches it (GET /backup/:id) and
// then downloads the finished file (GET /backup/:id/file) straight into a
// folder on the admin's computer. Built in the background into a temp folder
// so no proxy times out while the database is dumped; one at a time; the file
// is deleted 15 minutes after it's ready.
//
// The same click also saves the newest weekly full-server backup
// (farmbuddie-backup-YYYY-MM-DD.tar.gz, made by scripts/fb-backup.sh every
// Saturday: both databases, Firestore, .env, keys, certificates, nginx). The
// script leaves a copy of it, and status.txt, in /root/backups/panel, mounted
// read-only into the bridge at /backups (GET /backup/weekly, /weekly/file).
//
// Only a Firebase email login on ADMIN_EMAILS may run it (a distributor's or
// production session never), and only while ADMIN_EMAILS is set at all.
import express from "express";
import rateLimit from "express-rate-limit";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Timestamp, GeoPoint, DocumentReference, FieldPath } from "firebase-admin/firestore";

const KEEP_MS = 15 * 60 * 1000;
const WEEKLY_RE = /^farmbuddie-backup-\d{4}-\d{2}-\d{2}\.tar\.gz$/;
const PAGE = 400;

// ---------------- Firestore values <-> JSON ----------------
// Plain JSON can't hold a Timestamp, GeoPoint, reference or bytes - each is
// written as a small tagged object and read back by restoreBackup.js.
export function toJson(v) {
  if (v === null || v === undefined) return v ?? null;
  if (v instanceof Timestamp) return { __fb: "ts", s: v.seconds, n: v.nanoseconds };
  if (v instanceof GeoPoint) return { __fb: "geo", lat: v.latitude, lng: v.longitude };
  if (v instanceof DocumentReference) return { __fb: "ref", path: v.path };
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { __fb: "bytes", b64: Buffer.from(v).toString("base64") };
  if (v instanceof Date) return { __fb: "ts", s: Math.floor(v.getTime() / 1000), n: (v.getTime() % 1000) * 1e6 };
  if (Array.isArray(v)) return v.map(toJson);
  if (typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = toJson(x);
    return o;
  }
  return v;
}

export function fromJson(v, db) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => fromJson(x, db));
  switch (v.__fb) {
    case "ts": return new Timestamp(v.s, v.n);
    case "geo": return new GeoPoint(v.lat, v.lng);
    case "ref": return db.doc(v.path);
    case "bytes": return Buffer.from(v.b64, "base64");
    default: {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = fromJson(x, db);
      return o;
    }
  }
}

// Every document of every collection, depth first, a page at a time.
// onDoc(path, data) per document; returns { topCollection: count }.
export async function exportFirestore(db, onDoc) {
  const counts = {};
  async function walk(col, top) {
    let last = null;
    for (;;) {
      let q = col.orderBy(FieldPath.documentId()).limit(PAGE);
      if (last) q = q.startAfter(last);
      const snap = await q.get();
      for (const d of snap.docs) {
        await onDoc(d.ref.path, toJson(d.data()));
        counts[top] = (counts[top] || 0) + 1;
        for (const sub of await d.ref.listCollections()) await walk(sub, top);
      }
      if (snap.docs.length < PAGE) break;
      last = snap.docs[snap.docs.length - 1];
    }
  }
  for (const col of await db.listCollections()) {
    counts[col.id] = counts[col.id] || 0;
    await walk(col, col.id);
  }
  return counts;
}

// ---------------- tar (ustar), enough for a few regular files ----------------
export function tarHeader(name, size, mtimeMs) {
  const b = Buffer.alloc(512, 0);
  b.write(name.slice(0, 99), 0, "utf8");
  b.write("0000644\0", 100);
  b.write("0000000\0", 108);
  b.write("0000000\0", 116);
  b.write(size.toString(8).padStart(11, "0") + "\0", 124);
  b.write(Math.floor(mtimeMs / 1000).toString(8).padStart(11, "0") + "\0", 136);
  b.fill(" ", 148, 156);
  b.write("0", 156);
  b.write("ustar\0", 257);
  b.write("00", 263);
  let sum = 0;
  for (const x of b) sum += x;
  b.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return b;
}

// files: [{ name, path }] -> outPath (gzip of a tar of them).
export async function writeTarGz(files, outPath, mtimeMs = Date.now()) {
  const gz = zlib.createGzip({ level: 1 });   // the dump is already compressed - be quick
  const out = fs.createWriteStream(outPath);
  const done = pipeline(gz, out);
  const write = (buf) => new Promise((res, rej) => gz.write(buf, (err) => (err ? rej(err) : res())));
  for (const f of files) {
    const { size } = await fsp.stat(f.path);
    await write(tarHeader(f.name, size, mtimeMs));
    for await (const chunk of fs.createReadStream(f.path)) await write(chunk);
    const pad = (512 - (size % 512)) % 512;
    if (pad) await write(Buffer.alloc(pad, 0));
  }
  await write(Buffer.alloc(1024, 0));
  gz.end();
  await done;
}

async function sha256Of(file) {
  const h = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest("hex");
}

// ---------------- Postgres ----------------
// The connection string becomes libpq's PG* variables - never on the
// command line, where any process in the container could read it.
export function pgEnv(url) {
  const u = new URL(url);
  const env = { ...process.env, PGHOST: u.hostname, PGPORT: u.port || "5432", PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "")) };
  const sslmode = u.searchParams.get("sslmode");
  if (sslmode) env.PGSSLMODE = sslmode;
  const host = u.searchParams.get("host");   // a unix socket directory
  if (host) env.PGHOST = host;
  return env;
}

function run(cmd, args, env) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error((err || out || `${cmd} exited ${code}`).trim().slice(0, 300)))));
  });
}

// ---------------- the module ----------------
export function createBackupModule({ pgUrl, pool, firestore, pgDump = "pg_dump", tmpDir = os.tmpdir(), now = () => Date.now(),
  adminEmailsSet = true, weeklyDir = process.env.BACKUP_WEEKLY_DIR || "/backups", log = console } = {}) {
  const jobs = new Map();
  let running = null;

  function stamp(ms) {
    // IST, like every other time the admin sees.
    const d = new Date(ms + 330 * 60000);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
  }

  async function build(job) {
    const dir = await fsp.mkdtemp(path.join(tmpDir, "fbbk-"));
    job.dir = dir;
    try {
      // 1. Postgres
      job.step = "Database";
      const [{ server_version_num: sv }] = (await pool.query("SELECT current_setting('server_version_num') AS server_version_num")).rows;
      const serverMajor = Math.floor(Number(sv) / 10000);
      const ver = await run(pgDump, ["--version"], process.env).catch(() => "");
      const dumpMajor = Number((ver.match(/(\d+)(?:\.\d+)?/) || [])[1] || 0);
      if (!dumpMajor) throw new Error("pg_dump isn't installed in the bridge image - rebuild it (docker compose up -d --build bridge)");
      if (dumpMajor < serverMajor) throw new Error(`pg_dump ${dumpMajor} is older than the database (${serverMajor}) - rebuild the bridge image`);
      const dumpFile = path.join(dir, "postgres.dump");
      await run(pgDump, ["--format=custom", "--no-owner", "--no-privileges", "--file", dumpFile], pgEnv(pgUrl));
      const tables = (await pool.query(
        "SELECT relname AS t, n_live_tup::bigint AS n FROM pg_stat_user_tables ORDER BY relname")).rows
        .reduce((o, r) => ({ ...o, [r.t]: Number(r.n) }), {});

      // 2. Firestore
      job.step = "Firestore";
      const fsFile = path.join(dir, "firestore.ndjson.gz");
      const gz = zlib.createGzip();
      const fsDone = pipeline(gz, fs.createWriteStream(fsFile));
      let docs = 0;
      const collections = await exportFirestore(firestore, (p, data) => new Promise((res, rej) => {
        docs++;
        if (docs % 200 === 0) job.detail = `${docs} documents`;
        gz.write(JSON.stringify({ path: p, data }) + "\n", (err) => (err ? rej(err) : res()));
      }));
      gz.end();
      await fsDone;

      // 3. Manifest + one file
      job.step = "Packing";
      const manifest = {
        kind: "farmbuddie-server-backup", version: 1, createdAt: new Date(job.startedAt).toISOString(), createdBy: job.by,
        postgres: { file: "postgres.dump", format: "pg_dump custom", serverVersion: sv, pgDumpVersion: ver.trim(),
          bytes: (await fsp.stat(dumpFile)).size, sha256: await sha256Of(dumpFile), tables },
        firestore: { file: "firestore.ndjson.gz", documents: docs, collections,
          bytes: (await fsp.stat(fsFile)).size, sha256: await sha256Of(fsFile) },
        notSaved: "TBMQ's database and the VPS settings (.env, keys, certificates, nginx) - those are in the weekly farmbuddie-backup-YYYY-MM-DD.tar.gz"
      };
      const manFile = path.join(dir, "manifest.json");
      await fsp.writeFile(manFile, JSON.stringify(manifest, null, 2));
      const name = `farmbuddie-data-${stamp(job.startedAt)}.tar.gz`;
      const out = path.join(dir, name);
      await writeTarGz([{ name: "manifest.json", path: manFile }, { name: "postgres.dump", path: dumpFile },
        { name: "firestore.ndjson.gz", path: fsFile }], out, job.startedAt);
      await Promise.all([fsp.rm(dumpFile), fsp.rm(fsFile), fsp.rm(manFile)]);
      job.file = out;
      job.name = name;
      job.size = (await fsp.stat(out)).size;
      job.summary = { postgresBytes: manifest.postgres.bytes, tables: Object.keys(tables).length,
        rows: Object.values(tables).reduce((a, b) => a + b, 0), firestoreDocs: docs, collections };
      job.state = "ready";
      job.step = "Ready";
      job.readyAt = now();
      log.log(`[backup] ${name} ready for ${job.by}: ${job.size} bytes, ${docs} Firestore documents, ${job.summary.rows} rows`);
    } catch (err) {
      job.state = "failed";
      job.error = err.message;
      log.error(`[backup] failed for ${job.by}:`, err.message);
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    } finally {
      running = null;
      setTimeout(() => forget(job.id), KEEP_MS).unref?.();
    }
  }

  async function forget(id) {
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    if (job.dir) await fsp.rm(job.dir, { recursive: true, force: true }).catch(() => {});
  }

  const view = (j) => ({ id: j.id, state: j.state, step: j.step, detail: j.detail || null, error: j.error || null,
    name: j.name || null, size: j.size || null, summary: j.summary || null, startedAt: j.startedAt });

  // A Firebase email login on ADMIN_EMAILS - not a distributor / production
  // session (those carry no "firebase" claim), and not while ADMIN_EMAILS is
  // unset (any email login would then count as an admin).
  function gate(req, res, next) {
    if (!adminEmailsSet) return res.status(403).json({ error: "Set ADMIN_EMAILS on the server before using backups" });
    if (!req.decodedToken?.firebase || !req.decodedToken?.email) return res.status(403).json({ error: "Admin login required" });
    next();
  }

  // The newest weekly full-server backup the script left for the panel.
  async function weekly() {
    let names;
    try { names = await fsp.readdir(weeklyDir); }
    catch { return { available: false, reason: "The weekly backup folder isn't connected to the bridge yet (see scripts/fb-backup.sh)" }; }
    const name = names.filter((n) => WEEKLY_RE.test(n)).sort().pop();
    if (!name) return { available: false, reason: "No weekly backup yet - it appears after the next Saturday 21:30 run" };
    try {
      const st = await fsp.stat(path.join(weeklyDir, name));
      fs.accessSync(path.join(weeklyDir, name), fs.constants.R_OK);
      const status = await fsp.readFile(path.join(weeklyDir, "status.txt"), "utf8").then((t) => t.trim().split("\n").pop().slice(0, 300)).catch(() => "");
      return { available: true, name, size: st.size, modifiedAt: st.mtimeMs, status, checked: /backup ok \+ checked/.test(status) };
    } catch {
      return { available: false, reason: `The bridge can't read ${name} - run fb-backup.sh again (it sets the owner)` };
    }
  }

  const router = express.Router();
  router.use(gate);
  router.get("/weekly", async (req, res) => res.json({ weekly: await weekly() }));
  router.get("/weekly/file", async (req, res) => {
    const w = await weekly();
    if (!w.available) return res.status(404).json({ error: w.reason });
    res.set({ "Content-Type": "application/gzip", "Content-Length": String(w.size),
      "Content-Disposition": `attachment; filename="${w.name}"`, "Cache-Control": "no-store" });
    log.log(`[backup] weekly ${w.name} downloaded by ${req.decodedToken.email}`);
    fs.createReadStream(path.join(weeklyDir, w.name)).pipe(res);
  });
  router.post("/", rateLimit({ windowMs: 60 * 60 * 1000, limit: 6, standardHeaders: true, legacyHeaders: false,
    message: { error: "Too many backups this hour - try again later" } }), (req, res) => {
    if (running) return res.status(409).json({ error: "A backup is already being made", job: view(running) });
    const job = { id: randomBytes(12).toString("hex"), state: "working", step: "Starting", startedAt: now(), by: req.decodedToken.email };
    jobs.set(job.id, job);
    running = job;
    log.log(`[backup] started by ${job.by}`);
    build(job);
    res.status(202).json({ job: view(job) });
  });
  router.get("/:id", (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: "No such backup (they're kept 15 minutes)" });
    res.json({ job: view(job) });
  });
  router.get("/:id/file", (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job || job.state !== "ready") return res.status(404).json({ error: "The backup isn't ready" });
    res.set({ "Content-Type": "application/gzip", "Content-Length": String(job.size),
      "Content-Disposition": `attachment; filename="${job.name}"`, "Cache-Control": "no-store" });
    log.log(`[backup] ${job.name} downloaded by ${req.decodedToken.email}`);
    fs.createReadStream(job.file).pipe(res);
  });

  return { router, _jobs: jobs };
}
