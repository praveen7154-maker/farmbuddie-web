/* global initTablePagination */   // /js/table-pagination.js, a plain <script> on the same page
import { auth } from "/js/firebase-init.js";
import { onAuthStateChanged, signOut }
  from "https://www.gstatic.com/firebasejs/12.8.0/firebase-auth.js";
import { API_BASE_URL } from "/js/config.js";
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
