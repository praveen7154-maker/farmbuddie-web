// Check / unpack / restore a backup made by the admin panel's "Back up server
// data" (src/bridge/backup.js): farmbuddie-data-YYYY-MM-DD-HHMM.tar.gz.
//
// The weekly full backup (farmbuddie-backup-YYYY-MM-DD.tar.gz, scripts/
// fb-backup.sh) is a normal tar: unpack it with tar -xzf; its
// firestore-YYYY-MM-DD.ndjson.gz is checked / put back with this script too:
//   node scripts/restoreBackup.js firestore-YYYY-MM-DD.ndjson.gz [--firestore --apply --confirm=RESTORE-FIRESTORE]
//
//   node scripts/restoreBackup.js <backup.tar.gz>
//       checks it: every part present, SHA-256 matches the manifest, counts
//   node scripts/restoreBackup.js <backup.tar.gz> --extract <dir>
//       writes manifest.json, postgres.dump and firestore.ndjson.gz into <dir>
//   node scripts/restoreBackup.js <backup.tar.gz> --firestore --apply --confirm=RESTORE-FIRESTORE
//       writes every Firestore document back (set - a document in the backup
//       replaces the live one; documents not in the backup are left alone)
//
// Postgres goes back with pg_restore (it replaces the tables in the backup):
//   docker cp <dir>/postgres.dump root-postgres-1:/tmp/postgres.dump
//   docker compose exec postgres pg_restore --clean --if-exists --no-owner -U <user> -d <database> /tmp/postgres.dump
//
// On the VPS the file must be inside the container first:
//   docker cp farmbuddie-backup-....tar.gz bridge:/tmp/
//   docker compose exec bridge node scripts/restoreBackup.js /tmp/farmbuddie-backup-....tar.gz
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import readline from "node:readline";
import { createHash } from "node:crypto";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const extractAt = args.indexOf("--extract");
const extractDir = extractAt >= 0 ? args[extractAt + 1] : null;
const firestore = args.includes("--firestore");
const apply = args.includes("--apply");
const confirmed = args.includes("--confirm=RESTORE-FIRESTORE");

if (!file) {
  console.log("Usage: node scripts/restoreBackup.js <backup.tar.gz> [--extract <dir>] [--firestore --apply --confirm=RESTORE-FIRESTORE]");
  process.exit(1);
}

// Streams the .tar.gz apart into dir (regular files only).
async function untar(src, dir) {
  await fsp.mkdir(dir, { recursive: true });
  const names = [];
  let buf = Buffer.alloc(0);
  let cur = null;   // { out, left, pad }
  const gunzip = fs.createReadStream(src).pipe(zlib.createGunzip());
  for await (const chunk of gunzip) {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (cur) {
        if (cur.left > 0) {
          if (!buf.length) break;
          const take = Math.min(cur.left, buf.length);
          cur.out.write(buf.subarray(0, take));
          buf = buf.subarray(take);
          cur.left -= take;
          if (cur.left > 0) break;
        }
        if (buf.length < cur.pad) break;
        buf = buf.subarray(cur.pad);
        await new Promise((r) => cur.out.end(r));
        cur = null;
      }
      if (buf.length < 512) break;
      const h = buf.subarray(0, 512);
      buf = buf.subarray(512);
      if (h.every((b) => b === 0)) continue;   // end blocks
      const name = h.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
      const size = parseInt(h.subarray(124, 136).toString("utf8").replace(/\0.*$/s, "").trim(), 8);
      if (!name || name.includes("..") || name.includes("/") || !Number.isFinite(size)) throw new Error(`Bad entry in the archive: ${JSON.stringify(name)}`);
      names.push(name);
      cur = { out: fs.createWriteStream(path.join(dir, name)), left: size, pad: (512 - (size % 512)) % 512 };
    }
  }
  if (cur) throw new Error("The archive ends in the middle of a file - it's incomplete");
  return names;
}

async function sha256Of(f) {
  const h = createHash("sha256");
  for await (const c of fs.createReadStream(f)) h.update(c);
  return h.digest("hex");
}

async function writeFirestore(ndjsonGz) {
  const { db } = await import("../src/firebaseAdmin.js");
  const { fromJson } = await import("../src/bridge/backup.js");
  let batch = db.batch(), n = 0, total = 0;
  const rl = readline.createInterface({ input: fs.createReadStream(ndjsonGz).pipe(zlib.createGunzip()) });
  for await (const l of rl) {
    if (!l.trim()) continue;
    const { path: p, data } = JSON.parse(l);
    batch.set(db.doc(p), fromJson(data, db));
    if (++n === 400) { await batch.commit(); total += n; n = 0; batch = db.batch(); console.log(`  ${total} written`); }
  }
  if (n) { await batch.commit(); total += n; }
  console.log(`Firestore: ${total} documents written.`);
}

// A bare Firestore export (from the weekly backup).
if (file.endsWith(".ndjson.gz")) {
  try {
    let lines = 0;
    const counts = {};
    const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()) });
    for await (const l of rl) {
      if (!l.trim()) continue;
      const top = JSON.parse(l).path.split("/")[0];
      counts[top] = (counts[top] || 0) + 1;
      lines++;
    }
    console.log(`Firestore ${lines} documents: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ")}`);
    console.log("\nThe Firestore export is complete and readable.");
    if (firestore) {
      if (!apply || !confirmed) console.log(`\nDry run: would write ${lines} Firestore documents. Add --apply --confirm=RESTORE-FIRESTORE to do it.`);
      else await writeFirestore(file);
    }
    process.exit(0);
  } catch (err) {
    console.error("ERROR: the Firestore export is damaged -", err.message);
    process.exit(1);
  }
}

const dir = extractDir || await fsp.mkdtemp(path.join(os.tmpdir(), "fbrestore-"));
let ok = true;
try {
  const names = await untar(file, dir);
  for (const need of ["manifest.json", "postgres.dump", "firestore.ndjson.gz"]) {
    if (!names.includes(need)) { console.log(`MISSING  ${need}`); ok = false; }
  }
  const m = JSON.parse(await fsp.readFile(path.join(dir, "manifest.json"), "utf8"));
  console.log(`Backup of ${m.createdAt} by ${m.createdBy}`);
  for (const part of ["postgres", "firestore"]) {
    const p = m[part];
    const sum = await sha256Of(path.join(dir, p.file));
    const good = sum === p.sha256;
    if (!good) ok = false;
    console.log(`${good ? "OK      " : "BROKEN  "} ${p.file}  ${p.bytes} bytes${good ? "" : "  (SHA-256 doesn't match - the file is damaged)"}`);
  }
  const t = m.postgres.tables || {};
  console.log(`Postgres  ${Object.keys(t).length} tables, ~${Object.values(t).reduce((a, b) => a + b, 0)} rows (server ${m.postgres.serverVersion})`);
  console.log(`Firestore ${m.firestore.documents} documents: ${Object.entries(m.firestore.collections).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  // Firestore lines really there
  let lines = 0;
  const rl = readline.createInterface({ input: fs.createReadStream(path.join(dir, m.firestore.file)).pipe(zlib.createGunzip()) });
  for await (const l of rl) { if (l.trim()) { JSON.parse(l); lines++; } }
  if (lines !== m.firestore.documents) { ok = false; console.log(`BROKEN   firestore: ${lines} documents in the file, manifest says ${m.firestore.documents}`); }
  console.log(ok ? "\nThe backup is complete and readable." : "\nThe backup is NOT usable - see above.");

  if (firestore) {
    if (!ok) throw new Error("Not restoring from a broken backup");
    if (!apply || !confirmed) {
      console.log(`\nDry run: would write ${lines} Firestore documents. Add --apply --confirm=RESTORE-FIRESTORE to do it.`);
    } else {
      await writeFirestore(path.join(dir, m.firestore.file));
    }
  }
  if (extractDir) console.log(`\nUnpacked into ${dir}`);
} catch (err) {
  console.error("ERROR:", err.message);
  ok = false;
} finally {
  if (!extractDir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
}
process.exit(ok ? 0 : 1);
