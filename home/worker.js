// Public home, privacy policy and terms for Creator Studio. See wrangler.jsonc for why it exists.
const UPDATED = "21 December 2026";
const APP = "Creator Studio";

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function page(title, description, body, contact) {
  const mail = contact ? `<a href="mailto:${esc(contact)}">${esc(contact)}</a>` : "the address on your studio's sign-in page";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="https://studios.spryexecutiveos.com${title.startsWith(APP + " —") ? "/" : ""}">
<style>
  :root { color-scheme: light; }
  body { margin: 0; background: #f5f5f2; color: #1b1d21; font: 17px/1.6 "Helvetica Neue", Arial, sans-serif; }
  header, main, footer { max-width: 42rem; margin: 0 auto; padding: 0 18px; }
  header { padding-top: 28px; font-family: Georgia, "Times New Roman", serif; font-size: 1.15rem; font-weight: 600; }
  header a { color: inherit; text-decoration: none; }
  main { padding-top: 12px; padding-bottom: 40px; }
  h1, h2 { font-family: Georgia, "Times New Roman", serif; font-weight: 600; line-height: 1.25; }
  h1 { font-size: 2rem; margin: 12px 0 8px; }
  h2 { font-size: 1.25rem; margin: 30px 0 8px; }
  .lead { font-size: 1.15rem; color: #33363c; }
  .updated { color: #5b6068; margin: 0 0 20px; }
  a { color: #2c5470; }
  ul, ol { padding-left: 1.25rem; }
  li { margin: 6px 0; }
  footer { border-top: 1px solid rgba(27,29,33,.14); padding-top: 16px; padding-bottom: 32px; color: #5b6068; font-size: .92rem; }
  footer a { margin-right: 16px; }
</style>
</head>
<body>
<header><a href="/">${APP}</a></header>
<main>
${body.replaceAll("{{CONTACT}}", mail)}
</main>
<footer><a href="/">Home</a><a href="/privacy">Privacy policy</a><a href="/terms">Terms of service</a><br>${APP} is made by Spry Labs. Contact: ${mail}</footer>
</body>
</html>`;
}

const HOME = `
<h1>Turn one long video into a week of posts</h1>
<p class="lead">${APP} is a private dashboard for video creators. A creator uploads a long video once, and
${APP} helps turn it into short clips, captions and a posting schedule, and can put the full-length video on
the creator's own YouTube channel.</p>

<h2>What it does</h2>
<ul>
  <li><strong>Cuts long videos into clips.</strong> Upload a podcast, sermon, class or interview, and get short
  vertical clips with captions, ready to review.</li>
  <li><strong>Writes the words for each post.</strong> Titles, descriptions and captions are drafted for the creator
  to check and change before anything is posted.</li>
  <li><strong>Plans the week.</strong> A calendar shows what goes out and when. The creator approves every post.</li>
  <li><strong>Uploads full-length videos to YouTube.</strong> When the creator connects their own YouTube channel,
  ${APP} uploads the long videos they choose, with the title, description, chapters and thumbnail they approved,
  and schedules them for the time they picked.</li>
</ul>

<h2>Why it asks for access to YouTube</h2>
<p>Connecting YouTube is optional. When a creator taps <strong>Connect YouTube</strong> and agrees on Google's own page,
${APP} uses that permission only to:</p>
<ul>
  <li>upload the videos the creator chose to their own channel;</li>
  <li>change the publish time of a video it uploaded when the creator moves it on the calendar, or set it to private
  when the creator takes it off (it never deletes a video);</li>
  <li>read back the channel name and those videos' status, to confirm each upload landed as asked.</li>
</ul>
<p>It does not read email, contacts, comments or messages, and it does nothing on YouTube the creator did not ask for.
Google data is never sold, never used for ads and never used to train AI. The full details are in the
<a href="/privacy">privacy policy</a>.</p>

<h2>Who can use it</h2>
<p>${APP} is invite-only. Each creator gets their own private studio and signs in with a one-time code sent to
their email. There is no public sign-up on this page.</p>

<h2>Questions</h2>
<p>Write to {{CONTACT}}. Read the <a href="/privacy">privacy policy</a> and the <a href="/terms">terms of service</a>.</p>
`;

const PRIVACY = `
<h1>Privacy policy</h1>
<p class="updated">${APP} · last updated ${UPDATED}</p>
<p>${APP} is a private, invite-only dashboard that creators use to turn their own videos into posts and to put their
full-length videos on their own YouTube channel. It shows no ads and never sells or shares anyone's data.</p>

<h2>What it reads and does on YouTube</h2>
<p>Only when a creator taps <strong>Connect YouTube</strong> and allows it on Google's own page does the dashboard use
their Google account's permission for their YouTube channel to:</p>
<ul>
  <li><strong>Upload</strong> the full-length videos they choose to their channel, with the title, description,
  chapters, tags and thumbnail they approved, as private, unlisted or scheduled to go public at the time they set.</li>
  <li><strong>Change a video it uploaded</strong> when they move it on their calendar (a new publish time) or take it
  off (it is set to private and kept; the dashboard never deletes a video).</li>
  <li><strong>Read</strong> their channel's name and id and those videos' status, to check each upload landed the way
  they asked, and their public video numbers for the Stats screen.</li>
</ul>
<p>Google's consent page words the second permission as "see, edit, and permanently delete your YouTube videos";
YouTube only offers the right to change a video's publish time together with that wording. The dashboard uses it only
to read back, reschedule and make private the videos it uploaded.</p>
<p>It does not read email, contacts, comments, messages or anything outside the creator's YouTube channel.</p>

<h2>How the permission is kept</h2>
<ul>
  <li>Google gives the dashboard a sign-in token. It is stored <strong>encrypted</strong> (AES-GCM) in that creator's
  own studio database and is never written to logs, email or code.</li>
  <li>The machine that uploads a large video gets a short-lived access token that expires within an hour, never the
  long-lived sign-in token.</li>
  <li>Videos and the files made from them are kept in the studio's private storage (Cloudflare) and cleared on a
  schedule once posted.</li>
</ul>

<h2>Google user data</h2>
<p>${APP}'s use and transfer of information received from Google APIs adheres to the
<a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>,
including the Limited Use requirements. Google data is used only to provide the features above to the creator who
connected it, is not used for advertising, is not sold, is not used to train any AI model, and is not read by a person
except to fix a problem the creator asks about.</p>

<h2>Other services it works with</h2>
<p>Short clips are posted through Buffer with the key the creator connects. Email notices go through Resend. Optional
services a creator chooses to connect receive only what that feature needs. Each connection can be removed on the
Connect screen.</p>

<h2>How to disconnect and remove access</h2>
<ul>
  <li>In the dashboard: Settings → Connections → YouTube → <strong>Disconnect</strong>. The stored token is deleted at once.</li>
  <li>At Google, at any time: <a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a>
  → ${APP} → Remove access. The dashboard then stops and shows "Reconnect YouTube".</li>
  <li>Videos already on the channel stay the creator's, in YouTube Studio, whatever happens to the dashboard.</li>
</ul>

<h2>Contact</h2>
<p>Questions, or a request to delete data: {{CONTACT}}.</p>
`;

const TERMS = `
<h1>Terms of service</h1>
<p class="updated">${APP} · last updated ${UPDATED}</p>
<p>${APP} is a private, invite-only dashboard for video creators. By using it you agree to these short terms.</p>

<h2>What it is</h2>
<p>A tool that helps cut, schedule and post a creator's own videos: short clips through Buffer, and full-length videos
uploaded to their own YouTube channel when they connect it. Nothing is posted or uploaded without the creator's approval
in the dashboard.</p>

<h2>Your content stays yours</h2>
<p>Every video, picture and word belongs to the creator. The dashboard only moves it where they tell it to. Creators are
responsible for having the rights to what they post and for following YouTube's
<a href="https://www.youtube.com/t/terms">Terms of Service</a> and Community Guidelines. Using the YouTube features also
means agreeing to the <a href="https://policies.google.com/privacy">Google Privacy Policy</a>.</p>

<h2>Connections</h2>
<p>Connections to YouTube, Buffer and other services use the creator's own accounts and can be removed at any time on the
Connect screen or, for Google, at <a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a>.
How data is handled is in the <a href="/privacy">privacy policy</a>.</p>

<h2>No warranty</h2>
<p>The dashboard is provided as is. Uploads and posts depend on YouTube, Buffer and other services that can be slow,
refuse a request or change; when that happens the dashboard says so and shows what to do. AI-written captions, titles
and research can be wrong; check them before posting.</p>

<h2>Changes and contact</h2>
<p>These terms may change; the date above says when. Questions: {{CONTACT}}.</p>
`;

const PAGES = {
  "/": [`${APP} — turn one long video into a week of posts`, `${APP} is a private dashboard that turns a creator's long videos into clips and posts, and uploads full-length videos to their own YouTube channel.`, HOME],
  "/privacy": [`Privacy policy · ${APP}`, `How ${APP} uses YouTube access and keeps creators' data.`, PRIVACY],
  "/terms": [`Terms of service · ${APP}`, `The short terms for using ${APP}.`, TERMS],
};

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "public, max-age=300",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    if (path === "/robots.txt") return new Response("User-agent: *\nAllow: /\nSitemap: https://studios.spryexecutiveos.com/sitemap.xml\n", { headers: { "content-type": "text/plain" } });
    if (path === "/sitemap.xml") {
      const urls = Object.keys(PAGES).map((p) => `<url><loc>https://studios.spryexecutiveos.com${p}</loc></url>`).join("");
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`, { headers: { "content-type": "application/xml" } });
    }
    const p = PAGES[path];
    if (!p) return new Response(page(`Not found · ${APP}`, "Page not found.", `<h1>Page not found</h1><p><a href="/">Go to the ${APP} home page</a>.</p>`, env.CONTACT_EMAIL), { status: 404, headers: HEADERS });
    return new Response(request.method === "HEAD" ? null : page(p[0], p[1], p[2], env.CONTACT_EMAIL), { headers: HEADERS });
  },
};
