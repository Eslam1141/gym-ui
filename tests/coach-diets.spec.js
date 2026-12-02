// The coach form's eating style takes more than one choice, and every picked style reaches gym-assistant.
const { test, expect } = require("@playwright/test");
const { openApp } = require("./helpers");

test.setTimeout(60000);

const REC = { type: "coach_ai", textVersion: "coach_ai.v1", lang: "en", grantedAt: "2026-10-17T09:00:00Z" };
const RESULT = {
  id: "a1", want: "diet", model: "m", createdAt: "2026-10-02T07:00:00Z", summary: "ok",
  computed: { bmi: 24, bmiClass: "normal", bmrKcal: 1700, tdeeKcal: 2600, targetKcal: 2100, proteinG: 160, fatG: 65, carbG: 210 },
  dietPlan: { styleLabel: "x", meals: [], hydrationL: 3, notes: [] },
  disclaimers: []
};
const json = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function open(browser, draft, answer) {
  const app = await openApp(browser, { signedIn: true, ls: { gym_coach_form_draft: Object.assign({ age: "30", heightCm: "175", weightKg: "80", want: "diet" }, draft) } });
  const sent = [];
  await app.context.route(/\/api\/v1\/me\/consents/, (route) => json(route, 200, { consents: [REC] }));
  await app.context.route(/\/api\/v1\/assistant\//, (route) => {
    const req = route.request();
    const name = new URL(req.url()).pathname.replace(/^.*\/assistant\//, "");
    if (name === "checkin/status") return json(route, 200, { submitted: false });
    if (req.method() === "POST" && name.startsWith("assessment")) {
      const body = JSON.parse(req.postData());
      sent.push(body);
      return answer ? answer(route, body) : json(route, 200, RESULT);
    }
    return route.fulfill({ status: 404, body: "{}" });
  });
  await app.page.evaluate(() => document.dispatchEvent(new CustomEvent("gym:authchange")));
  await app.page.click('#appNav button[data-tab="coach"]');
  return Object.assign(app, { sent });
}

test("several eating styles: ticked in the form, all sent", async ({ browser }) => {
  const app = await open(browser, {});
  const box = (name) => app.page.locator('#coachBody [data-field="dietPreference"] label', { hasText: new RegExp("^" + name + "$") }).locator("input");
  await expect(box("Balanced")).toBeChecked();
  await box("Vegetarian").check();
  await box("Halal").check();
  await expect(box("Balanced")).not.toBeChecked();
  await app.page.locator("#coachBody form button[type=submit]").first().click();
  await expect.poll(() => app.sent.length).toBe(1);
  expect(app.sent[0].profile.dietPreference).toBe("vegetarian");
  expect(app.sent[0].profile.dietPreferences).toEqual(["vegetarian", "halal"]);
  await app.context.close();
});

test("one eating style sends only dietPreference, like before; an older saved form still loads", async ({ browser }) => {
  const app = await open(browser, { dietPreference: "keto" });
  await expect(app.page.locator('#coachBody [data-field="dietPreference"] input:checked')).toHaveCount(1);
  await app.page.locator("#coachBody form button[type=submit]").first().click();
  await expect.poll(() => app.sent.length).toBe(1);
  expect(app.sent[0].profile.dietPreference).toBe("keto");
  expect("dietPreferences" in app.sent[0].profile).toBe(false);
  await app.context.close();
});

test("an older gym-assistant that rejects dietPreferences gets one retry without it", async ({ browser }) => {
  const app = await open(browser, { dietPreferences: ["vegan", "low_carb"] }, (route, body) =>
    body.profile.dietPreferences ? json(route, 400, { error: { code: "bad_request", message: "malformed JSON body" } }) : json(route, 200, RESULT));
  await app.page.locator("#coachBody form button[type=submit]").first().click();
  await expect.poll(() => app.sent.length).toBe(2);
  expect(app.sent[1].profile.dietPreference).toBe("vegan");
  expect("dietPreferences" in app.sent[1].profile).toBe(false);
  await app.context.close();
});
