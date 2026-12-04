import { app } from "./app.js";
import { config } from "./config.js";
import { syncAppRules } from "./appRulesSync.js";
import { listCredentialsPage, getCredentialsById, updateCredentialAuthRules, disconnectClient } from "./tbmqClient.js";
import { db } from "./firebaseAdmin.js";

app.listen(config.port, "0.0.0.0", () => {
  console.log(`farmbuddie provisioning API listening on :${config.port}`);
});

// Every 15 min: each Irrigo app login's farms follow its phone's farm list
// (see appRulesSync.js) - a farm enabled for a user reaches their app, a
// user disabled / removed loses access. Only changed logins are touched.
// Off until APP_RULES_SYNC=1 is set on provision-api (after checking
// `node scripts/applyMqttAuthRules.js --from-phone-index` - a dry run).
const APP_RULES_SYNC_MS = 15 * 60 * 1000;
if (process.env.APP_RULES_SYNC === "1") {
  let running = false;
  const runSync = async () => {
    if (running) return;
    running = true;
    try {
      const r = await syncAppRules({
        listPage: (p) => listCredentialsPage(p),
        getFull: (id) => getCredentialsById(id),
        phoneFarms: async (phone) => {
          const snap = await db.collection("phoneIndex").doc(phone).get();
          return snap.exists ? (snap.data().farms || {}) : null;
        },
        update: (cred, rules) => updateCredentialAuthRules(cred, rules),
        disconnect: (clientId) => disconnectClient(clientId)
      }, { apply: true, disconnect: true, log: (m) => console.log(`[app-rules] ${m}`) });
      if (r.changed.length || r.errors) console.log(`[app-rules] ${r.changed.length} updated, ${r.unchanged} correct, ${r.errors} skipped`);
    } catch (err) {
      console.error("[app-rules] sync failed:", err.message);
    } finally {
      running = false;
    }
  };
  setTimeout(runSync, 60 * 1000);
  setInterval(runSync, APP_RULES_SYNC_MS);
}
