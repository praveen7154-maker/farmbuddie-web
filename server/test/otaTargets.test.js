import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  OTA_PRODUCTS, OTA_UNIT_KEY, OTA_BOARD_CHIP, farmTargetCheck, imageBoardProblem, unitBoards
} from "../src/bridge/otaTargets.js";
import { farmUnitCounts, unitsForProduct } from "../src/bridge/farmUnits.js";

const BOARDS = ["v1", "v2-s3", "v3-s3"];
const NODE_PRODUCTS = OTA_PRODUCTS.filter((p) => p !== "hub");

test("the page's copy of the target rule is the server's, byte for byte", () => {
  const server = readFileSync(fileURLToPath(new URL("../src/bridge/otaTargets.js", import.meta.url)), "utf8");
  const page = readFileSync(fileURLToPath(new URL("../../public/js/ota-targets.js", import.meta.url)), "utf8");
  assert.equal(page, server, "copy server/src/bridge/otaTargets.js to public/js/ota-targets.js");
});

// The fleet as it is now (OTA page screenshot, 20 Dec): farm 0002 V1 hub +
// V1 motor units, farm 0003 V2 hub + a V2 motor unit, farm 0001 V1 hub with
// no motor unit, farm 0004 old 1.0.1 hub + a motor unit that never said its board.
const FLEET = [
  { farmId: "0001", board: "v1", units: { motorNodes: 0, valves: 0 }, motorNodeBoards: [] },
  { farmId: "0002", board: "v1", units: { motorNodes: 2, valves: 1 }, motorNodeBoards: ["v1"] },
  { farmId: "0003", board: "v2-s3", units: { motorNodes: 1, valves: 0 }, motorNodeBoards: ["v2-s3"] },
  { farmId: "0004", board: null, units: { motorNodes: 1, valves: 0 }, motorNodeBoards: [] }
];
const pick = (product, board) => FLEET.filter((f) => farmTargetCheck(f, product, board).ok).map((f) => f.farmId);

test("field fleet: a V2 motor-unit image is offered to farm 0003, never farm 0002", () => {
  assert.deepEqual(pick("motor-node", "v2-s3"), ["0003", "0004"]);   // 0004: board unknown, the unit checks its chip
  assert.match(farmTargetCheck(FLEET[1], "motor-node", "v2-s3").why, /motor units are V1/);
  assert.deepEqual(pick("motor-node", "v1"), ["0002", "0004"]);
  assert.match(farmTargetCheck(FLEET[2], "motor-node", "v1").why, /motor units are V2 \(S3\)/);
  // V3: 0003's V2 unit would install it and drive STOP on the wrong pin.
  assert.deepEqual(pick("motor-node", "v3-s3"), ["0004"]);
  assert.match(farmTargetCheck(FLEET[2], "motor-node", "v3-s3").why, /has a V2 \(S3\) motor unit/);
});

test("field fleet: hub images by hub board", () => {
  assert.deepEqual(pick("hub", "v1"), ["0001", "0002", "0004"]);
  assert.deepEqual(pick("hub", "v2-s3"), ["0003", "0004"]);
  assert.deepEqual(pick("hub", "v3-s3"), ["0004"]);
});

test("field fleet: a valve image only to the farm with a valve unit; an S3 valve image to none", () => {
  assert.deepEqual(pick("valve", "v1"), ["0002"]);
  assert.deepEqual(pick("valve", "v2-s3"), []);
  assert.match(imageBoardProblem("valve", "v2-s3"), /V1 \(ESP32\) only/);
  assert.deepEqual(pick("dc-valve", "v1"), []);
  assert.deepEqual(pick("water-level", "v1"), []);
});

test("mixed farm (V1 + V2 motor units): each image goes, only the matching units take it", () => {
  const f = { farmId: "9", units: { motorNodes: 2 }, motorNodeBoards: ["v1", "v2-s3"] };
  const v2 = farmTargetCheck(f, "motor-node", "v2-s3");
  assert.equal(v2.ok, true);
  assert.match(v2.note, /only its V2 \(S3\) units take it \(V1 units keep theirs\)/);
  assert.equal(farmTargetCheck(f, "motor-node", "v1").ok, true);
  // V2 + V3 on one farm: neither S3 image (a V2 unit on 1.0.7 doesn't check the label).
  const g = { farmId: "8", units: { motorNodes: 2 }, motorNodeBoards: ["v2-s3", "v3-s3"] };
  assert.equal(farmTargetCheck(g, "motor-node", "v2-s3").ok, false);
  assert.equal(farmTargetCheck(g, "motor-node", "v3-s3").ok, false);
  assert.equal(farmTargetCheck(g, "motor-node", "v1").ok, false);
});

// Every product x image board x farm (hub board x motor unit boards x unit
// kinds): the rule never lets an image reach a farm that can't run it.
test("exhaustive: no image ever reaches a unit or hub it doesn't fit", () => {
  const unitSets = [[], ["v1"], ["v2-s3"], ["v3-s3"], ["v1", "v2-s3"], ["v1", "v3-s3"], ["v2-s3", "v3-s3"], ["v1", "v2-s3", "v3-s3"]];
  const kindSets = [{}, ...Object.values(OTA_UNIT_KEY).map((k) => ({ [k]: 1 }))];
  let cases = 0, oks = 0;
  for (const product of OTA_PRODUCTS) {
    for (const image of [...BOARDS, null, "v9"]) {
      for (const hub of [...BOARDS, null]) {
        for (const mb of unitSets) {
          for (const kinds of kindSets) {
            const f = { farmId: "x", board: hub, units: kinds, motorNodeBoards: mb };
            const c = farmTargetCheck(f, product, image);
            cases++;
            if (!c.ok) { assert.ok(c.why, "a farm left out says why"); continue; }
            oks++;
            assert.ok(OTA_BOARD_CHIP[image] !== undefined, "image board known");
            if (product === "hub") {
              assert.ok(hub === null || hub === image, `hub ${hub} got ${image}`);
              continue;
            }
            assert.ok(Number(kinds[OTA_UNIT_KEY[product]]) > 0, `${product} to a farm without one`);
            if (product === "motor-node") {
              assert.ok(mb.length === 0 || mb.includes(image), `motor image ${image} to units ${mb}`);
              assert.ok(!mb.some((b) => b !== image && OTA_BOARD_CHIP[b] === OTA_BOARD_CHIP[image]),
                `same chip, other board: ${image} to ${mb}`);
            } else {
              assert.equal(image, "v1", `${product} S3 image allowed`);
            }
          }
        }
      }
    }
  }
  assert.ok(cases > 3000 && oks > 100, `${cases} cases, ${oks} allowed`);
});

test("unit boards: motor units from their reports, every other unit V1", () => {
  assert.deepEqual(unitBoards({ motorNodeBoards: ["v2-s3", "v1", "v2-s3", "junk"] }, "motor-node"), ["v1", "v2-s3"]);
  for (const p of NODE_PRODUCTS.filter((x) => x !== "motor-node")) assert.deepEqual(unitBoards({}, p), ["v1"]);
});

test("unit counts by kind: DC valve and water level from the app's pairing and the hub's report", () => {
  const f = {
    pairedUnits: { valves: {
      A: { unitLabel: "A", valveType: "solenoid" },
      B: { unitLabel: "B" },                              // paired before kinds: solenoid
      C: { unitLabel: "C", valveType: "dc_latching" },
      D: { unitLabel: "D", valveType: "level" },
      E: { unitLabel: "E", valveType: "butterfly" },
      F: { unitLabel: "F", hasPressureSensors: true }
    } }
  };
  assert.deepEqual(farmUnitCounts(f), { motorNodes: 0, valves: 2, butterflyValves: 1, dcValves: 1, levels: 1, backwash: 1 });
  // Never synced by the app: the hub's own lists (valves + sensors snapshots).
  const g = { deviceStatus: {
    valves: { units: [{ u: 1, k: "dc" }, { u: 2, k: "dc" }, { u: 3, k: "solenoid" }, { u: 4, k: "backwash" }] },
    sensors: { units: [{ u: 5, k: "level" }] }
  } };
  assert.deepEqual(farmUnitCounts(g), { motorNodes: 0, valves: 1, butterflyValves: 0, dcValves: 2, levels: 1, backwash: 1 });
  const c = farmUnitCounts(g);
  assert.equal(unitsForProduct(c, "dc-valve"), 2);
  assert.equal(unitsForProduct(c, "water-level"), 1);
  assert.equal(unitsForProduct(c, "butterfly-valve"), 0);
  assert.equal(unitsForProduct(c, "hub"), null);
  // A DC-only farm doesn't get a solenoid valve image, and the other way round.
  const dcFarm = { farmId: "d", units: c, motorNodeBoards: [] };
  assert.equal(farmTargetCheck(dcFarm, "dc-valve", "v1").ok, true);
  assert.equal(farmTargetCheck(dcFarm, "water-level", "v1").ok, true);
  assert.equal(farmTargetCheck({ farmId: "e", units: { valves: 0, dcValves: 1 } }, "valve", "v1").ok, false);
});
