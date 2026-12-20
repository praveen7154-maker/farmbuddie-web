import { auth } from "/js/firebase-init.js";
import { onAuthStateChanged, signOut }
  from "https://www.gstatic.com/firebasejs/12.8.0/firebase-auth.js";
import { BRIDGE_BASE_URL } from "/js/config.js";
import { sha256Hex, bytesInclude, loadSigningKey, signRelease } from "/js/ota-crypto.js";
import { fmtDateTime } from "/js/time-format.js";
// Which farms an image can go to - the same file as the server's
// server/src/bridge/otaTargets.js (a test keeps the two identical).
import { OTA_UNIT_KEY, OTA_UNIT_WORD, OTA_BOARD_SHORT, farmTargetCheck, unitBoards, imageBoardProblem } from "/js/ota-targets.js";

// Admin > Firmware OTA. Server side: server/src/bridge/ota.js. The signing
// key and its passphrase are only ever used in this page (ota-crypto.js).

const POLL_MS = 5000;
const POLL_GIVE_UP_MS = 45 * 60 * 1000;

// Error codes the hub reports (Motor firmware, OtaManager) -> plain words.
const ERROR_TEXT = {
  pump_running: "Motor or cyclic program was running - resend when it's off",
  already_in_progress: "An update is already running on this hub",
  invalid_signature: "Signature rejected by the hub - key mismatch",
  missing_signature: "No signature - hub firmware expects a signed update",
  bad_signature_encoding: "Signature damaged in transit",
  checksum_mismatch: "Downloaded file didn't match - resend",
  size_mismatch: "Downloaded size didn't match - resend",
  download_stalled: "Download kept stalling (weak signal) - resend later",
  incomplete_download: "Download kept getting cut off (weak signal) - resend later",
  bad_resume_range: "Download server sent the wrong part of the file - resend",
  download_timeout: "Download took too long - resend later",
  power_cut: "Power went off during the update - still on the old firmware, resend",
  interrupted: "Hub restarted during the update - still on the old firmware, resend",
  wrong_chip: "Image is for the other hub board (V1 / V2)",
  flash_write_failed: "Couldn't write flash - check the hub",
  wifi_unavailable: "No WiFi for the download",
  gsm_unavailable: "No GSM link for the download",
  unknown_content_length: "Download server didn't give a file size",
  chunked_not_supported: "Download server used chunked transfer",
  too_many_redirects: "Too many redirects on the download link",
  connect_failed: "Couldn't reach the download server",
  connect_no_memory: "Hub had no free memory for the download connection - it restarted; resend once, 10 min after it's back",
  // Out of memory at the start of a download - mostly in the first minutes
  // after a restart (farm 0002, 12-13: 6 quick retries, each seconds after
  // the restart the last failure caused). Firmware 1.0.6 and later wait out
  // those minutes and retry once by themselves.
  task_create_failed: "Hub had no free memory to start the download - it restarted; resend once, 10 min after it's back",
  no_memory: "Hub had no free memory to start the download - it restarted; resend once, 10 min after it's back",
  "No Error": "Hub had no free memory to start the download (older firmware's wording) - it restarted; resend once, 10 min after it's back",
  no_response: "Download server didn't answer",
  // Node images - hub staging step and the units themselves.
  no_units: "This farm has no unit of this kind - nothing to update",
  hub_slot_busy: "Hub's own last update isn't confirmed yet - retry in a few minutes",
  unknown_product: "Hub firmware doesn't know this kind of unit - update the hub first",
  image_too_big: "Image too big for the slot",
  no_ota_slot: "Unit still on the old flash layout - needs one USB flash",
  wrong_product: "Image is for another kind of unit",
  wrong_board: "Image is for the other board (V1 ESP32 / V2 ESP32-S3) - send this unit the image built for its board",
  sha256_mismatch: "Received image didn't match - it will be fetched again",
  write_failed: "Unit couldn't write its flash",
  commit_failed: "Unit couldn't switch to the new firmware",
  stalled: "Transfer stalled for an hour - unit offline or out of range",
  validating: "Unit is still confirming its previous update"
};
// How many units of the chosen kind a farm has (server: farmUnits.js);
// null for a hub image - every farm has a hub.
const UNIT_KEY = OTA_UNIT_KEY;
const UNIT_WORD = OTA_UNIT_WORD;
const unitCount = (f, p = product()) => (UNIT_KEY[p] ? Number(f.units?.[UNIT_KEY[p]] || 0) : null);
// Which chip a hub image is built for (its header, bytes 12-13) and which
// board each hub reports in its health - see imageChip()/boardChip() in the
// server's ota.js. A hub refuses an image for the other chip.
const CHIP_ESP32 = 0, CHIP_ESP32S3 = 9;
const CHIP_TEXT = { [CHIP_ESP32]: "V1 board (ESP32)", [CHIP_ESP32S3]: "V2/V3 board (ESP32-S3)" };
const BOARD_CHIP = { v1: CHIP_ESP32, "v2-s3": CHIP_ESP32S3, "v3-s3": CHIP_ESP32S3 };
const BOARD_TEXT = { v1: "V1", "v2-s3": "V2 (S3)", "v3-s3": "V3 (S3)" };
const BOARD_LONG = { v1: "V1 board (ESP32)", "v2-s3": "V2 board (ESP32-S3)", "v3-s3": "V3 board (ESP32-S3)" };
const fileChipKnown = () => Boolean(fileInfo && CHIP_TEXT[fileInfo.chip] && fileInfo.board);
// The board a hub image is for - see imageBoard() in the server's ota.js: its
// "FARMBUDDIE-FW-BOARD=" label, or (older images, no label) V1 / V2 by chip.
function imageBoardOf(bytes, chip) {
  const labels = productLabels(bytes, "FARMBUDDIE-FW-BOARD=");
  if (labels.length === 1) return BOARD_CHIP[labels[0]] === chip && Object.prototype.hasOwnProperty.call(BOARD_CHIP, labels[0]) ? labels[0] : null;
  if (labels.length > 1) return null;
  return chip === CHIP_ESP32 ? "v1" : chip === CHIP_ESP32S3 ? "v2-s3" : null;
}
// Can the chosen image go to this farm? Same rule as the server
// (ota-targets.js): a hub image to hubs of its board only; a node image to
// farms with that kind of unit on its board only. Before a file is chosen
// only the unit kind counts.
const targetCheck = (f) => (fileInfo?.board
  ? farmTargetCheck(f, product(), fileInfo.board)
  : { ok: !isNode() || !f.units || unitCount(f) > 0, why: null, note: null });
const eligible = (f) => targetCheck(f).ok;
// A hub known to have another board than the chosen hub image.
const otherBoard = (f) => !isNode() && fileChipKnown() && !eligible(f);
// The Board column: the hub's for a hub image, the units' for a node image.
const boardText = (f) => {
  if (!isNode()) return BOARD_TEXT[f.board] || "-";
  const b = unitBoards(f, product());
  return b.length ? b.map((x) => OTA_BOARD_SHORT[x]).join(" + ") : "Unknown";
};
// The app slot the image must fit: a V2 hub's is bigger. Node images are
// staged in the hub's spare slot, so a V1 hub's size applies to them.
const maxBytes = () => (!isNode() && fileInfo?.chip === CHIP_ESP32S3 && config?.maxFirmwareBytesS3) || config?.maxFirmwareBytes;
const unitsText = (f) => {
  if (!f.units) return "-";
  // One entry per kind of unit.
  const seen = new Set();
  const parts = Object.entries(UNIT_KEY).filter(([, k]) => !seen.has(k) && seen.add(k))
    .map(([p, k]) => [p, Number(f.units[k] || 0)]).filter(([, n]) => n > 0)
    .map(([p, n]) => `${n} ${UNIT_WORD[p][n === 1 ? 0 : 1]}`);
  return parts.length ? parts.join(", ") : "Hub only";
};
// Which device the image says it is for - see productLabels() in the
// server's ota.js (same rules).
function productLabels(bytes, prefixText = "FARMBUDDIE-FW-PRODUCT=") {
  const prefix = new TextEncoder().encode(prefixText);
  const found = new Set();
  outer: for (let i = 0; i + prefix.length < bytes.length; i++) {
    for (let k = 0; k < prefix.length; k++) if (bytes[i + k] !== prefix[k]) continue outer;
    let j = i + prefix.length;
    let value = "";
    while (j < bytes.length && value.length <= 24) {
      const c = bytes[j];
      if ((c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x2d) { value += String.fromCharCode(c); j++; }
      else break;
    }
    if (value.length >= 1 && value.length <= 24 && bytes[j] === 0x3b) found.add(value);
  }
  return [...found];
}
const PRODUCT_TEXT = { hub: "Hub / Master Motor", "motor-node": "Motor Node", valve: "Valve Node", "filter-backwash": "Filter Backwash Node", "butterfly-valve": "Butterfly Valve Node", "dc-valve": "DC Valve Node", "water-level": "Water Level Node" };
const NODE_STATE_TEXT = {
  receiving: "Receiving", installed: "Installed - waiting", validated: "Updated", current: "Already on it",
  failed: "Failed", rolled_back: "Rolled back", not_reporting: "Not reached",
  hub_preparing: "Waiting for the hub", offered: "Offered", hub_failed: "Not sent", hub_no_reply: "Hub not answering"
};
// Units the hub hasn't heard from yet (server: withMissingMotorNodes).
const NODE_WAIT_TEXT = {
  hub_preparing: "The hub is getting the update first (3-6 min over GSM) - it hands it to this unit right after, over the mesh, LoRa or RS485.",
  offered: "The hub has the update and is offering it - waiting for this unit to answer (usually under a minute).",
  hub_failed: "The hub's own download failed, so this unit got nothing - send the update to this farm again.",
  hub_no_reply: "No reply from the hub to this update - it was probably offline when it was sent (a power cut, no network). It is sent again by itself when the hub is back (up to 5 tries in 48 h), or press Retry.",
  not_reporting: "No word from this unit - offline, powered off or out of range. The hub keeps offering the update for 48 h; it updates itself once it's back online."
};
const STATE_TEXT = {
  sent: "Waiting for hub", starting: "Starting", downloading: "Downloading", verifying: "Verifying",
  flashing: "Installing", validated: "Updated", failed: "Failed", rolled_back: "Rolled back",
  downloaded: "Downloaded", staged: "Handing out to units"
};

let config = null;          // { publicKeyPem, maxFirmwareBytes, farms }
let fileBytes = null;       // Uint8Array of the chosen .bin
let fileInfo = null;        // { sha256, size, hasKey, isEsp }
let pemText = null;
let currentReleaseId = null;
let pollTimer = null;
let pollStartedAt = 0;

const PAGE_SIZE = 10;
const selectedFarms = new Set();   // kept across pages and filters
let farmPage = 1;
let historyPage = 1;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const mode = () => document.querySelector('input[name="mode"]:checked').value;
const product = () => $("productInput").value;
const isNode = () => product() !== "hub";
const fmtTime = (t) => (t ? fmtDateTime(t, { seconds: true }) : "-");
// "2m 05s" since a GSM download started.
const gsmElapsed = (t) => {
  const sec = t ? Math.max(0, Math.floor((Date.now() - new Date(t).getTime()) / 1000)) : 0;
  return `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`;
};

async function api(path, options = {}) {
  const idToken = await auth.currentUser.getIdToken();
  const res = await fetch(`${BRIDGE_BASE_URL}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${idToken}`, ...(options.headers || {}) }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function showPageError(msg) {
  const el = $("pageError");
  el.textContent = msg;
  el.hidden = !msg;
}

// ---------------- init ----------------
onAuthStateChanged(auth, async (user) => {
  if (!user) {
    window.location.replace("/login.html");
    return;
  }
  try {
    config = await api("/ota/config");
    fillVersionFilter();
    renderFarms();
    await loadHistory();
  } catch (err) {
    showPageError(`Couldn't load OTA data: ${err.message}`);
  }
});

$("logoutBtn")?.addEventListener("click", () => signOut(auth).then(() => window.location.replace("/login.html")));

// ---------------- 1. firmware ----------------
$("binInput").addEventListener("change", async (e) => {
  fileBytes = null;
  fileInfo = null;
  const file = e.target.files[0];
  if (file) {
    fileBytes = new Uint8Array(await file.arrayBuffer());
    fileInfo = {
      name: file.name,
      size: fileBytes.length,
      sha256: await sha256Hex(fileBytes),
      isEsp: fileBytes[0] === 0xe9,
      chip: fileBytes.length >= 16 ? fileBytes[12] | (fileBytes[13] << 8) : -1,
      hasKey: config ? bytesInclude(fileBytes, config.publicKeyPem) : false,
      labels: productLabels(fileBytes)
    };
    fileInfo.board = imageBoardOf(fileBytes, fileInfo.chip);
  }
  renderChecks();
  // A farm ticked for an image of the other board can't take this one.
  for (const f of config?.farms || []) if (!eligible(f)) selectedFarms.delete(f.farmId);
  farmPage = 1;
  renderFarms();
});
$("versionInput").addEventListener("input", () => { renderChecks(); updateReleaseButton(); });
$("productInput").addEventListener("change", () => {
  renderChecks();
  // Node updates go to selected farms only (each hub restarts to stage one).
  const allRadio = document.querySelector('input[name="mode"][value="all"]');
  allRadio.disabled = isNode();
  if (isNode() && allRadio.checked) document.querySelector('input[name="mode"][value="farms"]').checked = true;
  $("nodeNote").hidden = !isNode();
  // A farm ticked for another kind of image may not have this kind of unit.
  for (const f of config?.farms || []) if (!eligible(f)) selectedFarms.delete(f.farmId);
  farmPage = 1;
  renderFarms();
  updateReleaseButton();
});

function versionValue() {
  return $("versionInput").value.trim();
}

function fileProblems() {
  const p = [];
  if (!fileInfo) return ["Choose the firmware.bin"];
  if (!fileInfo.isEsp) p.push("Not an ESP32 firmware image");
  const lp = labelProblem();
  if (lp) p.push(lp);
  if (!isNode() && fileInfo.isEsp && !fileChipKnown()) p.push(boardCheckText());
  if (isNode() && fileInfo.isEsp && imageBoardProblem(product(), fileInfo.board)) p.push(imageBoardProblem(product(), fileInfo.board));
  if (config && fileInfo.size > maxBytes()) p.push(`Too big for the hub (${fileInfo.size} > ${maxBytes()} bytes)`);
  if (!fileInfo.hasKey) p.push("Doesn't contain the fleet's OTA public key - rebuild from the current repo");
  if (!/^[A-Za-z0-9._-]{1,32}$/.test(versionValue())) p.push("Enter the version (same as FIRMWARE_VERSION in config.h)");
  return p;
}

function labelProblem() {
  const l = fileInfo?.labels || [];
  if (l.length === 0) return "Firmware doesn't say which device it is for - rebuild it from the current repo";
  if (l.length > 1 || l[0] !== product()) {
    return `This is ${l.map((x) => PRODUCT_TEXT[x] || x).join(" + ")} firmware - the type above is ${PRODUCT_TEXT[product()]}`;
  }
  return null;
}

function renderChecks() {
  const ul = $("binChecks");
  if (!fileInfo) { ul.innerHTML = ""; return; }
  const items = [
    [true, `${esc(fileInfo.name)} - ${(fileInfo.size / 1024).toFixed(0)} KB, SHA-256 <code>${fileInfo.sha256.slice(0, 16)}…</code>`],
    [fileInfo.isEsp, fileInfo.isEsp ? "ESP32 firmware image" : "Not an ESP32 firmware image"],
    [!labelProblem(), labelProblem() || `${PRODUCT_TEXT[product()]} firmware - matches the type above`],
    [fileInfo.hasKey, fileInfo.hasKey ? "Contains the fleet's OTA public key" : "Does NOT contain the fleet's OTA public key - devices would refuse later updates"],
    ...(!fileInfo.isEsp ? [] : isNode() ? [[!imageBoardProblem(product(), fileInfo.board), nodeBoardText()]] : [[fileChipKnown(), boardCheckText()]]),
    [!config || fileInfo.size <= maxBytes(), "Fits the hub's app slot"]
  ];
  ul.innerHTML = items.map(([ok, text]) => `<li class="${ok ? "ok" : "bad"}">${text}</li>`).join("");
}

function boardCheckText() {
  if (!fileChipKnown()) return CHIP_TEXT[fileInfo.chip] ? "Its board label doesn't match its chip - rebuild it" : `Built for a chip no hub has (chip id ${fileInfo.chip})`;
  const farms = config?.farms || [];
  const other = farms.filter(otherBoard).length;
  return `Built for the ${BOARD_LONG[fileInfo.board]}` +
    (other ? ` - ${other} hub${other > 1 ? "s" : ""} with the other board ${other > 1 ? "are" : "is"} left out` : "");
}

// A node image's board and how many farms with that kind of unit can't
// take it (their units are another board).
function nodeBoardText() {
  const bad = imageBoardProblem(product(), fileInfo.board);
  if (bad) return bad;
  const withUnits = (config?.farms || []).filter((f) => !f.units || unitCount(f) > 0);
  const other = withUnits.filter((f) => !eligible(f)).length;
  return `Built for the ${BOARD_LONG[fileInfo.board]}` +
    (other ? ` - ${other} farm${other > 1 ? "s" : ""} with ${UNIT_WORD[product()][1]} on another board ${other > 1 ? "are" : "is"} left out` : "");
}

// ---------------- 2. targets ----------------
// One button per page, with "…" gaps for long lists. onGo(page).
function renderPager(el, page, totalPages, totalItems, label, onGo) {
  if (totalItems === 0) { el.innerHTML = ""; return; }
  const pages = [];
  for (let p = 1; p <= totalPages; p++) {
    if (p === 1 || p === totalPages || Math.abs(p - page) <= 1) pages.push(p);
    else if (pages[pages.length - 1] !== "…") pages.push("…");
  }
  const from = (page - 1) * PAGE_SIZE + 1;
  const to = Math.min(page * PAGE_SIZE, totalItems);
  el.innerHTML = `<span class="ota-muted">${from}-${to} of ${totalItems} ${label}</span>
    <button data-go="${page - 1}" ${page <= 1 ? "disabled" : ""}>‹</button>
    ${pages.map((p) => p === "…" ? `<span class="ota-muted">…</span>`
      : `<button data-go="${p}" class="${p === page ? "active" : ""}">${p}</button>`).join("")}
    <button data-go="${page + 1}" ${page >= totalPages ? "disabled" : ""}>›</button>`;
  el.onclick = (e) => {
    const b = e.target.closest("button[data-go]");
    if (b && !b.disabled) onGo(Number(b.dataset.go));
  };
}

function fillVersionFilter() {
  const versions = [...new Set((config?.farms || []).map((f) => f.fwVersion).filter(Boolean))].sort();
  $("farmVersionFilter").innerHTML = `<option value="">All versions</option>` +
    versions.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join("") +
    ((config?.farms || []).some((f) => !f.fwVersion) ? `<option value="__none">Unknown</option>` : "");
}

function filteredFarms() {
  const q = $("farmSearch").value.trim().toLowerCase();
  const status = $("farmStatusFilter").value;
  const version = $("farmVersionFilter").value;
  return (config?.farms || []).filter((f) => eligible(f) &&
    (!q || f.farmId.includes(q) || String(f.farmerName || "").toLowerCase().includes(q)) &&
    (!status || (status === "online") === Boolean(f.online)) &&
    (!version || (version === "__none" ? !f.fwVersion : f.fwVersion === version)));
}

function renderFarms() {
  const farms = filteredFarms();
  const totalPages = Math.max(1, Math.ceil(farms.length / PAGE_SIZE));
  farmPage = Math.min(Math.max(1, farmPage), totalPages);
  const shown = farms.slice((farmPage - 1) * PAGE_SIZE, farmPage * PAGE_SIZE);
  const disabled = mode() === "all" ? "disabled" : "";
  $("boardHead").textContent = isNode() ? "Unit board" : "Hub board";
  $("farmBody").innerHTML = shown.length ? shown.map((f) => `
    <tr>
      <td><input type="checkbox" class="farmPick" value="${esc(f.farmId)}" ${selectedFarms.has(f.farmId) ? "checked" : ""} ${disabled}></td>
      <td>${esc(f.farmId)}</td>
      <td>${esc(f.farmerName || "-")}</td>
      <td><span class="vps-dot ${f.online ? "ok" : "down"}"></span> ${f.online ? "Online" : "Offline"}</td>
      <td>${esc(f.fwVersion || "-")}</td>
      <td>${esc(boardText(f))}${targetCheck(f).note ? `<br><small class="ota-muted">${esc(targetCheck(f).note)}</small>` : ""}</td>
      <td>${esc(unitsText(f))}</td>
    </tr>`).join("") : `<tr><td colspan="7">${!config?.farms?.length ? "No farms with a controller"
      : isNode() && fileInfo?.board && imageBoardProblem(product(), fileInfo.board) ? imageBoardProblem(product(), fileInfo.board)
      : isNode() && fileInfo?.board && config.farms.some((f) => !f.units || unitCount(f) > 0) && !config.farms.some(eligible)
        ? `No farm has a ${UNIT_WORD[product()][0]} on the ${BOARD_LONG[fileInfo.board]}`
      : isNode() && !config.farms.some(eligible) ? `No farm has a ${UNIT_WORD[product()][0]} paired`
      : !config.farms.some(eligible) ? `No farm has a hub with the ${BOARD_LONG[fileInfo.board]}`
      : "No farm matches the filters"}</td></tr>`;
  // Header box = every farm the filters show (all pages), not just this page.
  const allShownPicked = farms.length > 0 && farms.every((f) => selectedFarms.has(f.farmId));
  $("selectAll").checked = allShownPicked;
  $("selectAll").disabled = mode() === "all";
  $("selectAll").title = `Select all ${farms.length} farm${farms.length === 1 ? "" : "s"} matching the filters`;
  const pool = (config?.farms || []).filter(eligible).length;
  $("farmCount").textContent = isNode()
    ? `${farms.length} of ${pool} farms with a ${UNIT_WORD[product()][0]}${fileInfo?.board ? ` on the ${BOARD_TEXT[fileInfo.board]} board` : ""} shown`
    : pool < (config?.farms?.length || 0)
      ? `${farms.length} of ${pool} farms with a ${BOARD_LONG[fileInfo.board]} hub shown`
      : `${farms.length} of ${config?.farms?.length || 0} farms shown`;
  renderPager($("farmPager"), farmPage, totalPages, farms.length, "farms", (p) => { farmPage = p; renderFarms(); });
  updateTargetNote();
}

function selectedFarmIds() {
  return [...selectedFarms];
}

function updateTargetNote() {
  const all = mode() === "all";
  $("confirmAllWrap").hidden = !all;
  const pool = (config?.farms || []).filter(eligible);
  const left = (config?.farms?.length || 0) - pool.length;
  const n = all ? pool.length : selectedFarmIds().length;
  const offline = all ? pool.filter((f) => !f.online).length : 0;
  $("targetNote").textContent = all
    ? `All ${n} farms${left ? ` with this board (${left} with the other board left out)` : ""}. ` +
      `${offline ? `${offline} are offline now - they'll show "Waiting"; resend to them later.` : ""}`
    : n ? `${n} farm${n > 1 ? "s" : ""} selected: ${selectedFarmIds().slice(0, 12).join(", ")}${n > 12 ? ", …" : ""}.`
      : "Tick the farm(s) to update - start with one hub.";
  updateReleaseButton();
}

const refilter = () => { farmPage = 1; renderFarms(); };
$("farmSearch").addEventListener("input", refilter);
$("farmStatusFilter").addEventListener("change", refilter);
$("farmVersionFilter").addEventListener("change", refilter);
document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener("change", renderFarms));
$("farmBody").addEventListener("change", (e) => {
  if (!e.target.classList.contains("farmPick")) return;
  if (e.target.checked) selectedFarms.add(e.target.value);
  else selectedFarms.delete(e.target.value);
  renderFarms();
});
$("selectAll").addEventListener("change", (e) => {
  for (const f of filteredFarms()) {
    if (e.target.checked) selectedFarms.add(f.farmId);
    else selectedFarms.delete(f.farmId);
  }
  renderFarms();
});
$("confirmAllInput").addEventListener("input", updateReleaseButton);

// ---------------- 3. sign & release ----------------
$("pemInput").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  pemText = f ? await f.text() : null;
  updateReleaseButton();
});
$("passInput").addEventListener("input", updateReleaseButton);

function releaseProblems() {
  const p = fileProblems();
  if (mode() === "all") {
    if (!(config?.farms || []).some(eligible)) p.push("No farms");
    if ($("confirmAllInput").value.trim() !== versionValue()) p.push("Type the version again to confirm all farms");
  } else if (selectedFarmIds().length === 0) {
    p.push("Pick at least one farm");
  }
  if (!pemText) p.push("Choose the signing key file");
  return p;
}

function updateReleaseButton() {
  const problems = releaseProblems();
  $("releaseBtn").disabled = problems.length > 0;
  $("releaseBtn").title = problems.join("\n");
}

function setReleaseStatus(text, isError = false) {
  const el = $("releaseStatus");
  el.textContent = text;
  el.classList.toggle("error", isError);
}

$("releaseBtn").addEventListener("click", async () => {
  const problems = releaseProblems();
  if (problems.length) { setReleaseStatus(problems[0], true); return; }
  const version = versionValue();
  const all = mode() === "all";
  const farmIds = selectedFarmIds();
  const what = all ? `ALL ${config.farms.filter(eligible).length} farms` : `farm${farmIds.length > 1 ? "s" : ""} ${farmIds.join(", ")}`;
  const kind = PRODUCT_TEXT[product()];
  if (!confirm(isNode()
    ? `Send ${kind} firmware ${version} to the hub of ${what}? Each hub restarts once, then updates its ${kind.toLowerCase()}s.`
    : `Send firmware ${version} to ${what}?`)) return;

  $("releaseBtn").disabled = true;
  try {
    setReleaseStatus("Unlocking key…");
    const key = await loadSigningKey(pemText, $("passInput").value);
    setReleaseStatus("Signing…");
    const signature = await signRelease(key, config.publicKeyPem, fileInfo.sha256, fileInfo.size, version, product());

    setReleaseStatus("Uploading firmware…");
    const up = await api("/ota/firmware", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Firmware-Version": version, "X-Firmware-Product": product() },
      body: fileBytes
    });
    if (up.sha256 !== fileInfo.sha256) throw new Error("Server stored a different file than was signed - try again");

    setReleaseStatus("Sending to hubs…");
    const rel = await api("/ota/releases", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sha256: fileInfo.sha256, version, signature, product: product(), target: all ? "all" : { farmIds } })
    });

    // Don't keep the key material around.
    $("passInput").value = "";
    $("pemInput").value = "";
    pemText = null;
    $("confirmAllInput").value = "";
    const left = rel.skipped?.length ? ` (${rel.skipped.length} with the other board left out)` : "";
    setReleaseStatus(`Sent to ${rel.targets} hub${rel.targets > 1 ? "s" : ""}${left} - watch the progress below.`);
    historyPage = 1;
    await loadHistory();
    openRelease(rel.releaseId);
  } catch (err) {
    setReleaseStatus(err.message, true);
  } finally {
    updateReleaseButton();
  }
});

// ---------------- progress ----------------
function openRelease(id) {
  currentReleaseId = id;
  $("progressCard").hidden = false;
  $("retryStatus").textContent = "";
  pollStartedAt = Date.now();
  refreshRelease();
  clearInterval(pollTimer);
  pollTimer = setInterval(refreshRelease, POLL_MS);
  $("progressCard").scrollIntoView({ behavior: "smooth" });
}

async function refreshRelease() {
  if (!currentReleaseId) return;
  try {
    const d = await api(`/ota/releases/${currentReleaseId}`);
    renderRelease(d);
    const ns = d.nodeSummary;
    // A node update keeps going long after the hubs have staged it.
    const busy = d.release.stoppedAt ? 0
      : d.summary.in_progress + d.summary.waiting + (ns ? ns.in_progress + (ns.total === 0 ? 1 : 0) : 0);
    if (busy === 0 || Date.now() - pollStartedAt > POLL_GIVE_UP_MS) clearInterval(pollTimer);
  } catch (err) {
    $("retryStatus").textContent = err.message;
  }
}

function renderRelease({ release, summary, targets, nodeSummary, nodes }) {
  const node = release.product && release.product !== "hub";
  $("progressTitle").textContent = `- #${release.seq ?? release.id}, ${PRODUCT_TEXT[release.product] || PRODUCT_TEXT.hub} ${release.version}, ${release.mode === "all" ? "all farms" : "selected farms"}, ${fmtTime(release.createdAt)}`;
  $("nodeSection").hidden = !node;
  if (node) renderNodes(release, nodeSummary, nodes || []);
  $("sumUpdated").textContent = summary.updated;
  $("sumProgress").textContent = summary.in_progress;
  $("sumWaiting").textContent = summary.waiting;
  $("sumBusy").textContent = summary.busy;
  $("sumFailed").textContent = summary.failed;
  $("targetBody").innerHTML = targets.map((t) => {
    // Over GSM the hub's one modem is busy with the download, so "starting"
    // is the last it says until it restarts on the new firmware (or reports
    // a failure) - show the time since then instead of a blank.
    const gsmDownloading = t.state === "starting" && t.transport === "gsm" && t.outcome === "in_progress";
    const pct = t.state === "downloading" && Number.isFinite(t.percent)
      ? `<span class="ota-bar"><span style="width:${Math.max(0, Math.min(100, t.percent))}%"></span></span> ${t.percent}%`
      : gsmDownloading ? `<span class="ota-bar indeterminate"><span></span></span> ${gsmElapsed(t.updatedAt)}`
      : t.outcome === "updated" ? "100%" : "";
    // In progress by its state, but no word for over 30 min (server: NO_REPLY_MS).
    const noReply = t.outcome === "waiting" && t.state !== "sent";
    const detail = t.error ? (ERROR_TEXT[t.error] || t.error)
      : noReply ? `No reply from the hub since ${fmtTime(t.updatedAt)} - it gave up or restarted. Use Resend.`
      : t.outcome === "updated" ? (node ? `Hub has ${esc(release.version)} for its units` : `Running ${esc(t.fwVersion || release.version)}`)
      : gsmDownloading ? "Over GSM - usually 3-6 min, no progress until it restarts" : "";
    const stateText = gsmDownloading ? "Downloading" : noReply ? "No reply" : STATE_TEXT[t.state] || t.state;
    return `<tr>
      <td>${esc(t.farmId)}</td>
      <td>${esc(t.nodeId)}</td>
      <td><span class="ota-pill ${t.outcome}">${esc(stateText)}</span></td>
      <td>${pct}</td>
      <td>${esc((t.transport || "").toUpperCase())}</td>
      <td>${esc(detail)}</td>
      <td>${t.attempts}</td>
      <td>${fmtTime(t.updatedAt)}</td>
    </tr>`;
  }).join("");
  const retryable = summary.waiting + summary.busy + summary.failed;
  $("retryBtn").disabled = retryable === 0 || Boolean(release.stoppedAt);
  // Node releases only - a hub update can't be stopped once sent.
  $("stopBtn").hidden = !node;
  $("stopBtn").textContent = release.stoppedAt ? "⏹ Send stop again" : "⏹ Stop handing out";
  $("stoppedNote").hidden = !release.stoppedAt;
  $("stoppedNote").textContent = release.stoppedAt
    ? `Stopped ${fmtTime(release.stoppedAt)} by ${release.stoppedBy || "-"}: the hubs were told to stop handing this firmware out. ` +
      "Units already updated stay updated; the rest keep their current firmware. A hub that was offline then didn't hear it - " +
      "press \"Send stop again\" once it's back online."
    : "";
}

function renderNodes(release, s, nodes) {
  $("nodeSummaryText").textContent = s && s.total
    ? `- ${s.updated} updated, ${s.in_progress} in progress, ${s.failed} failed` +
      (s.waiting ? `, ${s.waiting} waiting` : "") +
      (s.missing ? `, ${s.missing} not reached` : "")
    : "- none reporting yet (the hub hands it out a minute or so after staging)";
  $("nodeBody").innerHTML = nodes.length ? nodes.map((n) => {
    const pct = n.state === "receiving" && Number.isFinite(n.percent)
      ? `<span class="ota-bar"><span style="width:${Math.max(0, Math.min(100, n.percent))}%"></span></span> ${n.percent}%`
      : n.outcome === "updated" || n.state === "installed" ? "100%" : "";
    return `<tr>
      <td>${esc(n.farmId)}</td>
      <td>${esc(n.node)}</td>
      <td><span class="ota-pill ${n.outcome === "missing" ? "busy" : n.outcome}">${esc(NODE_STATE_TEXT[n.state] || n.state)}</span></td>
      <td>${pct}</td>
      <td>${esc(n.version || "")}</td>
      <td>${esc(n.error ? (ERROR_TEXT[n.error] || n.error) : NODE_WAIT_TEXT[n.state] || "")}</td>
      <td>${fmtTime(n.updatedAt)}</td>
    </tr>`;
  }).join("") : `<tr><td colspan="7">No unit has reported yet</td></tr>`;
}

$("stopBtn").addEventListener("click", async () => {
  if (!currentReleaseId) return;
  if (!confirm("Tell this release's hubs to stop handing the firmware out to their units?\n\n" +
    "Units already updated stay updated. Units not updated yet (or part-way through) keep their current firmware. " +
    "The release can't be resumed - send a new one instead.")) return;
  $("stopBtn").disabled = true;
  try {
    const r = await api(`/ota/releases/${currentReleaseId}/stop`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
    });
    $("retryStatus").textContent = `Stop sent to ${r.stopped} hub${r.stopped === 1 ? "" : "s"}` +
      (r.skipped.length ? ` (skipped ${r.skipped.join(", ")} - a newer unit update was sent there since)` : "") + ".";
    await refreshRelease();
    loadHistory().catch(() => {});
  } catch (err) {
    $("retryStatus").textContent = err.message;
  } finally {
    $("stopBtn").disabled = false;
  }
});

$("retryBtn").addEventListener("click", async () => {
  if (!currentReleaseId || !confirm("Resend this update to every hub that isn't updated yet?")) return;
  try {
    const r = await api(`/ota/releases/${currentReleaseId}/retry`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
    });
    $("retryStatus").textContent = r.resent ? `Resent to ${r.resent} hub${r.resent > 1 ? "s" : ""}.` : "Nothing to resend.";
    openRelease(currentReleaseId);
  } catch (err) {
    $("retryStatus").textContent = err.message;
  }
});

// ---------------- history ----------------
const historySelected = new Set();   // release ids ticked for deletion, kept across pages
let historyShownIds = [];
const historySeq = new Map();   // release id -> the number shown (seq: oldest kept = 1)

async function loadHistory() {
  const product = $("historyProductFilter").value;
  const q = $("historySearch").value.trim();
  $("historyStatus").textContent = "";
  const d = await api(`/ota/releases?page=${historyPage}${product ? `&product=${encodeURIComponent(product)}` : ""}` +
    (q ? `&q=${encodeURIComponent(q)}` : ""));
  const { releases } = d;
  const total = Number.isFinite(d.total) ? d.total : releases.length;
  // Past the last page (the last rows on it were just deleted): go back one.
  if (releases.length === 0 && historyPage > 1 && total > 0) {
    historyPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
    return loadHistory();
  }
  historyShownIds = releases.map((r) => r.id);
  for (const r of releases) historySeq.set(r.id, r.seq ?? r.id);
  renderPager($("historyPager"), d.page || 1, Math.max(1, Math.ceil(total / PAGE_SIZE)), total, "releases",
    (p) => { historyPage = p; loadHistory().catch((err) => showPageError(err.message)); });
  updateHistorySelection();
  $("historyBody").innerHTML = releases.length ? releases.map((r) => {
    const s = r.summary;
    const n = r.nodeSummary;
    const result = n
      ? [`${n.updated}/${n.total} units updated`, n.failed && `${n.failed} failed`, n.in_progress && `${n.in_progress} in progress`,
        s.failed && `${s.failed} hub(s) failed to stage`].filter(Boolean).join(", ")
      : [`${s.updated}/${s.total} updated`, s.failed && `${s.failed} failed`, s.busy && `${s.busy} busy`,
        (s.waiting + s.in_progress) && `${s.waiting + s.in_progress} pending`].filter(Boolean).join(", ");
    const shown = r.stoppedAt ? `⏹ Stopped - ${result}` : result;
    return `<tr data-id="${r.id}">
      <td class="ota-check-col"><input type="checkbox" class="historyPick" value="${r.id}" ${historySelected.has(r.id) ? "checked" : ""}></td>
      <td>${r.seq ?? r.id}</td><td>${esc(PRODUCT_TEXT[r.product] || PRODUCT_TEXT.hub)}</td><td>${esc(r.version)}</td><td>${r.mode === "all" ? "All farms" : `${s.total} farm${s.total > 1 ? "s" : ""}`}</td>
      <td>${esc(shown)}</td><td>${esc(r.createdBy || "-")}</td><td>${fmtTime(r.createdAt)}</td></tr>`;
  }).join("") : `<tr><td colspan="8">${q || product ? "No release matches" : "No releases yet"}</td></tr>`;
  updateHistorySelection();
}

function updateHistorySelection() {
  const n = historySelected.size;
  $("historyDeleteBtn").disabled = n === 0;
  $("historyDeleteBtn").textContent = n ? `🗑 Delete selected (${n})` : "🗑 Delete selected";
  $("historySelectAll").checked = historyShownIds.length > 0 && historyShownIds.every((id) => historySelected.has(id));
}

const reloadHistory = () => { historyPage = 1; loadHistory().catch((err) => showPageError(err.message)); };
$("historyProductFilter").addEventListener("change", reloadHistory);
let historySearchTimer = null;
$("historySearch").addEventListener("input", () => {
  clearTimeout(historySearchTimer);
  historySearchTimer = setTimeout(reloadHistory, 350);
});
$("historySelectAll").addEventListener("change", (e) => {
  for (const id of historyShownIds) {
    if (e.target.checked) historySelected.add(id);
    else historySelected.delete(id);
  }
  document.querySelectorAll(".historyPick").forEach((c) => { c.checked = e.target.checked; });
  updateHistorySelection();
});
$("historyBody").addEventListener("click", (e) => {
  const pick = e.target.closest(".historyPick");
  if (pick) {
    const id = Number(pick.value);
    if (pick.checked) historySelected.add(id);
    else historySelected.delete(id);
    updateHistorySelection();
    return;   // ticking a row doesn't open it
  }
  if (e.target.closest(".ota-check-col")) return;
  const row = e.target.closest("tr[data-id]");
  if (row) openRelease(Number(row.dataset.id));
});
$("historyDeleteBtn").addEventListener("click", async () => {
  const ids = [...historySelected].sort((a, b) => a - b);
  if (!ids.length) return;
  const shown = ids.map((id) => historySeq.get(id) ?? id).sort((a, b) => a - b);
  if (!confirm(`Delete ${ids.length} release record${ids.length > 1 ? "s" : ""} (#${shown.join(", #")})?\n\n` +
    "Only the records go - hubs and units keep the firmware they run. A hub still downloading one of these " +
    "will fail the download and stay on its current firmware. This can't be undone.")) return;
  $("historyDeleteBtn").disabled = true;
  try {
    const r = await api("/ota/releases/delete", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids })
    });
    if (ids.includes(currentReleaseId)) {
      clearInterval(pollTimer);
      currentReleaseId = null;
      $("progressCard").hidden = true;
    }
    historySelected.clear();
    historySeq.clear();   // the numbers after them move up
    showPageError("");
    await loadHistory();
    $("historyStatus").textContent = `Deleted ${r.deleted} release record${r.deleted === 1 ? "" : "s"}.`;
  } catch (err) {
    showPageError(`Couldn't delete: ${err.message}`);
    updateHistorySelection();
  }
});
