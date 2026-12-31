/* Automation area (acres) of a farm, and Farm Buddie's totals over all farms -
 * one definition shared by onboarding, Add Farm and Edit (form field), Farmer
 * View / MCU-Controller panel, Farmer Database + Excel, the PDFs and the
 * Dashboard.
 *
 * Stored on the farm doc as farmers/<id>.farmDetails.automationAcres, a
 * number (2.5 = 2 acres 50 cents). Farms saved before this have none: they
 * show "-" and are listed as "not entered" until somebody edits them. */
import { VALVE_FIELDS } from "/js/valve-config.js";

export const ACRES_LABEL = "Automation Area (acres)";
export const ACRES_ASK = "Please enter the Automation Area in acres, for example 2.5";

const MAX_WHOLE_DIGITS = 4;

/* What may stay in the box while typing: digits, one point, two decimals (cents). */
export function cleanAcres(text) {
  const t = String(text ?? "").replace(/,/g, ".").replace(/[^\d.]/g, "");
  const at = t.indexOf(".");
  if (at < 0) return t.slice(0, MAX_WHOLE_DIGITS);
  return `${t.slice(0, at).slice(0, MAX_WHOLE_DIGITS)}.${t.slice(at + 1).replace(/\./g, "").slice(0, 2)}`;
}

/* "2.5" -> 2.5; nothing, zero or not a number -> null. */
export function parseAcres(text) {
  const n = Number(cleanAcres(text));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

/* The farm's acres, or null when they were never entered. */
export function acresOf(farm) {
  const v = farm?.farmDetails?.automationAcres;
  return v === undefined || v === null || v === "" ? null : parseAcres(v);
}

export const fmtAcres = (n) => Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 });
export function acresText(farm) {
  const a = acresOf(farm);
  return a === null ? "-" : `${fmtAcres(a)} acre${a === 1 ? "" : "s"}`;
}

/* ================= FORM ================= */

/* Puts the field into the form, right after Farm Location. Call once on page load. */
export function mountAcresField({ required = true } = {}) {
  const after = document.getElementById("farmLocation")?.closest(".fb-field");
  if (!after || document.getElementById("automationAcres")) return;
  after.insertAdjacentHTML("afterend", `
    <div class="fb-field">
      <label for="automationAcres">${ACRES_LABEL}${required ? " *" : ""}</label>
      <input type="text" id="automationAcres" inputmode="decimal" autocomplete="off" placeholder="e.g. 2.5 (2 acres 50 cents)">
    </div>`);
  const box = document.getElementById("automationAcres");
  box.addEventListener("input", () => {
    const v = cleanAcres(box.value);
    if (v !== box.value) box.value = v;
  });
}

export const readAcres = () => parseAcres(document.getElementById("automationAcres")?.value);

export function fillAcres(farm) {
  const box = document.getElementById("automationAcres");
  if (box) box.value = acresOf(farm) ?? "";
}

/* ================= TOTALS ================= */

const count = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : 0; };
const toMs = (t) => (t?.toMillis ? t.toMillis() : t?.seconds ? t.seconds * 1000 : (Date.parse(t) || 0));
const istYear = (ms) => new Date(ms + 330 * 60000).getUTCFullYear();

/* The year a farm was automated: its warranty start (= installation) date, or
 * the day it was added here - the earlier of the two. So an old farm typed in
 * later counts in its own year, and a new controller (new warranty) years
 * later doesn't move the farm. null when the record has neither. */
export function automationYear(farm, nowMs = Date.now()) {
  const years = [];
  const w = /^(\d{4})-\d{2}-\d{2}/.exec(String(farm?.controller?.warranty?.start || ""));
  if (w) years.push(Number(w[1]));
  const added = toMs(farm?.createdAt);
  if (added) years.push(istYear(added));
  const ok = years.filter((y) => y >= 2015 && y <= istYear(nowMs) + 1);   // a mistyped date
  return ok.length ? Math.min(...ok) : null;
}

const personOf = (f) => f.identityId || f.aadhaarNumber || f.id;

/* Everything Farm Buddie has automated: all farms, also ones switched off
 * later. A farmer with two farms is one farmer, counted in the year of the
 * first; the years add up to the whole. */
export function automationTotals(farms, nowMs = Date.now()) {
  const empty = () => ({ farms: 0, farmers: 0, acres: 0, motors: 0, valves: 0 });
  const total = { ...empty(), noAcres: 0, valveTypes: VALVE_FIELDS.map(({ key, label }) => ({ key, label, count: 0 })) };
  const byYear = new Map();
  const seen = new Set();
  const dated = farms.map((f) => ({ f, year: automationYear(f, nowMs) }))
    .sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999));
  for (const { f, year } of dated) {
    if (!byYear.has(year)) byYear.set(year, { year, ...empty() });
    const acres = acresOf(f);
    if (acres === null) total.noAcres++;
    const motors = count(f.motorConfig?.motorCount);
    let valves = 0;
    for (const t of total.valveTypes) {
      const n = count(f.valveConfig?.[t.key]);
      t.count += n;
      valves += n;
    }
    const newFarmer = !seen.has(personOf(f));
    seen.add(personOf(f));
    for (const row of [total, byYear.get(year)]) {
      row.farms++;
      if (newFarmer) row.farmers++;
      row.acres = Math.round((row.acres + (acres || 0)) * 100) / 100;
      row.motors += motors;
      row.valves += valves;
    }
  }
  // Newest year first; farms without any date at the end.
  total.years = [...byYear.values()].sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
  return total;
}
