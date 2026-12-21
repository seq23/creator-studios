// Clipping (step 4b) clicked through the way she uses it, at phone (390 px) and desktop sizes, with
// fake services and demo data (tests/e2e/seed-clipping.sql): Posts and Settings still open, Clipping
// opens from the menu, a campaign card says its pay, rights and room, Clip it shows the rules and then
// starts the cut, a held clip says why, and the money view never shows 0 for what was not read or
// not known. CLICK_SHOTS=<dir> saves the pictures (PR evidence; phone only).
import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { clearClipping, clearDemo, seedClipping, seedDemo, TOUR_OFF } from "./demo";

test.describe.configure({ mode: "serial" });

const SHOTS = process.env.CLICK_SHOTS;

test.beforeAll(() => {
  seedDemo();
  seedClipping();
});
test.afterAll(() => {
  clearClipping();
  clearDemo();
});
test.beforeEach(async ({ page }) => page.addInitScript(TOUR_OFF));

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    // A demo clip's video file is not in the local bucket: the player's 404 is expected, nothing else is.
    if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  return errors;
}

async function openClipping(page: Page, phone: boolean) {
  if (phone) {
    // A bottom-bar tab in every studio, never only under More.
    await page.locator(".tabbar").getByRole("link", { name: "Clipping" }).click();
  } else {
    await page.locator(".sidebar").getByRole("link", { name: "Clipping" }).click();
  }
  await expect(page).toHaveURL(/\/clipping$/);
  await expect(page.getByRole("heading", { level: 1, name: "Clipping" })).toBeVisible();
}

test("Posts, Settings and Clipping click through; a campaign is clipped, a held clip says why, money reads true", async ({ page }, info) => {
  const phone = info.project.name === "phone";
  const errors = watchErrors(page);
  if (SHOTS && phone) mkdirSync(SHOTS, { recursive: true });
  const shot = async (name: string) => {
    if (SHOTS && phone) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true, animations: "disabled" });
  };

  await page.goto("/calendar");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  // Campaign clips live on Clipping only, never in Posts.
  await expect(page.getByText("Ten minutes that change the whole day")).toHaveCount(0);
  await shot("calendar-390");

  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await shot("settings-390");

  await openClipping(page, phone);
  const card = page.locator('[data-campaign="demo_cmp_1"]');
  await expect(card).toContainText("$1.50 per 1,000 views, up to $200 a clip");
  await expect(card.locator('[data-rights="ok"]')).toContainText("granted in writing");
  await expect(card.locator(".clip-room")).toHaveText(/^\d+ clips? left today$/);
  await expect(card.locator("[data-why]")).toContainText(/^Likely about \$[\d.]+ a day\./);
  // The campaign with no pay rate is not offered (it ranks dead), so only one card.
  await expect(page.locator("[data-campaign]")).toHaveCount(1);
  // Do it for me is on by default; Clipping is on in the dev studio.
  await expect(page.locator('[data-switch="running"] input')).toBeChecked();
  await expect(page.locator('[data-switch="auto"] input')).toBeChecked();
  await shot("clipping-campaigns-390");

  // Do it for me: one tap off, one tap on, each through the real route.
  const auto = page.locator('[data-switch="auto"] input');
  for (const on of [false, true]) {
    const r = page.waitForResponse((x) => x.url().endsWith("/api/clipping/do-it-for-me"));
    await auto.click();
    const res = await r;
    expect(res.request().postDataJSON()).toEqual({ on });
    expect(((await res.json()) as { doItForMe: boolean }).doItForMe).toBe(on);
    await expect(auto).toBeChecked({ checked: on });
  }

  // Refresh: the real route starts a look for campaigns and says so.
  const refresh = page.waitForResponse((x) => x.url().endsWith("/api/clipping/refresh"));
  await page.getByRole("button", { name: "Refresh" }).click();
  expect((await refresh).status()).toBe(200);
  await expect(page.getByText(/Looking for campaigns now|Already looking for campaigns/)).toBeVisible();

  // Clip it: the rules first (opening them records that they were read), then the real cut route.
  await card.getByRole("button", { name: "Clip it" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Start every caption with #ad");
  await shot("clipping-rules-390");
  const cut = page.waitForResponse((r) => r.url().endsWith("/api/clipping/campaigns/demo_cmp_1/cut"));
  await dialog.getByRole("button", { name: "Clip it" }).click();
  expect((await cut).status()).toBe(200);
  await expect(page.getByText("Cutting now. The clips show under Clips in a few minutes.")).toBeVisible();

  // Clips: one waiting with Approve, one held with its reason in plain words, one Do it for me posted.
  await page.getByRole("tab", { name: /^Clips/ }).click();
  await expect(page).toHaveURL(/view=clips/);
  await expect(page.locator('[data-clip="demo_cc_1"]').getByRole("button", { name: "Approve" })).toBeVisible();
  await expect(page.locator('[data-clip="demo_cc_2"] .notice')).toContainText("The quality check held it: The speaker's face leaves the frame");
  await expect(page.locator('[data-clip="demo_cc_3"]')).toContainText("Posted by Do it for me.");
  await expect(page.locator('[data-clip="demo_cc_3"]').getByRole("button", { name: "Pull back" })).toBeVisible();
  await shot("clipping-clips-390");
  const approve = page.waitForResponse((x) => x.url().endsWith("/api/clipping/clips/demo_cc_1/approve"));
  await page.locator('[data-clip="demo_cc_1"]').getByRole("button", { name: "Approve" }).click();
  expect((await approve).status()).toBe(200);
  await expect(page.getByText("Approved: 2 posts going out through Buffer.")).toBeVisible();
  await expect(page.locator('[data-clip="demo_cc_1"]')).toContainText("Approved: going out through Buffer.");

  // Money: the read post's dollars; "Not read yet" and "unknown" as words, never $0 or 0 views.
  await page.getByRole("tab", { name: "Money" }).click();
  await expect(page.locator("[data-total]")).toContainText("$27.60");
  await expect(page.locator("[data-total]")).toContainText("1 post not read yet");
  await expect(page.locator('[data-money="demo_cmp_2"] [data-owed]')).toHaveText("unknown");
  await expect(page.locator('[data-money="demo_cmp_1"] .clip-posts')).toContainText("Not read yet · Not read yet");
  await expect(page.locator(".clip-money")).not.toContainText(/\$0(?![.\d])|(^|\s)0 views/);
  await shot("clipping-money-390");

  if (SHOTS && phone) {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.getByRole("tab", { name: /^Campaigns/ }).click();
    await shot("clipping-campaigns-320");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width: 390, height: 844 });
    await shot("clipping-campaigns-390-dark");
    await page.getByRole("tab", { name: "Money" }).click();
    await shot("clipping-money-390-dark");
  }
  expect(errors).toEqual([]);
});

test("a studio with no Clipping set up still shows the Clipping button, and the page says so instead of going Home", async ({ page }, info) => {
  await page.route("**/api/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), clipping: false } });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const nav = info.project.name === "phone" ? page.locator(".tabbar") : page.locator(".sidebar");
  await expect(nav.getByRole("link", { name: "Clipping" })).toBeVisible();
  await nav.getByRole("link", { name: "Clipping" }).click();
  await expect(page).toHaveURL(/\/clipping$/);
  await expect(page.locator("[data-clipping-not-set-up]")).toContainText("Clipping is not set up in this studio yet");
});

test("Porch & Party: its own Clipping runs and one small link opens the Clips studio", async ({ page }) => {
  await page.route("**/api/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), clipsStudioUrl: "https://clips-studio.example.com" } });
  });
  await page.goto("/clipping");
  await expect(page.locator("[data-clips-studio-link] a")).toHaveAttribute("href", "https://clips-studio.example.com/clipping");
  await expect(page.locator("[data-clips-link]")).toHaveCount(0);
});

test("when the money cannot be read, the money view says so and shows no figure", async ({ page }) => {
  await page.route("**/api/clipping/stats", (route) => route.fulfill({ status: 503, json: { error: "Down for a moment." } }));
  await page.goto("/clipping?view=money");
  await expect(page.getByText("The money view could not load, so nothing is shown rather than a guess.")).toBeVisible();
  await expect(page.locator("[data-total]")).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("$");
});
