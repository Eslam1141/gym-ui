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
    await page.evaluate(() => openVideoModal({ id: "mla_squat", en: "Barbell Back Squat", vid: "tNUq6b5t11Q" }));
    await expect(page.locator("#modalFrame iframe")).toHaveAttribute("src", /youtube-nocookie\.com\/embed\/tNUq6b5t11Q/);
    await context.close();
  });

  test("every mapped clip belongs to a real exercise and has its video and poster", async ({ browser }) => {
    const { context, page } = await openApp(browser, { signedIn: true });
    const { clips, vids } = await page.evaluate(() => ({ clips: OWN_CLIPS, vids: Object.values(EX_VID) }));
    for (const [vid, name] of Object.entries(clips)) {
      expect(vids).toContain(vid);
      expect(fs.existsSync(path.join(ROOT, "clips", name + ".mp4"))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, "clips", name + ".jpg"))).toBe(true);
    }
    await context.close();
  });
});
