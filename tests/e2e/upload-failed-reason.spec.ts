// A failed upload says why, on a phone and on a desktop: the server refuses the start with its own plain words
// (the same shape worker/routes/uploads.ts sends for a duplicate, a too-large or a wrong-type file) and the list row
// shows them under the file name next to "Failed". Home, loading, shows its own words, never a blank page.
import { expect, test } from "@playwright/test";

const REASON = "You already uploaded this exact video before.";

test("a refused upload shows its reason under the file name, nothing overflows", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("ss-tour-done", "1"));
  await page.route("**/api/uploads/start", (route) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: REASON }) }));
  await page.goto("/dump");
  await page.locator('input[type="file"]').first().setInputFiles({ name: "IMG_0412.mp4", mimeType: "video/mp4", buffer: Buffer.alloc(2048, 7) });
  const reason = page.locator("[data-upload-error]");
  await expect(reason).toHaveText(REASON, { timeout: 20_000 });
  await expect(page.getByText("Failed", { exact: true })).toBeVisible();
  await expect(page.getByText("IMG_0412.mp4")).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test("a dropped connection shows plain words, not a part number", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("ss-tour-done", "1"));
  await page.route("**/api/uploads/start", (route) => route.abort("connectionreset"));
  await page.goto("/dump");
  await page.locator('input[type="file"]').first().setInputFiles({ name: "clip.mp4", mimeType: "video/mp4", buffer: Buffer.alloc(2048, 3) });
  const reason = page.locator("[data-upload-error]");
  await expect(reason).toContainText("Check your connection", { timeout: 20_000 });
  await expect(reason).not.toContainText(/\(\d{3}\)|part \d|Failed to fetch/);
});

test("Home, while it loads, already has its own words and then the real ones", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("ss-tour-done", "1"));
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  await page.route("**/api/home", async (route) => {
    await gate;
    await route.continue();
  });
  await page.goto("/");
  await expect(page.locator("[data-home-loading]")).toContainText("Checking what needs you");
  await expect(page.locator("[data-this-week]")).toContainText("This week");
  await expect(page.locator("body")).not.toContainText(/\d+ posted/);
  release();
  await expect(page.locator("[data-home-loading]")).toHaveCount(0);
  await expect(page.locator("[data-needs-you]")).toContainText(/needs? you|Nothing needs you/);
});
