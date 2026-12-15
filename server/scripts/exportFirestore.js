// Every Firestore document, gzipped, one JSON line each ({ path, data }) -
// the same format as firestore.ndjson.gz in the admin panel's backup, so
// scripts/restoreBackup.js can check it and put it back.
//
// Used by scripts/fb-backup.sh (the weekly full-server backup):
//   docker exec -i root-bridge-1 node scripts/exportFirestore.js > firestore.ndjson.gz
//
// The file goes to stdout; the last line on stderr is "DOCUMENTS <n>"
// (the script checks the file holds exactly that many lines).
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { db } from "../src/firebaseAdmin.js";
import { exportFirestore } from "../src/bridge/backup.js";

if (process.stdout.isTTY) {
  console.error("Redirect the output to a file: node scripts/exportFirestore.js > firestore.ndjson.gz");
  process.exit(1);
}
const gz = zlib.createGzip();
const done = pipeline(gz, process.stdout);
let docs = 0;
try {
  const counts = await exportFirestore(db, (p, data) => new Promise((res, rej) => {
    docs++;
    gz.write(JSON.stringify({ path: p, data }) + "\n", (err) => (err ? rej(err) : res()));
  }));
  gz.end();
  await done;
  console.error(`Firestore: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  console.error(`DOCUMENTS ${docs}`);
  process.exit(0);
} catch (err) {
  console.error("ERROR:", err.message);
  process.exit(1);
}
