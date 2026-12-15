/* global initTablePagination */   // /js/table-pagination.js, a plain <script> on the same page
import { auth } from "/js/firebase-init.js";
import { onAuthStateChanged, signOut }
  from "https://www.gstatic.com/firebasejs/12.8.0/firebase-auth.js";
import { API_BASE_URL, BRIDGE_BASE_URL } from "/js/config.js";
import { fmtDateTime, fmtTime } from "/js/time-format.js";

const POLL_INTERVAL_MS = 20000;

onAuthStateChanged(auth, (user) => {
  if (!user) {
    window.location.replace("/login.html");
    return;
  }

  refreshStatus();
  setInterval(refreshStatus, POLL_INTERVAL_MS);
});

document.getElementById("logoutBtn")?.addEventListener("click", () => {
  signOut(auth).then(() => window.location.replace("/login.html"));
});

document.getElementById("refreshBtn")?.addEventListener("click", refreshStatus);

function setCard(prefix, ok, label, detail) {
  const dot = document.getElementById(`${prefix}Dot`);
  const labelEl = document.getElementById(`${prefix}Label`);
  const detailEl = document.getElementById(`${prefix}Detail`);

  dot.className = `vps-dot ${ok ? "ok" : "down"}`;
  labelEl.textContent = label;
  detailEl.textContent = detail || "";
}

function renderConnectedClients(connectedClients) {
  const tbody = document.getElementById("connectedClientBody");

  if (!connectedClients || !connectedClients.ok) {
    setCard("farmDevices", false, "Unknown", connectedClients?.error || "");
    setCard("infraClients", false, "Unknown", "");
    tbody.innerHTML = "";
    document.getElementById("fbTotal").textContent = 0;
    document.getElementById("fbStart").textContent = 0;
    document.getElementById("fbEnd").textContent = 0;
    document.getElementById("fbPagination").innerHTML = "";
    return;
  }

  // Green here just means "we successfully read this count from TBMQ" -
  // zero farm devices connected is normal (no hardware deployed yet, or
  // everyone's phone app closed), not a failure state to flag red.
  setCard("farmDevices", true, String(connectedClients.farmDevices), "");
  setCard("infraClients", true, String(connectedClients.infrastructure), "bridge, TBMQ's own WebSocket credential, etc.");

  tbody.innerHTML = connectedClients.clients
    .slice()
    .sort((a, b) => (a.clientId || "").localeCompare(b.clientId || ""))
    .map((c) => `
      <tr>
        <td>${esc(c.clientId)}</td>
        <td>${/^FBIRG\d+$/.test(c.clientId) ? "Farm Device" : "Infrastructure"}</td>
        <td>${esc(c.subscriptionsCount ?? "-")}</td>
        <td>${esc(c.clientIpAdr || "-")}</td>
        <td>${fmtDateTime(c.connectedAt, { seconds: true })}</td>
      </tr>
    `)
    .join("");

  if (typeof initTablePagination === "function") {
    initTablePagination(".fb-table", 10);
  }
}

async function refreshStatus() {
  const lastChecked = document.getElementById("lastChecked");

  try {
    const idToken = await auth.currentUser.getIdToken();
    const res = await fetch(`${API_BASE_URL}/provision/status`, {
      headers: { "Authorization": `Bearer ${idToken}` }
    });

    if (!res.ok) throw new Error(`Status check failed (${res.status})`);
    const data = await res.json();

    // Reaching this point at all proves the provisioning API itself is up -
    // no separate ping needed for it.
    setCard("api", true, "Reachable", "");

    setCard(
      "tbmqRest",
      data.tbmqRest.ok,
      data.tbmqRest.ok ? "Reachable" : "Unreachable",
      data.tbmqRest.ok ? `${data.tbmqRest.latencyMs}ms` : data.tbmqRest.error
    );

    setCard(
      "bridgeMqtt",
      data.bridgeMqtt.ok,
      data.bridgeMqtt.ok ? "Connected" : "Not connected",
      data.bridgeMqtt.error || ""
    );

    setCard(
      "bridgeSvc",
      data.bridgeService.ok,
      data.bridgeService.ok ? "Reachable" : "Unreachable",
      data.bridgeService.ok ? `${data.bridgeService.latencyMs}ms` : data.bridgeService.error
    );

    setCard(
      "postgres",
      data.postgres.ok,
      data.postgres.ok ? "Reachable" : "Unreachable",
      data.postgres.ok ? `${data.postgres.latencyMs}ms` : data.postgres.error
    );

    renderConnectedClients(data.connectedClients);

    lastChecked.textContent = `Last checked: ${fmtTime(data.checkedAt, { seconds: true })}`;
  } catch (err) {
    console.error("Status check error:", err);
    // The fetch itself failing (not just a service inside it) means the
    // provisioning API didn't answer at all - the one case none of the
    // per-service cards above can report, since they all rely on this same
    // request succeeding.
    setCard("api", false, "Unreachable", err.message);
    lastChecked.textContent = "Last checked: failed to reach status API";
  }
}

// Record fields (typed in by whoever onboarded the farm / distributor) are
// never inserted as HTML. A declaration, so usable
// from anywhere in this file.
function esc(v) { return String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch])); }

// ---------------------------------------------------------------------------
// Server backup: the bridge builds one .tar.gz (pg_dump + Firestore export),
// and the browser saves it straight into a folder picked once (Chrome/Edge
// File System Access API; the folder is remembered in IndexedDB). Browsers
// without it get an ordinary download.
// ---------------------------------------------------------------------------
const bk = {
  btn: document.getElementById("backupBtn"),
  folderBtn: document.getElementById("backupFolderBtn"),
  folder: document.getElementById("backupFolder"),
  last: document.getElementById("backupLast"),
  progress: document.getElementById("backupProgress"),
  steps: document.getElementById("backupSteps"),
  bar: document.getElementById("backupBar"),
  status: document.getElementById("backupStatus")
};
const canPickFolder = typeof window.showDirectoryPicker === "function";
const STEP_ORDER = ["Database", "Firestore", "Packing", "Saving"];
let backupDir = null;
let backupBusy = false;

function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("fb-backup", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kv");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      try {
        const tx = open.result.transaction("kv", mode);
        const req = fn(tx.objectStore("kv"));
        tx.oncomplete = () => { resolve(req?.result); open.result.close(); };
        tx.onerror = () => { reject(tx.error); open.result.close(); };
      } catch (e) {
        open.result.close();
        reject(e);
      }
    };
  });
}

function fmtBytes(n) {
  if (!n && n !== 0) return "";
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function showFolder() {
  if (!canPickFolder) {
    bk.folderBtn.hidden = true;
    bk.folder.textContent = "This browser saves backups to Downloads (use Chrome or Edge to save straight into a chosen folder).";
    return;
  }
  bk.folder.textContent = backupDir ? `Folder: ${backupDir.name}` : "Folder: not chosen yet - you'll be asked the first time";
}

function showLast() {
  try {
    const l = JSON.parse(localStorage.getItem("fbLastBackup") || "null");
    bk.last.textContent = l ? `Last backup: ${l.name} (${fmtBytes(l.size)}) on ${fmtDateTime(l.at)}` : "";
  } catch { bk.last.textContent = ""; }
}

async function pickFolder() {
  const dir = await window.showDirectoryPicker({ id: "fbBackups", mode: "readwrite", startIn: "documents" });
  backupDir = dir;
  try { await idb("readwrite", (s) => s.put(dir, "dir")); } catch { /* remembered for this visit only */ }
  showFolder();
  return dir;
}

// Must run inside the click: the browser only grants (or asks) during a user gesture.
async function folderReady() {
  if (!canPickFolder) return null;
  if (backupDir) {
    const opts = { mode: "readwrite" };
    if ((await backupDir.queryPermission(opts)) === "granted") return backupDir;
    if ((await backupDir.requestPermission(opts)) === "granted") return backupDir;
  }
  return pickFolder();
}

function setStep(step, pct, text, failed = false) {
  bk.progress.hidden = false;
  bk.progress.classList.toggle("failed", failed);
  const at = STEP_ORDER.indexOf(step);
  for (const li of bk.steps.children) {
    const i = STEP_ORDER.indexOf(li.dataset.step);
    li.classList.toggle("done", step === "Done" || (at >= 0 && i < at));
    li.classList.toggle("active", i === at && !failed);
  }
  if (pct != null) bk.bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  bk.status.textContent = text || "";
}

async function bridge(path, init = {}) {
  const token = await auth.currentUser.getIdToken();
  const res = await fetch(`${BRIDGE_BASE_URL}/backup${path}`, {
    ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` }
  });
  return res;
}

async function readJson(res) {
  try { return await res.json(); } catch { return {}; }
}

async function runBackup() {
  if (backupBusy) return;
  let dir = null;
  try {
    dir = await folderReady();
  } catch (e) {
    if (e?.name === "AbortError") return;           // folder picker closed
    throw e;
  }
  backupBusy = true;
  bk.btn.disabled = bk.folderBtn.disabled = true;
  bk.btn.textContent = "⏳ Backing up…";
  setStep("Database", 3, "Starting…");
  try {
    let res = await bridge("", { method: "POST" });
    let body = await readJson(res);
    if (res.status !== 202 && !(res.status === 409 && body.job)) throw new Error(body.error || `Server answered ${res.status}`);
    let job = body.job;
    const t0 = Date.now();
    while (job.state === "working") {
      const base = { Starting: 3, Database: 10, Firestore: 45, Packing: 75 }[job.step] ?? 5;
      const secs = Math.round((Date.now() - t0) / 1000);
      setStep(job.step === "Starting" ? "Database" : job.step, base,
        `${job.step === "Starting" ? "Starting" : job.step}${job.detail ? ` - ${job.detail}` : ""} (${secs} s)`);
      await new Promise((r) => setTimeout(r, 2500));
      res = await bridge(`/${job.id}`);
      body = await readJson(res);
      if (!res.ok) throw new Error(body.error || `Server answered ${res.status}`);
      job = body.job;
    }
    if (job.state !== "ready") throw new Error(job.error || "The backup failed on the server");

    setStep("Saving", 80, `Saving ${job.name} (${fmtBytes(job.size)})…`);
    res = await bridge(`/${job.id}/file`);
    if (!res.ok) throw new Error((await readJson(res)).error || `Download failed (${res.status})`);
    let got = 0;
    const counter = new TransformStream({
      transform(chunk, ctl) {
        got += chunk.byteLength;
        setStep("Saving", 80 + (20 * got) / (job.size || 1), `Saving ${job.name} - ${fmtBytes(got)} of ${fmtBytes(job.size)}`);
        ctl.enqueue(chunk);
      }
    });
    const stream = res.body.pipeThrough(counter);
    let where;
    if (dir) {
      const fh = await dir.getFileHandle(job.name, { create: true });
      const w = await fh.createWritable();
      try {
        await stream.pipeTo(w);
      } catch (e) {
        try { await dir.removeEntry(job.name); } catch { /* keep going to the error */ }
        throw e;
      }
      where = `${dir.name}\\${job.name}`;
    } else {
      const blob = await new Response(stream).blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = job.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      where = `Downloads\\${job.name}`;
    }
    if (got !== job.size) throw new Error(`Only ${fmtBytes(got)} of ${fmtBytes(job.size)} arrived - try again`);

    const s = job.summary || {};
    setStep("Done", 100, `✅ Saved ${where} (${fmtBytes(job.size)}): ${s.rows ?? "?"} database rows in ${s.tables ?? "?"} tables, `
      + `${s.firestoreDocs ?? "?"} Firestore records.`);
    try { localStorage.setItem("fbLastBackup", JSON.stringify({ name: job.name, size: job.size, at: Date.now() })); } catch { /* ignore */ }
    showLast();
  } catch (e) {
    setStep("", null, `❌ ${e.message || e}`, true);
  } finally {
    backupBusy = false;
    bk.btn.disabled = bk.folderBtn.disabled = false;
    bk.btn.textContent = "💾 Back up server data";
  }
}

if (bk.btn) {
  bk.btn.addEventListener("click", runBackup);
  bk.folderBtn.addEventListener("click", () => pickFolder().catch((e) => {
    if (e?.name !== "AbortError") bk.folder.textContent = `Couldn't use that folder: ${e.message}`;
  }));
  showFolder();
  showLast();
  if (canPickFolder) {
    idb("readonly", (s) => s.get("dir")).then((d) => { if (d) { backupDir = d; showFolder(); } }).catch(() => {});
  }
}
