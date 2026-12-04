// Keeps every Irrigo app login's farms (TBMQ credential "app-<phone>-<instance>")
// in step with that phone's farm list (Firestore phoneIndex/<phone>.farms).
//
// The app fetches its login once and keeps it, and the rules are fixed when
// the login is issued - so a farm enabled for a phone later never reached
// it (a farm-0001 user's login could read only farm/0002, TBMQ
// refused ~6500 subscriptions a day and the app showed no live status), and
// a user disabled or removed from a farm kept reading - and commanding - it.
//
// Rules: a phone's ENABLED farms (same as routes/provisionApp.js). A phone
// with none left (removed everywhere, or no phoneIndex entry) is locked to
// nothing. A phone whose farm list can't be read is left as it is - never a
// change on a read error.

import { appAuthRules, lockedAuthRules } from "./mqttAuthRules.js";

const APP_NAME = /^app-(\d{10})-/;

/** The phone a credential name belongs to, or null if it isn't an app login. */
export function phoneOfAppCredential(name) {
  const m = APP_NAME.exec(name || "");
  return m ? m[1] : null;
}

/** phoneIndex farms map -> the rules its app logins should have. */
export function rulesForPhoneFarms(farms) {
  const ids = Object.entries(farms && typeof farms === "object" ? farms : {})
    .filter(([, e]) => e && e.enabled)
    .map(([id]) => id)
    .sort();
  return ids.length ? appAuthRules(ids) : lockedAuthRules();
}

export const sameRules = (a, b) =>
  JSON.stringify([a?.pubAuthRulePatterns || [], a?.subAuthRulePatterns || []]) ===
  JSON.stringify([b?.pubAuthRulePatterns || [], b?.subAuthRulePatterns || []]);

/**
 * One pass over every app login. deps (injected for tests):
 *   listPage(page) -> { data: [short], hasNext }
 *   getFull(id) -> full credential (credentialsValue JSON string)
 *   phoneFarms(phone) -> farms map, or null if the phone has no entry (throws on a read error)
 *   update(fullCred, rules), disconnect(clientId) -> bool
 * apply=false only reports. Returns { changed: [{name, from, to}], unchanged, errors }.
 */
export async function syncAppRules(deps, { apply = false, disconnect = true, log = () => {} } = {}) {
  const out = { changed: [], unchanged: 0, errors: 0 };
  const farmsCache = new Map();
  for (let page = 0; ; page++) {
    const data = await deps.listPage(page);
    for (const short of data.data || []) {
      const phone = phoneOfAppCredential(short.name);
      if (!phone || short.credentialsType !== "MQTT_BASIC") continue;
      try {
        if (!farmsCache.has(phone)) farmsCache.set(phone, await deps.phoneFarms(phone));
        const want = rulesForPhoneFarms(farmsCache.get(phone));
        const cred = await deps.getFull(short.id?.id || short.id);
        const value = JSON.parse(cred.credentialsValue || "{}");
        const current = value.authRules || {};
        if (sameRules(current, want)) { out.unchanged++; continue; }
        out.changed.push({ name: cred.name, from: current.subAuthRulePatterns || [], to: want.subAuthRulePatterns });
        log(`${apply ? "UPDATE" : "WOULD UPDATE"}  ${cred.name}  sub ${JSON.stringify(current.subAuthRulePatterns || [])} -> ${JSON.stringify(want.subAuthRulePatterns)}`);
        if (!apply) continue;
        await deps.update(cred, want);
        if (disconnect) {
          const kicked = await deps.disconnect(value.clientId || cred.name).catch(() => false);
          if (kicked) log(`    disconnected ${value.clientId || cred.name} - it reconnects with the new rules`);
        }
      } catch (err) {
        out.errors++;
        log(`SKIP  ${short.name}: ${err.message}`);
      }
    }
    if (data.hasNext === false || !data.data || data.data.length === 0) break;
  }
  return out;
}
