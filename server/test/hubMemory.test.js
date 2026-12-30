import test from "node:test";
import assert from "node:assert/strict";
import { memoryNote, closedBy } from "../src/bridge/hubMemory.js";

test("memory: only a V1 board before 1.0.15 gets the correction", () => {
  const h = { board: "v1", fw_version: "1.0.14", free_heap: 95744, min_free_heap: 47492, max_alloc_heap: 42996 };
  assert.equal(memoryNote(h), "   (V1 before 1.0.15 counts ~43 kB too much: really about 53 kB free, lowest 4 kB)");
  assert.equal(memoryNote({ ...h, fw_version: "1.0.15" }), "");
  assert.equal(memoryNote({ ...h, fw_version: "1.1.0" }), "");
  assert.equal(memoryNote({ ...h, board: "v2-s3" }), "");
  assert.equal(memoryNote({ ...h, fw_version: undefined }), "");
  assert.equal(memoryNote({ board: "v1", fw_version: "1.0.9" }), "");
  assert.match(memoryNote({ ...h, min_free_heap: undefined }), /about 53 kB free\)$/);
});

test("what ended the session, in words", () => {
  assert.equal(closedBy({ by: "server" }), "the server ended it");
  assert.match(closedBy({ by: "modem", code: 1 }), /other end/);
  assert.match(closedBy({ by: "modem", code: 99 }), /modem reported/);
  assert.equal(closedBy({ by: "tls", code: 0x7180 }), "damaged data received");
  assert.match(closedBy({ by: "tls", code: 0x7f00 }), /out of memory/);
  assert.match(closedBy({ by: "tls", code: 0x7200 }), /0x7200/);
  assert.equal(closedBy({ how: "ping" }), "");
});
