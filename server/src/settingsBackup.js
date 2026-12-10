import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

// A master unit's settings copy - for "Replace master unit" (a dead board
// swapped for a new one with the same farm ID). See the Motor firmware's
// settings_backup.h for what is in it (an allow-list: safety limits,
// schedules, changeover, SMS control, load limit, valve mode and mapping,
// motor units paired, the farm radio key, WiFi; never the farm ID, logins,
// device key, serial, calibration, counters or live state).
//
// Up: the hub publishes it on farm/<id>/<node>/backup in parts, each
// AES-128-GCM with a key made from DEVICE_PROVISIONING_SECRET and the farm
// ID (a phone holding the farm's MQTT login can't read it). The bridge puts
// the parts of one copy together, checks the hash, and keeps it on the
// farm's controller doc (controllers/{id}.settingsBackup), sealed again with
// a server-only key (AES-256-GCM).
// Down: after Replace, the new board's bootstrap reply carries "restore"
// (base64 of the plaintext) - only for the board that bound the farm after
// Replace. The copy stays waiting (restorePending) until that board's own
// first copy comes up - proof it took the settings and restarted with them -
// so a board that lost the reply (a GSM read cut short) gets it again on its
// next bootstrap try, up to MAX_RESTORE_SENDS times.

const MAGIC = Buffer.from("IRB1");
const MAX_PLAIN = 24000;        // the hub's own cap (4 parts of 6000 B)
const PART_TTL_MS = 10 * 60 * 1000;
// Bootstrap replies that carry the copy before the server gives up on it and
// lets the board come online with credentials only (it retries every 5 min,
// so a reply it can't take would otherwise keep it off line for good).
export const MAX_RESTORE_SENDS = 5;

function sha256(buf) {
  return createHash("sha256").update(buf).digest();
}

/** The hub's key for farm `farmId` ("0001"): SHA-256("irrigo-backup-v1|" secret "|" farm), first 16 bytes. */
export function hubBackupKey(secret, farmId) {
  return sha256(Buffer.from(`irrigo-backup-v1|${secret}|${farmId}`, "utf8")).subarray(0, 16);
}

/** The server's own at-rest key. */
function storeKey(secret) {
  return sha256(Buffer.from(`irrigo-backup-store-v1|${secret}`, "utf8"));
}

/** One part from the hub -> its plaintext bytes, or throws. */
export function decryptPart(part, farmId, secret) {
  const iv = Buffer.from(String(part.iv || ""), "hex");
  const tag = Buffer.from(String(part.tag || ""), "hex");
  const ct = Buffer.from(String(part.ct || ""), "base64");
  if (iv.length !== 12 || tag.length !== 16) throw new Error("bad_part");
  const d = createDecipheriv("aes-128-gcm", hubBackupKey(secret, farmId), iv);
  d.setAAD(Buffer.from(`${farmId}|${part.sha}|${part.part}`, "utf8"));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

/** The entries of a plaintext copy: [{ ns, key, type, len }], or throws. */
export function parsePlain(plain) {
  if (plain.length < 4 || !plain.subarray(0, 4).equals(MAGIC)) throw new Error("not_a_backup");
  const out = [];
  let i = 4;
  while (i < plain.length) {
    const nl = plain[i++];
    if (!nl || i + nl > plain.length) throw new Error("bad_entry");
    const ns = plain.subarray(i, i + nl).toString("utf8"); i += nl;
    const kl = plain[i++];
    if (!kl || i + kl + 3 > plain.length) throw new Error("bad_entry");
    const key = plain.subarray(i, i + kl).toString("utf8"); i += kl;
    const type = plain[i++];
    const len = plain[i] | (plain[i + 1] << 8); i += 2;
    if (i + len > plain.length) throw new Error("bad_entry");
    i += len;
    out.push({ ns, key, type, len });
  }
  return out;
}

/** Seals a plaintext copy for keeping: { iv, tag, ct } (hex / base64). */
export function seal(plain, secret) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", storeKey(secret), iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { iv: iv.toString("hex"), tag: c.getAuthTag().toString("hex"), ct: ct.toString("base64") };
}

/** A kept copy -> its plaintext bytes, or throws. */
export function unseal(kept, secret) {
  const d = createDecipheriv("aes-256-gcm", storeKey(secret), Buffer.from(kept.iv, "hex"));
  d.setAuthTag(Buffer.from(kept.tag, "hex"));
  return Buffer.concat([d.update(Buffer.from(kept.ct, "base64")), d.final()]);
}

/**
 * Puts the hub's parts together. add(farmId, payload) -> null while parts
 * are missing, or { plain, sha, n, fw, parts } once a copy is complete and
 * checks out. A bad part is dropped (logged by the caller).
 */
export function createPartCollector({ secret, now = () => Date.now() }) {
  const pending = new Map();   // farmId|sha -> { at, parts: Map(part -> Buffer), count, meta }
  return {
    add(farmId, p) {
      if (!p || p.v !== 1 || typeof p.sha !== "string" || !/^[0-9a-f]{16}$/.test(p.sha)) throw new Error("bad_part");
      const count = p.parts | 0, k = p.part | 0;
      if (count < 1 || count > 4 || k < 0 || k >= count) throw new Error("bad_part");
      const plainPart = decryptPart(p, farmId, secret());
      for (const [id, e] of pending) if (now() - e.at > PART_TTL_MS) pending.delete(id);
      const id = `${farmId}|${p.sha}`;
      const e = pending.get(id) || { at: now(), parts: new Map(), count, meta: { n: p.n | 0, fw: String(p.fw || ""), len: p.len | 0 } };
      e.parts.set(k, plainPart);
      pending.set(id, e);
      if (e.parts.size < e.count) return null;
      pending.delete(id);
      const plain = Buffer.concat([...Array(e.count).keys()].map((i) => e.parts.get(i)));
      if (plain.length > MAX_PLAIN) throw new Error("too_big");
      if (sha256(plain).subarray(0, 8).toString("hex") !== p.sha) throw new Error("sha_mismatch");
      const entries = parsePlain(plain);
      return { plain, sha: p.sha, n: entries.length, fw: e.meta.fw, parts: e.count };
    }
  };
}

/**
 * What to keep on the controller doc for a complete copy, or null to leave
 * it (the same copy again). While a Replace waits, a copy from before the
 * new board got the old one is not kept (the old board, if it is still on
 * line, or a board that hasn't restored yet must not overwrite it); the
 * first copy after it was sent ends the wait - the board restored and is
 * running with those settings.
 */
export function backupUpdate(controller, copy, secret, at = new Date()) {
  const cur = controller?.settingsBackup;
  const update = {};
  if (controller?.restorePending) {
    if (!controller.restoreSentAt) return null;
    Object.assign(update, { restorePending: false, restoredAt: at.toISOString(), restoredSha: controller.restoreSentSha || cur?.sha || null });
  }
  if (!cur || cur.sha !== copy.sha) {
    update.settingsBackup = { ...seal(copy.plain, secret), sha: copy.sha, n: copy.n, fw: copy.fw, len: copy.plain.length, at: at.toISOString() };
    if (cur) update.settingsBackupPrev = cur;
  }
  return Object.keys(update).length ? update : null;
}

/**
 * For a bootstrap: the "restore" to send and the doc update, or null. Only
 * after Replace (restorePending) and only to the board holding the farm's
 * binding - Replace cleared it, so that is the new board ("bound" on its
 * first bootstrap, "verified" on a retry). A keyless (old firmware)
 * bootstrap never gets it.
 */
export function restoreForBootstrap(controller, binding, secret, at = new Date()) {
  if (binding !== "bound" && binding !== "verified") return null;
  if (!controller?.restorePending || !controller?.settingsBackup) return null;
  const sends = controller.restoreSends | 0;
  if (sends >= MAX_RESTORE_SENDS) return null;
  const plain = unseal(controller.settingsBackup, secret);
  parsePlain(plain);
  return {
    restore: plain.toString("base64"),
    update: { restoreSentAt: at.toISOString(), restoreSentSha: controller.settingsBackup.sha, restoreSends: sends + 1 }
  };
}

/** The doc update for "Replace master unit": the farm unbound, its copy waiting for the new board. */
export function replaceUpdate(controller, by, at = new Date()) {
  const hasBackup = !!controller?.settingsBackup;
  return {
    hasBackup,
    backupAt: controller?.settingsBackup?.at || null,
    settings: controller?.settingsBackup?.n || 0,
    update: {
      restorePending: hasBackup,
      restoreSentAt: null,
      restoreSentSha: null,
      restoreSends: 0,
      replacedAt: at.toISOString(),
      replacedBy: by || "admin",
      previousDeviceBoundAt: controller?.deviceBoundAt || null
    }
  };
}
