const { test, expect } = require("@playwright/test");
const { openApp } = require("./helpers");

// Military calisthenics (DAYS_MALE_CAL) is an option for men training at home:
// a question in the onboarding survey and a switch in the More tab's split panel.
test.setTimeout(60000);
const T = { timeout: 10000 };
const CONSENT = { type: "onboarding", textVersion: "onboarding.v1", withdrawnAt: null };
const MIL_IDS = ["mc_push", "mc_legs", "mc_pull"];

async function surveyRoutes(context, puts) {
  await context.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname.replace(/^.*\/api\/v1/, "");
    const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (p === "/me" && req.method() === "GET") {
      return json(200, { id: "u1", email: "t@example.com", displayName: "Tester", currentStreak: 0, totalDaysTrained: 0,
        todayDone: false, todayRested: false, trainingDays: [], onboardingCompleted: false });
    }
    if (p === "/me/consents" && req.method() === "GET") return json(200, { consents: [CONSENT] });
    if (p === "/me/onboarding" && req.method() === "PUT") { puts.push(JSON.parse(req.postData() || "{}")); return json(200, { ok: true }); }
    return route.fallback();
  });
}
async function startSurvey(browser, opts) {
  const puts = [];
  const app = await openApp(browser, Object.assign({ signedIn: true, setup: (c) => surveyRoutes(c, puts),
    ls: { gym_tours_seen: { plan: 2, coach: 2, food: 2, more: 2, watch: 1, watchOff: 1, bubble: 1 } } }, opts || {}));
  app.puts = puts;
  return app;
}
const opt = (page, name) => page.locator("#survey .svy-opt", { hasText: name }).first();
const title = (page) => page.locator("#survey #svyQ");
async function toEquipment(page, sex, days, equipment) {
  await opt(page, "Build muscle").click();
  await opt(page, sex).click();
  await page.fill("#svyAge", "30"); await page.click("#survey .svy-next");
  await page.fill("#svyH", "178"); await page.fill("#svyW", "80"); await page.click("#survey .svy-next");
  await opt(page, "Less than a year").click();
  await page.locator("#survey .svy-opt", { hasText: new RegExp("^" + days + "$") }).click();
  await expect(title(page)).toHaveText("Where will you train?", T);
  await opt(page, equipment).click();
}
async function finish(page) {
  await opt(page, "Some walking").click();
  await page.click("#survey .svy-next"); // diet
  await page.getByRole("button", { name: "Skip" }).click();
  await expect(title(page)).toHaveText("You're all set", T);
}
const dayIds = (page) => page.evaluate(() => DAYS.map((d) => d.id));
const goMore = (page) => page.evaluate(() => GymUI.navigate("more", { instant: true }));

test.describe("survey", () => {
  test("a man training at home with no equipment can pick Military calisthenics", async ({ browser }) => {
    const { context, page, puts } = await startSurvey(browser);
    await toEquipment(page, "Male", 5, "No equipment");
    await expect(title(page)).toHaveText("Which home program?", T);
    await opt(page, "Military calisthenics").click();
    await finish(page);
    await expect(page.locator("#survey .svy-sum-val")).toHaveText("Male · Military calisthenics");
    await expect(page.locator("#survey .svy-sum-meta")).toHaveText("Build muscle · 3 days a week");
    expect(await dayIds(page)).toEqual(MIL_IDS);
    expect(await page.evaluate(() => localStorage.getItem("gym_style"))).toBe("cal");
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("gym_split")))).toEqual({ days: 0, where: "home", tools: [] });
    // the answer stays on the device; the server still gets the days the user can train
    expect(puts).toHaveLength(1);
    expect(puts[0].homeProgram).toBeUndefined();
    expect(puts[0].trainingDaysPerWeek).toBe(5);
    await context.close();
  });

  test("home with equipment: the question comes after the tools", async ({ browser }) => {
    const { context, page } = await startSurvey(browser);
    await toEquipment(page, "Male", 4, "Home, with some equipment");
    await expect(title(page)).toHaveText("What do you have at home?", T);
    await page.getByRole("checkbox", { name: "Resistance bands" }).click();
    await page.click("#survey .svy-next");
    await opt(page, "Military calisthenics").click();
    await finish(page);
    expect(await dayIds(page)).toEqual(MIL_IDS);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("gym_split")).tools)).toEqual(["band"]);
    await context.close();
  });

  test("women, the gym and 2-day plans are not asked", async ({ browser }) => {
    for (const [sex, days, eq] of [["Female", 4, "No equipment"], ["Male", 4, "Gym"], ["Male", 2, "No equipment"]]) {
      const { context, page } = await startSurvey(browser);
      await toEquipment(page, sex, days, eq);
      await expect(title(page)).toHaveText("How active is your day?", T);
      await context.close();
    }
  });

  test("switching to Female after answering drops the answer", async ({ browser }) => {
    const { context, page } = await startSurvey(browser);
    await toEquipment(page, "Male", 4, "No equipment");
    await opt(page, "Military calisthenics").click();
    await expect(title(page)).toHaveText("How active is your day?", T);
    for (let i = 0; i < 7; i++) await page.click("#survey .svy-back");
    await expect(title(page)).toHaveText("Which plan fits you?", T);
    await opt(page, "Female").click();
    await expect(title(page)).toHaveText("How old are you?", T);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("gym_survey_draft")).a.homeProgram)).toBeUndefined();
    await context.close();
  });

  test("Arabic: the question renders RTL at 360px", async ({ browser }) => {
    const { context, page } = await startSurvey(browser, { lang: "ar", viewport: { width: 360, height: 740 } });
    await page.locator("#survey .svy-opt").first().waitFor(T);
    await page.locator("#survey .svy-opt").first().click(); // goal
    await expect(title(page)).toHaveText("أي خطة تناسبك؟", T);
    await page.locator("#survey .svy-opt").first().click(); // male
    await page.fill("#svyAge", "30"); await page.click("#survey .svy-next");
    await page.fill("#svyH", "178"); await page.fill("#svyW", "80"); await page.click("#survey .svy-next");
    await expect(title(page)).toHaveText("منذ متى وأنت تتمرن؟", T);
    await page.locator("#survey .svy-opt").first().click(); // experience
    await expect(title(page)).toHaveText("كم يوماً في الأسبوع تقدر تتمرن؟", T);
    await page.locator("#survey .svy-opt").nth(1).click(); // 3 days
    await expect(title(page)).toHaveText("أين ستتمرن؟", T);
    await page.locator("#survey .svy-opt").nth(2).click(); // no equipment
    await expect(title(page)).toHaveText("أي برنامج منزلي تفضّل؟", T);
    await expect(page.locator("#survey .svy-opt").nth(1)).toHaveText("كاليستنكس عسكري");
    expect(await page.evaluate(() => document.documentElement.dir)).toBe("rtl");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await context.close();
  });
});

test.describe("More tab", () => {
  test("the men's in-house program is named Military calisthenics; the women's keeps its name", async ({ browser }) => {
    const { context, page } = await openApp(browser, { signedIn: true });
    await goMore(page);
    const btn = page.locator('[data-style-btn="cal"]');
    await expect(btn).toHaveText("Military calisthenics");
    await page.click('[data-plan-btn="female"]');
    await expect(btn).toHaveText("In-House / Bodyweight");
    await context.close();
  });

  test("Arabic name", async ({ browser }) => {
    const { context, page } = await openApp(browser, { signedIn: true, lang: "ar" });
    await expect(page.locator('[data-style-btn="cal"]')).toHaveText("كاليستنكس عسكري");
    await context.close();
  });

  test("a home split offers a switch to Military calisthenics, for men only", async ({ browser }) => {
    const { context, page } = await openApp(browser, { signedIn: true });
    await page.evaluate(() => GymSplits.applyChoice({ days: 4, where: "home", tools: ["dumbbell"] }));
    await goMore(page);
    const sw = page.locator('#splitPanel [data-sp-military]');
    await expect(sw).toHaveText("Switch to Military calisthenics");
    await sw.click();
    expect(await dayIds(page)).toEqual(MIL_IDS);
    expect(await page.evaluate(() => localStorage.getItem("gym_style"))).toBe("cal");
    const c = await page.evaluate(() => JSON.parse(localStorage.getItem("gym_split")));
    expect(c.days).toBe(0);
    expect(c.where).toBe("home");
    await expect(page.locator("#appTitleEl")).toContainText("Military calisthenics");
    // gym splits and women's home splits have no switch
    await page.evaluate(() => GymSplits.applyChoice({ days: 4, where: "gym" }));
    await goMore(page);
    await expect(page.locator('#splitPanel [data-sp-military]')).toHaveCount(0);
    await page.click('[data-plan-btn="female"]');
    await page.evaluate(() => GymSplits.applyChoice({ days: 4, where: "home" }));
    await goMore(page);
    await expect(page.locator('#splitPanel [data-sp-military]')).toHaveCount(0);
    await context.close();
  });
});
