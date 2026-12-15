// Brand examples (Creator Studio rebuild, phase 3; per-studio switch "brandExamples"). Links to
// videos she likes, each with a line on what she likes about it. Every new cut and every caption
// leans that way (worker/lib/steering.ts). Optional: with none, the studio runs as before.
import { useEffect, useState } from "react";
import { get, put } from "../lib/api";
import { plural } from "../lib/format";
import { Empty, HelpButton, Notice, PageHead, Skeleton, useLoad, useToast } from "../components/ui";
import type { BrandExample } from "@shared/brandExamples";
import "../styles/lanes.css";

interface ExamplesShape {
  examples: BrandExample[];
  max: number;
  max_likes: number;
}

export function BrandExamples() {
  const toast = useToast();
  const data = useLoad(() => get<ExamplesShape>("/api/brand-examples"));
  const [rows, setRows] = useState<BrandExample[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (data.data) setRows(data.data.examples);
  }, [data.data]);
  const max = data.data?.max ?? 12;
  const maxLikes = data.data?.max_likes ?? 300;
  const changed = JSON.stringify(rows) !== JSON.stringify(data.data?.examples ?? []);

  const set = (i: number, next: Partial<BrandExample>) => setRows((cur) => cur.map((r, j) => (j === i ? { ...r, ...next } : r)));
  async function save() {
    setBusy(true);
    try {
      const kept = rows.filter((r) => r.url.trim() || r.likes.trim());
      const res = await put<{ examples: BrandExample[] }>("/api/brand-examples", { examples: kept });
      setRows(res.examples);
      data.reload();
      toast.ok(res.examples.length ? `Saved ${plural(res.examples.length, "example")}. New clips and captions lean that way.` : "Saved. No examples now.");
    } catch (e) {
      toast.bad(e, "Your examples didn’t save. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page brand-examples">
      <PageHead eyebrow="Brand examples" title="Videos you like" lede="Paste links to videos you like and say what you like about each. The moments we pick and the captions we write lean that way. This is optional.">
        <HelpButton guide="upload-brand-docs" />
      </PageHead>
      {data.error ? <Notice tone="warn">Your examples didn’t load. Refresh the page to try again.</Notice> : null}
      {!data.data ? (
        <Skeleton lines={3} />
      ) : (
        <>
          {rows.length === 0 ? (
            <Empty title="No examples yet">Add a link to a video you love, yours or anyone’s, and a line on why. Nothing changes until you do.</Empty>
          ) : null}
          <ol className="example-list" data-brand-examples>
            {rows.map((r, i) => (
              <li key={i} className="example-row card flat">
                <label className="field">
                  <span>Link</span>
                  <input type="url" inputMode="url" placeholder="https://" value={r.url} onChange={(e) => set(i, { url: e.target.value })} />
                </label>
                <label className="field">
                  <span>What you like about it</span>
                  <textarea rows={2} maxLength={maxLikes} placeholder="The fast cuts, the first line on screen, the warm music" value={r.likes} onChange={(e) => set(i, { likes: e.target.value })} />
                </label>
                <button type="button" className="btn quiet small" onClick={() => setRows((cur) => cur.filter((_, j) => j !== i))} aria-label={`Take out example ${i + 1}`}>
                  Take out
                </button>
              </li>
            ))}
          </ol>
          <div className="row">
            <button type="button" className="btn" disabled={rows.length >= max} onClick={() => setRows((cur) => [...cur, { url: "", likes: "" }])}>
              Add an example
            </button>
            <button type="button" className="btn" data-primary disabled={busy || !changed} onClick={save}>
              {busy ? "Saving…" : "Save"}
            </button>
            <span className="hint">
              {rows.length} of {max}
            </span>
          </div>
        </>
      )}
    </div>
  );
}
