// Clipping is in every studio, and its button is in every studio's main navigation (owner, 21 Dec
// 2026: "i thought clipping studio was only in pnp ? we can move the clipping studio and option in
// all of them too", then "Clipping is a visible button in the main nav, phone and desktop, in all
// of them, even when clipping is off or there is no storage"). A new studio cannot ship without it:
//   1. every studios/<slug>.json has clipping.on true and the clipBusiness upgrade on;
//   2. app/components/Shell.tsx NAV has a /clipping item with no `needs` (it is never hidden), and
//      TABS (the phone's bottom bar) lists /clipping, so it is never only under More.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

/** Pure: studios = [{ slug, json }], shell = Shell.tsx source. */
export function checkClipping(studios, shell) {
  const problems = [];
  let items = 0;
  if (studios.length === 0) problems.push("no studios found to check (Rule 0)");
  for (const { slug, json } of studios) {
    items++;
    if (json.clipping?.on !== true) problems.push(`studios/${slug}.json: clipping.on must be true (Clipping is in every studio; a new studio takes doItForMe false so she approves every clip)`);
    if (json.upgrades?.clipBusiness !== true) problems.push(`studios/${slug}.json: upgrades.clipBusiness must be true (campaign by link, submissions and earnings are in every studio)`);
  }
  items++;
  const nav = shell.slice(shell.indexOf("const NAV"), shell.indexOf("const TABS"));
  const item = nav.split("\n").filter((l) => /to:\s*"\/clipping"/.test(l));
  if (item.length !== 1) problems.push(`app/components/Shell.tsx: NAV must hold exactly one /clipping item (has ${item.length})`);
  else if (/needs:/.test(item[0])) problems.push("app/components/Shell.tsx: the /clipping nav item has `needs`: it must show in every studio, even with Clipping off or no storage");
  items++;
  const tabs = /const TABS\s*=\s*\[([^\]]*)\]/.exec(shell)?.[1] ?? "";
  if (!/"\/clipping"/.test(tabs)) problems.push('app/components/Shell.tsx: TABS (the phone bottom bar) must list "/clipping", never only under More');
  return { items, problems };
}

export default async function ({ root }) {
  const dir = path.join(root, "studios");
  const studios = [];
  for (const f of (await readdir(dir)).filter((x) => x.endsWith(".json") && x !== "themes.json").sort()) {
    studios.push({ slug: f.replace(/\.json$/, ""), json: JSON.parse(await readFile(path.join(dir, f), "utf8")) });
  }
  return checkClipping(studios, await readFile(path.join(root, "app/components/Shell.tsx"), "utf8"));
}
