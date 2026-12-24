import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import mqtt from "mqtt";
import {
  bridgeConnectOptions,
  isSessionReplay,
  SESSION_REPLAY_WINDOW_MS,
  SESSION_REPLAY_MIN_AGE_MS
} from "../src/bridge/sessionReplay.js";

test("the bridge connects with a persistent session under its fixed client id", () => {
  const o = bridgeConnectOptions({ username: "bridge-user", password: "pw" });
  assert.equal(o.clean, false);
  assert.equal(o.clientId, "bridge-user");
  assert.equal(o.username, "bridge-user");
  assert.equal(o.password, "pw");
  assert.equal(o.reconnectPeriod, 5000);
});

test("a message the broker kept while the bridge was away is a session replay", () => {
  const now = 1_800_000_000_000;
  const resumed = now - 5_000;
  const old = { event: 3, ts: Math.floor((now - 10 * 60 * 1000) / 1000) };
  assert.equal(isSessionReplay(old, resumed, now), true);
});

test("a fresh message right after the reconnect is live", () => {
  const now = 1_800_000_000_000;
  assert.equal(isSessionReplay({ ts: Math.floor(now / 1000) - 5 }, now - 2_000, now), false);
  // just under the age limit
  assert.equal(isSessionReplay({ ts: Math.floor((now - SESSION_REPLAY_MIN_AGE_MS + 2000) / 1000) }, now - 2_000, now), false);
});

test("no replay without a resumed session, or once its window has passed", () => {
  const now = 1_800_000_000_000;
  const old = { ts: Math.floor((now - 3600_000) / 1000) };
  assert.equal(isSessionReplay(old, 0, now), false);                                  // clean / new session
  assert.equal(isSessionReplay(old, now - SESSION_REPLAY_WINDOW_MS, now), false);      // window over
  assert.equal(isSessionReplay(old, now - SESSION_REPLAY_WINDOW_MS + 1, now), true);
});

test("a message that can't say its age is treated as live", () => {
  const now = 1_800_000_000_000;
  const resumed = now - 1_000;
  for (const p of [null, undefined, "x", 5, [], {}, { ts: 0 }, { ts: -1 }, { ts: "abc" }, { ts: null },
                   { ts: Math.floor((now - 3600_000) / 1000), time_synced: false }]) {
    assert.equal(isSessionReplay(p, resumed, now), false, JSON.stringify(p));
  }
  // time_synced true / absent with an old ts: a replay
  assert.equal(isSessionReplay({ ts: Math.floor((now - 3600_000) / 1000), time_synced: true }, resumed, now), true);
});

// Against a real MQTT broker (aedes) with the real mqtt.js client: an alert
// published while the bridge is away reaches it when it reconnects - with
// the bridge's options; with a clean session it is lost (the old behaviour).
// Needs aedes, which is not a dependency of the server: set AEDES_MODULE to
// its entry file (e.g. .../node_modules/aedes/aedes.js) to run it.
const AEDES = process.env.AEDES_MODULE;
test("real broker: an alert sent during a bridge restart is delivered after it (clean session: lost)", { skip: !AEDES && "set AEDES_MODULE to run it" }, async () => {
  const mod = await import(AEDES);
  const Aedes = mod.default ?? mod.Aedes;   // aedes 0.x / 2.x
  const broker = typeof Aedes.createBroker === "function" ? await Aedes.createBroker() : Aedes();
  const server = net.createServer(broker.handle);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `mqtt://127.0.0.1:${server.address().port}`;
  const opts = (clean) => ({ ...bridgeConnectOptions({ username: clean ? "bridge-clean" : "bridge-test", password: "pw" }), clean, reconnectPeriod: 0 });
  const connect = (o) => new Promise((resolve, reject) => {
    const c = mqtt.connect(url, o);
    c.once("connect", (ack) => resolve({ c, ack }));
    c.once("error", reject);
  });
  const end = (c) => new Promise((r) => c.end(false, {}, r));
  const ALERT = "farm/0001/HUB_1/motor/1/status";
  try {
    for (const clean of [false, true]) {
      const got = [];
      let { c } = await connect(opts(clean));
      await new Promise((r, j) => c.subscribe("farm/+/#", { qos: 1 }, (e) => (e ? j(e) : r())));
      await end(c);                                                    // the bridge restarts...
      const { c: hub } = await connect({ clientId: "hub", clean: true, reconnectPeriod: 0 });
      await new Promise((r) => hub.publish(ALERT, JSON.stringify({ event: 3, fault: 1, ts: 1 }), { qos: 1 }, r));        // alert (QoS 1)
      await new Promise((r) => hub.publish(ALERT, JSON.stringify({ state: 1, ts: 1 }), { qos: 0 }, r));                  // status (QoS 0)
      await end(hub);
      const again = await connect(opts(clean));                       // ...and is back
      again.c.on("message", (t, m) => got.push(JSON.parse(m.toString())));
      if (clean) await new Promise((r, j) => again.c.subscribe("farm/+/#", { qos: 1 }, (e) => (e ? j(e) : r())));
      await new Promise((r) => setTimeout(r, 300));
      await end(again.c);
      const alerts = got.filter((p) => p.event !== undefined);
      if (!clean) {
        assert.equal(again.ack.sessionPresent, true, "broker kept the bridge's session");
        assert.equal(alerts.length, 1, "the alert sent while the bridge was away arrived");
      } else {
        assert.equal(alerts.length, 0, "clean session: the alert is lost (the old behaviour)");
      }
    }
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => broker.close(r));
  }
});
