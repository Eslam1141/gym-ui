const { test, expect } = require("@playwright/test");
const path = require("path");
const fs = require("fs");
const { openApp } = require("./helpers");

// First-run survey, language step: the very first screen asks English or
// العربية. The pick switches the whole app (lang/dir, RTL for Arabic) through
// GymPrefs.setLang, is stored in gym_lang (synced to the account), and the
// consent screen and questions that follow use it.
test.setTimeout(60000);
const T = { timeout: 10000 };
const SHOTS = path.join(__dirname, "..", "docs", "screenshots", "2026-12-02-survey-language");
const CONSENT = { type: "onboarding", textVersion: "onboarding.v1", withdrawnAt: null };

function backend(over) {
  const b = Object.assign({ consents: [], log: [] }, over || {});
  b.setup = async (context) => {
    await context.route("**/api/v1/**", async (route) => {
      const req = route.request();
      const p = new URL(req.url()).pathname.replace(/^.*\/api\/v1/, "");
      const m = req.method();
      const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (p === "/me" && m === "GET") {
        return json(200, { id: "u1", email: "t@example.com", displayName: "Tester", currentStreak: 0, totalDaysTrained: 0,
          todayDone: false, todayRested: false, trainingDays: [], onboardingCompleted: false });
      }
      if (!p.startsWith("/me/consents") && p !== "/me/onboarding") return route.fallback();
      b.log.push({ m, p, body: m === "POST" || m === "PUT" ? JSON.parse(req.postData() || "{}") : null });
      if (p === "/me/consents" && m === "GET") return json(200, { consents: b.consents });
      if (p === "/me/consents" && m === "POST") { b.consents.push(CONSENT); return json(201, {}); }
      return json(200, { ok: true });
    });
  };
  return b;
}
async function open(browser, b, opts) {
  return openApp(browser, Object.assign({ signedIn: true, setup: b.setup }, opts || {}));
}
const q = (page) => page.locator("#survey #svyQ");
const langOpt = (page, code) => page.locator(`#survey .svy-lang-opt[data-lang-code="${code}"]`);
const htmlLang = (page) => page.evaluate(() => ({
  lang: document.documentElement.lang, dir: document.documentElement.dir, stored: localStorage.getItem("gym_lang")
}));

test("the survey opens on the language step, in both languages, and sends nothing", async ({ browser }) => {
  const b = backend();
  const { context, page } = await open(browser, b);
  await expect(q(page)).toHaveText("Choose your language", T);
  await expect(page.locator("#survey .svy-q-alt")).toHaveText("اختر لغتك");
  await expect(page.locator("#survey .svy-lang-opt")).toHaveText(["English", "العربية"]);
  await expect(page.locator("#survey .svy-lang-opt .svy-opt-label").nth(1)).toHaveAttribute("lang", "ar");
  await expect(page.locator("#survey .svy-progress")).toHaveCount(0); // not one of the numbered questions
  await expect(page.locator("#survey .svy-back")).toBeHidden();
  expect(b.log.filter((r) => r.m !== "GET")).toEqual([]);
  await context.close();
});

test("picking Arabic switches the app to Arabic RTL, then the consent is asked in Arabic", async ({ browser }) => {
  const b = backend();
  const { context, page } = await open(browser, b);
  await langOpt(page, "ar").click(T);
  await expect(q(page)).toHaveText("قبل أن نبدأ", T);
  expect(await htmlLang(page)).toEqual({ lang: "ar", dir: "rtl", stored: "ar" });
  await expect(page.locator("#langBtn")).toBeAttached();
  await page.getByRole("button", { name: "أوافق وأتابع" }).click();
  await expect(q(page)).toHaveText("ما هدفك الأساسي؟", T);
  expect(b.log.find((r) => r.m === "POST").body.lang).toBe("ar");
  await context.close();
});

test("Back from the consent screen returns to the language step; English switches back to LTR", async ({ browser }) => {
  const b = backend();
  const { context, page } = await open(browser, b);
  await langOpt(page, "ar").click(T);
  await expect(q(page)).toHaveText("قبل أن نبدأ", T);
  await page.locator("#survey .svy-back").click();
  await expect(q(page)).toHaveText("اختر لغتك", T);
  await expect(page.locator("#survey .svy-q-alt")).toHaveText("Choose your language");
  await expect(langOpt(page, "ar")).toHaveAttribute("aria-checked", "true");
  await langOpt(page, "en").click();
  await expect(q(page)).toHaveText("Before we start", T);
  expect(await htmlLang(page)).toEqual({ lang: "en", dir: "ltr", stored: "en" });
  expect(b.log.filter((r) => r.m !== "GET")).toEqual([]);
  await context.close();
});

test("with the consent already given: language, then the first question; its Back returns to the language", async ({ browser }) => {
  const b = backend({ consents: [CONSENT] });
  const { context, page } = await open(browser, b);
  await langOpt(page, "en").click(T);
  await expect(q(page)).toHaveText("What's your main goal?", T);
  await expect(page.locator("#survey .svy-count")).toHaveText("1 of 10");
  await page.locator("#survey .svy-back").click();
  await expect(q(page)).toHaveText("Choose your language", T);
  await context.close();
});

test("the pick is remembered: a reload resumes after the language step", async ({ browser }) => {
  const b = backend({ consents: [CONSENT] });
  const { context, page } = await open(browser, b);
  await langOpt(page, "ar").click(T);
  await expect(q(page)).toHaveText("ما هدفك الأساسي؟", T);
  await page.reload();
  await expect(q(page)).toHaveText("ما هدفك الأساسي؟", T);
  expect(await htmlLang(page)).toEqual({ lang: "ar", dir: "rtl", stored: "ar" });
  await context.close();
});

test("Not now on the language step closes the survey and sends nothing", async ({ browser }) => {
  const b = backend();
  const { context, page } = await open(browser, b);
  await expect(q(page)).toHaveText("Choose your language", T);
  await page.getByRole("button", { name: "Not now" }).click();
  await expect(page.locator("#survey")).toBeHidden(T);
  await expect(page.locator("#setupCard")).toBeVisible(T);
  expect(b.log.filter((r) => r.m !== "GET")).toEqual([]);
  await context.close();
});

for (const [lang, theme] of [["en", "light"], ["en", "dark"], ["ar", "light"], ["ar", "dark"]]) {
  test(`language step at 360px: ${lang} ${theme}`, async ({ browser }) => {
    const b = backend();
    const { context, page, consoleErrors } = await open(browser, b, { lang, theme, viewport: { width: 360, height: 740 } });
    await expect(q(page)).toHaveText(lang === "ar" ? "اختر لغتك" : "Choose your language", T);
    await page.waitForTimeout(700); // entrance animation
    const geo = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      opts: Array.from(document.querySelectorAll("#survey .svy-lang-opt")).map((e) => e.getBoundingClientRect().toJSON())
    }));
    expect(geo.scrollW).toBeLessThanOrEqual(360);
    expect(geo.opts).toHaveLength(2);
    for (const r of geo.opts) {
      expect(r.height).toBeGreaterThanOrEqual(44);
      expect(r.left).toBeGreaterThanOrEqual(0);
      expect(r.right).toBeLessThanOrEqual(360);
    }
    expect(consoleErrors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `language-${lang}-${theme}-360.png`) });
    await context.close();
  });
}
