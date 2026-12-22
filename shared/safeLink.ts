// The only links a post may point to (letter H, 21 Dec 2026). Used when she saves a link AND again
// when /go/<id> redirects, so a row written some other way is never followed either.
// Never fetched by the server: the browser follows it, so there is nothing to forge a request with.
// Refused: anything but http(s), a link with a name and password in it, a bare IP address (the URL
// parser turns 2130706433 and 0x7f.1 into 127.0.0.1, so those are caught the same way), localhost and
// single-word hosts, and the names a home or office network uses.

export type SafeLink = { ok: true; url: string } | { ok: false; reason: string };

const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".home.arpa", ".corp", ".intranet", ".private", ".test", ".invalid", ".example"];

export function safeLink(raw: unknown): SafeLink {
  if (typeof raw !== "string") return { ok: false, reason: "That link was not text." };
  const text = raw.trim();
  if (!text) return { ok: false, reason: "That link is empty." };
  if (text.length > 2000) return { ok: false, reason: "That link is too long." };
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(text)) return { ok: false, reason: "A link cannot have spaces in it." };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { ok: false, reason: "That does not look like a web link. Start it with https://" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, reason: "Only web links (https://) work here." };
  if (u.username || u.password) return { ok: false, reason: "A link with a name and password in it is not allowed." };
  if (u.port && u.port !== "80" && u.port !== "443") return { ok: false, reason: "That link points at an unusual port." };
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return { ok: false, reason: "That link has no site name." };
  if (host.startsWith("[") || host.includes(":")) return { ok: false, reason: "Use a site name, not a number address." };
  if (/^[\d.]+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return { ok: false, reason: "Use a site name, not a number address." };
  if (!host.includes(".")) return { ok: false, reason: "That site name is not a public one." };
  if (host === "localhost" || PRIVATE_SUFFIXES.some((s) => host.endsWith(s))) return { ok: false, reason: "That site name is not a public one." };
  return { ok: true, url: u.toString() };
}
