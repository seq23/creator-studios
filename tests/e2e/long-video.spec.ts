// A long upload (10+ minutes) is told what happens to it before it is sent: the clips door says it becomes
// clips and the original stays whole; the full-video door says it stays long and shows the real posting limits.
// Phone (390) and a 320 px phone, light and dark; the video is a real 11 minute file made with ffmpeg,
// (webm: the test browser has no h264 decoder; the page reads the length from the header the same way). Screenshots go to test-results/long-video.
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

let file = "";
test.beforeAll(() => {
  file = join(mkdtempSync(join(tmpdir(), "longvideo-")), "eleven-minutes.webm");
  // 11 minutes of 2 fps black with silence: tiny on disk, a real duration in its header.
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=160x90:r=2:d=660", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "660", "-c:v", "libvpx", "-b:v", "20k", "-deadline", "realtime", "-cpu-used", "8", "-c:a", "libopus", "-b:a", "8k", "-y", file]);
});

for (const width of [320, 390]) {
  for (const scheme of ["light", "dark"] as const) {
    test(`a long video is told what happens to it, ${width}px ${scheme}`, async ({ page }) => {
      const bad: string[] = [];
      page.on("pageerror", (e) => bad.push(e.message));
      page.on("console", (m) => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) bad.push(m.text()); });
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto("/dump");
      await page.locator('input[type="file"]').setInputFiles(file);
      const note = page.locator("[data-long-choice]");
      await expect(note).toBeVisible({ timeout: 15_000 });
      await expect(note).toContainText("11 min");
      await expect(note).toContainText("short clips");
      await expect(note).toContainText("whole original");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true); // no sideways scroll
      await note.evaluate((el) => el.scrollIntoView({ block: "center" }));
      expect(bad, "console errors").toEqual([]);
      await page.screenshot({ path: `test-results/long-video/clips-${width}-${scheme}.png` });
    });
    test(`the full-video door shows the posting limits, ${width}px ${scheme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto("/dump");
      await page.locator('input[type="file"]').setInputFiles(file);
      await page.locator("[data-long-switch=youtube]").click(); // the one-tap switch in the note: the door picker is under More options
      await expect(page.locator("[data-long-limits]")).toContainText("3 minutes or less", { timeout: 15_000 });
      await expect(page.locator("[data-long-choice]")).toContainText("stays long");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      await page.locator("[data-long-choice]").evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: `test-results/long-video/full-${width}-${scheme}.png` });
    });
  }
}
