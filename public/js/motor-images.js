// The picture on a motor card in the admin device view - the same seven the
// Irrigo app offers (its ui/components/MotorImages.kt): three pump pictures
// (a still while stopped, an animated GIF while running) and an air
// compressor in three colours and a borewell pump, drawn here as SVG the way
// the app draws them (flywheel turning and air puffing / water pouring while
// running). Double-click a motor's picture to pick another. The choice is
// kept in this browser, per farm and motor - as the app keeps it per phone.

const PUMP = (stopped, running, scale = 1) => ({ stopped: `/assets/motors/${stopped}`, running: `/assets/motors/${running}`, scale });

export const MOTOR_IMAGES = [
  { key: "pump_green", label: "Pump (green)", ...PUMP("pumpoff.png", "pumpon.gif", 1.15) },
  { key: "pump_blue", label: "Pump (blue)", ...PUMP("pumpoff2.png", "pumpon2.gif", 1.3) },
  { key: "pump_3", label: "Pump", ...PUMP("pump3.webp", "pumpon3.gif") },
  { key: "compressor", label: "Compressor", draw: (r) => compressorSvg(r, "silver") },
  { key: "compressor_blue", label: "Compressor (blue)", draw: (r) => compressorSvg(r, "blue") },
  { key: "compressor_red", label: "Compressor (red)", draw: (r) => compressorSvg(r, "red") },
  { key: "borewell", label: "Borewell pump", draw: (r) => borewellSvg(r) }
];

const byKey = (k) => MOTOR_IMAGES.find((m) => m.key === k);

/** Motor 1 green, Motor 2 blue, Motor 3-4 the third pump - as the app. */
export function defaultMotorImage(motorNum) {
  return motorNum === 1 ? "pump_green" : motorNum === 2 ? "pump_blue" : "pump_3";
}

// ---- the choice, per farm and motor, in this browser ----
const storeKey = (farmId) => `fb.motorImages.${farmId}`;
function readChoices(farmId) {
  try { return JSON.parse(localStorage.getItem(storeKey(farmId)) || "{}") || {}; } catch { return {}; }
}
export function motorImageFor(farmId, motorNum) {
  const k = farmId ? readChoices(farmId)[motorNum] : null;
  return byKey(k) ? k : defaultMotorImage(motorNum);
}
function saveChoice(farmId, motorNum, key) {
  const c = readChoices(farmId);
  c[motorNum] = key;
  try { localStorage.setItem(storeKey(farmId), JSON.stringify(c)); } catch { /* private window: this visit only */ }
}

/** The picture: a still while stopped, moving while running. HTML string. */
export function motorImageHtml(key, running, alt = "Motor") {
  const img = byKey(key) || byKey("pump_3");
  if (img.draw) return `<span class="motor-pic" role="img" aria-label="${alt}">${img.draw(running)}</span>`;
  const style = img.scale !== 1 ? ` style="transform:scale(${img.scale})"` : "";
  return `<img class="motor-pic" src="${running ? img.running : img.stopped}" alt="${alt}"${style}>`;
}

/**
 * The picker: a popup right next to the picture that was double-clicked
 * ([anchor]), every picture (still) with the current one marked; a click
 * saves it and calls onPicked(key). Only one open at a time; it closes on a
 * pick, a click outside it, Close / X or Esc.
 */
let openPicker = null;
export function closeMotorImagePicker() {
  openPicker?.();
  openPicker = null;
}
export function openMotorImagePicker(farmId, motorNum, motorName, onPicked, anchor = null) {
  closeMotorImagePicker();
  const current = motorImageFor(farmId, motorNum);
  const backdrop = document.createElement("div");
  backdrop.className = "motor-pic-backdrop";
  const pop = document.createElement("div");
  pop.className = "motor-pic-modal";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", `Picture for ${motorName}`);
  pop.innerHTML = `
      <div class="motor-pic-head"><h3>Picture for ${motorName}</h3><button type="button" class="motor-pic-x" data-close aria-label="Close">×</button></div>
      <div class="motor-pic-grid">
        ${MOTOR_IMAGES.map((m) => `
          <button type="button" class="motor-pic-option${m.key === current ? " selected" : ""}" data-key="${m.key}">
            <span class="motor-pic-box">${motorImageHtml(m.key, false, m.label)}</span>
            <span class="motor-pic-label">${m.label}</span>
          </button>`).join("")}
      </div>
      <p class="motor-pic-note">Saved in this browser for this farm.</p>`;
  document.body.appendChild(backdrop);
  document.body.appendChild(pop);

  // Next to the picture: to its left (the pictures sit at the cards' right
  // edge), else below it - always inside the window.
  const place = () => {
    const w = pop.offsetWidth, h = pop.offsetHeight, m = 12;
    const vw = window.innerWidth, vh = window.innerHeight;
    let left = (vw - w) / 2, top = (vh - h) / 2;
    if (anchor && anchor.isConnected) {
      const r = anchor.getBoundingClientRect();
      if (r.left - w - m >= m) { left = r.left - w - m; top = r.top + r.height / 2 - h / 2; }
      else { left = r.left + r.width / 2 - w / 2; top = r.bottom + m; if (top + h > vh - m) top = r.top - h - m; }
    }
    pop.style.left = `${Math.round(Math.max(m, Math.min(left, vw - w - m)))}px`;
    pop.style.top = `${Math.round(Math.max(m, Math.min(top, vh - h - m)))}px`;
  };
  place();

  const onKey = (e) => { if (e.key === "Escape") closeMotorImagePicker(); };
  const onResize = () => place();
  openPicker = () => {
    backdrop.remove(); pop.remove();
    document.removeEventListener("keydown", onKey);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("scroll", onResize, true);
  };
  backdrop.addEventListener("click", closeMotorImagePicker);
  pop.addEventListener("click", (e) => {
    if (e.target.closest("[data-close]")) return closeMotorImagePicker();
    const opt = e.target.closest(".motor-pic-option");
    if (!opt) return;
    saveChoice(farmId, motorNum, opt.dataset.key);
    closeMotorImagePicker();
    onPicked?.(opt.dataset.key);
  });
  document.addEventListener("keydown", onKey);
  window.addEventListener("resize", onResize);
  window.addEventListener("scroll", onResize, true);
}

// ---- the compressor drawing (borewell air compressor: V-twin block, flywheel, motor, belt) ----
const FILTER_BLACK = "#26292C";
const FRAME = "#5C6268";
const PALETTES = {
  silver: { steel: "#B9C0C6", steelDark: "#7D868E", steelLight: "#DDE2E6", motor: "#2E9C94", motorDark: "#1F6F6A" },
  blue: { steel: "#6F8FB4", steelDark: "#3F5C80", steelLight: "#B4C8DE", motor: "#1F4E8C", motorDark: "#15365F" },
  red: { steel: "#C94A3C", steelDark: "#8A2C22", steelLight: "#EFA59B", motor: "#5E6B73", motorDark: "#3E474D" }
};
const rect = (fill, x, y, w, h, r = 0) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}"/>`;

function compressorSvg(running, palette) {
  const p = PALETTES[palette];
  let s = "";
  // Base frame and skid
  s += rect(FRAME, 6, 84, 88, 5, 1.5) + rect(p.steelDark, 10, 89, 6, 4, 1) + rect(p.steelDark, 84, 89, 6, 4, 1);
  // Flywheel behind the block - turns while running
  let spokes = "";
  for (let k = 0; k < 6; k++) {
    const th = (k * 60 * Math.PI) / 180;
    spokes += `<line x1="36" y1="62" x2="${(36 + Math.cos(th) * 18.5).toFixed(2)}" y2="${(62 + Math.sin(th) * 18.5).toFixed(2)}" stroke="${p.steelDark}" stroke-width="4.2" stroke-linecap="round"/>`;
  }
  s += `<circle cx="36" cy="62" r="21" fill="${p.steelLight}" stroke="${p.steelDark}" stroke-width="2.2"/>`;
  s += `<g>${spokes}${running ? `<animateTransform attributeName="transform" type="rotate" from="0 36 62" to="360 36 62" dur="0.7s" repeatCount="indefinite"/>` : ""}</g>`;
  // Belt from the motor pulley to the flywheel
  s += `<line x1="36" y1="41.5" x2="70" y2="60" stroke="${FILTER_BLACK}" stroke-width="1.6"/><line x1="36" y1="82.5" x2="70" y2="76" stroke="${FILTER_BLACK}" stroke-width="1.6"/>`;
  // Two finned cylinders in a V
  for (const [cx, tilt] of [[26, -32], [46, 32]]) {
    let fins = "";
    for (let i = 0; i < 7; i++) fins += rect(p.steelDark, cx - 9.5, 26.5 + i * 3, 19, 1.1, 0.5);
    s += `<g transform="rotate(${tilt} ${cx} 46)">${rect(p.steel, cx - 8, 24, 16, 24, 2)}${fins}${rect(p.steelLight, cx - 6, 21, 12, 4, 1.5)}</g>`;
  }
  // Head pipe arching from one cylinder head to the other
  s += `<path d="M17 25 Q36 2 55 25" fill="none" stroke="${p.steelDark}" stroke-width="6.4" stroke-linecap="round"/>`;
  s += `<path d="M17 25 Q36 2 55 25" fill="none" stroke="${p.steel}" stroke-width="4.6" stroke-linecap="round"/>`;
  for (let i = 0; i < 5; i++) {
    const x = 27 + i * 4.5, t = (x - 17) / 38, y = 25 - 46 * t * (1 - t);
    s += `<line x1="${x}" y1="${(y - 2.6).toFixed(2)}" x2="${x}" y2="${(y + 2.6).toFixed(2)}" stroke="${p.steelDark}" stroke-width="0.9"/>`;
  }
  // Air filters on the outer heads
  for (const fx of [5, 57]) s += rect(FILTER_BLACK, fx, 24, 12, 14, 3) + rect("#3B4045", fx + 2, 26, 8, 2, 1);
  // Crankcase in front
  s += rect(p.steel, 26, 50, 20, 30, 3) + rect(p.steelLight, 29, 54, 14, 10, 2) + `<circle cx="36" cy="72" r="2.2" fill="${p.steelDark}"/>` + rect(p.steelDark, 24, 78, 24, 6, 1.5);
  // Electric motor with its fan cover and terminal box
  s += rect(p.motorDark, 61, 58, 4, 20, 1) + rect(p.motor, 64, 56, 24, 24, 4);
  for (let i = 0; i < 5; i++) s += rect(p.motorDark, 66 + i * 4.5, 57, 1.2, 22, 0.6);
  s += rect(p.motor, 70, 50, 10, 7, 1.5) + `<circle cx="88" cy="68" r="11" fill="${p.motor}" stroke="${p.motorDark}" stroke-width="1.4"/>`;
  for (let i = -3; i <= 3; i++) s += `<line x1="84" y1="${68 + i * 2.6}" x2="93" y2="${68 + i * 2.6}" stroke="${p.motorDark}" stroke-width="0.9"/>`;
  s += rect(FRAME, 64, 80, 26, 4, 1);
  // Air from the filters while running: puffs drift out and fade
  if (running) {
    for (const [sx, dir] of [[11, -1], [63, 1]]) {
      for (let k = 0; k < 3; k++) {
        const begin = `${(-1.4 * k) / 3}s`;
        s += `<circle fill="#9EC9E8">` +
          `<animate attributeName="cx" values="${sx + dir * 4};${sx + dir * 16}" dur="1.4s" begin="${begin}" repeatCount="indefinite"/>` +
          `<animate attributeName="cy" values="24;10" dur="1.4s" begin="${begin}" repeatCount="indefinite"/>` +
          `<animate attributeName="r" values="2;6.5" dur="1.4s" begin="${begin}" repeatCount="indefinite"/>` +
          `<animate attributeName="opacity" values="0.75;0" dur="1.4s" begin="${begin}" repeatCount="indefinite"/></circle>`;
      }
    }
  }
  return `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">${s}</svg>`;
}

// ---- the borewell (submersible) pump drawing ----
function borewellSvg(running) {
  const WATER = "#4A90C8", RISER = "#3A78B5", CASING = "#6B7780", STEEL = "#C3CAD0", STEEL_DARK = "#808A93", SOIL_DARK = "#7A5B3E";
  let s = "";
  // Ground cut away to show the bore
  s += rect("#9A7653", 4, 44, 92, 52, 3);
  for (let i = 0; i < 4; i++) s += rect(SOIL_DARK, 8 + i * 6, 56 + i * 9, 18, 1.4, 0.7);
  for (let i = 0; i < 4; i++) s += rect(SOIL_DARK, 66 + i * 4, 52 + i * 10, 20, 1.4, 0.7);
  s += rect("#5DA343", 4, 42, 92, 4, 2);
  // Bore casing with water in it
  s += rect(CASING, 39, 38, 22, 58, 2) + rect("#3C474F", 42, 44, 16, 52) + `<rect x="42" y="62" width="16" height="34" fill="${WATER}" opacity="0.75"/>`;
  // The submersible pump: stages on top, motor below
  s += rect(STEEL, 45, 66, 10, 13, 2);
  for (let i = 0; i < 4; i++) s += rect(STEEL_DARK, 45, 68 + i * 3, 10, 0.9);
  s += rect(STEEL_DARK, 45, 79, 10, 2) + rect(STEEL, 45.5, 81, 9, 13, 2) + rect(STEEL_DARK, 47, 92, 6, 2, 1);
  // Riser pipe up out of the well, across, and down to the outlet
  s += rect(RISER, 48.5, 22, 3, 44, 1) + rect(CASING, 37, 36, 26, 4, 1.5) + rect(RISER, 48.5, 20, 36, 3, 1.5) + rect(RISER, 81.5, 20, 3, 12, 1) + rect("#2C5E91", 80.5, 30, 5, 3, 1);
  // Starter panel and cable
  s += rect("#8C969E", 8, 18, 18, 22, 2) + rect("#B4BCC2", 10, 20, 14, 9, 1.5);
  s += `<circle cx="17" cy="34" r="2.2" fill="${running ? "#3CC44A" : "#C44A3C"}"/>`;
  s += `<polyline points="17,40 17,43 44,43" fill="none" stroke="${FILTER_BLACK}" stroke-width="1.2"/><line x1="44" y1="43" x2="44" y2="80" stroke="${FILTER_BLACK}" stroke-width="0.9"/>`;
  // Water from the outlet while running
  if (running) {
    s += `<rect x="81.5" y="33" width="3" height="9" rx="1.5" fill="${WATER}" opacity="0.85"/>`;
    for (let k = 0; k < 3; k++) {
      const begin = `${(-0.9 * k) / 3}s`;
      s += `<circle fill="${WATER}">` +
        `<animate attributeName="cx" values="83;${83 + (k - 1) * 3}" dur="0.9s" begin="${begin}" repeatCount="indefinite"/>` +
        `<animate attributeName="cy" values="33;42" dur="0.9s" begin="${begin}" repeatCount="indefinite"/>` +
        `<animate attributeName="r" values="1.2;2.8" dur="0.9s" begin="${begin}" repeatCount="indefinite"/>` +
        `<animate attributeName="opacity" values="1;0" dur="0.9s" begin="${begin}" repeatCount="indefinite"/></circle>`;
    }
    s += `<ellipse cx="83" cy="42" rx="7" ry="2" fill="${WATER}" opacity="0.6"/>`;
  }
  return `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">${s}</svg>`;
}
