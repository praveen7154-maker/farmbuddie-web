// Storage for the command timing (cmdTiming.js): one row per command a farm's
// device was sent - how long its answer took, or that none came. Kept 30
// days. Read by the farm report:
//
//   docker compose exec bridge node scripts/farmReport.js 0002

import { pool } from "./postgres.js";
import { createCmdTimer } from "./cmdTiming.js";

const RETENTION_DAYS = 30;

export async function ensureCmdSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cmd_replies (
      id           BIGSERIAL PRIMARY KEY,
      farm_id      TEXT NOT NULL,
      motor        SMALLINT NOT NULL,
      cmd          TEXT NOT NULL,
      src          TEXT NOT NULL,
      sent_at      TIMESTAMPTZ NOT NULL,
      reply_ms     INTEGER,
      ok           BOOLEAN,
      error        TEXT,
      app_delay_s  INTEGER
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS cmd_replies_farm_sent_idx ON cmd_replies (farm_id, sent_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS cmd_replies_sent_idx ON cmd_replies (sent_at)`);
}

const timer = createCmdTimer();

async function store(r) {
  try {
    await pool.query(
      `INSERT INTO cmd_replies (farm_id, motor, cmd, src, sent_at, reply_ms, ok, error, app_delay_s)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [r.farmId, r.motor, r.cmd.slice(0, 40), r.src, new Date(r.atMs), r.replyMs, r.ok, r.error, r.appDelayS]
    );
    if (r.replyMs == null) console.log(`[cmd] ${r.farmId} motor ${r.motor} ${r.cmd}: no answer in 5 min`);
  } catch (err) {
    console.error("[cmd] insert failed:", err.message);
  }
}

/** mqttBridge.js: a message on a motor cmd topic (raw bytes - never throws). */
export function noteCommandSent(farmId, motor, messageBuf) {
  try {
    timer.sent(farmId, motor, JSON.parse(messageBuf.toString()), Date.now());
  } catch {
    // not JSON - the device can't answer it either
  }
}

/** mqttBridge.js: a message on a motor response topic. */
export async function noteCommandReply(farmId, motor, payload) {
  let r = null;
  try {
    r = timer.replied(farmId, motor, payload, Date.now());
  } catch (err) {
    console.error("[cmd] reply match failed:", err.message);
  }
  if (r) await store(r);
}

async function sweep() {
  for (const r of timer.expired(Date.now())) await store(r);
}

async function cleanup() {
  try {
    await pool.query(`DELETE FROM cmd_replies WHERE sent_at < now() - interval '${RETENTION_DAYS} days'`);
  } catch (err) {
    console.error("[cmd] cleanup failed:", err.message);
  }
}

export function startCmdLog() {
  setInterval(() => { sweep().catch((err) => console.error("[cmd] sweep failed:", err.message)); }, 30 * 1000);
  setInterval(cleanup, 60 * 60 * 1000);
  cleanup();
}
