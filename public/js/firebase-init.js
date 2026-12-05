import { initializeApp } from "https://www.gstatic.com/firebasejs/12.8.0/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/12.8.0/firebase-auth.js";
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  memoryLocalCache
} from "https://www.gstatic.com/firebasejs/12.8.0/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyBc60gFaq3Vfrxyi53nrOWRvhXZDCOHUJM",
  authDomain: "farmbuddie-cloud.firebaseapp.com",
  projectId: "farmbuddie-cloud",
  storageBucket: "farmbuddie-cloud.firebasestorage.app",
  messagingSenderId: "127153884699",
  appId: "1:127153884699:web:4383dc1c337bcbecc532be"
};

const app = initializeApp(firebaseConfig);

export const auth = getAuth(app);

// Every admin page is a full reload (no SPA routing here), so every
// listener data-store.js opens would otherwise wait on a fresh network
// round-trip before showing anything, every single navigation - this is
// what made pages feel like "loading, then the values pop in". A
// persistent IndexedDB cache means onSnapshot can serve the last-known
// data instantly from disk the moment the page's JS runs, then reconciles
// with the server in the background - multipleTabManager so it still
// works correctly with several admin tabs/pages open at once (the normal
// way this panel gets used), instead of only the first tab getting the
// cache.
//
// Except on Safari and every iPhone / iPad browser (all Safari's engine):
// there the page left behind stays frozen in the back-forward cache still
// owning the shared IndexedDB cache, and the next page waited on it for its
// data - every admin page stuck "loading" for minutes, sometimes fine after a
// few reloads. They get an in-memory cache: each page reads its own data.
const ua = navigator.userAgent || "";
const isWebKitSafari =
  /iPhone|iPad|iPod/.test(ua) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) ||   // iPad asking for the desktop site
  (/AppleWebKit/.test(ua) && /Safari/.test(ua) && !/Chrome|Chromium|Edg|OPR|Android/.test(ua));

export const db = initializeFirestore(app, isWebKitSafari
  ? { localCache: memoryLocalCache() }
  : { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });

// Safari brings a page back from the back-forward cache with its live
// listeners cut off while it was frozen - reload it so it shows live data.
if (isWebKitSafari) {
  window.addEventListener("pageshow", (e) => { if (e.persisted) window.location.reload(); });
}
