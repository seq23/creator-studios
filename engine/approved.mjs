// A PASS belongs to the output the reviewer looked at, never to a piece's id. render.mjs records in
// manifest.json what it rendered and when; review.mjs and scripts/studio.mjs engine-queue refuse a
// piece whose pictures, format, words or look are no longer the ones rendered, or whose PASS is older
// than the render on disk (a re-render leaves the old review.json where it was). A manifest or verdict
// written before 26 Dec 2026 carries no record, so there is nothing to compare.

/** Fields that are not the creative: when and where it posts. Captions are not on the frames; the review records them. */
const NOT_RENDERED = new Set(["at", "slot", "hold", "platforms", "captions"]);

const stable = (v) =>
  Array.isArray(v) ? `[${v.map(stable).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}` : JSON.stringify(v);

/** What a render of this piece is made from: the brand, every rendered field (pics with their paths) and the prompts of its gen: pictures. */
export function shownOf(plan, piece) {
  const fields = Object.fromEntries(Object.entries(piece).filter(([k]) => !NOT_RENDERED.has(k)));
  const generate = Object.fromEntries((piece.pics ?? []).filter((x) => x.src.startsWith("gen:")).map((x) => [x.src.slice(4), plan.generate?.[x.src.slice(4)]]));
  return { ...fields, brand: plan.brand, generate };
}

/** Why the render on disk is not this piece as the plan has it now, or null. */
export function renderMismatch(plan, piece, manifest) {
  if (!manifest?.shown) return null;
  const now = shownOf(plan, piece);
  const changed = [...new Set([...Object.keys(now), ...Object.keys(manifest.shown)])].filter((k) => stable(now[k]) !== stable(manifest.shown[k]));
  return changed.length ? `the plan's ${changed.sort().join(", ")} changed since the render: render it again` : null;
}

/** Why this verdict does not approve what is about to go out, or null. */
export function approvalMismatch(plan, piece, manifest, review) {
  const render = renderMismatch(plan, piece, manifest);
  if (render) return render;
  if (manifest?.rendered_at && !(Date.parse(review?.at) >= Date.parse(manifest.rendered_at))) return "rendered again since that review: review it again (--again)";
  if (review?.captions && stable(review.captions) !== stable(piece.captions)) return "the captions changed since that review: review it again (--again)";
  return null;
}
