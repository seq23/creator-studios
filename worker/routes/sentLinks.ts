// The links in the sent-out email (worker/lib/sentDigest.ts): /sent/<signed token>. No login: the token
// is signed for ONE clip and ONE action and expires (worker/domain/sentLinks.ts). Opening a link only
// SHOWS (mail scanners open every link); the button on the page POSTs, and only the POST acts. A Pull
// back or Note link acts once: its signature is claimed in link_uses before it acts, and released if
// the act fails, so a replayed POST does nothing.
import { Hono, type Context } from "hono";
import type { Env, Vars } from "../env";
import { linkToken, readLinkToken, type LinkAction } from "../domain/sentLinks";
import { pullBack } from "../lib/clipping";
import { addNote, cleanNote, type NoteKind } from "../lib/clipNotes";
import { parseJson } from "../lib/db";
import { log } from "../lib/log";
import { getBuffer } from "../services/buffer";
import { DIGEST_TZ, whereLine } from "../lib/sentDigest";
import type { GatePass } from "../lib/clipping";
import { PLATFORM_LABEL, type Platform } from "@shared/constants";
import { esc, page } from "./skip";

export const sentLinks = new Hono<{ Bindings: Env; Variables: Vars }>();
type C = Context<{ Bindings: Env; Variables: Vars }>;

type Item = {
  clip_id: string;
  campaign_id: string | null;
  campaign: string;
  hook: string;
  caption: string;
  media_token: string | null;
  gates: string;
  pulled_back_at: string | null;
};

async function load(env: Env, clipId: string): Promise<Item | null> {
  return env.DB.prepare(
    `SELECT c.id AS clip_id, c.campaign_id, COALESCE(k.name, '') AS campaign, COALESCE(c.hook_text, '') AS hook, COALESCE(c.caption, '') AS caption, c.media_token, COALESCE(a.gates, '[]') AS gates, a.pulled_back_at
       FROM clips c LEFT JOIN clip_campaigns k ON k.id = c.campaign_id LEFT JOIN clip_auto a ON a.clip_id = c.id
      WHERE c.id = ? AND c.status != 'deleted'`,
  )
    .bind(clipId)
    .first<Item>();
}

const back = (env: Env) => `<a class="btn" href="${esc(env.PUBLIC_BASE_URL)}/clipping">Open Clipping in my studio</a>`;

function show(c: C, title: string, body: string, status: 200 | 400 | 404 | 409 | 410 | 502 = 200) {
  c.header("Cache-Control", "no-store");
  c.header("X-Robots-Tag", "noindex");
  return c.html(page(c.env.APP_NAME, title, body), status);
}

const notFound = (c: C) => show(c, "Link not found", `<h1>This link does not work</h1><p>Open Clipping in your studio to see your clips.</p>${back(c.env)}`, 404);
const expired = (c: C) => show(c, "Link expired", `<h1>This link has expired</h1><p>Links in the sent-out email work for 7 days. Open Clipping in your studio to see the clip.</p>${back(c.env)}`, 410);

async function card(env: Env, it: Item, withMedia: boolean): Promise<string> {
  const { results: posts } = await env.DB.prepare("SELECT platform, status, scheduled_at, url FROM posts WHERE clip_id = ? ORDER BY scheduled_at, platform").bind(it.clip_id).all<{
    platform: Platform;
    status: string;
    scheduled_at: string;
    url: string | null;
  }>();
  const gates = parseJson<GatePass[]>(it.gates, []);
  const video = withMedia && it.media_token ? `<video controls playsinline preload="metadata" src="${esc(env.PUBLIC_BASE_URL)}/media/${esc(it.media_token)}"></video>` : "";
  const where = posts.length
    ? posts
        .map((p) => {
          const line = esc(whereLine({ ...p, url: null }, DIGEST_TZ));
          return p.status === "posted" && p.url && /^https:\/\//.test(p.url) ? `<p>${line} · <a href="${esc(p.url)}" rel="noreferrer noopener">open on ${esc(PLATFORM_LABEL[p.platform] ?? p.platform)}</a></p>` : `<p>${line}</p>`;
        })
        .join("")
    : "<p>No posts left on the calendar.</p>";
  const why = gates.length ? `<p><strong>Why it passed</strong></p>${gates.map((g) => `<p>${esc(g.why)}</p>`).join("")}` : "";
  return `<div class="card">${video}<p><strong>${esc(it.campaign || "Campaign clip")}</strong></p><p>“${esc(it.hook)}”</p>${it.caption ? `<p>${esc(it.caption)}</p>` : ""}${where}${why}</div>`;
}

const otherLink = async (env: Env, action: LinkAction, clipId: string, exp: number) => `${env.PUBLIC_BASE_URL}/sent/${await linkToken(env.SESSION_SECRET, action, clipId, exp)}`;

function noteForm(error = ""): string {
  return `<form method="post">${error ? `<p class="err">${esc(error)}</p>` : ""}
<label><input type="radio" name="kind" value="never" checked> Never do this again</label>
<label><input type="radio" name="kind" value="change"> Change this next time</label>
<p><label for="note" style="min-height:0">What should be different?</label></p>
<textarea id="note" name="note" maxlength="500" required placeholder="For example: no clips that open on a laugh"></textarea>
<button type="submit">Save my note</button></form>`;
}

sentLinks.get("/:token", async (c) => {
  const t = await readLinkToken(c.env.SESSION_SECRET, c.req.param("token"));
  if (!t.ok) return t.why === "expired" ? expired(c) : notFound(c);
  const it = await load(c.env, t.clipId);
  if (!it || !it.campaign_id) return notFound(c);
  if (t.action === "read") {
    const pull = it.pulled_back_at ? "" : `<a class="btn" href="${esc(await otherLink(c.env, "pull", it.clip_id, t.exp))}">Pull it back</a>`;
    return show(c, "What went out", `<h1>What went out</h1>${await card(c.env, it, true)}${pull}<a class="btn" href="${esc(await otherLink(c.env, "note", it.clip_id, t.exp))}">Leave a note</a>${back(c.env)}`);
  }
  if (t.action === "pull") {
    if (it.pulled_back_at) return show(c, "Already pulled back", `<h1>Already pulled back</h1>${await card(c.env, it, false)}${back(c.env)}`);
    return show(
      c,
      "Pull this clip back?",
      `<h1>Pull this clip back?</h1>${await card(c.env, it, false)}<p>Every post of it that is not out yet comes off the calendar and out of Buffer, and the clip waits in Clipping for your Approve. A post that is already out stays up: delete it in that app.</p><form method="post"><button type="submit">Yes, pull it back</button></form>${back(c.env)}`,
    );
  }
  return show(c, "Leave a note", `<h1>Leave a note</h1>${await card(c.env, it, false)}<p>The next round of checks reads your note before anything else goes out.</p>${noteForm()}`);
});

/** Claim a link's one use; false when it was used already. */
async function claim(env: Env, sig: string, action: LinkAction, clipId: string): Promise<boolean> {
  const r = await env.DB.prepare("INSERT OR IGNORE INTO link_uses (sig, action, item_id) VALUES (?, ?, ?)").bind(sig, action, clipId).run();
  return !!r.meta?.changes;
}
const release = (env: Env, sig: string) => env.DB.prepare("DELETE FROM link_uses WHERE sig = ?").bind(sig).run();

sentLinks.post("/:token", async (c) => {
  const t = await readLinkToken(c.env.SESSION_SECRET, c.req.param("token"));
  if (!t.ok) return t.why === "expired" ? expired(c) : notFound(c);
  if (t.action === "read") return notFound(c);
  const it = await load(c.env, t.clipId);
  if (!it || !it.campaign_id) return notFound(c);
  if (!(await claim(c.env, t.sig, t.action, t.clipId)))
    return show(c, "Already done", `<h1>This link was already used</h1><p>${t.action === "pull" ? "The clip was pulled back then." : "Your note was saved then."} Nothing else changed.</p>${back(c.env)}`, 409);
  if (t.action === "pull") {
    const r = await pullBack(c.env, t.clipId, await getBuffer(c.env), "email-link");
    if (!r.ok) {
      await release(c.env, t.sig);
      return show(c, "Not pulled back", `<h1>It was not pulled back</h1><p>${esc(r.reason)}</p>${back(c.env)}`, r.status);
    }
    log.info("sent_link.pulled", { pulled: r.pulled, already_out: r.alreadyOut.length });
    const out = r.alreadyOut.length ? `<p>Already out on ${esc(r.alreadyOut.map((p) => PLATFORM_LABEL[p] ?? p).join(" and "))}: that post stays up until you delete it in that app.</p>` : "";
    const head = r.pulled ? `Done. ${r.pulled === 1 ? "1 post" : `${r.pulled} posts`} pulled back.` : "Nothing was waiting to go out.";
    return show(c, "Pulled back", `<h1>${esc(head)}</h1>${out}<p>The clip waits in Clipping for your Approve.</p>${back(c.env)}`);
  }
  const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  const kind = form.kind === "never" || form.kind === "change" ? (form.kind as NoteKind) : null;
  const note = cleanNote(form.note);
  if (!kind || !note) {
    await release(c.env, t.sig);
    return show(c, "Leave a note", `<h1>Leave a note</h1>${noteForm(!note ? "Write what should be different, then save." : "Choose never again or change.")}`, 400);
  }
  await addNote(c.env, t.clipId, it.campaign_id, kind, note, "email-link");
  log.info("sent_link.note", { kind });
  return show(c, "Note saved", `<h1>Saved.</h1><p>The next round reads it: the clip picker and the buyer check see your note before anything else goes out.</p>${back(c.env)}`);
});
