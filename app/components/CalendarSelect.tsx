// Calendar select mode (Creator Studio rebuild, phase 1; per-studio switch "bulkCalendar").
// Tick several posts, or pick them in one tap (a day, a platform, a kind, everything from one
// video), then act on all of them: take off, skip a week, move, change words, change hashtags,
// or send back to be made again with notes. Nothing she selects is changed until she taps the
// action's own button; each post that cannot take it is named with the plain reason.
import { useState } from "react";
import type { PostItem } from "@shared/posts";
import { post } from "../lib/api";
import { plural } from "../lib/format";
import { Modal, useToast } from "./ui";

export type BulkAction = "take_off" | "skip" | "move" | "edit_words" | "hashtags" | "redo";
type BulkResult = { done: number; skipped: { id: string; reason: string }[] };

const LABEL: Record<BulkAction, string> = {
  take_off: "Take off",
  skip: "Skip a week",
  move: "Move…",
  edit_words: "Change words…",
  hashtags: "Change hashtags…",
  redo: "Make again…",
};
const DONE: Record<BulkAction, string> = {
  take_off: "taken off",
  skip: "skipped for a week",
  move: "moved",
  edit_words: "changed",
  hashtags: "changed",
  redo: "sent back to be made again",
};

/** The quick picks above the list: one tap selects a whole group. */
export function QuickSelect({ posts, picked, onPick }: { posts: PostItem[]; picked: Set<string>; onPick: (ids: string[], on: boolean) => void }) {
  const platforms = [...new Map(posts.map((p) => [p.platform, p.platform_label])).entries()];
  const kinds = [...new Map(posts.map((p) => [p.kind, p.kind_label])).entries()];
  const pickedPosts = posts.filter((p) => picked.has(p.id));
  const sources = new Set(pickedPosts.map((p) => p.source_id).filter(Boolean));
  const chip = (label: string, ids: string[]) => {
    const on = ids.length > 0 && ids.every((i) => picked.has(i));
    return (
      <button key={label} type="button" className="chip-filter" aria-pressed={on} disabled={!ids.length} onClick={() => onPick(ids, !on)}>
        {label}
      </button>
    );
  };
  return (
    <div className="cal-quick" role="group" aria-label="Select quickly" data-quick-select>
      {chip("All", posts.map((p) => p.id))}
      {platforms.map(([k, label]) => chip(label, posts.filter((p) => p.platform === k).map((p) => p.id)))}
      {kinds.map(([k, label]) => chip(`${label}s`, posts.filter((p) => p.kind === k).map((p) => p.id)))}
      {sources.size ? chip("Everything from the same video", posts.filter((p) => p.source_id && sources.has(p.source_id)).map((p) => p.id)) : null}
      {picked.size ? (
        <button type="button" className="link-btn" onClick={() => onPick([...picked], false)}>
          Clear
        </button>
      ) : null}
    </div>
  );
}

/** The bar that stays at the bottom while posts are selected. */
export function BulkBar({ picked, onDone, onCancel }: { picked: string[]; onDone: () => void; onCancel: () => void }) {
  const toast = useToast();
  const [asking, setAsking] = useState<BulkAction | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: BulkAction, extra: Record<string, unknown> = {}) {
    setBusy(true);
    try {
      const r = await post<BulkResult>("/api/posts/bulk", { ids: picked, action, ...extra });
      const first = r.skipped[0]?.reason;
      toast.ok(`${plural(r.done, "post")} ${DONE[action]}.${r.skipped.length ? ` ${plural(r.skipped.length, "post")} left as they were${first ? `: ${first}` : "."}` : ""}`);
      setAsking(null);
      onDone();
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="cal-bulk" role="toolbar" aria-label={`${plural(picked.length, "post")} selected`} data-bulk-bar>
      <strong>{plural(picked.length, "post")} selected</strong>
      <div className="row wrap">
        {(Object.keys(LABEL) as BulkAction[]).map((a) => (
          <button key={a} type="button" className={`btn small${a === "take_off" ? "" : " quiet"}`} disabled={!picked.length || busy} onClick={() => (a === "take_off" || a === "skip" ? void run(a) : setAsking(a))}>
            {LABEL[a]}
          </button>
        ))}
        <button type="button" className="btn small quiet" onClick={onCancel}>
          Done selecting
        </button>
      </div>
      {asking ? <Ask action={asking} count={picked.length} busy={busy} onRun={(extra) => void run(asking, extra)} onClose={() => setAsking(null)} /> : null}
    </div>
  );
}

function Ask({ action, count, busy, onRun, onClose }: { action: BulkAction; count: number; busy: boolean; onRun: (extra: Record<string, unknown>) => void; onClose: () => void }) {
  const [days, setDays] = useState(7);
  const [later, setLater] = useState(true);
  const [find, setFind] = useState("");
  const [replace, setReplace] = useState("");
  const [tags, setTags] = useState("");
  const [mode, setMode] = useState<"replace" | "add" | "remove">("add");
  const [notes, setNotes] = useState("");
  const who = plural(count, "selected post");
  const go = (extra: Record<string, unknown>) => onRun(extra);
  return (
    <Modal title={LABEL[action].replace("…", "")} onClose={onClose}>
      {action === "move" ? (
        <form onSubmit={(e) => { e.preventDefault(); go({ days: later ? days : -days }); }}>
          <p>Move the {who} by the same number of days. Each keeps its time of day.</p>
          <label className="field">
            Days
            <input type="number" min={1} max={60} value={days} onChange={(e) => setDays(Math.max(1, Math.min(60, Number(e.target.value) || 1)))} />
          </label>
          <div className="row" role="radiogroup" aria-label="Which way">
            <label><input type="radio" checked={later} onChange={() => setLater(true)} /> Later</label>
            <label><input type="radio" checked={!later} onChange={() => setLater(false)} /> Earlier</label>
          </div>
          <button className="btn" data-primary disabled={busy}>Move {count}</button>
        </form>
      ) : action === "edit_words" ? (
        <form onSubmit={(e) => { e.preventDefault(); go({ find, replace }); }}>
          <p>Find words in the {who} and change them. The on-screen words change too.</p>
          <label className="field">Find<input value={find} onChange={(e) => setFind(e.target.value)} maxLength={200} required /></label>
          <label className="field">Change to (leave empty to take the words out)<input value={replace} onChange={(e) => setReplace(e.target.value)} maxLength={200} /></label>
          <button className="btn" data-primary disabled={busy || !find.trim()}>Change words</button>
        </form>
      ) : action === "hashtags" ? (
        <form onSubmit={(e) => { e.preventDefault(); go({ tags, mode }); }}>
          <p>Change the hashtags on the {who}.</p>
          <label className="field">Hashtags<input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="#partyrentals #eventdecor" /></label>
          <div className="row" role="radiogroup" aria-label="How">
            <label><input type="radio" checked={mode === "add"} onChange={() => setMode("add")} /> Add these</label>
            <label><input type="radio" checked={mode === "remove"} onChange={() => setMode("remove")} /> Take these out</label>
            <label><input type="radio" checked={mode === "replace"} onChange={() => setMode("replace")} /> Use only these</label>
          </div>
          <button className="btn" data-primary disabled={busy || (mode !== "replace" && !tags.trim())}>Change hashtags</button>
        </form>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); go({ notes }); }}>
          <p>Each clip comes off the calendar and is made again, steered by what you write. The new version waits for your OK in New posts.</p>
          <label className="field">What to change<textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} placeholder="Open on the finished room. Shorter. No text over faces." required /></label>
          <button className="btn" data-primary disabled={busy || !notes.trim()}>Make again</button>
        </form>
      )}
    </Modal>
  );
}
