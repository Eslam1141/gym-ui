/* sync.js — offline-first background sync for workout progress.
 *
 * localStorage stays the source of truth. This layer mirrors gym_* keys to the
 * gym-be backend when the user is signed in with Google and online. Every
 * network path fails silently: with no GOOGLE_CLIENT_ID, or offline, or on any
 * error, the app behaves exactly as it does without this file. */
(function () {
  "use strict";

  var API_BASE = (window.GYM_API_BASE || "/api/v1").replace(/\/+$/, "");
  var CLIENT_ID = window.GOOGLE_CLIENT_ID || "";
  // P0-3: the One Tap/FedCM prompt's language comes from the `hl` the
  // gsi/client script was first loaded with (initAuth() below) and isn't
  // changeable per-call, but a rendered button's language is — via
  // GsiButtonConfiguration.locale, passed fresh on every renderButton() call
  // in renderGoogleButton(). gisLang holds the language later toggles should
  // use for that per-button locale; it starts at the script's own initial
  // `hl` and refreshLocale() below just updates it and re-renders.
  var gisLang = null;
  // Last signedIn value gym:authchange was emitted with, so a renderAuthUI()
  // call that doesn't actually change auth state (e.g. a language toggle)
  // doesn't re-fire the event and trigger listeners' (header.js, etc.)
  // unconditional re-fetches for no reason.
  var lastAuthEmit = null;
  function appLang() {
    try { return document.documentElement.lang === "ar" ? "ar" : "en"; } catch (e) { return "en"; }
  }

  // P1-7: this box's own strings, hardcoded English with no data-i18n hook
  // for applyStaticI18n() to reach (it's built via innerHTML at render time,
  // not present in index.html's markup) — "Sign in to back up progress
  // across devices." was the one the audit spotted in AR, but its siblings
  // here (Sync/Signed in as/Sign out) had the exact same gap.
  var STR = {
    syncLabel:  { en: "Sync",              ar: "المزامنة" },
    signedInAs: { en: "Signed in as",      ar: "تم تسجيل الدخول باسم" },
    syncHint:   { en: "Sign in to back up progress across devices.", ar: "سجّل الدخول لحفظ تقدمك عبر الأجهزة." }
  };
  function s(key) { return STR[key][appLang()]; }
  // _debug.onCredential lets a caller hand sync.js an arbitrary, unverified
  // credential string and have it trusted as a real signed-in identity (real
  // sign-in only ever gets here via a signature Google's own SDK already
  // checked) — invaluable for testing, but not something to leave reachable
  // by any script on the real site real users visit. Gate it (and the
  // account-data wipe it can trigger) off the production origin.
  // The production hostname comes from config.js (APP_HOST / Helm
  // global.host); DEFAULT_PROD_HOST is only the fallback when it's unset.
  var DEFAULT_PROD_HOST = "etqadem.cloider.app";
  var IS_PROD = (function () {
    try { return location.hostname === (window.GYM_APP_HOST || DEFAULT_PROD_HOST); } catch (e) { return false; }
  })();
  var META_KEY = "gym_meta_updatedAt";
  // Device-local cache of the last Google ID token (NOT gym_-prefixed => never
  // synced). Without this, every reload started signed-out and waited on a
  // fresh Google round-trip (GIS auto-select / One Tap) to sign back in —
  // slow, and unreliable on mobile browsers that restrict third-party/FedCM
  // prompts, so it looked like "asks me to sign in again on every refresh."
  // Restoring it instantly on load fixes that; GIS still silently renews it
  // in the background before it expires.
  var SESSION_KEY = "gymauth_session";
  // sessionStorage marker for "a sign-in was just started on this tab" — set
  // right as the user taps the real Google button (renderGoogleButton()
  // below), cleared once onCredential() resolves either way. Not gym_-
  // prefixed, same single-device/never-synced convention as SESSION_KEY:
  // without this, sign-in has ZERO persisted representation until
  // onCredential() finishes (it's the first thing to write anything, at the
  // very end of that function), so a refresh at any point during the
  // Google popup/FedCM round-trip wiped the whole in-flight attempt with
  // nothing to recover from — the app just cold-booted back to signed-out,
  // which reads to the user as "it redirected me back". This marker gives
  // boot() something to hold onto: a brief "resolving…" state instead of an
  // immediate, possibly-wrong "you're signed out" screen. PENDING_MAX_AGE_MS
  // is a hard safety net so a marker that somehow never gets cleared (tab
  // closed mid-flow, callback never fires) can't wedge a future load on
  // "resolving" forever.
  var PENDING_KEY = "gymauth_pending";
  var PENDING_MAX_AGE_MS = 120000;
  // A much tighter window used only when deciding whether a pending marker
  // should override an ACTIVE anon-preview session (shouldResolveSilently()
  // below). The marker is set on any pointerdown near a Google button
  // (renderGoogleButton()) — including the More→Sync panel's button, which
  // sits in plain view during ordinary anon browsing with no overlay up at
  // all, so a touch-scroll that grazes it or a tap immediately backed out
  // of sets the same marker a real sign-in does. A genuine popup/FedCM
  // round trip settles within a few seconds; capping the anon-override
  // window this tight means a marker that never led anywhere stops
  // interrupting anon browsing almost immediately instead of for the full
  // PENDING_MAX_AGE_MS (2 minutes). The non-anon case still uses the longer
  // window — there's no anon session to protect there.
  var PENDING_ANON_OVERRIDE_MAX_AGE_MS = 12000;
  // Device-local keys that must NEVER round-trip through the server. gym_user_sub
  // especially: if a stale value comes back down it flips the "account switched"
  // check on the next load and can wedge the app in a reload loop.
  // gym_session_active is a single-device, right-now runtime fact (is a timer
  // ticking on THIS device), not shareable user data — and ending a workout
  // clears it with a raw localStorage.removeItem (app.js), which never goes
  // through onLocalWrite. Since this sync protocol has no delete/tombstone
  // concept (a PUT only ever adds/overwrites keys it's given), syncing this
  // key meant an ended session's stale "still running" blob could never be
  // deleted server-side — the next pull (interval/focus/reload) would merge
  // it straight back into localStorage, making "End Workout" look broken.
  // gym_push_endpoint: web push has been removed (see notifications.js's
  // in-app inbox), and calendar.js now clears this key on load — but it
  // stays listed here so a stale value lingering on some other, not-yet-
  // updated device never syncs onto a device that already cleared it.
  // gym_prenatal and its active-day key: that someone is pregnant is health data, so it stays here.
  var LOCAL_ONLY = { gym_meta_updatedAt: 1, gym_user_sub: 1, gym_tab: 1, gym_anon: 1, gym_session_active: 1, gym_push_endpoint: 1, gym_survey_draft: 1, gym_survey_filled: 1, gym_survey_dismissed: 1, gym_survey_card_closed: 1, gym_prenatal: 1, gym_active_day_female_prenatal: 1 };
  function syncable(k) { return k && k.indexOf("gym_") === 0 && !LOCAL_ONLY[k]; }
  var FETCH_TIMEOUT_MS = 8000;
  var DEBOUNCE_MS = 1500;
  var INTERVAL_MS = 120000;

  var idToken = null;        // current bearer token (Google ID token OR gym-be local JWT)
  var tokenExpEpoch = 0;     // seconds since epoch
  // Which sign-in method produced idToken: "google" (GIS ID token, silently
  // renewable via prompt()) or "local" (gym-be-issued JWT from email/password
  // sign-in — 1h lifetime, NO refresh endpoint, so expiry = log in again).
  var source = null;
  // Device-local (not gym_-prefixed => never synced, and untouched by
  // clearUserData) markers for the email/password path: METHOD_KEY remembers
  // that the last session on this device was a local one (a cold start
  // must not hold on the GIS "resolving…" screen — Google can't restore it),
  // EMAIL_KEY prefills the re-login form. Both cleared by signOut().
  var METHOD_KEY = "gymauth_method";
  var EMAIL_KEY = "gymauth_email";

  // ---- app session (gym-be /auth/session + /auth/refresh) ----
  // The Google / password sign-in is traded once for a gym-be session: a
  // 15-min access JWT (kept in memory + the sessionStorage cache above) and
  // a rotating refresh token that survives restarts. The refresh token lives
  // behind the small GymSession store below so the APK can swap in native
  // secure storage; the default is localStorage under a device-local key
  // (NOT gym_-prefixed => syncable() is false, it never reaches the server,
  // and clearUserData() leaves it alone).
  var REFRESH_KEY = "gymauth_refresh";
  var REFRESH_LEAD_MS = 120000;   // refresh this long before the access token expires
  var localSessionStore = {
    get: function () {
      try {
        var r = JSON.parse(localStorage.getItem(REFRESH_KEY));
        return r && typeof r.rt === "string" && r.rt ? r : null;
      } catch (e) { return null; }
    },
    set: function (rec) { try { localStorage.setItem(REFRESH_KEY, JSON.stringify(rec)); } catch (e) {} },
    clear: function () { try { localStorage.removeItem(REFRESH_KEY); } catch (e) {} }
  };
  // TODO(plan step 4, APK): on Capacitor native this is still the localStorage
  // store. A host (native-shell.js) may define window.GymSessionStore =
  // { get, set, clear } BEFORE this file runs to keep the refresh token in
  // Android Keystore-backed storage instead. The interface is synchronous
  // because boot() must know whether a session exists before the first paint,
  // so a native adapter has to hydrate its value before sync.js loads.
  // A record is { rt, rexp (ms), method: "google" | "local" }.
  function sessionStore() { return window.GymSessionStore || localSessionStore; }
  var profile = null;        // { email, name }
  var debounceTimer = null;
  var intervalId = null;
  var refreshTimer = null;
  var syncing = false;
  var triggersStarted = false;

  function log() {
    if (window.console && console.debug) console.debug.apply(console, arguments);
  }

  // sessionStorage, not localStorage: this holds a live bearer credential.
  // sessionStorage still survives a reload (fixes "signs out on refresh")
  // but is cleared when the tab/browser closes, instead of sitting on disk
  // indefinitely on a shared/public device.
  function loadCachedSession() {
    try {
      var s = JSON.parse(sessionStorage.getItem(SESSION_KEY));
      // 30s safety margin, same as isSignedIn()'s own check
      if (s && s.token && s.exp && s.exp * 1000 > nowMs() + 30000) return s;
    } catch (e) {}
    return null;
  }
  function saveCachedSession() {
    try {
      if (idToken && tokenExpEpoch) {
        sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: idToken, exp: tokenExpEpoch, profile: profile, source: source || "google" }));
      }
    } catch (e) {}
  }
  function clearCachedSession() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch (e) {}
  }

  function markSignInPending() {
    try { sessionStorage.setItem(PENDING_KEY, String(nowMs())); } catch (e) {}
  }
  function clearSignInPending() {
    try { sessionStorage.removeItem(PENDING_KEY); } catch (e) {}
  }
  // Milliseconds since the marker was set, or -1 if there isn't one / it's
  // unreadable. Shared by isSignInPending() (the general PENDING_MAX_AGE_MS
  // window) and shouldResolveSilently()'s tighter anon-override check
  // (PENDING_ANON_OVERRIDE_MAX_AGE_MS) so both read the exact same marker
  // the exact same way.
  function pendingMarkerAgeMs() {
    try {
      var raw = sessionStorage.getItem(PENDING_KEY);
      if (!raw) return -1;
      var ts = parseInt(raw, 10);
      return isFinite(ts) ? (nowMs() - ts) : -1;
    } catch (e) { return -1; }
  }
  function isSignInPending() {
    var age = pendingMarkerAgeMs();
    return age >= 0 && age < PENDING_MAX_AGE_MS;
  }

  function readMeta() {
    try { return JSON.parse(localStorage.getItem(META_KEY)) || {}; }
    catch (e) { return {}; }
  }
  function writeMeta(m) {
    try { localStorage.setItem(META_KEY, JSON.stringify(m)); } catch (e) {}
  }

  // Every syncable gym_* key currently in localStorage (device-local keys excluded).
  function gymKeys() {
    var out = [];
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (syncable(k)) out.push(k);
    }
    return out;
  }

  function nowMs() { return Date.now(); }

  // Wipe this browser's per-user data so a different account doesn't inherit it.
  // Keeps device/UI-only prefs. Called on sign-out and on an account switch,
  // synchronously before any rest-queue flush can run under the new token, so
  // the non-gym_ prefixes (gymrest_pending is a completion queue) go too.
  var USER_KEY_PREFIXES = ["gymrest_", "gymday_", "gymchat_", "gymcoach_", "etqwatch_", "gymsync_"];
  function clearUserData() {
    clearCachedSession(); // don't let a stale cached token restore the old account
    var keep = { gym_onboarded: 1, gym_lang: 1, gym_tab: 1, gym_anon: 1, gym_terms_ok: 1 };
    try {
      var rm = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k) continue;
        if ((k.indexOf("gym_") === 0 && !keep[k]) ||
            USER_KEY_PREFIXES.some(function (p) { return k.indexOf(p) === 0; })) rm.push(k);
      }
      rm.forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) {}
    // The custom-plan builder keeps an unsaved draft in sessionStorage; it
    // must not carry over to the next account signed in on this tab.
    try { sessionStorage.removeItem("gym_wb_draft"); } catch (e) {}
  }

  function isSignedIn() {
    return !!idToken && (tokenExpEpoch === 0 || tokenExpEpoch * 1000 > nowMs() + 30000);
  }

  // ---- called by app.js on every gym_* write ----
  function onLocalWrite(key) {
    var m = readMeta();
    m[key] = nowMs();
    writeMeta(m);
    scheduleDebouncedSync();
  }

  function scheduleDebouncedSync() {
    if (!isSignedIn()) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () { syncNow("debounce"); }, DEBOUNCE_MS);
  }

  // ---- reconcile ----
  function buildEntries() {
    var m = readMeta();
    var entries = {};
    var metaChanged = false;
    gymKeys().forEach(function (k) {
      var v = localStorage.getItem(k);
      if (v === null) return;
      // Backfill when meta has no record for this key at all (a key
      // genuinely never recorded must not collapse to epoch 0 the way
      // `m[k] || 0` did — that made a stale/deleted meta entry look ancient
      // and lose to any remote value), AND when a meta record exists but its
      // value is garbled (e.g. hand-edited in DevTools into a non-numeric
      // string). A garbled value must never reach `new Date(ts)` below:
      // syncNow() calls buildEntries() synchronously before any promise
      // chain exists, so a thrown RangeError here would escape before the
      // .finally() that resets `syncing` ever attaches, wedging sync off for
      // the rest of the page's life. Self-heal right here: treat it as
      // just-written and persist that backfill, so this is the sole
      // backfill authority for every syncable key with a non-null local
      // value (covers both syncNow() and flushOnHide(), which calls
      // buildEntries() directly).
      var raw = Object.prototype.hasOwnProperty.call(m, k) ? m[k] : undefined;
      var ts = (typeof raw === "number" && isFinite(raw) && raw > 0) ? raw : nowMs();
      if (ts !== raw) { m[k] = ts; metaChanged = true; }
      entries[k] = { value: v, updatedAt: new Date(ts).toISOString() };
    });
    if (metaChanged) writeMeta(m);
    return entries;
  }

  function applyMerged(entries) {
    if (!entries) return false;
    var m = readMeta();
    var changed = false;
    var metaChanged = false;
    Object.keys(entries).forEach(function (k) {
      if (!syncable(k)) return;
      var remote = entries[k];
      var remoteMs = Date.parse(remote.updatedAt) || 0;
      var hasLocalMeta = Object.prototype.hasOwnProperty.call(m, k);
      var localMs = hasLocalMeta ? m[k] : undefined;
      var hasUsableLocalMeta = typeof localMs === "number" && isFinite(localMs) && localMs > 0;
      var localVal = localStorage.getItem(k);
      // No usable local meta for this key — either no record at all, or a
      // garbled non-numeric value (e.g. hand-edited in DevTools; left as-is
      // it would make every comparison below false and silently freeze
      // reconciliation for that key forever) — but a local value already
      // exists. That's "meta missing/corrupt, data didn't", not "never
      // synced": don't let a (possibly stale) remote value stomp real local
      // data. Keep local and backfill meta from now, so future syncs compare
      // correctly. Only take remote outright when there's no local value at
      // all.
      //
      // This branch is unreachable via syncNow() today: buildEntries()
      // already backfills/repairs meta for every syncable key with a
      // non-null local value before applyMerged() ever runs. It's retained
      // as defense-in-depth for the case where a prior writeMeta() call
      // silently failed (e.g. storage quota, private mode).
      if (!hasUsableLocalMeta && localVal !== null) {
        m[k] = nowMs();
        metaChanged = true;
        return;
      }
      var effectiveLocalMs = hasUsableLocalMeta ? localMs : 0;
      if (remoteMs > effectiveLocalMs || (remoteMs === effectiveLocalMs && localVal !== remote.value)) {
        try { localStorage.setItem(k, remote.value); } catch (e) { return; }
        m[k] = remoteMs;
        changed = true;
      }
    });
    if (changed || metaChanged) writeMeta(m);
    return changed;
  }

  function fetchWithTimeout(url, opts) {
    opts = opts || {};
    var ctrl = new AbortController();
    var t = setTimeout(function () { ctrl.abort(); }, FETCH_TIMEOUT_MS);
    opts.signal = ctrl.signal;
    return fetch(url, opts).finally(function () { clearTimeout(t); });
  }

  // header.js/notifications.js refresh /me and the inbox on this same
  // cadence (interval / tab visible / online / sign-in) instead of running
  // their own timer. Debounced per-write syncs and manual calls don't tick.
  function emit(name, detail) {
    try { document.dispatchEvent(new CustomEvent(name, { detail: detail })); } catch (e) {}
  }

  // When the server last accepted this device's data (ms; device-local, per account:
  // clearUserData drops it with the "gymsync_" prefix) and when this page loaded.
  // hasUnsynced() compares each key's last-write time with them.
  var SYNC_OK_KEY = "gymsync_ok";
  var loadedAt = Date.now();
  function lastSyncOkMs() {
    try { return parseInt(localStorage.getItem(SYNC_OK_KEY), 10) || 0; } catch (e) { return 0; }
  }
  // True when this device holds changes the server has not seen: a gym_* key written
  // after the last successful sync, or a completion still in the rest-days queue. Only
  // meaningful for a device bound to an account (gym_user_sub): an anonymous device
  // has nothing to sync, so nothing is "unsynced".
  function hasUnsynced() {
    try {
      if (!localStorage.getItem("gym_user_sub")) return false;
      var q = JSON.parse(localStorage.getItem("gymrest_pending") || "[]");
      if (Array.isArray(q) && q.length) return true;
    } catch (e) {}
    var base = lastSyncOkMs() || loadedAt;
    var m = readMeta();
    return gymKeys().some(function (k) { return typeof m[k] === "number" && m[k] > base; });
  }

  function syncNow(reason) {
    if (reason !== "debounce" && reason !== "manual" && isSignedIn()) emit("gym:synctick", reason);
    if (syncing || !isSignedIn()) return Promise.resolve(false);
    syncing = true;
    log("[sync] start", reason);
    var body = JSON.stringify({ entries: buildEntries() });
    var sentAt = nowMs();
    return fetchWithTimeout(API_BASE + "/progress", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + idToken },
      body: body
    })
      .then(function (res) {
        if (res.status === 401) { handleAuthLost("expired"); return null; }
        if (res.status === 403) {
          return res.json().catch(function () { return {}; }).then(function (b) {
            var code = b && b.error && (b.error.code || b.error);
            if ((code === "account_blocked" || code === "account_removed") && window.GymHeader && GymHeader.onBlocked) GymHeader.onBlocked(code === "account_removed");
            return null;
          });
        }
        if (!res.ok) throw new Error("progress PUT " + res.status);
        return res.json();
      })
      .then(function (doc) {
        if (!doc) return false;
        try { localStorage.setItem(SYNC_OK_KEY, String(sentAt)); } catch (e) {}
        var changed = applyMerged(doc.entries);
        // A device still running an older app.js (pre male-plan-id rewrite)
        // can push old-id gym_checks/gym_weights/gym_sessions data at any
        // time — applyMerged() above may have just pulled exactly that onto
        // this device. Re-run the migration on whatever just landed so it
        // never sits here un-migrated (data-driven: a no-op when nothing
        // old-id-shaped came down). If it changed anything, schedule a
        // follow-up push so the migrated data reaches the server too,
        // rather than waiting on this device's next unrelated write.
        var migrated = false;
        try { migrated = !!(window.GymMigrations && window.GymMigrations.maleV2 && window.GymMigrations.maleV2()); } catch (e) {}
        // The 4-day split's id moves (maleV3) must follow maleV2's, which can still
        // land old day ids on this device.
        try { migrated = !!(window.GymMigrations && window.GymMigrations.maleV3 && window.GymMigrations.maleV3()) || migrated; } catch (e) {}
        if (migrated) { changed = true; scheduleDebouncedSync(); }
        if (changed && typeof window.GymApplyExternalUpdate === "function") {
          window.GymApplyExternalUpdate();
        } else if (changed) {
          location.reload();
        }
        log("[sync] ok, changed=", changed);
        return changed;
      })
      .catch(function (e) {
        log("[sync] failed", e && e.message);
        if (window.GymNet) GymNet.suspect(); // a dead connection that navigator.onLine still calls online
        return false;
      })
      .finally(function () { syncing = false; });
  }

  // Best-effort flush right as the page goes away — closes the small window
  // where a write's debounce timer hadn't fired yet when the tab closed/was
  // backgrounded. fetch's keepalive keeps the request alive past unload the
  // same way sendBeacon does, but (unlike sendBeacon) still lets us set the
  // Authorization header this endpoint requires. Fire-and-forget: nothing
  // meaningful to do with the response during teardown, same as every other
  // sync path in this file.
  function flushOnHide() {
    if (!isSignedIn()) return;
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    try {
      fetch(API_BASE + "/progress", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + idToken },
        body: JSON.stringify({ entries: buildEntries() }),
        keepalive: true
      });
    } catch (e) {}
  }

  function startTriggers() {
    if (triggersStarted) return;
    triggersStarted = true;
    window.addEventListener("online", function () { refreshIfNeeded("online"); syncNow("online"); });
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") { refreshIfNeeded("visible"); syncNow("visible"); }
      else if (document.visibilityState === "hidden") flushOnHide();
    });
    document.addEventListener("pagehide", flushOnHide);
    if (intervalId) clearInterval(intervalId);
    intervalId = setInterval(function () {
      if (document.visibilityState === "visible") syncNow("interval");
    }, INTERVAL_MS);
  }

  // ---- auth (Google Identity Services) ----
  function parseJwt(jwt) {
    try {
      var payload = JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      return { exp: payload.exp || 0, email: payload.email || "", name: payload.name || "", sub: payload.sub || "", gsub: payload.gsub || "" };
    } catch (e) { return { exp: 0, email: "", name: "", sub: "", gsub: "" }; }
  }

  function onCredential(response) {
    // Definitive resolution of whatever sign-in attempt was in flight —
    // success or a malformed callback either way, so this can never get
    // stuck (see PENDING_KEY comment above).
    clearSignInPending();
    if (!response || !response.credential) return;
    startSession(response.credential, "google");
  }

  // Email/password sign-in (auth-email.js) hands over the gym-be-issued JWT
  // here. It carries the same claims this file reads from a Google token
  // (sub, email, exp), so it goes through the exact same account-switch
  // detection + first-sign-in migration below. Returns false for a token
  // that's unparseable or already (nearly) expired.
  function signInWithToken(token) {
    var p = parseJwt(token || "");
    if (!p.sub || !p.exp || p.exp * 1000 <= nowMs() + 30000) return false;
    clearSignInPending();
    startSession(token, "local");
    return true;
  }

  // Shared tail of both sign-in methods: install the token as THE session,
  // detect an account switch by JWT `sub` (gym_user_sub), migrate anon data
  // on first sign-in, and start syncing.
  function acceptToken(token, src) {
    // A token refresh while the app is in use must not flash the loader.
    var wasSignedIn = isSignedIn();
    idToken = token;
    source = src;
    var p = parseJwt(idToken);
    tokenExpEpoch = p.exp;
    // A refreshed access token may omit display claims: keep what we had.
    profile = { email: p.email || (profile && profile.email) || "", name: p.name || (profile && profile.name) || "" };
    try {
      if (src === "local") {
        localStorage.setItem(METHOD_KEY, "local");
        if (p.email) localStorage.setItem(EMAIL_KEY, p.email);
      } else {
        localStorage.removeItem(METHOD_KEY);
      }
    } catch (e) {}

    var storedSub = null;
    try { storedSub = localStorage.getItem("gym_user_sub"); } catch (e) {}
    // A session access token's `sub` is the gym-be users-doc id and the
    // Google sub moves to `gsub`, while gym_user_sub on existing devices holds
    // the Google sub. Identity is gsub || sub, and a stored value matching
    // either claim is the same account � otherwise every existing Google user
    // would look like an account switch and get their local data wiped.
    var uid = p.gsub || p.sub;
    var sameAccount = !!storedSub && (storedSub === p.sub || storedSub === p.gsub);

    // Account switch on a shared browser: the previous user's data is still in
    // localStorage and would otherwise be shown to — and pushed up for — the
    // new account. Wipe it and reload once; GIS auto-select signs the new
    // account straight back in and its data is pulled fresh. A sessionStorage
    // flag prevents a second wipe+reload if GIS bounces between accounts.
    if (uid && storedSub && !sameAccount) {
      var justSwitched = false;
      try { justSwitched = sessionStorage.getItem("gym_switch") === "1"; } catch (e) {}
      if (justSwitched) {
        try { localStorage.setItem("gym_user_sub", uid); } catch (e) {}
        try { sessionStorage.removeItem("gym_switch"); } catch (e) {}
      } else if (src === "local") {
        // A local JWT isn't silently re-issued after a reload the way GIS
        // auto-select re-issues a Google one, so skip the gym_switch
        // round-trip: wipe the previous account's data, then persist THIS
        // session (clearUserData() just dropped the cache) so initAuth()
        // restores it on the reload and pulls this account's data fresh.
        clearUserData();
        try { localStorage.setItem("gym_user_sub", uid); } catch (e) {}
        try { localStorage.removeItem("gym_anon"); } catch (e) {}
        saveCachedSession();
        location.reload();
        return;
      } else {
        clearUserData();
        try { localStorage.setItem("gym_user_sub", uid); } catch (e) {}
        try { localStorage.removeItem("gym_anon"); } catch (e) {}
        try { sessionStorage.setItem("gym_switch", "1"); } catch (e) {}
        location.reload();
        return;
      }
    } else {
      try { sessionStorage.removeItem("gym_switch"); } catch (e) {}
    }

    // First sign-in on this browser: record the account and push whatever local
    // (anonymous) progress exists up to it — a safe one-way LWW migration.
    var firstSignIn = false;
    try {
      if (uid && !sameAccount) {
        localStorage.setItem("gym_user_sub", uid);
        firstSignIn = true;
      }
    } catch (e) {}

    saveCachedSession();
    // Cover the switch from login to app with the logo loader until the
    // first sync lands, so the app opens on this account's data (capped:
    // a slow or failed sync just reveals the cached app).
    if (window.GymBoot && !wasSignedIn) GymBoot.hold("signin", 6000);
    if (window.GymUI && typeof GymUI.completeSignIn === "function") GymUI.completeSignIn();
    renderAuthUI();
    startTriggers();
    syncNow(firstSignIn ? "signin-migrate" : "signin").then(releaseSignInLoader, releaseSignInLoader);
    scheduleTokenRefresh();
    emit("gym:tokenaccepted", src); // privacy.js: a fresh sign-in during account deletion
  }

  function releaseSignInLoader() {
    if (window.GymBoot) GymBoot.release("signin");
  }

  function scheduleTokenRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    if (!tokenExpEpoch) return;
    if (sessionStore().get()) {
      var wait = tokenExpEpoch * 1000 - nowMs() - REFRESH_LEAD_MS;
      refreshTimer = setTimeout(function () { refreshSession("timer"); }, wait > 10000 ? wait : 10000);
      return;
    }
    if (source === "local") {
      // No refresh endpoint for gym-be's own JWT: when it runs out (the same
      // 30s margin isSignedIn() uses), treat it exactly like a 401 — ask the
      // user to log in again.
      var left = tokenExpEpoch * 1000 - nowMs() - 30000;
      refreshTimer = setTimeout(function () {
        if (source === "local") handleAuthLost("expired");
      }, left > 0 ? left : 0);
      return;
    }
    var ms =tokenExpEpoch * 1000 - nowMs() - 120000;
    if (ms < 10000) ms = 10000;
    refreshTimer = setTimeout(function () {
      if (isNative()) {
        nativeSilentSignIn();
      } else if (window.google && google.accounts && google.accounts.id) {
        google.accounts.id.prompt();
      }
    }, ms);
  }

  // ---- app session: exchange, refresh, revoke ----
  var rawFetch = window.fetch ? window.fetch.bind(window) : null;
  var refreshing = null;     // the single in-flight refresh (this tab)
  var needFreshSignIn = false;   // migration: waiting for a fresh Google token
  var freshTimer = null;

  function deviceLabel() {
    if (isNative()) {
      var plat = "android";
      try { plat = String(window.Capacitor.getPlatform ? window.Capacitor.getPlatform() : "android").toLowerCase(); } catch (e) {}
      return "Etqadem app (" + (plat === "ios" ? "iOS" : "Android") + ")";
    }
    var ua = "";
    try { ua = navigator.userAgent || ""; } catch (e) {}
    var os = /Android/.test(ua) ? "Android" : /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" :
      /CrOS/.test(ua) ? "ChromeOS" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
    var br = /Edg\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /Firefox\/|FxiOS/.test(ua) ? "Firefox" :
      /SamsungBrowser/.test(ua) ? "Samsung Internet" : /Chrome\/|CriOS/.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
    return (os ? br + " on " + os : br).slice(0, 64);
  }

  // POST JSON to an /auth endpoint. Resolves { status, body }; status 0 =
  // network failure or timeout. Tokens only ever travel in bodies/headers.
  function postAuth(path, body, headers) {
    var h = { "Content-Type": "application/json" };
    if (headers) for (var k in headers) { if (Object.prototype.hasOwnProperty.call(headers, k)) h[k] = headers[k]; }
    return fetchWithTimeout(API_BASE + path, { method: "POST", headers: h, body: JSON.stringify(body) })
      .then(function (res) {
        return res.json().catch(function () { return null; }).then(function (b) {
          return { status: res.status, body: b, retryAfter: parseInt(res.headers.get("Retry-After"), 10) || 0 };
        });
      })
      .catch(function () { return { status: 0, body: null, retryAfter: 0 }; });
  }
  function errCode(r) { return (r && r.body && r.body.error && (r.body.error.code || r.body.error)) || ""; }
  function validPair(b) {
    return !!(b && typeof b.accessToken === "string" && b.accessToken && typeof b.refreshToken === "string" && b.refreshToken);
  }
  function saveSession(b, method) {
    // The refresh token is persisted BEFORE the new access token is used: a
    // rotated token that only lived in memory would be lost on a crash and
    // the next refresh with the old one reads as token theft.
    sessionStore().set({ rt: b.refreshToken, rexp: Date.parse(b.refreshExpiresAt) || 0, method: method });
  }
  function revokeRefreshToken(rt) {
    if (!rt || !rawFetch) return;
    try {
      rawFetch(API_BASE + "/auth/logout", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: rt }), keepalive: true
      }).catch(function () {});
    } catch (e) {}
  }
  // Drop the session credentials (not the user's data): the refresh token,
  // the cached access token and the refresh timer.
  function endSession() {
    sessionStore().clear();
    clearCachedSession();
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  }

  // Trade a fresh Google ID token (method "google") or local JWT ("local")
  // for a session and install it. Resolves { ok } or { ok:false, status, code }.
  function exchangeSession(raw, method) {
    var body = { device: deviceLabel() };
    var headers = null;
    if (method === "local") headers = { "Authorization": "Bearer " + raw };
    else body.idToken = raw;
    return postAuth("/auth/session", body, headers).then(function (r) {
      if (r.status === 200 && validPair(r.body)) {
        var prev = sessionStore().get();
        saveSession(r.body, method);
        if (prev && prev.rt && prev.rt !== r.body.refreshToken) revokeRefreshToken(prev.rt); // a re-login replaces the old session
        needFreshSignIn = false;
        acceptToken(r.body.accessToken, method);
        return { ok: true };
      }
      return { ok: false, status: r.status, code: errCode(r) };
    });
  }

  // Fresh sign-in (Google button, native picker, password): get a session.
  // Anything that stops the exchange (offline, an older backend, a refusal)
  // falls back to using the raw token for the hour it lasts, exactly as
  // before sessions existed � the 403 cases are then reported by the first
  // API call's own handling.
  function startSession(raw, method) {
    return exchangeSession(raw, method).then(function (r) {
      if (!r.ok) {
        log("[sync] session exchange failed", r.status, r.code);
        acceptToken(raw, method);
      }
    });
  }

  function failFreshSignIn() {
    if (!needFreshSignIn) return;
    needFreshSignIn = false;
    if (freshTimer) { clearTimeout(freshTimer); freshTimer = null; }
    endSession();
    handleAuthLost("expired");
  }

  // Migration for a device signed in before sessions: the Google / local
  // token cached in sessionStorage is exchanged once. 401 stale_token means it
  // is older than the server's 10 min window, so a FRESH token is needed.
  function migrateCachedSession(c) {
    var method = c.source === "local" ? "local" : "google";
    exchangeSession(c.token, method).then(function (r) {
      if (r.ok || !(r.status === 401 && r.code === "stale_token")) return; // other failures: keep the raw token
      if (method === "local") { endSession(); handleAuthLost("expired"); return; } // needs the password again
      needFreshSignIn = true;
      freshTimer = setTimeout(failFreshSignIn, 8000);
      if (isNative()) nativeSilentSignIn();
      else if (window.google && google.accounts && google.accounts.id) google.accounts.id.prompt();
      // else: the GIS script's onload prompts (needFreshSignIn)
    });
  }

  // One refresh at a time: in this tab through `refreshing`, across tabs
  // through a Web Lock (the record is re-read inside it, so a tab that waited
  // refreshes with the token the other tab just rotated to). Resolves "ok",
  // "none" (no session), "lost" (session ended), "retry" or "offline".
  function refreshSession(reason) {
    if (refreshing) return refreshing;
    log("[sync] refresh", reason);
    var run = function () { return doRefresh(); };
    var p = (navigator.locks && navigator.locks.request)
      ? navigator.locks.request("gymauth_refresh", run)
      : run();
    refreshing = p.then(function (r) { refreshing = null; return r; }, function () { refreshing = null; return "offline"; });
    return refreshing;
  }

  function doRefresh() {
    var rec = sessionStore().get();
    if (!rec) return Promise.resolve("none");
    function attempt(n) {
      return postAuth("/auth/refresh", { refreshToken: rec.rt }).then(function (r) {
        // A lost response may still have rotated the token server-side: the
        // 10 s grace window accepts the SAME token once more, right now. Never
        // later � an old token used after the window is treated as theft.
        if (n === 0 && (r.status === 0 || r.status === 502 || r.status === 503 || r.status === 504)) return attempt(1);
        return r;
      });
    }
    return attempt(0).then(function (r) {
      if (r.status === 200 && validPair(r.body)) {
        var method = rec.method === "local" ? "local" : "google";
        saveSession(r.body, method);
        refreshFailures = 0;
        acceptToken(r.body.accessToken, method);
        return "ok";
      }
      if (r.status === 401 || r.status === 403) {
        // Invalid, reused or expired (401), or blocked/removed (403): the
        // session is over. Back to the login screen.
        if (!source) source = rec.method === "local" ? "local" : "google";
        endSession();
        handleAuthLost("expired");
        if (r.status === 403 && window.GymHeader && GymHeader.onBlocked) {
          var code = errCode(r);
          if (code === "account_blocked" || code === "account_removed") GymHeader.onBlocked(code === "account_removed");
        }
        return "lost";
      }
      if (r.status === 429) {
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(function () { refreshSession("rate-limit"); }, Math.min(Math.max(r.retryAfter, 5), 300) * 1000);
        return "retry";
      }
      retryRefreshLater();
      return "offline"; // keep the session; online / visible / the next 401 try again
    });
  }

  // The refresh could not reach the server (offline, a 5xx): the session is intact,
  // so try again on a backoff (5 s, 15 s, 45 s ... capped at 5 min) as well as on the
  // online / visible events. Reset by the next successful refresh.
  var refreshFailures = 0;
  function retryRefreshLater() {
    var wait = Math.min(300, 5 * Math.pow(3, refreshFailures++));
    if (window.GymNet) GymNet.suspect();
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function () { refreshSession("retry"); }, wait * 1000);
  }

  // On resume / online: refresh when there is no live access token or it is
  // inside the refresh lead window (the timer may have been throttled).
  function refreshIfNeeded(reason) {
    if (!sessionStore().get()) return;
    if (!idToken || tokenExpEpoch * 1000 - nowMs() < REFRESH_LEAD_MS + 30000) refreshSession(reason);
  }

  // Any API call that comes back 401 gets ONE refresh and ONE retry with the
  // new token (concurrent 401s share the in-flight refresh). Installed on
  // window.fetch so every module's calls are covered without touching them.
  // /auth/* is excluded, and reauth_required (DELETE /me) is a request for a
  // real re-login, not an expired token, so it is passed through untouched.
  function isApiCall(input) {
    return typeof input === "string" && input.indexOf(API_BASE + "/") === 0 && input.indexOf(API_BASE + "/auth/") !== 0;
  }
  function bearerOf(headers) {
    if (!headers) return "";
    var v = typeof headers.get === "function" ? headers.get("Authorization") : (headers.Authorization || headers.authorization);
    return v && v.indexOf("Bearer ") === 0 ? v.slice(7) : "";
  }
  function withBearer(init, token) {
    var h = {}, src = init.headers, out = {};
    if (src && typeof src.forEach === "function" && !Array.isArray(src)) src.forEach(function (v, k) { h[k] = v; });
    else if (src) for (var k in src) { if (Object.prototype.hasOwnProperty.call(src, k)) h[k] = src[k]; }
    delete h.authorization;
    h.Authorization = "Bearer " + token;
    for (var i in init) { if (Object.prototype.hasOwnProperty.call(init, i)) out[i] = init[i]; }
    out.headers = h;
    return out;
  }
  if (rawFetch) {
    window.fetch = function (input, init) {
      var p = rawFetch(input, init);
      if (!init || !isApiCall(input)) return p;
      var sent = bearerOf(init.headers);
      if (!sent) return p;
      return p.then(function (res) {
        if (res.status !== 401 || !sessionStore().get()) return res;
        return res.clone().json().catch(function () { return null; }).then(function (b) {
          if (errCode({ body: b }) === "reauth_required") return res;
          if (idToken && idToken !== sent) return rawFetch(input, withBearer(init, idToken)); // already refreshed
          return refreshSession("401").then(function (r) {
            return r === "ok" && idToken ? rawFetch(input, withBearer(init, idToken)) : res;
          });
        });
      });
    };
  }

  // ---- native Google sign-in (Capacitor app, etqadem-app) ----
  // Google blocks Sign in with Google inside an Android/iOS WebView, so in
  // the native app GIS is never loaded: the Capgo SocialLogin plugin shows
  // the system account picker (Credential Manager on Android) and returns a
  // Google ID token. initialize() gets the WEB client ID, so the token's
  // `aud` is exactly what gym-be already verifies — no backend change. The
  // Android OAuth client (package + signing SHA-1) only has to exist in the
  // same Google Cloud project; it is never referenced here.
  var nativeReady = null;
  function nativePlugin() {
    var c = window.Capacitor;
    return c && c.Plugins && c.Plugins.SocialLogin;
  }
  function isNative() {
    var c = window.Capacitor;
    try { return !!(c && typeof c.isNativePlatform === "function" && c.isNativePlatform() && nativePlugin()); } catch (e) { return false; }
  }
  function nativeInit() {
    if (!nativeReady) {
      nativeReady = nativePlugin().initialize({ google: { webClientId: CLIENT_ID } });
    }
    return nativeReady;
  }
  function nativeSignIn(silent) {
    var opts = silent
      ? { style: "bottom", filterByAuthorizedAccounts: true, autoSelectEnabled: true }
      // No `scopes`: the ID token already carries email + name, and custom
      // scopes need extra MainActivity wiring in the plugin.
      : {};
    return nativeInit()
      .then(function () { return nativePlugin().login({ provider: "google", options: opts }); })
      .then(function (res) {
        var token = res && res.result && res.result.idToken;
        if (!token) throw new Error("no idToken");
        clearSignInPending();
        return startSession(token, "google").then(function () { return true; });
      });
  }
  function nativeSilentSignIn() {
    return nativeSignIn(true).catch(function (e) {
      log("[sync] native silent sign-in failed", e && e.message);
      failFreshSignIn();
      abandonPendingSignIn();
      return false;
    });
  }
  function nativeButtonLabel() {
    return appLang() === "ar" ? "المتابعة باستخدام Google" : "Continue with Google";
  }
  var GOOGLE_G = '<svg viewBox="0 0 48 48" width="20" height="20" aria-hidden="true" focusable="false">' +
    '<path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.7 13.3l7.9 6.1C12.5 13.6 17.8 9.5 24 9.5z"/>' +
    '<path fill="#4285F4" d="M46.1 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.4c-.5 2.9-2.2 5.3-4.6 6.9l7.4 5.7c4.3-4 6.9-9.9 6.9-17.1z"/>' +
    '<path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-3-.8-4.6s.3-3.2.8-4.6l-7.9-6.1C1 16.6 0 20.2 0 24s1 7.4 2.6 10.7l7.9-6.1z"/>' +
    '<path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.4-5.7c-2.1 1.4-4.8 2.3-8.5 2.3-6.2 0-11.5-4.1-13.4-9.9l-7.9 6.1C6.6 42.6 14.6 48 24 48z"/></svg>';
  function renderNativeButton(target, opts) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "native-gbtn" + (opts && opts.theme === "outline" ? " native-gbtn-outline" : "");
    btn.innerHTML = '<span class="native-gbtn-g">' + GOOGLE_G + '</span><span class="native-gbtn-label"></span>';
    btn.querySelector(".native-gbtn-label").textContent = nativeButtonLabel();
    btn.addEventListener("click", function () {
      if (btn.disabled) return;
      btn.disabled = true;
      markSignInPending();
      nativeSignIn(false)
        .catch(function (e) {
          // Cancelled or failed: the user is still on the login screen.
          log("[sync] native sign-in failed", e && e.message);
          clearSignInPending();
        })
        .then(function () { btn.disabled = false; });
    });
    target.innerHTML = "";
    target.appendChild(btn);
  }

  // reason "expired" = the session died on its own (401 / token ran out), as
  // opposed to an explicit sign-out. For a LOCAL session that means typing
  // the password again — auth-email.js opens its login view pre-filled
  // (GymAuthEmail.onSessionExpired) on top of the usual login screen.
  function handleAuthLost(reason) {
    var wasLocal = source === "local";
    var lostEmail = (profile && profile.email) || "";
    if (!lostEmail) { try { lostEmail = localStorage.getItem(EMAIL_KEY) || ""; } catch (e) {} }
    // Google keeps its pending GIS re-prompt timer exactly as before; a local
    // session's expiry timer is meaningless once the session is gone.
    if (wasLocal && refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    idToken = null; tokenExpEpoch = 0; profile = null; source = null;
    if (wasLocal) clearCachedSession(); // dead local token: nothing to restore on reload
    renderAuthUI(); // flips any "Signed in as X" / sign-out button back to the Google button immediately, no refresh needed
    // Same pattern coach.js/chat.js/calendar.js already use on their own
    // 401s: a signed-out user gets sent to the real, dedicated login screen
    // (ui.js's onboarding overlay, jumped straight to the sign-in choices)
    // instead of being left on whatever tab happens to be cached.
    if (window.GymUI && typeof GymUI.promptSignIn === "function") GymUI.promptSignIn();
    if (reason === "expired" && wasLocal && window.GymAuthEmail && typeof GymAuthEmail.onSessionExpired === "function") {
      try { GymAuthEmail.onSessionExpired(lostEmail); } catch (e) {}
    }
  }

  function signOut() {
    var rec = sessionStore().get();
    if (rec) revokeRefreshToken(rec.rt);
    endSession();                                // refresh token + cached access token + timer
    handleAuthLost();                            // updates the auth UI + routes to the login screen, see above
    clearUserData();                             // don't leave this account's data for the next person
    try { localStorage.removeItem("gym_user_sub"); } catch (e) {}
    try { localStorage.removeItem(METHOD_KEY); localStorage.removeItem(EMAIL_KEY); } catch (e) {}
    // Deliberately NOT re-granting gym_anon="1" here: sign-out used to drop
    // the user straight back into the gated anon preview, which is a silent
    // third choice nobody made. It now leaves both isAuthed() and isAnon()
    // false, which ui.js's boot()/promptSignIn() routes to the same login
    // screen a signed-out, never-chosen visitor lands on (see ui.js boot()).
    // Anon mode is still available — just only via its own explicit
    // "Continue without signing in" button on that screen.
    try {
      if (isNative()) {
        // Forget the chosen account so the next sign-in shows the picker.
        nativeInit().then(function () { return nativePlugin().logout({ provider: "google" }); }).catch(function () {});
      } else if (window.google && google.accounts && google.accounts.id) {
        google.accounts.id.disableAutoSelect();
      }
    } catch (e) {}
    if (typeof window.GymAppRebuild === "function") window.GymAppRebuild();
    try { if (window.GymCalendar && typeof GymCalendar.refresh === "function") GymCalendar.refresh(); } catch (e) {}
  }

  function ensureAuthContainer() {
    var host = document.getElementById("moreAccount");
    if (!host) return null;
    var box = document.getElementById("gymSyncBox");
    if (!box) {
      box = document.createElement("div");
      box.id = "gymSyncBox";
      host.appendChild(box);
    }
    return box;
  }

  function renderGoogleButton(target, opts) {
    if (target && isNative()) { renderNativeButton(target, opts); return; }
    if (!target || !(window.google && google.accounts && google.accounts.id)) return;
    try {
      target.innerHTML = "";
      // GsiButtonConfiguration supports its own `locale`, independent of the
      // ?hl= the gsi/client script was originally loaded with — this is what
      // lets refreshLocale() below just re-render instead of reloading the
      // script. Every render gets the current gisLang so a language toggle
      // never leaves a stale-language button up.
      var buttonOpts = opts;
      if (gisLang) {
        buttonOpts = {};
        for (var k in opts) { if (Object.prototype.hasOwnProperty.call(opts, k)) buttonOpts[k] = opts[k]; }
        buttonOpts.locale = gisLang;
      }
      google.accounts.id.renderButton(target, buttonOpts);
      // GIS renders the actual button inside a cross-origin iframe, so
      // there's no real "onclick" of ours to hook before the popup/FedCM
      // prompt opens. A capturing pointerdown on this wrapping container
      // still reaches us — hit-testing starts in the parent document before
      // the iframe takes over — and fires right as the user taps, which is
      // the earliest reliable moment to record "a sign-in is starting" (see
      // PENDING_KEY / markSignInPending). Wired once per container, since
      // renderAuthUI() re-renders the button (and wipes its innerHTML) on
      // every auth-state change but the container element itself persists.
      if (!target._gymPendingWired) {
        target.addEventListener("pointerdown", markSignInPending, true);
        target._gymPendingWired = true;
      }
    } catch (e) {}
  }

  function renderAuthUI() {
    var signedIn = isSignedIn();
    // Every auth transition (session restore, sign-in, auth lost, sign-out)
    // passes through here — header.js listens to show/hide the top bar. But
    // renderAuthUI() is also called for reasons that aren't an auth
    // transition (e.g. refreshLocale() on a language toggle), so only emit
    // when signedIn actually changed — listeners like header.js's
    // onAuthChange() unconditionally refetch on every event.
    if (signedIn !== lastAuthEmit) {
      lastAuthEmit = signedIn;
      emit("gym:authchange", signedIn);
    }

    // The onboarding hero's Google button — full-width dark pill with the
    // logo and label (filled_black is the closest Google's own renderer
    // gets to a bordered near-black button; GIS renders inside an iframe,
    // so it can't be restyled with our own CSS beyond these options),
    // revealed alongside "Continue without signing in" after the Start
    // step (see ui.js).
    var ob = document.getElementById("obGoogleBtn");
    if (ob && !signedIn) {
      renderGoogleButton(ob, { theme: "filled_black", size: "large", type: "standard", text: "continue_with", shape: "pill", logo_alignment: "left", width: 280 });
    }

    var box = ensureAuthContainer();
    if (!box) return;
    if (signedIn) {
      box.innerHTML =
        '<div class="sp-label">' + s("syncLabel") + '</div>' +
        '<div class="sync-signed">' + s("signedInAs") + ' <b></b></div>';
      box.querySelector(".sync-signed b").textContent = (profile && profile.email) || "";
    } else {
      box.innerHTML =
        '<div class="sp-label">' + s("syncLabel") + '</div>' +
        '<div id="gymSyncBtn"></div>' +
        '<p class="sync-hint">' + s("syncHint") + '</p>';
      renderGoogleButton(box.querySelector("#gymSyncBtn"),
        { theme: "outline", size: "medium", type: "standard" });
    }
  }

  // True when there's a real, legitimate reason to hold on a "resolving…"
  // screen and let GIS attempt a silent re-auth, instead of either an
  // immediate login screen or (just as importantly) instead of silently
  // doing nothing to an unrelated anon-preview visitor's session. Three
  // distinct signals, each covering a different refresh-mid-flow gap:
  //  - isSignInPending(): a sign-in the user just started on this tab
  //    (Google button tapped). Overrides an existing anon choice — the user
  //    is actively mid-upgrade from anon to authed right now, and that
  //    in-progress action outranks whatever they'd picked before it started
  //    — but ONLY within PENDING_ANON_OVERRIDE_MAX_AGE_MS, a much tighter
  //    window than the marker's general PENDING_MAX_AGE_MS lifetime. The
  //    marker is set on any pointerdown near a Google button, including the
  //    More→Sync panel's, which is reachable mid ordinary anon browsing
  //    with no overlay up at all — a graze or a backed-out tap sets the
  //    same marker a real sign-in does, and without this tighter window
  //    that alone could hold an anon session's login overlay open for up to
  //    2 minutes on an unrelated refresh. A genuine popup/FedCM round trip
  //    settles within a few seconds, so this doesn't meaningfully shrink
  //    the real "refresh mid-upgrade" case it exists for. Outside anon mode
  //    there's no anon session to protect, so the full window still applies.
  //  - gym_switch: sync.js's own account-switch reload (onCredential()'s
  //    storedSub-mismatch branch) — a real credential just verified for a
  //    *different* account than the one on this device; always an active
  //    authed transition, never something an anon visitor triggers, so no
  //    shortened window is needed here.
  //  - gym_user_sub with no explicit anon choice: this device has signed in
  //    before (localStorage survives a browser restart; the session cache
  //    and the two markers above are sessionStorage and don't) and never
  //    said "continue without signing in" since — a cold start, not a
  //    fresh/anon visitor, so it's worth a moment for auto_select/FedCM to
  //    silently restore the session before falling to the login screen.
  //    Gated on gym_anon so an explicit anon choice made after a session
  //    lapsed is respected on every later cold start, not just this tab.
  function shouldResolveSilently() {
    if (isSignedIn()) return false;
    // A stored refresh token restores the session by itself (initAuth).
    if (sessionStore().get()) return true;
    var anon = false;
    try { anon = localStorage.getItem("gym_anon") === "1"; } catch (e) {}
    if (isSignInPending()) {
      if (!anon) return true;
      var age = pendingMarkerAgeMs();
      return age >= 0 && age < PENDING_ANON_OVERRIDE_MAX_AGE_MS;
    }
    try { if (sessionStorage.getItem("gym_switch") === "1") return true; } catch (e) {}
    try {
      // ...except when the last session here was an email/password one: GIS
      // can't silently restore a gym-be local JWT, so "resolving…" would just
      // be an 8s dead wait (auth-email.js opens its login view instead).
      if (!anon && localStorage.getItem("gym_user_sub") && localStorage.getItem(METHOD_KEY) !== "local") return true;
    } catch (e) {}
    return false;
  }

  // Give up on resuming a mid-flight sign-in/switch/cold-start and fall back
  // to the ordinary login screen. Shared by the prompt() moment-listener,
  // error_callback, s.onerror, and the hard timeout below, so "give up"
  // always means the same things: stop treating any of the three signals
  // above as live, stop showing "resolving…", and put the user somewhere
  // real instead of leaving them stuck on a hold screen.
  //
  // Gating this on shouldResolveSilently() (re-checked fresh at call time,
  // not just "was a marker ever set") is also what keeps it from firing on
  // routine GIS chatter that has nothing to do with any of this: `prompt()`
  // runs unconditionally for every non-signed-in visitor including
  // anon-preview ones, and error_callback fires routinely for those
  // (opt_out_or_no_session, unknown, ...) — with no pending marker, no
  // switch, and gym_anon="1", shouldResolveSilently() is false and this is
  // a complete no-op instead of forcing the login overlay open over an
  // untouched anon session.
  function abandonPendingSignIn() {
    if (!shouldResolveSilently()) return;
    clearSignInPending();
    try { sessionStorage.removeItem("gym_switch"); } catch (e) {}
    // A stored refresh token is still a live session: the cold-start refresh just
    // hasn't got through yet (no network, a 5xx). Not a reason to ask for a sign-in;
    // let the app show and keep retrying in the background (retryRefreshLater).
    if (!isSignedIn() && sessionStore().get()) {
      if (window.GymUI && typeof GymUI.endResolving === "function") GymUI.endResolving();
      return;
    }
    if (!isSignedIn() && window.GymUI && typeof GymUI.promptSignIn === "function") GymUI.promptSignIn();
  }

  function initAuth() {
    // Restore a still-valid session immediately, before the Google script even
    // loads — the app should look signed-in on the very first paint of a
    // reload, not flash "signed out" while GIS does a network round-trip.
    // Read before the CLIENT_ID gate: an email/password (local) session
    // doesn't depend on Google being configured at all.
    var cached = loadCachedSession();
    if (!CLIENT_ID && !(cached && cached.source === "local") && !sessionStore().get()) {
      log("[sync] no GOOGLE_CLIENT_ID, sync disabled");
      return;
    }
    if (cached) {
      idToken = cached.token;
      tokenExpEpoch = cached.exp;
      profile = cached.profile || null;
      source = cached.source || "google";
      if (window.GymUI && typeof GymUI.completeSignIn === "function") GymUI.completeSignIn();
      renderAuthUI();
      startTriggers();
      scheduleTokenRefresh();
      // Signed in from before the session flow existed: trade the cached
      // token for a session once (a stale one falls back to a silent Google
      // sign-in, then to the login screen).
      if (!sessionStore().get()) migrateCachedSession(cached);
    } else if (shouldResolveSilently()) {
      // No completed session, but one of the three legitimate reasons above
      // to expect a silent re-auth might still land. Nothing to literally
      // resume — the whole JS context reloaded — but hold a neutral
      // "resolving…" screen instead of dropping straight to "signed out"
      // while GIS's own auto_select/prompt() below gets a chance. A hard
      // timeout guarantees this never outlives a few seconds even if the
      // GIS script hangs and neither onload nor onerror ever fires.
      if (window.GymUI && typeof GymUI.showResolvingSession === "function") GymUI.showResolvingSession();
      setTimeout(abandonPendingSignIn, 8000);
      // A stored refresh token: restore the session from it right now.
      if (sessionStore().get()) { startTriggers(); refreshSession("cold"); }
    }
    if (!CLIENT_ID) return; // local session, Google not configured: no GIS to load

    if (isNative()) {
      gisLang = appLang();
      renderAuthUI();
      if (!isSignedIn() && !sessionStore().get() && shouldResolveSilently()) nativeSilentSignIn();
      return;
    }

    var s = document.createElement("script");
    s.id = "gymGsiScript";
    gisLang = appLang();
    s.src = "https://accounts.google.com/gsi/client?hl=" + gisLang;
    s.async = true; s.defer = true;
    s.onload = function () {
      try {
        google.accounts.id.initialize({
          client_id: CLIENT_ID,
          callback: onCredential,
          auto_select: true,
          use_fedcm_for_prompt: true,
          hl: gisLang, // harmless if GIS ignores it; the script's own ?hl= above is what actually governs the UI language
          // A definitive failure of a button-triggered flow (popup closed,
          // FedCM aborted, third-party sign-in blocked, ...) — onCredential
          // never fires for these. Also fires routinely for ordinary
          // anon/first-visit prompts with nothing pending at all; the
          // shouldResolveSilently() gate inside abandonPendingSignIn() is
          // what keeps those a no-op instead of surfacing the login screen.
          error_callback: function () { failFreshSignIn(); abandonPendingSignIn(); }
        });
        renderAuthUI();
        // Only auto-prompt (One Tap) when we don't already have a live
        // session. Firing it unconditionally alongside the onboarding
        // screen's own explicit "Sign in with Google" button is what made a
        // first-time visit show two separate sign-in prompts.
        // With a session (refresh token) there is nothing to restore through
        // Google: only a migration that needs a fresh token prompts.
        if (needFreshSignIn || (!isSignedIn() && !sessionStore().get())) {
          google.accounts.id.prompt(function (notification) {
            // Only worth interpreting when we're actually holding for one of
            // the reasons above — an ordinary anonymous/first-visit prompt
            // has its own onboarding screen already and none of this
            // applies. Note: isNotDisplayed()/isSkippedMoment() are
            // partial/unsupported under FedCM (use_fedcm_for_prompt above),
            // so this often won't fire before the 8s timeout does instead —
            // that's fine, the timeout is the real backstop either way.
            if (!shouldResolveSilently()) return;
            var settled = false;
            try {
              settled = (notification.isNotDisplayed && notification.isNotDisplayed()) ||
                        (notification.isSkippedMoment && notification.isSkippedMoment()) ||
                        (notification.isDismissedMoment && notification.isDismissedMoment());
            } catch (e) { settled = true; }
            if (settled) abandonPendingSignIn();
          });
        }
      } catch (e) { log("[sync] GIS init failed", e && e.message); }
    };
    s.onerror = function () {
      log("[sync] GIS script failed to load");
      failFreshSignIn();
      abandonPendingSignIn();
    };
    document.head.appendChild(s);
  }

  // P0-3: called from app.js's applyLang() on every language toggle (the
  // same spot that already re-triggers GymCoach/GymCalendar). GIS buttons
  // take a per-render `locale` (GsiButtonConfiguration.locale), so a toggle
  // just updates gisLang and re-renders through renderAuthUI() ->
  // renderGoogleButton() — no script reload, no throwing away and
  // re-running google.accounts.id.initialize() (which used to risk a
  // double-init if a toggle landed before the first load finished).
  function refreshLocale(lang) {
    if (!CLIENT_ID) return; // no GIS ever loaded, nothing to refresh
    gisLang = lang === "ar" ? "ar" : "en";
    renderAuthUI();
  }

  window.GymSync = {
    onLocalWrite: onLocalWrite,
    syncNow: function (r) { return syncNow(r || "manual"); },
    isSignedIn: isSignedIn,
    // A refresh token is stored: the user has a session even while no access token
    // is live yet (offline cold start). Server features still need isSignedIn().
    hasSession: function () { return !!sessionStore().get(); },
    // Local changes the server has not accepted yet (see hasUnsynced above).
    hasUnsynced: hasUnsynced,
    // Current Google ID token for auth..."Bearer" calls to gym-be / gym-assistant.
    // null when signed out or the token is within 30s of expiry.
    token: function () { return isSignedIn() ? idToken : null; },
    // "google" | "local" (email/password gym-be JWT) | null when signed out.
    authMethod: function () { return isSignedIn() ? source : null; },
    // Email/password sign-in success (auth-email.js): install a gym-be JWT as
    // the session — same switch detection / migration / sync as Google.
    signInWithToken: signInWithToken,
    profile: function () { return profile ? { email: profile.email, name: profile.name } : null; },
    signOut: signOut,
    // True inside the Capacitor app (privacy.js re-auth renders the native button).
    isNative: isNative,
    // Renders the Google button into `target` (privacy.js re-auth before account deletion).
    renderGoogleButton: renderGoogleButton,
    // True when a sign-in was started on this tab (Google button tapped)
    // and hasn't yet resolved (success or definitive failure) — see
    // PENDING_KEY.
    isSignInPending: isSignInPending,
    // True when there's a legitimate reason (a mid-flight sign-in, an
    // account-switch reload, or a cold start on a device that's signed in
    // before and hasn't explicitly gone anon) to hold ui.js's boot() on a
    // "resolving…" screen instead of either an immediate login screen or a
    // silent no-op over an anon-preview session. See shouldResolveSilently().
    shouldResolveSilently: shouldResolveSilently,
    // Lets ui.js's startAnon() clean up a marker for a sign-in the user
    // backed out of before it resolved (tapped the Google button, then
    // chose "Continue without signing in" instead) — otherwise it could
    // still be fresh enough to interrupt this same anon session with the
    // resolving overlay on a later reload within PENDING_MAX_AGE_MS.
    clearSignInPending: clearSignInPending,
    // P0-3: re-renders the Google Sign-In button(s) with the app's own
    // EN/AR toggle as the locale, instead of the browser/OS locale. Safe to
    // call even when Google isn't configured (no-op).
    refreshLocale: refreshLocale,
    _debug: {
      gymKeys: gymKeys, readMeta: readMeta, buildEntries: buildEntries,
      loadCachedSession: loadCachedSession, clearCachedSession: clearCachedSession,
      flushOnHide: flushOnHide,
      markSignInPending: markSignInPending, clearSignInPending: clearSignInPending,
      abandonPendingSignIn: abandonPendingSignIn,
      // identity-forging / data-wiping hooks: test builds only, never on the
      // real production origin (see IS_PROD above).
      onCredential: IS_PROD ? undefined : onCredential,
      clearUserData: IS_PROD ? undefined : clearUserData
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initAuth);
  } else {
    initAuth();
  }
})();
