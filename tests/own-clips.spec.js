const { test, expect } = require("@playwright/test");
const fs = require("node:fs");
const path = require("node:path");
const { openApp } = require("./helpers");

test.setTimeout(60000);
const ROOT = path.join(__dirname, "..");

test.describe("Our own trainer clips", () => {
  test("a move with our clip plays it with no YouTube frame; others still use YouTube", async ({ browser }) => {
    const { context, page } = await openApp(browser, { signedIn: true });
    await page.evaluate(() => openVideoModal({ id: "fla_goblet", en: "Goblet Squat", vid: "0OWbS1WiUGU" }));
    const video = page.locator("#modalFrame video");
    await expect(video).toHaveAttribute("src", "clips/goblet-squat.mp4");
    await expect(page.locator("#modalFrame iframe")).toHaveCount(0);
    await page.evaluate(() => closeVideoModal());
    await expect(video).toHaveCount(0);
    await page.evaluate(() => openVideoModal({ id: "pv_legpress", en: "Leg Press", vid: "nDh_BlnLCGc" }));
    await expect(page.locator("#modalFrame iframe")).toHaveAttribute("src", /youtube-nocookie\.com\/embed\/nDh_BlnLCGc/);
    await context.close();
  });

  test("every mapped clip belongs to a real exercise and has its video and poster", async ({ browser }) => {
    const { context, page } = await openApp(browser, { signedIn: true });
    const { clips, vids } = await page.evaluate(() => ({ clips: OWN_CLIPS, vids: Object.values(EX_VID) }));
    for (const [vid, name] of Object.entries(clips)) {
      expect(vids).toContain(vid);
      expect(fs.existsSync(path.join(ROOT, "clips", name + ".mp4"))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, "clips", name + ".jpg"))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, "clips", name + "-m.mp4"))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, "clips", name + "-w.mp4"))).toBe(true);
    }
    await context.close();
  });

  test("the voice button plays the man's voice for men and the woman's for women, then goes back to the silent loop", async ({ browser }) => {
    const { context, page } = await openApp(browser, { signedIn: true });
    const video = page.locator("#modalFrame video"), btn = page.locator("#modalFrame .voice-btn");
    const open = (plan, lang) => page.evaluate(([p, l]) => {
      activePlan = p; activeLang = l;
      openVideoModal({ id: "fla_goblet", en: "Goblet Squat", vid: "0OWbS1WiUGU" });
    }, [plan, lang]);
    for (const [plan, file] of [["male", "clips/goblet-squat-m.mp4"], ["female", "clips/goblet-squat-w.mp4"]]) {
      await open(plan, "en");
      await expect(video).toHaveJSProperty("muted", true);
      await btn.click();
      await expect(video).toHaveAttribute("src", file);
      await expect(video).toHaveJSProperty("muted", false);
      await expect(btn).toHaveText("Stop the voice");
      await video.evaluate((v) => v.dispatchEvent(new Event("ended")));
      await expect(video).toHaveAttribute("src", "clips/goblet-squat.mp4");
      await expect(video).toHaveJSProperty("muted", true);
      await page.evaluate(() => closeVideoModal());
    }
    await open("male", "ar");
    await expect(video).toHaveCount(1);
    await expect(btn).toHaveCount(0);
    await context.close();
  });
});
