// Which farms an OTA image may go to - ONE rule for the server and the
// admin page. This file is copied byte for byte to public/js/ota-targets.js
// (test/otaTargets.test.js fails if the two differ): the page lists exactly
// the farms the server will accept, and the server refuses exactly the
// farms the page leaves out. No imports - it runs in both places.
//
// Boards: V1 = ESP32 (chip 0), V2 and V3 = ESP32-S3 (chip 9).
//   - A hub image goes only to hubs of its board (hub's health "board").
//   - A motor-node image goes only to farms with a motor unit of its board
//     (each unit's own status "board"). A farm whose motor units are all
//     another board is left out. A motor unit of the same chip but another
//     board (V2 vs V3) blocks the farm - a V2 unit on 1.0.7 or older doesn't
//     check the board label and would drive STOP on the wrong pin. A unit of
//     the other chip on the same farm refuses the image itself (wrong_board),
//     so a mixed V1 + V2 farm can take each image - only the matching units
//     install it. Units that never said their board (old firmware) count as
//     unknown: the farm stays in and each unit checks the chip itself.
//   - Every other unit (valve, butterfly, filter backwash, DC valve, water
//     level) is built for the V1 board (ESP32) only.

export const OTA_PRODUCTS = ["hub", "motor-node", "valve", "butterfly-valve", "filter-backwash", "dc-valve", "water-level"];
export const OTA_BOARD_CHIP = { v1: 0, "v2-s3": 9, "v3-s3": 9 };
export const OTA_BOARD_SHORT = { v1: "V1", "v2-s3": "V2 (S3)", "v3-s3": "V3 (S3)" };

// The count in a farm's units ({ motorNodes, valves, ... } - farmUnits.js)
// that a node product goes to.
export const OTA_UNIT_KEY = {
  "motor-node": "motorNodes",
  valve: "valves",
  "butterfly-valve": "butterflyValves",
  "filter-backwash": "backwash",
  "dc-valve": "dcValves",
  "water-level": "levels"
};
export const OTA_UNIT_WORD = {
  "motor-node": ["motor unit", "motor units"],
  valve: ["valve unit", "valve units"],
  "butterfly-valve": ["butterfly valve unit", "butterfly valve units"],
  "filter-backwash": ["filter backwash unit", "filter backwash units"],
  "dc-valve": ["DC valve unit", "DC valve units"],
  "water-level": ["water level unit", "water level units"]
};

const known = (b) => Object.prototype.hasOwnProperty.call(OTA_BOARD_CHIP, b);
const isNode = (p) => p !== "hub";

// The boards the units of this product on this farm are on - the motor
// units' own reports; every other unit is a V1 board.
export function unitBoards(farm, product) {
  if (product === "motor-node") return [...new Set((farm?.motorNodeBoards || []).filter(known))].sort();
  return ["v1"];
}

// Can this product be built for this board at all? Only motor units come
// in V2/V3; the hub in all three.
export function imageBoardProblem(product, board) {
  if (!known(board)) return "Can't tell which board this image is for - rebuild it from the current repo";
  if (isNode(product) && product !== "motor-node" && board !== "v1") {
    return "This image is built for an ESP32-S3 board - these units are V1 (ESP32) only - rebuild it with the esp32dev build";
  }
  return null;
}

// { ok, why, note } for one farm. why: the reason it is left out.
// note: shown next to an eligible farm (only some of its units take it).
export function farmTargetCheck(farm, product, board) {
  const bad = imageBoardProblem(product, board);
  if (bad) return { ok: false, why: bad, note: null };
  if (!isNode(product)) {
    if (known(farm?.board) && farm.board !== board) {
      return { ok: false, why: `has a ${OTA_BOARD_SHORT[farm.board]} hub`, note: null };
    }
    return { ok: true, why: null, note: known(farm?.board) ? null : "hub board unknown - the hub checks the chip itself" };
  }
  const key = OTA_UNIT_KEY[product];
  if (!key) return { ok: false, why: "unknown product", note: null };
  // An old server without unit counts: no count to go by.
  if (farm?.units && !(Number(farm.units[key] || 0) > 0)) {
    return { ok: false, why: `has no ${OTA_UNIT_WORD[product][0]}`, note: null };
  }
  const boards = unitBoards(farm, product);
  if (boards.length === 0) return { ok: true, why: null, note: "unit board unknown - each unit checks it itself" };
  const sameChipOther = boards.filter((b) => b !== board && OTA_BOARD_CHIP[b] === OTA_BOARD_CHIP[board]);
  if (sameChipOther.length) {
    return { ok: false, why: `has a ${sameChipOther.map((b) => OTA_BOARD_SHORT[b]).join(" + ")} ${OTA_UNIT_WORD[product][0]}`, note: null };
  }
  if (!boards.includes(board)) {
    return { ok: false, why: `its ${OTA_UNIT_WORD[product][1]} are ${boards.map((b) => OTA_BOARD_SHORT[b]).join(" + ")}`, note: null };
  }
  const others = boards.filter((b) => b !== board);
  return {
    ok: true, why: null,
    note: others.length ? `only its ${OTA_BOARD_SHORT[board]} units take it (${others.map((b) => OTA_BOARD_SHORT[b]).join(" + ")} units keep theirs)` : null
  };
}
