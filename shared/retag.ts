// Change the hashtags of one post (Creator Studio rebuild, phase 1, Calendar "Change hashtags").
// Works on a final caption (the tags sit on their own line inside it) and on a plain hashtags
// field alike. Pure.
import { cleanTagList } from "./postCheck";

export type RetagMode = "replace" | "add" | "remove";

const norm = (t: string) => t.toLowerCase().replace(/^#/, "");
const isTagLine = (line: string) => {
  const words = line.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => /^#[\p{L}\p{N}_]{2,60}$/u.test(w));
};

/** The text with its hashtag line set from `tags` by `mode`. A text with no tag line gets one at its end (before the "—" note). */
export function retag(text: string, tags: string[], mode: RetagMode): string {
  const want = cleanTagList(tags);
  const lines = String(text ?? "").replace(/\r/g, "").split("\n");
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (isTagLine(lines[i]!)) { at = i; break; }
  const current = at >= 0 ? lines[at]!.trim().split(/\s+/) : [];
  let next: string[];
  if (mode === "replace") next = want;
  else if (mode === "add") next = [...current, ...want.filter((t) => !current.some((c) => norm(c) === norm(t)))];
  else next = current.filter((c) => !want.some((t) => norm(t) === norm(c)));
  const line = next.join(" ");
  if (at >= 0) {
    if (line) lines[at] = line;
    else {
      lines.splice(at, 1);
      if (at > 0 && lines[at - 1] === "" && (lines[at] === "" || at >= lines.length)) lines.splice(at - 1, 1);
    }
    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  if (!line) return lines.join("\n").trim();
  const dash = lines.findIndex((l) => l.trim() === "—");
  if (dash > 0) {
    lines.splice(dash, 0, line, "");
    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  const body = lines.join("\n").trim();
  return body ? `${body}\n\n${line}` : line;
}

/** Find and replace words, whole and case-insensitive for a plain word; exact for a phrase with symbols. */
export function replaceWords(text: string, find: string, replace: string): string {
  const f = String(find ?? "");
  if (!f.trim()) return text;
  const esc = f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = /^[\p{L}\p{N} ]+$/u.test(f);
  return String(text ?? "").replace(new RegExp(word ? `(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])` : esc, word ? "giu" : "g"), () => replace);
}
