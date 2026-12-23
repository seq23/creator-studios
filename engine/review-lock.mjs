// The piece reviewer's `claude -p` is locked to its own list (security scan 22 Dec 2026, row 22):
// it may only Read the piece's own files. `--setting-sources=` (empty) skips the Mac's user and
// project settings, so their wide permissions never apply; `dontAsk` refuses anything not listed.
// Same four flags as boss-os scripts/ops/lib/claude-lock.mjs, kept here because this repo is standalone.
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REVIEW_SETTINGS = path.join(path.dirname(fileURLToPath(import.meta.url)), "review-permissions.json");

/** The full argument list for one reviewer run. */
export function reviewClaudeArgs(prompt) {
  return ["-p", prompt, "--permission-mode", "dontAsk", "--setting-sources=", "--settings", REVIEW_SETTINGS, "--allowedTools", "Read", "--output-format", "json"];
}
