// Brand examples (Creator Studio rebuild, phase 3; per-studio switch "brandExamples"): links to
// videos she likes, each with what she likes about it. The moment picker and the caption writer read
// them (worker/jobs/cut.ts spec brand_profile.brand_examples, worker/lib/wordsPass.ts). Pure.

export const MAX_BRAND_EXAMPLES = 12;
export const MAX_LIKES_CHARS = 300;

export interface BrandExample {
  url: string;
  likes: string;
}

/** A web link she pasted, as https; null when it is not a link. */
export function cleanExampleUrl(raw: unknown): string | null {
  let s = String(raw ?? "").trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (!u.hostname.includes(".") || u.username || u.password) return null;
    u.protocol = "https:";
    u.hash = "";
    return u.toString().slice(0, 500);
  } catch {
    return null;
  }
}

/** Her list, cleaned: real links only, each once, what she likes trimmed, at most 12. */
export function cleanBrandExamples(raw: unknown): { examples: BrandExample[]; dropped: number } {
  const list = Array.isArray(raw) ? raw : [];
  const out: BrandExample[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const item of list) {
    const o = (item && typeof item === "object" ? item : {}) as { url?: unknown; likes?: unknown };
    const url = cleanExampleUrl(o.url);
    const likes = String(o.likes ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_LIKES_CHARS);
    // The same link twice is kept once, quietly; a line that is not a link, or past the limit, is dropped.
    if (url && seen.has(url)) continue;
    if (!url || out.length >= MAX_BRAND_EXAMPLES) {
      if (String(o.url ?? "").trim() || likes) dropped++;
      continue;
    }
    seen.add(url);
    out.push({ url, likes });
  }
  return { examples: out, dropped };
}

/** One line for a prompt: what she likes in the videos she picked (the links name where each is). */
export function brandExamplesLine(examples: readonly BrandExample[]): string {
  const said = examples.filter((e) => e.likes).map((e) => `${e.likes} (${e.url})`);
  const bare = examples.filter((e) => !e.likes).map((e) => e.url);
  if (!said.length && !bare.length) return "";
  return [said.length ? `What she likes in videos she picked: ${said.join("; ")}.` : "", bare.length ? `Other videos she likes: ${bare.join(", ")}.` : ""].filter(Boolean).join(" ");
}
