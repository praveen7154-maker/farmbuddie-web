import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Timestamp, GeoPoint } from "firebase-admin/firestore";
import { createBackupModule, toJson, fromJson, pgEnv } from "../src/bridge/backup.js";

// A small in-memory Firestore: what exportFirestore() uses.
function fakeFirestore(tree) {
  const mkCol = (id, docs, prefix) => ({
    id,
    orderBy() { return this._q(0); },
    _q(start, limit = 1e9) {
      const ids = Object.keys(docs).sort();
      return {
        limit: (n) => ({ ...this._q(start, n), startAfter: (d) => this._q(ids.indexOf(d.id) + 1, n) }),
        startAfter: (d) => this._q(ids.indexOf(d.id) + 1, limit),
        get: async () => ({ docs: ids.slice(start, start + limit).map((d) => ({
          id: d, data: () => docs[d].data,
          ref: { path: `${prefix}${id}/${d}`, listCollections: async () => Object.entries(docs[d].sub || {}).map(([cid, cd]) => mkCol(cid, cd, `${prefix}${id}/${d}/`)) }
        })) })
      };
    }
  });
  return {
    listCollections: async () => Object.entries(tree).map(([id, docs]) => mkCol(id, docs, "")),
    doc: (p) => ({ path: p })
  };
}

test("Firestore values survive the JSON round trip", () => {
  const v = { at: new Timestamp(1700000000, 5), where: new GeoPoint(11.1, 77.2), raw: Buffer.from([1, 2, 3]), list: [1, "x", null], n: { deep: true } };
  const back = fromJson(JSON.parse(JSON.stringify(toJson(v))), { doc: (p) => ({ path: p }) });
  assert.equal(back.at.seconds, 1700000000);
  assert.equal(back.at.nanoseconds, 5);
  assert.equal(back.where.latitude, 11.1);
  assert.deepEqual([...back.raw], [1, 2, 3]);
  assert.deepEqual(back.list, [1, "x", null]);
  assert.deepEqual(back.n, { deep: true });
});

test("the connection string goes to libpq's variables, not the command line", () => {
  const e = pgEnv("postgres://bridge:p%40ss@postgres:5432/bridgedb?sslmode=disable");
  assert.equal(e.PGHOST, "postgres");
  assert.equal(e.PGUSER, "bridge");
  assert.equal(e.PGPASSWORD, "p@ss");
  assert.equal(e.PGDATABASE, "bridgedb");
  assert.equal(e.PGSSLMODE, "disable");
});

test("a backup is built, downloadable, and checks out with restoreBackup.js", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "bktest-"));
  // A stand-in pg_dump: answers --version, writes a fake dump to --file.
  const fakeDump = path.join(tmp, "pg_dump");
  await fsp.writeFile(fakeDump, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 17.2"; exit 0; fi
while [ $# -gt 0 ]; do if [ "$1" = "--file" ]; then shift; head -c 300000 /dev/urandom > "$1"; fi; shift; done`);
  await fsp.chmod(fakeDump, 0o755);
  const pool = { query: async (sql) => sql.includes("server_version_num")
    ? { rows: [{ server_version_num: "170002" }] }
    : { rows: [{ t: "device_events", n: 120 }, { t: "device_failures", n: 7 }] } };
  const docs = {};
  for (let i = 0; i < 950; i++) docs[`f${String(i).padStart(4, "0")}`] = { data: { name: `Farmer ${i}`, at: new Timestamp(1700000000 + i, 0) } };
  docs.f0001.sub = { nodes: { n1: { data: { serial: 10001 } }, n2: { data: { serial: 10002 } } } };
  const firestore = fakeFirestore({ farmers: docs, controllers: { c1: { data: { uniqueId: "FBIRG1" } } } });
  const logs = [];
  const mod = createBackupModule({ pgUrl: "postgres://u:p@h:5432/d", pool, firestore, pgDump: fakeDump, tmpDir: tmp,
    log: { log: (m) => logs.push(m), error: (m) => logs.push(m) } });

  // Drive the router like express would.
  const call = (method, url, body) => new Promise((resolve) => {
    const req = { method, url, path: url, headers: {}, body, ip: "1.2.3.4", app: { get: () => false },
      decodedToken: { email: "admin@example.com", firebase: { sign_in_provider: "password" } } };
    const res = { statusCode: 200, headers: {}, chunks: [],
      status(c) { this.statusCode = c; return this; }, set(h) { Object.assign(this.headers, h); return this; },
      setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; },
      json(o) { resolve({ status: this.statusCode, body: o }); },
      write(c) { this.chunks.push(c); return true; }, end(c) { if (c) this.chunks.push(c); resolve({ status: this.statusCode, buf: Buffer.concat(this.chunks) }); },
      on() { return this; }, once() { return this; }, emit() { return true; }, removeListener() { return this; } };
    mod.router.handle(req, res, () => resolve({ status: 404 }));
  });

  const start = await call("POST", "/");
  assert.equal(start.status, 202);
  const id = start.body.job.id;
  assert.equal((await call("POST", "/")).status, 409, "one at a time");
  let job;
  for (let i = 0; i < 200; i++) {
    job = (await call("GET", `/${id}`)).body.job;
    if (job.state !== "working") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(job.state, "ready", job.error || "");
  assert.match(job.name, /^farmbuddie-data-\d{4}-\d{2}-\d{2}-\d{4}\.tar\.gz$/);
  assert.equal(job.summary.firestoreDocs, 953);
  assert.deepEqual(job.summary.collections, { farmers: 952, controllers: 1 });

  const out = path.join(tmp, "dl.tar.gz");
  await fsp.copyFile(mod._jobs.get(id).file, out);
  const r = spawnSync(process.execPath, [new URL("../scripts/restoreBackup.js", import.meta.url).pathname, out], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /The backup is complete and readable/);
  assert.match(r.stdout, /Firestore 953 documents: farmers 952, controllers 1/);

  // A damaged file is caught.
  const bad = path.join(tmp, "bad.tar.gz");
  const buf = await fsp.readFile(out);
  await fsp.writeFile(bad, buf.subarray(0, Math.floor(buf.length * 0.6)));
  const r2 = spawnSync(process.execPath, [new URL("../scripts/restoreBackup.js", import.meta.url).pathname, bad], { encoding: "utf8" });
  assert.notEqual(r2.status, 0);

  await fsp.rm(tmp, { recursive: true, force: true });
});

test("only an ADMIN_EMAILS email login, and only while ADMIN_EMAILS is set", async () => {
  const run = (mod, token) => new Promise((resolve) => {
    const req = { method: "POST", url: "/", path: "/", headers: {}, decodedToken: token, ip: "1.1.1.1", app: { get: () => false } };
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(o) { resolve(this.statusCode); }, setHeader() {}, set() { return this; }, getHeader() {} };
    mod.router.handle(req, res, () => resolve(404));
  });
  const quiet = { log() {}, error() {} };
  const off = createBackupModule({ pgUrl: "postgres://u:p@h/d", pool: {}, firestore: {}, adminEmailsSet: false, log: quiet });
  assert.equal(await run(off, { email: "a@b.c", firebase: {} }), 403);
  const on = createBackupModule({ pgUrl: "postgres://u:p@h/d", pool: {}, firestore: {}, adminEmailsSet: true, log: quiet });
  assert.equal(await run(on, { email: "dist@x.y", kind: "distributor" }), 403, "a distributor session has no firebase claim");
});

test("the weekly full backup: newest one only, a plain name only, a clear reason when missing", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "bkweekly-"));
  const quiet = { log() {}, error() {} };
  const get = (mod, url) => new Promise((resolve) => {
    const req = { method: "GET", url, path: url, headers: {}, ip: "1", app: { get: () => false },
      decodedToken: { email: "admin@example.com", firebase: {} } };
    const chunks = [];
    const res = { statusCode: 200, headers: {}, status(c) { this.statusCode = c; return this; }, set(h) { Object.assign(this.headers, h); return this; },
      setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; },
      json(o) { resolve({ status: this.statusCode, body: o }); },
      write(c) { chunks.push(Buffer.from(c)); return true; }, end(c) { if (c) chunks.push(Buffer.from(c)); resolve({ status: this.statusCode, headers: this.headers, buf: Buffer.concat(chunks) }); },
      on() { return this; }, once() { return this; }, emit() { return true; }, removeListener() { return this; } };
    mod.router.handle(req, res, () => resolve({ status: 404 }));
  });

  const none = createBackupModule({ pgUrl: "postgres://u:p@h/d", pool: {}, firestore: {}, weeklyDir: path.join(tmp, "missing"), log: quiet });
  let r = await get(none, "/weekly");
  assert.equal(r.body.weekly.available, false);
  assert.match(r.body.weekly.reason, /isn't connected/);
  assert.equal((await get(none, "/weekly/file")).status, 404);

  const dir = path.join(tmp, "panel");
  await fsp.mkdir(dir);
  const mod = createBackupModule({ pgUrl: "postgres://u:p@h/d", pool: {}, firestore: {}, weeklyDir: dir, log: quiet });
  assert.match((await get(mod, "/weekly")).body.weekly.reason, /next Saturday/);
  await fsp.writeFile(path.join(dir, "farmbuddie-backup-2026-12-05.tar.gz"), "old");
  await fsp.writeFile(path.join(dir, "farmbuddie-backup-2026-12-12.tar.gz"), "newest-weekly");
  await fsp.writeFile(path.join(dir, "farmbuddie-backup-2026-12-19.tar.gz.tmp"), "half written");
  await fsp.writeFile(path.join(dir, "status.txt"), "2026-12-12 21:30 backup ok + checked: /root/backups/farmbuddie-backup-2026-12-12.tar.gz\n");
  r = await get(mod, "/weekly");
  assert.deepEqual([r.body.weekly.name, r.body.weekly.size, r.body.weekly.checked], ["farmbuddie-backup-2026-12-12.tar.gz", 13, true]);
  r = await get(mod, "/weekly/file");
  assert.equal(r.status, 200);
  assert.equal(r.headers["Content-Length"], "13");
  await new Promise((res2) => setTimeout(res2, 50));
  await fsp.writeFile(path.join(dir, "status.txt"), "2026-12-12 21:30 BACKUP MADE BUT CHECK FAILED - firestore: EXPORT FAILED\n");
  r = await get(mod, "/weekly");
  assert.equal(r.body.weekly.checked, false);
  assert.match(r.body.weekly.status, /CHECK FAILED/);
  await fsp.rm(tmp, { recursive: true, force: true });
});
