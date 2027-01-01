import { expect, test } from "@playwright/test";
import { sql } from "./helpers";

test.describe("login", () => {
  // These tests exercise the login flow itself, so they start without the shared session.
  test.use({ storageState: { cookies: [], origins: [] } });

  // Codes are capped at 5 per email per 15 minutes (worker/routes/auth.ts). The setup project
  // and both device projects each request one, so a second run of the suite on the same
  // database would hit the cap and see no code. Each test puts back the codes it asked for
  // (used ones count too; sessions are cookies and are not touched).
  test.afterEach(() => {
    sql("DELETE FROM login_codes WHERE email = 'owner@studio.example'");
  });

  test("the login page shows the brand and asks for an email", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Your Studio" })).toBeVisible();
    await expect(page.getByLabel("Your email")).toBeVisible();
  });

  test("a code from the email logs her in", async ({ page }) => {
    await page.goto("/");
    await page.getByLabel("Your email").fill("owner@studio.example");
    await page.getByRole("button", { name: "Email me a code" }).click();
    const code = await page.locator(".notice strong").textContent();
    await page.getByLabel("The code from your email").fill(code!.trim());
    await page.getByRole("button", { name: "Log in" }).click();
    // The first time, a studio that is not set up lands in Get set up; after that, on Home.
    await expect(page.locator("[data-start-step], h1:text-matches('^Hi ')").first()).toBeVisible();
    const notSetUp = !!((await (await page.request.get("/api/home")).json()) as { getSetUp: unknown[] | null }).getSetUp;
    if (notSetUp) {
      await expect(page).toHaveURL(/\/start$/);
      await expect(page.locator("[data-start-step]")).toContainText("of 3");
    } else await expect(page.getByRole("heading", { name: /^Hi / })).toBeVisible();
  });

  test("an unknown email gets the same answer and no code", async ({ page }) => {
    const res = await page.request.post("/api/auth/request", { data: { email: "stranger@example.com" } });
    expect(res.ok()).toBe(true);
    expect(await res.json()).toEqual({ ok: true });
  });
});

test.describe("home and dump", () => {
  test("home is one list: line 1 says what needs her, each row has why and one action, this week, voice overs", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("ss-tour-done", "1")); // the tour has its own test (deals-help)
    await page.goto("/");
    // the optional voice is always there, quietly: one line and a link, never a primary or a badge
    const voice = page.locator(".home-voice");
    await expect(voice).toContainText("Your voice overs");
    await expect(voice).toContainText("Optional: record your voice so your clips can have voice overs in it");
    await expect(voice.getByRole("link", { name: /Set up in 5 steps/ })).toHaveAttribute("href", "/voice");
    await expect(voice.locator(".badge, [data-primary], .dot.red")).toHaveCount(0);
    await expect(page.locator("[data-this-week]")).toContainText(/This week · \d+ posted · \d+ still to go out/);
    await expect(page.locator("[data-posts-left]")).toHaveText(/posts? (left|planned)/);
    await expect(page.getByRole("link", { name: "+ Add photos and videos" })).toBeVisible();
    // No tiles, no practice banner, no inside words.
    await expect(page.locator(".home-stats, .practice-banner")).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText(/Runway|Practice mode|Health/);
    // Line 1 counts the rows; every row says why and has exactly one action.
    const rows = page.locator("[data-home-list] > li:not(.done)");
    const n = await rows.count();
    await expect(page.locator("[data-needs-you]")).toBeVisible();
    await expect(page.locator("[data-needs-you]")).toContainText(n === 0 ? "Nothing needs you today" : n === 1 ? "1 thing needs you" : `${n} things need you`);
    for (const row of await rows.all()) {
      await expect(row).toContainText("Why: ");
      await expect(row.locator("a")).toHaveCount(1);
    }
    // one next step per screen: while she is setting up it is Get set up; once set up, the Add button.
    await expect(page.locator("[data-primary]")).toHaveCount(1);
    const setUp = page.locator('[data-row="get-set-up"]');
    if (await setUp.count()) {
      await expect(setUp.locator("[data-primary]")).toHaveText("Start ›");
      await setUp.locator("a").click();
      // Get set up: three steps, one at a time, nothing asks her to lock or approve anything.
      await expect(page).toHaveURL(/\/start$/);
      await expect(page.locator("[data-start-step]")).toContainText("of 3");
      await expect(page.locator("main")).not.toContainText(/Lock your|Approve your|key/i);
      await expect(page.locator("[data-primary]")).toHaveCount(1);
      await expect(page.getByRole("link", { name: "How to do this" })).toHaveAttribute("href", /^\/help\//);
      if ((await page.locator("[data-start-step]").getAttribute("data-start-step")) === "1") {
        await expect(page.locator("[data-place]")).toHaveCount(3);
        await expect(page.locator('[data-place="facebook"]')).toContainText("Optional");
        await page.locator("[data-start-next]").click();
        await expect(page.locator("[data-start-step]")).toHaveAttribute("data-start-step", "2");
      }
      await page.locator("[data-start-later]").click();
      await expect(page).toHaveURL(/\/$/);
    } else {
      await expect(page.locator("[data-primary]")).toHaveText("+ Add photos and videos");
      await expect(page.locator('[data-row="set-up"]')).toHaveText("✓ Set up");
    }
    // Connections is in the main menu (phone: under More); the Setup tab is gone.
    if (test.info().project.name === "phone") await page.locator("[data-menu]").click();
    const nav = page.locator("nav:visible");
    await expect(nav.getByRole("link", { name: "Connections", exact: true })).toHaveAttribute("href", "/settings/connections");
    await expect(nav.getByRole("link", { name: "Setup", exact: true })).toHaveCount(0);
  });

  test("every screen is reachable and has a ? help button", async ({ page }) => {
    for (const path of ["/dump", "/review", "/calendar", "/brain", "/research", "/stats", "/settings", "/settings/connections", "/deals", "/voice", "/help"]) {
      await page.goto(path);
      await expect(page.getByRole("link", { name: "Help for this screen" }), path).toBeVisible();
    }
  });

  test("add: four tabs; the kind is picked for her; old posts sit under More options; a small file uploads in chunks and goes at once (nothing held)", async ({ page }) => {
    await page.goto("/dump");
    // Five tabs and More on a phone: Home, Add, Posts, Review, Clipping. Review is on the bar so a phone sees what is waiting.
    if (test.info().project.name === "phone") {
      await expect(page.locator(".tabbar a")).toHaveText([/Home/, /Add/, /Posts/, /Review/, /Clipping/]);
      await expect(page.locator(".tabbar [data-menu]")).toContainText("More");
    }
    await expect(page.getByRole("heading", { name: "Add photos and videos" })).toBeVisible();
    // The kind is chosen for her (new photos and videos); the one next step is choosing from her phone.
    await expect(page.locator("[data-primary]")).toHaveCount(1);
    await expect(page.locator("[data-primary]")).toHaveText("Choose from my phone");
    await expect(page.locator("[data-dump-button]")).toBeDisabled();
    // Old posts to reuse is still here, under More options (closed until she opens it).
    await expect(page.getByRole("radio", { name: /Old posts to reuse/ })).toBeHidden();
    await page.locator("[data-more-options] > summary").click();
    await expect(page.getByRole("radio", { name: /New videos I just filmed/ })).toHaveAttribute("aria-checked", "true");
    await page.getByRole("radio", { name: /Old posts to reuse/ }).click();
    await expect(page.locator("[data-door-picked]")).toHaveText(/You picked: Old posts to reuse/);
    // before anything is uploaded the one next step is choosing videos
    await expect(page.locator("[data-primary]")).toHaveCount(1);
    await expect(page.locator("[data-primary]")).toHaveText("Choose videos");
    // Random bytes: the dashboard refuses a file it has already seen (never re-upload the identical video).
    const bytes = Buffer.alloc(300_000);
    for (let i = 0; i < bytes.length; i += 4) bytes.writeUInt32LE((Math.random() * 0xffffffff) >>> 0, i);
    await page.locator('input[type="file"]').setInputFiles({ name: "sample.mp4", mimeType: "video/mp4", buffer: bytes });
    await expect(page.getByText("Uploaded")).toBeVisible({ timeout: 20_000 });
    await page.getByLabel("Anything I should know? (optional)").fill("Test upload from Playwright");
    // once a video is in, the primary moves to the send button
    await expect(page.locator("[data-primary]")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Reuse 1 old post", exact: true })).toHaveAttribute("data-primary", "true");
    await page.getByRole("button", { name: "Reuse 1 old post", exact: true }).click();
    // Nothing is held (13 Nov 2026): with no Brand Profile locked and no Research Brief approved the
    // upload still goes at once. No checklist, no red error, nothing asking her to lock or approve.
    await expect(page.locator(".toast").filter({ hasText: "Got it." })).toBeVisible();
    await expect(page.locator(".toast.bad")).toHaveCount(0);
    await expect(page.locator("[data-setup-checklist]")).toHaveCount(0);
    const row = page.locator("[data-dump-row]").first();
    await expect(row).toContainText("Cutting");
    await expect(row).not.toContainText(/Waiting for|Not sent/);
    // Home says her posts are being made, in one line, with nothing for her to keep open.
    await page.goto("/");
    await expect(page.locator("[data-making]")).toBeVisible();
    await expect(page.locator("[data-making]")).toHaveText(/^Making your posts, ready (soon|about \d{1,2}(:\d{2})? (AM|PM)( tomorrow| on \w+)?)$/);
  });

  test("settings: caps stop at 10 and save; every feature switch is on by default and says what off does", async ({ page }) => {
    await page.request.patch("/api/settings", { data: { weekly_caps: { tiktok: 10, instagram: 7, youtube: 5 } } });
    await page.goto("/settings");
    // nothing switched off: a fresh database has every feature on (migration 0010)
    const features = ((await (await page.request.get("/api/settings")).json()) as { features: Record<string, boolean> }).features;
    expect(features).toEqual({ voice: true, deeper_research: true, weekly_recap: true, help_ask: true });
    for (const [label, off] of [
      ["Automatic voice overs", "Off = only the voice overs you add yourself."],
      ["Deeper web research", "Off = the brief uses the free web search only."],
      ["Weekly recap email", "Off = no Monday email."],
    ]) {
      const sw = page.locator("label.switch", { hasText: label });
      await expect(sw.getByRole("checkbox")).toBeChecked();
      await expect(sw).toContainText(off);
    }
    const more = page.getByRole("button", { name: "More TikTok posts per week" });
    await expect(more).toBeDisabled();
    await page.getByRole("button", { name: "Fewer YouTube Shorts posts per week" }).click();
    await expect(page.locator(".toast").first()).toContainText("Saved");
  });

  test("connect: a bad Buffer key is refused with a fix link, a good one lists channels", async ({ page }) => {
    await page.request.post("/api/connections/buffer/disconnect"); // start clean whatever an earlier project did
    await page.goto("/settings/connections");
    await page.getByLabel("Posting · Buffer key").fill("bad-key-000000");
    await page.getByRole("button", { name: "Check key" }).first().click();
    await expect(page.locator(".toast.bad")).toContainText("not valid");
    await page.getByLabel("Posting · Buffer key").fill("good-key-ig-missing");
    await page.getByRole("button", { name: "Check key" }).first().click();
    await expect(page.getByText("Channels we found in your Buffer")).toBeVisible();
    await expect(page.getByText("Needs reconnect in Buffer")).toBeVisible();
  });

  // Live test 25 Sep 2026: Buffer revoked the stored key, the card showed only the paste box,
  // and the dead key could not be removed. A stored key that stopped working gets Disconnect.
  test("connect: a stored key Buffer stopped accepting can be disconnected", async ({ page }) => {
    await page.request.post("/api/connections/buffer/disconnect");
    expect((await page.request.post("/api/connections/buffer/key", { data: { key: "good-key-ig-missing" } })).ok()).toBe(true);
    sql("UPDATE connections SET status = 'error', last_error = 'Buffer says this key is not valid.' WHERE service = 'buffer'");
    await page.goto("/settings/connections");
    const card = page.locator(".card", { has: page.getByRole("heading", { name: "Buffer", exact: true }) });
    await expect(card).toContainText("Buffer says this key is not valid.");
    await card.getByRole("button", { name: "Disconnect" }).click();
    await expect(card).toContainText("Disconnected");
    expect(sql<{ secret_enc: string | null; status: string }>("SELECT secret_enc, status FROM connections WHERE service = 'buffer'")[0]).toEqual({ secret_enc: null, status: "disconnected" });
    // put back what the suite had: a working (fake) key
    expect((await page.request.post("/api/connections/buffer/key", { data: { key: "good-key-ig-missing" } })).ok()).toBe(true);
  });

  // Live test 25 Sep 2026: after "Check everything now" turned Buffer red, the sidebar still said
  // "All systems OK" until the next 60-second refresh.
  test("settings: Check everything now updates the sidebar's health line at once", async ({ page }) => {
    const before = sql<{ name: string; light: string }>("SELECT name, light FROM health");
    sql("UPDATE health SET light = 'green'");
    await page.goto("/settings");
    // The sidebar is the desktop layout; under 900 px it is in the DOM but hidden behind the tab
    // bar, so read its text (both projects) rather than its visibility.
    const status = page.locator(".sidebar-foot a").first();
    await expect(status).toHaveText("All systems OK");
    await page.request.post("/api/connections/buffer/disconnect");
    await page.getByRole("button", { name: "Check everything now" }).click();
    await expect(page.getByText("Checked everything.")).toBeVisible();
    await expect(status).toHaveText("Something needs you", { timeout: 3_000 });
    expect((await page.request.post("/api/connections/buffer/key", { data: { key: "good-key-ig-missing" } })).ok()).toBe(true);
    for (const r of before) sql(`UPDATE health SET light = '${r.light}' WHERE name = '${r.name.replace(/'/g, "''")}'`);
  });

  test("settings: an old green from a pasted key says when it worked, not Working", async ({ page }) => {
    const before = sql<{ light: string; note: string; checked_at: string }>("SELECT light, note, checked_at FROM health WHERE name = 'openrouter'")[0];
    sql("INSERT INTO health (name, light, note, checked_at) VALUES ('openrouter', 'green', 'Connected', '2020-11-07T18:00:00.000Z') ON CONFLICT(name) DO UPDATE SET light = 'green', note = 'Connected', fix_guide = NULL, checked_at = excluded.checked_at");
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto("/settings");
    const row = page.locator('[data-health="openrouter"]');
    await expect(row).toContainText("Worked when last checked · Nov 7, 2020. Press “Check everything now” to check again.");
    await expect(row).not.toContainText("Working");
    await expect(row.getByRole("img", { name: "Worked when last checked" })).toHaveAttribute("data-light", "grey");
    // neutral: the words take the line's own colour, and the longer line fits a 320 px phone
    const color = (css: string) => row.locator(css).evaluate((el) => getComputedStyle(el).color);
    expect(await color(".light-word")).toBe(await color(".meta"));
    expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= 320)).toBe(true);
    if (before) sql(`UPDATE health SET light = '${before.light}', note = '${before.note.replace(/'/g, "''")}', checked_at = '${before.checked_at}' WHERE name = 'openrouter'`);
    else sql("DELETE FROM health WHERE name = 'openrouter'");
  });

  test("connect: an old check of a pasted key is grey and says when it worked; Check again turns it green", async ({ page }) => {
    const had = sql("SELECT service FROM connections WHERE service = 'openrouter'").length > 0;
    expect((await page.request.post("/api/connections/openrouter/key", { data: { key: "good-key-for-the-old-check" } })).ok()).toBe(true);
    sql("UPDATE connections SET last_ok_at = '2020-11-07T18:00:00.000Z' WHERE service = 'openrouter'");
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto("/settings/connections");
    const card = page.locator(".card", { has: page.getByRole("heading", { name: "OpenRouter", exact: true }) });
    const pill = card.locator(".status-pill");
    await expect(pill).toHaveText("Connected · Worked when last checked · Nov 7, 2020. Press “Check again”.");
    await expect(pill.getByRole("img", { name: "Worked when last checked" })).toHaveAttribute("data-light", "grey");
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= 320)).toBe(true);
    await card.getByRole("button", { name: "Check again" }).click();
    await expect(pill).toHaveText("Connected · checked just now");
    await expect(pill.getByRole("img", { name: "Working" })).toHaveAttribute("data-light", "green");
    if (!had) sql("DELETE FROM connections WHERE service = 'openrouter'; DELETE FROM health WHERE name = 'openrouter'");
  });
});

test.describe("public", () => {
  test("the media kit page needs no login, and shows only what she published", async ({ page, browser }) => {
    const pub = await (await browser.newContext({ storageState: { cookies: [], origins: [] }, viewport: page.viewportSize() ?? undefined })).newPage();
    sql("DELETE FROM media_kit_versions");
    await pub.goto("/kit/studio");
    await expect(pub.getByRole("heading", { name: "No media kit here" })).toBeVisible();
    expect((await page.request.post("/api/mediakit/publish")).ok()).toBe(true); // as the signed-in owner
    await pub.goto("/kit/studio");
    await expect(pub.getByRole("heading", { name: "Sample Creator", level: 1 })).toBeVisible();
    sql("DELETE FROM media_kit_versions");
    await pub.context().close();
  });
  test("a media link with a bad token is a 404, not a crash", async ({ page }) => {
    const res = await page.request.get("/media/notavalidtokenatall000000000000000000");
    expect(res.status()).toBe(404);
  });
});

test.describe("guard rails", () => {
  test("the identical video is refused the second time", async ({ page }) => {
    const bytes = Buffer.alloc(120_000);
    for (let i = 0; i < bytes.length; i += 4) bytes.writeUInt32LE((Math.random() * 0xffffffff) >>> 0, i);
    const upload = async () => {
      await page.goto("/dump");
      await page.locator("[data-more-options] > summary").click(); // new is picked for her; this opens the cutting choices
      await page.locator('input[type="file"]').setInputFiles({ name: "same.mp4", mimeType: "video/mp4", buffer: bytes });
      // The status label itself: a failed row now also says why ("You already uploaded this exact video"), which is not the label.
      await expect(page.locator(".dump-pct").filter({ hasText: /^(Uploaded|Failed)$/ })).toBeVisible({ timeout: 20_000 });
      return page.locator(".dump-pct").filter({ hasText: /^Uploaded$/ }).isVisible();
    };
    expect(await upload()).toBe(true);
    expect(await upload()).toBe(false);
  });
});
