const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");
const { openApp } = require("./helpers");

test.setTimeout(60000);
const T = { timeout: 8000 };
const dayIds = (page) => page.evaluate(() => DAYS.map((d) => d.id));
const goMore = (page) => page.evaluate(() => GymUI.navigate("more", { instant: true }));
const pilatesBtn = (page) => page.locator('[data-style-btn="pilates"]');

test.describe("Pilates program (women, home)", () => {
  test("the data follows the video rules: 3 days, every move has a clip, ids are unique and new", async ({ browser }) => {
    const { context, page } = await openApp(browser, { signedIn: true, plan: "female" });
    const info = await page.evaluate(() => {
      const ids = DAYS_FEMALE_PILATES.flatMap((d) => d.exercises.map((e) => e.id));
      const others = [DAYS_PREVIEW, DAYS_MALE, LEGACY_MALE_DAYS, DAYS_FEMALE, DAYS_MALE_CAL, DAYS_FEMALE_CAL, DAYS_EXTRA]
        .flatMap((s) => s.flatMap((d) => [d.id].concat(d.exercises.map((e) => e.id))));
      const shapes = MUSCLE_SHAPES.map((s) => s.id);
      return {
        days: DAYS_FEMALE_PILATES.map((d) => d.id),
        ids,
        clash: ids.concat(DAYS_FEMALE_PILATES.map((d) => d.id)).filter((id) => others.indexOf(id) >= 0),
        bad: DAYS_FEMALE_PILATES.flatMap((d) => d.exercises).filter((e) =>
          !/^[A-Za-z0-9_-]{11}$/.test(e.vid || "") || shapes.indexOf(e.shape) < 0 || (e.shape2 && shapes.indexOf(e.shape2) < 0) ||
          !(e.sets > 0) || !e.reps || !(e.rest > 0) || JSON.stringify(e.tools) !== '["none"]').map((e) => e.id),
        noAr: DAYS_FEMALE_PILATES.flatMap((d) => d.exercises).filter((e) => !AR_EX[e.en]).map((e) => e.en),
        noArDay: DAYS_FEMALE_PILATES.filter((d) => !AR_DAY[d.label] || !AR_MUS[d.muscles]).map((d) => d.id),
        inBuilder: window.GymApp.allDaySets().indexOf(DAYS_FEMALE_PILATES) >= 0,
        video: window.GymExerciseVideo("The Hundred")
      };
    });
    expect(info.days).toEqual(["fp_core", "fp_lower", "fp_full"]);
    expect(new Set(info.ids).size).toBe(info.ids.length);
    expect(info.clash).toEqual([]);
    expect(info.bad).toEqual([]);
    expect(info.noAr).toEqual([]);
    expect(info.noArDay).toEqual([]);
    expect(info.inBuilder).toBe(true);
    expect(info.video).toBe("c39y4DbI8Jg");
    await context.close();
  });

  test("every Pilates clip is listed in the clip doc at 90 seconds or less", async ({ browser }) => {
    const { context, page } = await openApp(browser, { signedIn: true, plan: "female" });
    const vids = await page.evaluate(() => DAYS_FEMALE_PILATES.flatMap((d) => d.exercises.map((e) => [e.id, e.vid])));
    const doc = fs.readFileSync(path.join(__dirname, "..", "docs", "approved-clips-2026-12-02-pilates.md"), "utf8");
    for (const [id, vid] of vids) {
      const row = doc.split("\n").find((l) => l.indexOf("| " + vid + " |") >= 0 && l.indexOf("| " + id + " |") >= 0);
      expect(row, id + " " + vid).toBeTruthy();
      const secs = Number(row.split("|").map((c) => c.trim()).filter(Boolean).slice(-2)[0]);
      expect(secs, id).toBeLessThanOrEqual(90);
    }
    await context.close();
  });

  test("a female user picks Pilates in More; plan, notes, title and Arabic follow, and it survives a reload", async ({ browser }) => {
    const { context, page, consoleErrors } = await openApp(browser, { signedIn: true, plan: "female" });
    await goMore(page);
    await expect(pilatesBtn(page)).toBeVisible(T);
    await pilatesBtn(page).click();
    await expect(pilatesBtn(page)).toHaveClass(/\bon\b/, T);
    expect(await dayIds(page)).toEqual(["fp_core", "fp_lower", "fp_full"]);
    expect(await page.evaluate(() => localStorage.getItem("gym_style"))).toBe("pilates");
    await expect(page.locator("#appTitleEl")).toContainText("Pilates", T);
    await expect(page.locator("#exList")).toContainText("The Hundred", T);
    await expect(page.locator("#notesBox")).toContainText("Core · Lower Body · Full Body", T);
    // the verifier treats Pilates as a home plan (30 min minimum), like the in-house plan
    expect(await page.evaluate(() => GymVerify.evidence(GymDate.key(), "fp_core").plan)).toBe("home");

    await page.reload();
    await page.waitForFunction(() => window.GymRest && window.GymDate);
    expect(await dayIds(page)).toEqual(["fp_core", "fp_lower", "fp_full"]);

    await page.evaluate(() => GymPrefs.toggleLang());
    await expect(page.locator("#exList")).toContainText("المئة (بيلاتس)", T);
    await expect(page.locator("#appTitleEl")).toContainText("بيلاتس", T);
    expect(consoleErrors.filter((e) => !/404/.test(e))).toEqual([]);
    await context.close();
  });

  test("Pilates is only offered to the female plan; switching to male falls back to In-House", async ({ browser }) => {
    const { context, page } = await openApp(browser, { signedIn: true, plan: "male" });
    await goMore(page);
    await expect(pilatesBtn(page)).toBeHidden(T);
    await page.locator('[data-plan-btn="female"]').click();
    await goMore(page);
    await expect(pilatesBtn(page)).toBeVisible(T);
    await pilatesBtn(page).click();
    expect(await dayIds(page)).toEqual(["fp_core", "fp_lower", "fp_full"]);
    await goMore(page);
    await page.locator('[data-plan-btn="male"]').click();
    expect(await page.evaluate(() => localStorage.getItem("gym_style"))).toBe("cal");
    expect(await dayIds(page)).toEqual(await page.evaluate(() => DAYS_MALE_CAL.map((d) => d.id)));
    await goMore(page);
    await expect(pilatesBtn(page)).toBeHidden(T);
    await context.close();
  });
});
