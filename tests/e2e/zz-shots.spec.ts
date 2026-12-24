// Throwaway: pictures of the Settings posting card in each held state. tmp/ branch only, never merged.
import { expect, test } from "@playwright/test";

for (const hold of ["held", "unreadable", null] as const) {
  test(`posting card ${hold ?? "on"}`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/api/settings", async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      json.settings ? (json.settings.posting_hold = hold) : (json.posting_hold = hold);
      json.settings ? (json.settings.upgrades = { ...json.settings.upgrades, pausePosting: true }) : (json.upgrades = { ...json.upgrades, pausePosting: true });
      await route.fulfill({ response, json });
    });
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto("/settings");
      const card = page.locator("label.switch").filter({ hasText: hold ? "Your own posting switch" : "Posting on" });
      await expect(card).toBeVisible();
      if (hold === "held") await expect(card).toContainText("Stopped from Boss OS");
      if (hold === "unreadable") await expect(card).toContainText("could not be checked");
      await card.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `zz-shots/${info.project.name}-${hold ?? "on"}-${scheme}.png` });
    }
    if (info.project.name === "phone") {
      await page.setViewportSize({ width: 320, height: 700 });
      await page.screenshot({ path: `zz-shots/phone320-${hold ?? "on"}.png` });
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(wide).toBeLessThanOrEqual(0);
    }
    expect(errors).toEqual([]);
  });
}
