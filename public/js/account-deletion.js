import { auth } from "/js/firebase-init.js";
import { onAuthStateChanged, signOut }
  from "https://www.gstatic.com/firebasejs/12.8.0/firebase-auth.js";
import { BRIDGE_BASE_URL } from "/js/config.js";
import { fmtDateTime } from "/js/time-format.js";

// Admin > Account Deletion. Server side: server/src/bridge/accountDeletion.js
// (requests) and accountDeletionFirebase.js (what approving deletes).

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtTime = (t) => (t ? fmtDateTime(t) : "-");
const DAY = 24 * 60 * 60 * 1000;

async function api(path, options = {}) {
  const idToken = await auth.currentUser.getIdToken();
  const res = await fetch(`${BRIDGE_BASE_URL}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json", ...(options.headers || {}) }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function showMsg(kind, msg) {
  $("pageError").hidden = true;
  $("pageOk").hidden = true;
  if (!msg) return;
  const el = kind === "ok" ? $("pageOk") : $("pageError");
  el.textContent = msg;
  el.hidden = false;
  el.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

const roleText = (f) => (f.role === "main" ? "main farmer" : "app user");
const farmLine = (f) => `<span class="ad-farm ${f.role === "main" ? "main" : ""}">${esc(f.farmId)}${f.farmName ? ` · ${esc(f.farmName)}` : ""} <small>(${roleText(f)})</small></span>`;

function dueCell(r) {
  const left = Math.ceil((new Date(r.dueBy).getTime() - Date.now()) / DAY);
  const cls = left < 0 ? "late" : left <= 3 ? "soon" : "";
  const text = left < 0 ? `${-left} day(s) late` : left === 0 ? "today" : `${left} day(s) left`;
  return `${esc(fmtTime(r.dueBy))}<br><span class="ad-due ${cls}">${text}</span>`;
}

let data = { requests: [], log: [], workingDays: 15 };

function render() {
  $("workingDays").textContent = data.workingDays;
  const pending = data.requests.filter((r) => r.status === "pending");
  const declined = data.requests.filter((r) => r.status === "rejected");
  $("pendingCount").textContent = pending.length ? `${pending.length}` : "";
  $("pendingBody").innerHTML = pending.length ? pending.map((r) => `
    <tr>
      <td><b>${esc(r.phone)}</b></td>
      <td>${(r.farms || []).map(farmLine).join("<br>") || "<i>No farms linked</i>"}</td>
      <td>${esc(fmtTime(r.requestedAt))}</td>
      <td>${dueCell(r)}</td>
      <td>${esc(r.platform || "")} ${esc(r.appVersion || "")}</td>
      <td class="ad-reason">${esc(r.reason || "-")}</td>
      <td><button class="fb-btn-primary ad-review" data-phone="${esc(r.phone)}">Review</button></td>
    </tr>`).join("") : `<tr><td colspan="7">No requests waiting 👍</td></tr>`;
  $("declinedBody").innerHTML = declined.length ? declined.map((r) => `
    <tr>
      <td>${esc(r.phone)}</td>
      <td>${(r.farms || []).map(farmLine).join("<br>") || "-"}</td>
      <td>${esc(fmtTime(r.requestedAt))}</td>
      <td>${esc(fmtTime(r.decidedAt))}<br><small>${esc(r.decidedBy || "")}</small></td>
      <td class="ad-reason">${esc(r.note || "")}</td>
    </tr>`).join("") : `<tr><td colspan="5">None</td></tr>`;
  $("logBody").innerHTML = data.log.length ? data.log.map((e) => `
    <tr>
      <td>${esc(e.phoneMasked)}</td>
      <td>${esc((e.deletedFarms || []).join(", ") || "-")}</td>
      <td>${esc((e.leftFarms || []).join(", ") || "-")}</td>
      <td>${esc(fmtTime(e.requestedAt))}</td>
      <td>${esc(fmtTime(e.approvedAt))}</td>
      <td>${esc(e.approvedBy || "")}</td>
    </tr>`).join("") : `<tr><td colspan="6">Nothing deleted yet</td></tr>`;
}

async function load() {
  try {
    data = await api("/account-deletions");
    render();
  } catch (err) {
    showMsg("error", `Couldn't load the requests: ${err.message}`);
  }
}

// ---------------- review: what approving does now, then approve or decline ----------------
async function review(phone) {
  const box = $("reviewContent");
  box.innerHTML = "<p>Reading this farmer's farms…</p>";
  $("reviewModal").hidden = false;
  let p;
  try {
    p = await api(`/account-deletions/${encodeURIComponent(phone)}/preview`);
  } catch (err) {
    box.innerHTML = `<p class="ota-alert error">${esc(err.message)}</p>`;
    return;
  }
  const r = p.request;
  const farms = p.farms || [];
  box.innerHTML = `
    <h2>Delete account ${esc(phone)}?</h2>
    <p>Asked on ${esc(fmtTime(r.requestedAt))} from the ${esc(r.platform || "")} app; promised by <b>${esc(fmtTime(r.dueBy))}</b>.
      ${r.reason ? `<br>Reason: <i>${esc(r.reason)}</i>` : ""}</p>
    <ul class="ad-plan">
      ${farms.map((f) => f.action === "delete_farm"
        ? `<li class="del">🗑️ <b>${esc(f.farmId)}</b>${f.name ? ` · ${esc(f.name)}` : ""}: <b>farm deleted</b> - record, history, reports, crop health and settings; controller and nodes back to available${f.otherPhones ? `; <b>${f.otherPhones} other phone(s) lose access</b>` : ""}.</li>`
        : `<li>👤 <b>${esc(f.farmId)}</b>${f.name ? ` · ${esc(f.name)}` : ""}: removed as app user - the farm stays.</li>`).join("") || "<li>No farms linked to this number.</li>"}
      <li>📱 Phone login, app logins and push tokens deleted.</li>
    </ul>
    <p class="ad-warn">This can't be undone.</p>
    <label class="ota-field"><span>Type the last 4 digits of the number to approve</span>
      <input type="text" id="confirmDigits" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="${esc(phone.slice(-4).replace(/\d/g, "•"))}"></label>
    <div class="ota-actions">
      <button class="ota-delete-btn" id="approveBtn" disabled>🗑 Approve and delete permanently</button>
    </div>
    <hr>
    <label class="ota-field"><span>Or decline - the farmer sees this reason in the app</span>
      <textarea id="declineNote" rows="2" maxlength="300" placeholder="e.g. Please call us first so we can collect the controller"></textarea></label>
    <div class="ota-actions">
      <button class="fb-btn-primary" id="declineBtn" disabled>Decline</button>
    </div>
    <p id="reviewStatus"></p>`;
  const digits = $("confirmDigits");
  const note = $("declineNote");
  digits.addEventListener("input", () => { $("approveBtn").disabled = digits.value !== phone.slice(-4); });
  note.addEventListener("input", () => { $("declineBtn").disabled = !note.value.trim(); });
  $("approveBtn").addEventListener("click", async () => {
    $("approveBtn").disabled = true;
    $("declineBtn").disabled = true;
    $("reviewStatus").textContent = "Deleting…";
    try {
      const res = await api(`/account-deletions/${encodeURIComponent(phone)}/approve`, { method: "POST" });
      $("reviewModal").hidden = true;
      showMsg("ok", `Deleted. Farms deleted: ${res.deletedFarms.join(", ") || "none"}; left as app user: ${res.leftFarms.join(", ") || "none"}.`);
      load();
    } catch (err) {
      $("reviewStatus").innerHTML = `<span class="ota-alert error">${esc(err.message)}</span>`;
      $("approveBtn").disabled = false;
    }
  });
  $("declineBtn").addEventListener("click", async () => {
    $("declineBtn").disabled = true;
    try {
      await api(`/account-deletions/${encodeURIComponent(phone)}/reject`, { method: "POST", body: JSON.stringify({ note: note.value.trim() }) });
      $("reviewModal").hidden = true;
      showMsg("ok", "Declined - the farmer sees your reason in the app.");
      load();
    } catch (err) {
      $("reviewStatus").innerHTML = `<span class="ota-alert error">${esc(err.message)}</span>`;
      $("declineBtn").disabled = false;
    }
  });
}

document.addEventListener("click", (e) => {
  const b = e.target.closest(".ad-review");
  if (b) review(b.dataset.phone);
});
$("reviewClose").addEventListener("click", () => { $("reviewModal").hidden = true; });

onAuthStateChanged(auth, (user) => {
  if (!user) {
    window.location.replace("/login.html");
    return;
  }
  load();
});

$("logoutBtn")?.addEventListener("click", () => signOut(auth).then(() => window.location.replace("/login.html")));
