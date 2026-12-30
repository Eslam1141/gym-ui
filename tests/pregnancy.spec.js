const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");
const { openApp, tickSets } = require("./helpers");

// The pregnancy home plan (DAYS_FEMALE_PRENATAL): women only, behind a "my doctor said OK" check,
// and the choice never leaves the device.
test.setTimeout(60000);
const T = { timeout: 8000 };
const IDS = ["fh_1", "fh_2", "fh_3"];
const dayIds = (page) => page.evaluate(() => DAYS.map((d) => d.id));
const goMore = (page) => page.evaluate(() => GymUI.navigate("more", { instant: true }));
const btn = (page) => page.locator('[data-style-btn="prenatal"]');
async function turnOn(page) {
  await goMore(page);
  await btn(page).click();
  await page.locator("#prenatalSheet .syd-yes").click();
  await expect(page.locator("#prenatalWarn")).toBeVisible(T);
}

test("the data: clips, Arabic and equipment are complete; ids are new and don't name the pregnancy", async ({ browser }) => {
  const { context, page } = await openApp(browser, { signedIn: true, plan: "female" });
  const info = await page.evaluate(() => {
    const ex = DAYS_FEMALE_PRENATAL.flatMap((d) => d.exercises);
    const ids = ex.map((e) => e.id).concat(DAYS_FEMALE_PRENATAL.map((d) => d.id));
    const others = GymApp.allDaySets().filter((s) => s !== DAYS_FEMALE_PRENATAL).flatMap((s) => s.flatMap((d) => [d.id].concat(d.exercises.map((e) => e.id))));
    const shapes = MUSCLE_SHAPES.map((s) => s.id);
    return {
      ids, vids: ex.map((e) => [e.id, e.vid]),
      clash: ids.filter((id) => others.includes(id)),
      bad: ex.filter((e) => !/^[A-Za-z0-9_-]{11}$/.test(e.vid) || !shapes.includes(e.shape) || (e.shape2 && !shapes.includes(e.shape2)) || !e.tools.every((k) => HOME_TOOL_KEYS.includes(k))).map((e) => e.id),
      noAr: ex.filter((e) => !AR_EX[e.en]).map((e) => e.en).concat(DAYS_FEMALE_PRENATAL.filter((d) => !AR_DAY[d.label] || !AR_MUS[d.muscles]).map((d) => d.id)),
      hard: ex.filter((e) => e.tier !== "easy").map((e) => e.id)
    };
  });
  expect(new Set(info.ids).size).toBe(info.ids.length);
  expect(info.ids.every((id) => /^fh_?\d/.test(id))).toBe(true);
  expect([info.clash, info.bad, info.noAr, info.hard]).toEqual([[], [], [], []]);
  const doc = fs.readFileSync(path.join(__dirname, "..", "docs", "approved-clips-2026-12-29-pregnancy.md"), "utf8").split("\n");
  for (const [id, vid] of info.vids) {
    const row = doc.find((l) => l.includes("| " + vid + " |") && l.includes("| " + id + " |"));
    expect(row, id).toBeTruthy();
    expect(Number(row.split("|").map((c) => c.trim()).filter(Boolean).slice(-2)[0]), id).toBeLessThanOrEqual(90);
  }
  await context.close();
});

test("it needs the doctor check; cancelling changes nothing", async ({ browser }) => {
  const { context, page } = await openApp(browser, { signedIn: true, plan: "female" });
  const before = await dayIds(page);
  await goMore(page);
  await btn(page).click();
  const sheet = page.locator("#prenatalSheet");
  await expect(sheet).toContainText("Check with your doctor or midwife first");
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0, T);
  expect(await dayIds(page)).toEqual(before);
  await btn(page).click();
  await sheet.locator(".syd-no").click();
  await expect(sheet).toHaveCount(0, T);
  expect(await dayIds(page)).toEqual(before);
  await btn(page).click();
  await sheet.locator(".syd-yes").click();
  await expect(page.locator("#appTitleEl")).toContainText("Pregnancy", T);
  expect(await dayIds(page)).toEqual(IDS);
  await context.close();
});

test("plan screen: stop card, easy warm-up, tips, no swap; survives a reload and turns off cleanly", async ({ browser }) => {
  const { context, page, consoleErrors } = await openApp(browser, { signedIn: true, plan: "female" });
  await turnOn(page);
  await expect(page.locator("#prenatalWarn")).toContainText("Stop and call your doctor");
  await expect(page.locator(".warmup-sum")).toHaveText("5 min easy walking · gentle mobility");
  await expect(page.locator("#warmupSteps")).not.toContainText("85%");
  await expect(page.locator("#warmupVidBtn")).toBeHidden();
  await expect(page.locator("#exList .ex-card")).toHaveCount(6);
  await expect(page.locator("#exList [data-swap]:visible")).toHaveCount(0); // swaps come from the general library
  await expect(page.locator("#notesList")).toContainText("After birth");
  expect(await page.evaluate(() => GymVerify.evidence(GymDate.key(), "fh_1").plan)).toBe("home");

  await page.reload();
  await page.waitForFunction(() => window.GymRest && window.GymDate);
  expect(await dayIds(page)).toEqual(IDS);
  await goMore(page);
  await expect(page.locator("#moreSplit")).toBeHidden();
  await page.locator('[data-style-btn="cal"]').click();
  expect((await dayIds(page))[0]).toBe("fc_push");
  expect(await page.evaluate(() => localStorage.getItem("gym_prenatal"))).toBe(null);
  await expect(page.locator("#prenatalWarn")).toBeHidden();
  await expect(page.locator("#warmupSteps")).toContainText("85%");
  await expect(page.locator("#exList [data-swap]:visible")).not.toHaveCount(0);
  expect(consoleErrors.filter((e) => !/404|ERR_/.test(e))).toEqual([]);
  await context.close();
});

test("nothing that says she is pregnant is sent, and the synced program and split are left alone", async ({ browser }) => {
  const sent = [];
  const { context, page } = await openApp(browser, { signedIn: true, plan: "female" });
  await page.evaluate(() => GymSplits.applyChoice({ days: 4, where: "home", tools: ["band"] }));
  const split = await page.evaluate(() => localStorage.getItem("gym_split"));
  page.on("request", (q) => { if (/\/api\/v1\//.test(q.url())) sent.push(q.url() + " " + (q.postData() || "")); });
  await turnOn(page);
  await page.locator("#dayTabs .day-chip").nth(2).click();
  await tickSets(page, "fh3_a");
  await page.clock.fastForward(130000);
  await expect.poll(() => sent.some((x) => x.includes("fh3_a")), T).toBe(true);
  expect(sent.join("\n")).not.toMatch(/prenatal|pregnan/i);
  expect(await page.evaluate(() => [localStorage.getItem("gym_style"), localStorage.getItem("gym_split")])).toEqual(["gym", split]);
  await context.close();
});

test("women only: a man never sees it, and switching to Male leaves it", async ({ browser }) => {
  const { context, page } = await openApp(browser, { signedIn: true, plan: "male" });
  await goMore(page);
  await expect(btn(page)).toBeHidden();
  await page.locator('[data-plan-btn="female"]').click();
  await turnOn(page);
  await goMore(page);
  await page.locator('[data-plan-btn="male"]').click();
  expect((await dayIds(page))[0]).toMatch(/^m_/);
  expect(await page.evaluate(() => localStorage.getItem("gym_prenatal"))).toBe(null);
  await context.close();
});

test("Arabic at 360px: check, plan and moves are translated and nothing overflows", async ({ browser }) => {
  const { context, page } = await openApp(browser, { signedIn: true, plan: "female", lang: "ar", viewport: { width: 360, height: 740 } });
  await goMore(page);
  await btn(page).click();
  await expect(page.locator("#pnTitle")).toHaveText("قبل أن تبدئي");
  if (process.env.SHOTS) { await page.waitForTimeout(400); await page.screenshot({ path: process.env.SHOTS + "/ar-sheet.png" }); }
  await page.locator("#prenatalSheet .syd-yes").click();
  await expect(page.locator("#exList")).toContainText("المحارة", T);
  await expect(page.locator("#appTitleEl")).toContainText("الحمل");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  if (process.env.SHOTS) { await page.waitForTimeout(600); await page.screenshot({ path: process.env.SHOTS + "/ar-plan.png", fullPage: true }); }
  await context.close();
});
