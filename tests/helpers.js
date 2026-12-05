// Shared setup for the rest-days specs: own context per test, Cairo timezone,
// fake clock, and an in-memory stand-in for the gym-be endpoints.
const NOW = "2026-10-02T07:00:00Z"; // Friday 10:00 in Cairo; yesterday = 2026-10-01
const TODAY = "2026-10-02";
const YESTERDAY = "2026-10-01";
const DAY_ID = "m_upper";
const EX_IDS = ["mua_bench", "mua_pulldown", "mua_ohp", "mua_row", "mua_lateral", "mua_facepull"];

function makeServer(over) {
  return Object.assign({
    records: [], restDays: [], left: 2, streak: 3, todayDone: false,
    completeStatus: 200, completeError: "", log: []
  }, over || {});
}

async function mockApi(context, s) {
  await context.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^.*\/api\/v1/, "");
    const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const body = () => { try { return JSON.parse(req.postData() || "{}"); } catch (e) { return {}; } };
    s.log.push({ method: req.method(), path, query: url.search, body: req.method() === "POST" ? body() : null });

    if (path === "/app-config") {
      // verifyStrict defaults to TRUE here so the verified-training-days specs keep exercising the enforced rules
      if (s.appConfigFail) return json(500, { error: { code: "internal", message: "down" } });
      return json(200, { verifyStrict: s.verifyStrict !== false });
    }
    if (path === "/me") {
      // held records (flagged/pending) are "on hold": they neither break nor extend the streak
      const held = s.records.filter((r) => r.state === "flagged" || r.state === "pending");
      return json(200, {
        id: "u1", email: "t@example.com", displayName: "Tester", currentStreak: s.streak, totalDaysTrained: 5,
        heldDays: s.heldDays != null ? s.heldDays : held.length, todayHeld: s.todayHeld != null ? s.todayHeld : held.some((r) => r.date === TODAY),
        todayDone: s.todayDone, todayRested: s.restDays.includes(TODAY), trainingDays: [], isAdmin: !!s.isAdmin,
        ...(s.onboardingCompleted === undefined ? {} : { onboardingCompleted: s.onboardingCompleted })
      });
    }
    if (path === "/workouts/complete" && req.method() === "GET") {
      const from = url.searchParams.get("from") || "0000", to = url.searchParams.get("to") || "9999";
      const inR = (d) => (typeof d === "string" ? d : d.date) >= from && (typeof d === "string" ? d : d.date) <= to;
      return json(200, { records: s.records.filter(inR), restDays: s.restDays.filter(inR), restDaysLeftThisWeek: s.left });
    }
    if (path === "/workouts/complete" && req.method() === "POST") {
      const status = s.completeStatus; // decided on arrival, before any gate
      if (s.gate) await s.gate;
      const b = body();
      if (s.rejectToday && b.today) return json(400, { error: { code: "invalid_request", message: "today" } });
      if (s.poisonDay && b.dayId === s.poisonDay) return json(400, { error: { code: "invalid_request", message: "bad" } });
      if (status !== 200) return json(status, { error: { code: s.completeError, message: "x" } });
      // what gym-be answers: the stored record with its state ("verified" unless a test sets nextState)
      const rec = { date: b.date, dayId: b.dayId, state: s.nextState || "verified" };
      s.records.push(rec);
      if (b.date === TODAY && (rec.state === "verified" || rec.state === "approved" || rec.state === "")) s.todayDone = true;
      return json(201, rec);
    }
    if (path === "/workouts/rest" && req.method() === "POST") {
      if (s.restStatus) return json(s.restStatus, { error: { code: "unauthorized", message: "x" } });
      if (s.left <= 0 || s.forceLimit) return json(409, { error: { code: "rest_day_limit", message: "limit" } });
      const b = body();
      s.restDays.push(b.date);
      s.left--;
      return json(200, { date: b.date, restDaysLeftThisWeek: s.left });
    }
    if (path.startsWith("/workouts/rest/") && req.method() === "DELETE") {
      const d = path.split("/").pop();
      s.restDays = s.restDays.filter((x) => x !== d);
      s.left = Math.min(2, s.left + 1);
      return json(200, { restDaysLeftThisWeek: s.left });
    }
    return json(404, { error: { code: "not_found", message: "mock" } });
  });
}

// opts: { tours (true = leave the first-visit screen tours unseen), setup (async (context, server) => ...: extra routes), termsOk (false = leave the sign-up agreement unrecorded), termsSynced (false = the agreement is on the device but not yet on the server), signedIn, sub (raw gym_user_sub; without signedIn = a lapsed session), lang, theme, plan, checks, ls: {key: value}, server, viewport }
async function openApp(browser, opts) {
  opts = opts || {};
  const context = await browser.newContext({
    ...(process.env.PW_BASE ? { baseURL: process.env.PW_BASE } : {}),
    timezoneId: "Africa/Cairo", locale: opts.lang === "ar" ? "ar-EG" : "en-US", serviceWorkers: "block",
    viewport: opts.viewport || { width: 390, height: 844 },
    ...(opts.contextOptions || {})   // e.g. { hasTouch: true, isMobile: true } for a phone's coarse pointer
  });
  const server = makeServer(opts.server);
  await mockApi(context, server);
  if (opts.setup) await opts.setup(context, server); // routes added here win over mockApi's (use route.fallback() to pass a request on)
  const consoleErrors = [];
  await context.addInitScript((o) => {
    try {
      if (sessionStorage.getItem("__seeded")) return;
      sessionStorage.setItem("__seeded", "1");
      const ls = localStorage;
      ls.setItem("gym_lang", o.lang || "en");
      ls.setItem("gym_onboarded", "1");
      if (o.termsOk !== false) ls.setItem("gym_terms_ok", "terms.v2"); // the agreement line has its own spec
      if (o.termsOk !== false && o.termsSynced !== false) ls.setItem("gym_terms_synced", "terms.v2"); // the server already has it (terms-update.js would POST it otherwise)
      ls.setItem("gym_plan", o.plan || "male");
      ls.setItem("gym_style", "gym");
      ls.setItem("gym_theme", o.theme || "dark");
      if (!o.signedIn && !o.sub) ls.setItem("gym_anon", "1");
      if (o.sub) ls.setItem("gym_user_sub", o.sub);
      if (o.checks) ls.setItem("gym_checks", JSON.stringify(o.checks));
      // The first-visit screen tours (tour.js) cover the screen ~1.2 s after a signed-in boot and
      // swallow clicks; only tour.spec.js (tours: true) wants them.
      if (!o.tours) ls.setItem("gym_tours_seen", JSON.stringify({ plan: 2, coach: 2, food: 2, more: 2, watch: 1, watchOff: 1, bubble: 1 }));
      Object.keys(o.ls || {}).forEach((k) => ls.setItem(k, JSON.stringify(o.ls[k])));
      if (o.signedIn) {
        sessionStorage.setItem("gymauth_session", JSON.stringify({
          token: "tok", exp: o.exp, source: "local", profile: { name: "Tester", email: "t@example.com" }
        }));
      }
    } catch (e) {}
  }, Object.assign({ exp: Math.floor(Date.parse(NOW) / 1000) + 20 * 3600 }, opts));
  const page = await context.newPage();
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  await page.clock.install({ time: new Date(NOW) });
  await page.goto("/index.html");
  await page.waitForFunction(() => window.GymRest && window.GymDate, null, { timeout: 15000 });
  await page.evaluate(() => window.GymAppConfig && window.GymAppConfig.ready); // the startup app-config fetch has settled
  return { context, page, server, consoleErrors };
}

// The first-run survey opens on its language step: tap English ("en") or العربية ("ar")
// and wait until the survey has moved on (consent screen or first question).
async function pickSurveyLang(page, code) {
  const btn = page.locator(`#survey .svy-lang-opt[data-lang-code="${code || "en"}"]`);
  await btn.click({ timeout: 10000 });
  await page.locator("#survey .svy-lang-opt").first().waitFor({ state: "detached", timeout: 10000 });
}

// Ticks the first `n` sets of one exercise (all of them when n is omitted), moving the fake clock
// past the 60 s minimum gap before each tap. Resolves to how many it ticked.
// gapMs sets the spacing: use ~150000 over a whole day when the 50 min gym minimum matters.
async function tickSets(page, exId, n, gapMs) {
  const sets = page.locator(`.set-chk[data-set-ex="${exId}"]`);
  const total = n == null ? await sets.count() : n;
  for (let i = 0; i < total; i++) {
    await page.clock.fastForward(gapMs || 61000);
    await sets.nth(i).click();
  }
  return total;
}

// A gymday_verify seed (pass as `ls`): today's Classic Upper day with every set ticked 150 s apart
// from 60 min before NOW (opts.startAgoMin / opts.stepMs change that), except the exercises in `skip`. Finishing the rest with tickSets then
// makes a day long enough (gym minimum 50 min) to be judged verified.
function verifiedSeed(skip, opts) {
  const stepMs = (opts && opts.stepMs) || 150000;
  const counts = { mua_bench: 4, mua_pulldown: 4, mua_ohp: 3, mua_row: 4, mua_lateral: 3, mua_facepull: 3 };
  const start = Date.parse(NOW) - ((opts && opts.startAgoMin) || 60) * 60000;
  const ticks = {};
  let n = 0;
  EX_IDS.forEach((id) => {
    if ((skip || []).includes(id)) return;
    ticks[id] = Array.from({ length: counts[id] }, () => start + stepMs * n++);
  });
  return { gymday_verify: { [TODAY + "_" + DAY_ID]: { start, last: start + stepMs * (n - 1), ticks, state: "" } } };
}

module.exports = { openApp, pickSurveyLang, tickSets, verifiedSeed, NOW, TODAY, YESTERDAY, DAY_ID, EX_IDS };
