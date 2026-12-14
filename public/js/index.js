import { auth, db } from "/js/firebase-init.js";
import {
  collection,
  query,
  where,
  getCountFromServer
} from "https://www.gstatic.com/firebasejs/12.8.0/firebase-firestore.js";
import { NODE_TYPES } from "/js/node-types.js";
import {
  onAuthStateChanged,
  signOut
} from "https://www.gstatic.com/firebasejs/12.8.0/firebase-auth.js";

import { icon, renderPager } from "/js/records-ui.js";
import {
  startDataStore,
  warmDataStore,
  getFarmers,
  getDistributors,
  subscribe
} from "/js/data-store.js";

/* ================= AUTH ================= */
// Dashboard used to run its own one-shot getDocs() over the whole farmers
// and distributors collections every time this page loaded - shares the
// same realtime, cached listeners data-store.js already keeps open for
// analytics.js/controller-database.js instead, so navigating back to the
// Dashboard doesn't re-read either collection from scratch.
onAuthStateChanged(auth, (user) => {
  if (!user) {
    window.location.replace("/login.html");
    return;
  }

  startDataStore(PAGE_DATA);
  renderDashboard();
  renderStock();
});

document.getElementById("logoutBtn")?.addEventListener("click", () => {
  signOut(auth).then(() => window.location.replace("/login.html"));
});

/* ================= GLOBAL STATE ================= */
let allFarmers = [];
let allDistributors = [];
let panelData = [];
// The side panel's list - the same card rows and pager as the Farmer /
// Distributor Database pages (records.css, records-ui.js).
const PANEL_PAGE_SIZE = 8;
let panelMode = "farmer";   // or "distributor"
let panelPage = 1;
let panelShown = [];

/* ================= RENDER DASHBOARD ================= */
// Synchronous now - reads the already-live, already-cached arrays
// data-store.js's onSnapshot listeners maintain, instead of each call
// re-fetching the whole collection. Runs once on load and again on every
// store update (new farmer/distributor added elsewhere, status changed, ...).
function renderDashboard() {

  /* ========= FARMERS ========= */
  let total = 0, active = 0, inactive = 0, simExpiry = 0;

  const today = new Date();
  const limit = new Date();
  limit.setDate(today.getDate() + 30);

  allFarmers = [...getFarmers()].sort((a, b) =>
    (a.farmBuddieId || "").localeCompare(
      b.farmBuddieId || "",
      undefined,
      { numeric: true }
    )
  );

  allFarmers.forEach(f => {
    total++;
    if (f.status === "active") active++;
    if (f.status === "inactive") inactive++;

    if (f.sim?.activationDate) {
      const start = new Date(f.sim.activationDate);
      const end = new Date(start);
      end.setFullYear(end.getFullYear() + 1);
      if (end >= today && end <= limit) simExpiry++;
    }
  });

  document.getElementById("totalFarmers").textContent = total;
  document.getElementById("activeCount").textContent = active;
  document.getElementById("inactiveCount").textContent = inactive;
  document.getElementById("simExpiryCount").textContent = simExpiry;

  /* ========= DISTRIBUTORS ========= */
  let totalDist = 0, activeDist = 0, inactiveDist = 0;

  allDistributors = getDistributors();

  allDistributors.forEach(dist => {
    totalDist++;
    if (dist.status === "active") activeDist++;
    if (dist.status === "inactive") inactiveDist++;
  });

  document.getElementById("totalDistributors").textContent = totalDist;
  document.getElementById("activeDistributorCount").textContent = activeDist;
  document.getElementById("inactiveDistributorCount").textContent = inactiveDist;

  attachCardClicks();
}

/* ================= STOCK ================= */
// Hub controllers and each node type: how many are free to give a farm
// ("available") of all made. Count queries - a few reads, not one per
// controller / node.
// Same icons and colours as the node types on the Production page.
const NODE_TONES = { MOTOR: "amber", SOLENOID_VALVE: "sky", BUTTERFLY_VALVE: "violet", FILTER_BACKWASH: "teal", FERTIGATION: "lime", WATER_LEVEL: "green" };
const STOCK_ROWS = [
  { name: "Hub controllers", icon: "cpu", tone: "green", col: "controllers", field: null, value: null },
  ...NODE_TYPES.map((t) => ({ name: t.name.replace(/ node$/, " nodes"), icon: t.icon, tone: NODE_TONES[t.type] || "teal", col: "nodes", field: "type", value: t.type }))
];
const shellIcon = (name) => window.FBShell?.icon(name) || "";

// The cards' icons (the shell's line icons - same set as the header and Home)
document.querySelectorAll(".fb-stat-ic[data-icon], .fb-stock-title-ic[data-icon]").forEach((el) => { el.innerHTML = shellIcon(el.dataset.icon); });

async function renderStock() {
  const grid = document.getElementById("stockGrid");
  if (!grid) return;
  const count = async (row, available) => {
    const filters = [
      ...(row.field ? [where(row.field, "==", row.value)] : []),
      ...(available ? [where("status", "==", "available")] : [])
    ];
    return (await getCountFromServer(query(collection(db, row.col), ...filters))).data().count;
  };
  try {
    const rows = await Promise.all(STOCK_ROWS.map(async (row) => {
      const [available, total] = await Promise.all([count(row, true), count(row, false)]);
      return { ...row, available, total };
    }));
    grid.innerHTML = rows.map((r) => {
      const pct = r.total ? Math.round((r.available / r.total) * 100) : 0;
      const out = r.total && !r.available ? " out" : "";     // made, but none left to give
      return `<div class="fb-stock-card${r.col === "controllers" ? " main" : ""}${out}" data-tone="${r.tone}" title="${r.available} available of ${r.total} made · ${r.total - r.available} on farms">
        <div class="fb-stat-head"><span class="fb-stat-ic" aria-hidden="true">${shellIcon(r.icon)}</span><p>${r.name}</p></div>
        <h2><span>${r.available}</span> <small>/ ${r.total}</small></h2>
        <i class="fb-stock-bar"><b style="width:${pct}%"></b></i>
      </div>`;
    }).join("");
  } catch (err) {
    console.error("Stock count error:", err);
    grid.innerHTML = `<p class="fb-stock-wait">Couldn't count the stock - ${esc(err.message)}</p>`;
  }
}

/* ================= CARD CLICK ================= */
function attachCardClicks() {

  // Farmer cards
  document.querySelectorAll(".fb-stat-card:not(.distributor-card)")
    .forEach(card => {
      card.style.cursor = "pointer";
      card.onclick = () => {
        openFarmerPanel(card.dataset.filter || "all");
      };
    });

  // Distributor cards
  document.querySelectorAll(".distributor-card")
    .forEach(card => {
      card.style.cursor = "pointer";
      card.onclick = () => {
        openDistributorPanel(card.dataset.distFilter || "all");
      };
    });
}

/* ================= FARMER PANEL ================= */
function openPanel(mode, title, placeholder, data) {
  document.getElementById("dashboardFarmerPanel").classList.remove("hidden");
  document.querySelector(".panel-header h2").textContent = title;
  const search = document.getElementById("searchInput");
  search.setAttribute("placeholder", placeholder);
  search.value = "";
  panelMode = mode;
  panelData = data;
  panelPage = 1;
  renderPanelList(panelData);
}

function openFarmerPanel(filter) {
  openPanel("farmer", "👨‍🌾 Farmer Details", "Search by Farm Buddie ID, name or mobile", applyFarmerFilter(filter));
}

function applyFarmerFilter(filter) {

  const today = new Date();
  const limit = new Date();
  limit.setDate(today.getDate() + 30);

  if (filter === "active")
    return allFarmers.filter(f => f.status === "active");

  if (filter === "inactive")
    return allFarmers.filter(f => f.status === "inactive");

  if (filter === "sim-expiry")
    return allFarmers.filter(f => {
      if (!f.sim?.activationDate) return false;
      const d = new Date(f.sim.activationDate);
      d.setFullYear(d.getFullYear() + 1);
      return d >= today && d <= limit;
    });

  return allFarmers;
}

/* ================= DISTRIBUTOR PANEL ================= */
function openDistributorPanel(filter) {
  openPanel("distributor", "🏢 Distributor Details", "Search by Distributor ID, name or mobile", applyDistributorFilter(filter));
}

function applyDistributorFilter(filter) {

  if (filter === "active")
    return allDistributors.filter(d => d.status === "active");

  if (filter === "inactive")
    return allDistributors.filter(d => d.status === "inactive");

  return allDistributors;
}


/* ================= PANEL LIST ================= */
function farmerRow(f, i) {
  const active = f.status !== "inactive";
  return `<article class="rx-row" data-tone="${active ? "green" : "grey"}" style="animation-delay:${Math.min(i, 12) * 18}ms">
    <div class="rx-id"><b>${esc(f.farmBuddieId || "-")}</b>${f.controller?.variant ? `<span class="rx-tag" data-tone="blue">${esc(f.controller.variant)}</span>` : ""}</div>
    <div class="rx-main">
      <div class="rx-name">${esc(f.name || "-")}<em>${esc(f.farmDetails?.location || f.address || "")}</em></div>
      <div><small>Mobile</small><span class="rx-mono">${esc(f.primaryMobile || "-")}</span></div>
    </div>
    <div class="rx-side">
      <span class="rx-tag" data-tone="${active ? "green" : "red"}">${active ? "Active" : "Inactive"}</span>
      ${f.id ? `<button type="button" class="rx-icon" data-view="/admin/farmer-view.html?id=${encodeURIComponent(f.id)}" title="View" aria-label="View ${esc(f.farmBuddieId || "")}">${icon("eye")}</button>` : ""}
    </div>
  </article>`;
}

function distributorRow(d, i) {
  const active = d.status !== "inactive";
  return `<article class="rx-row" data-tone="${active ? "green" : "grey"}" style="animation-delay:${Math.min(i, 12) * 18}ms">
    <div class="rx-id"><b>${esc(d.distributorId || "-")}</b></div>
    <div class="rx-main">
      <div class="rx-name">${esc(d.name || "-")}<em>${esc(d.address || d.city || "")}</em></div>
      <div><small>Mobile</small><span class="rx-mono">${esc(d.primaryMobile || "-")}</span></div>
    </div>
    <div class="rx-side">
      <span class="rx-tag" data-tone="${active ? "green" : "red"}">${active ? "Active" : "Inactive"}</span>
      ${d.id ? `<button type="button" class="rx-icon" data-view="/admin/distributor-view.html?id=${encodeURIComponent(d.id)}" title="View" aria-label="View ${esc(d.distributorId || "")}">${icon("eye")}</button>` : ""}
    </div>
  </article>`;
}

function renderPanelList(data) {
  panelShown = data;
  const pages = Math.max(1, Math.ceil(data.length / PANEL_PAGE_SIZE));
  panelPage = Math.min(Math.max(1, panelPage), pages);
  const start = (panelPage - 1) * PANEL_PAGE_SIZE;
  const slice = data.slice(start, start + PANEL_PAGE_SIZE);
  const what = panelMode === "farmer" ? "farmers" : "distributors";
  const row = panelMode === "farmer" ? farmerRow : distributorRow;
  document.getElementById("panelList").innerHTML = slice.length
    ? slice.map(row).join("")
    : `<div class="rx-empty">${icon("inbox")}<p>No ${what} found</p></div>`;
  document.getElementById("panelCount").textContent = data.length
    ? `Showing ${start + 1}–${start + slice.length} of ${data.length} ${what}` : "";
  renderPager(document.getElementById("panelPager"), panelPage, pages);
}

document.getElementById("panelPager")?.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-page]");
  if (!b || b.disabled) return;
  panelPage = Number(b.dataset.page);
  renderPanelList(panelShown);
  document.querySelector("#dashboardFarmerPanel .panel-table-wrapper")?.scrollTo({ top: 0, behavior: "smooth" });
});

document.getElementById("panelList")?.addEventListener("click", (e) => {
  const v = e.target.closest("[data-view]");
  if (v) window.location.href = v.dataset.view;
});

/* ================= SEARCH ================= */
document.getElementById("searchInput")?.addEventListener("input", (e) => {
  const v = e.target.value.trim().toLowerCase();
  const id = panelMode === "farmer" ? "farmBuddieId" : "distributorId";
  panelPage = 1;
  renderPanelList(!v ? panelData : panelData.filter((x) =>
    x[id]?.toLowerCase().includes(v) || x.name?.toLowerCase().includes(v) || x.primaryMobile?.includes(v)));
});

/* ================= CLOSE PANEL ================= */
document.getElementById("closePanelBtn")?.addEventListener("click", () => {
  document.getElementById("dashboardFarmerPanel")
    .classList.add("hidden");
});

/* ================= INSTANT FIRST PAINT ================= */
// The last data this browser saw, shown while the login check and the live
// listener start (see data-store.js warmDataStore()).
const PAGE_DATA = ["farmers", "distributors"];
subscribe(renderDashboard);
warmDataStore(PAGE_DATA);

// Record fields (typed in by whoever onboarded the farm / distributor) are
// never inserted as HTML. A declaration, so usable
// from anywhere in this file.
function esc(v) { return String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch])); }
