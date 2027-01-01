// Open a post (owner's rulings, 13 Nov 2026): a sheet from the bottom of the phone, over the Posts
// list, so closing it lands her exactly where she was. She can watch the video or see the photos,
// read the whole caption as it will post, change the words, move it, swap it (reels) and take it
// off or skip it. One sheet for every kind of post, opened from the list, the week and the month;
// each change goes through that kind's own route.
import { useState } from "react";
import { Link } from "react-router-dom";
import type { BufferLook, PostItem } from "@shared/posts";
import { plainDay, plainWhen } from "@shared/posts";
import { REDO_PARTS, REDO_PART_LABEL, type RedoPart } from "@shared/redoNow";
import { ApiFailure, get, patch, post } from "../lib/api";
import { Modal, Skeleton, useLoad, useToast } from "./ui";

function ymdIn(iso: string, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}
function nextDays(today: string, n: number): string[] {
  const [y, m, d] = today.split("-").map(Number);
  return Array.from({ length: n }, (_, i) => new Date(Date.UTC(y, m - 1, d + i)).toISOString().slice(0, 10));
}

/** The toast after a tap: fixed words, or the ones the server sent back. */
type Said = string | ((done: unknown) => string);

/** A send Buffer never answered: what Buffer has at its time, and her word on it. */
function HeldSend({ p, tz, busy, run }: { p: PostItem; tz: string; busy: boolean; run: (fn: () => Promise<unknown>, ok: Said, stay?: boolean) => Promise<void> }) {
  const toast = useToast();
  const [look, setLook] = useState<BufferLook | null>(null);
  const [looking, setLooking] = useState(false);
  const off = p.state === "off";

  async function see() {
    setLooking(true);
    try {
      setLook(await get<BufferLook>(`/api/posts/item/${p.id}/buffer`));
    } catch (e) {
      toast.bad(e);
    } finally {
      setLooking(false);
    }
  }

  const release = (label: string) => (
    <button
      type="button"
      className="btn"
      disabled={busy || looking}
      onClick={() =>
        run(
          () => post<{ said: string }>(`/api/posts/item/${p.id}/not-mine`, { seen: look?.result === "other" ? look.posts.map((x) => x.id) : [] }),
          off ? "Cleared. Nothing was sent." : (r) => (r as { said: string }).said,
          true,
        )
      }
    >
      {label}
    </button>
  );

  return (
    <div className="field" data-held-send>
      <div className="notice warn">Buffer did not answer when we sent this, so it may already have it. We have not sent it again.</div>
      <button type="button" className="btn quiet" disabled={busy || looking} onClick={() => void see()}>
        {look ? "Look again" : "See what Buffer has"}
      </button>
      {look?.result === "unreadable" ? <p className="hint">Buffer could not be read just now, so nothing changed. Try again in a few minutes.</p> : null}
      {look?.result === "ours" ? (
        <p className="hint">
          Buffer has it with your words.{" "}
          {off ? "The next hourly check takes it back out, unless it already went out." : p.source === "clip" ? "The next hourly check matches it up, so it is not sent twice." : "Press Try again below. It is matched to that post and not sent a second time."}
        </p>
      ) : null}
      {look?.result === "none" ? (
        <>
          <p className="hint">Buffer shows no post at that time.</p>
          {release(off ? "Clear the warning" : "Send my post")}
        </>
      ) : null}
      {look?.result === "other" ? (
        <>
          <p className="hint">Buffer has this at the same time, with different words:</p>
          {look.posts.map((x) => (
            <div key={x.id} className="notice info">
              <div className="field">
                <span className="hint">{plainWhen(x.due, tz)}</span>
                <span className="post-caption">{x.text || "No words."}</span>
              </div>
            </div>
          ))}
          <p className="hint">
            {off ? "If it is yours and you do not want it out, delete it in Buffer. Clearing the warning sends nothing." : "If it is yours with the words changed in Buffer, leave it. Sending ours as well would post it twice."}
          </p>
          {release(off ? "Not mine, clear the warning" : "Not mine, send my post")}
        </>
      ) : null}
    </div>
  );
}

export function PostSheet({ id, tz, today, others, onClose, onChanged, redo }: { id: string; tz: string; today: string; /** other reels it can swap places with */ others: PostItem[]; onClose: () => void; onChanged: () => void; /** Redo now (switch calendarQueue) */ redo?: boolean }) {
  const toast = useToast();
  const item = useLoad(() => get<PostItem>(`/api/posts/item/${id}`), [id]);
  const p = item.data;
  const [editing, setEditing] = useState(false);
  const [words, setWords] = useState("");
  const [tags, setTags] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const [day, setDay] = useState("");
  const [swapWith, setSwapWith] = useState("");
  const [busy, setBusy] = useState(false);
  const [taste, setTaste] = useState<boolean | null>(null);
  const [redoParts, setRedoParts] = useState<RedoPart[]>([]);

  async function tell(more: boolean) {
    setBusy(true);
    try {
      await post(`/api/posts/item/${id}/taste`, { more });
      setTaste(more);
      toast.ok(more ? "Got it. The next batch makes more posts like this one." : "Got it. The next batch makes fewer posts like this one.");
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(false);
    }
  }

  if (item.error && !p)
    return (
      <Modal title="Post" onClose={onClose}>
        <p className="soft">That post is not here any more. Close this and look at the list again.</p>
      </Modal>
    );
  if (!p)
    return (
      <Modal title="Post" onClose={onClose}>
        <Skeleton lines={4} />
      </Modal>
    );

  const current = ymdIn(p.scheduled_at, tz);
  const picked = day || (current >= today ? current : today);

  /** Run one change; `stay` keeps the sheet open on the fresh post (a caption, a move). */
  async function run(fn: () => Promise<unknown>, ok: Said, stay = false) {
    setBusy(true);
    try {
      const done = await fn();
      toast.ok(typeof ok === "function" ? ok(done) : ok);
      onChanged();
      if (stay) item.reload();
      else onClose();
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(false);
    }
  }

  async function saveWords() {
    if (!p?.edit) return;
    setBusy(true);
    setProblems([]);
    try {
      if (p.source === "clip") await patch(`/api/clips/${p.ref_id}`, p.edit.tags === null ? { caption: words } : { caption: words, hashtags: tags });
      else await patch(`/api/photos/posts/${p.id}`, { caption: words });
      toast.ok("Saved. This is what will post.");
      setEditing(false);
      onChanged();
      item.reload();
    } catch (e) {
      // A caption that breaks a studio rule comes back with the reasons, in plain words.
      const list = e instanceof ApiFailure ? (e.body as { problems?: string[] }).problems : undefined;
      if (list?.length) setProblems(list);
      else toast.bad(e);
    } finally {
      setBusy(false);
    }
  }

  const out = p.state === "posted";
  const off = p.state === "off";
  return (
    <Modal title={`${p.kind_label} · ${p.platform_label}`} onClose={onClose}>
      <div className="post-sheet" data-post-sheet={p.source}>
        {p.video_url ? (
          <video className="post-media" src={p.video_url} poster={p.thumb_url ?? undefined} controls playsInline preload="metadata" aria-label="Play this post" />
        ) : p.images.length ? (
          <div className={`post-photos${p.images.length === 1 ? " one" : ""}`}>
            {p.images.map((src, i) => (
              <img key={src} src={src} alt={`Photo ${i + 1} of ${p.images.length}`} loading="lazy" />
            ))}
          </div>
        ) : p.thumb_url ? (
          <img className="post-media" src={p.thumb_url} alt="" />
        ) : (
          <div className="post-media post-media-none">The picture is not ready to show yet.</div>
        )}

        <div className="post-when">
          <span className="post-chip">{p.kind_label}</span>
          <span className="hint">
            {plainWhen(p.scheduled_at, tz)} · {p.platform_label}
          </span>
        </div>
        {p.source === "clip" ? <h3 className="post-headline">{p.headline}</h3> : null}
        {p.held ? <HeldSend key={p.id} p={p} tz={tz} busy={busy} run={run} /> : p.reason ? <div className={`notice ${p.state === "failed" ? "bad" : "warn"}`}>{p.reason}</div> : null}

        {/* "More like this" / "Less like this" (owner, 13 Nov 2026): what she says here shapes the next batch. */}
        <div className="taste-row" data-taste>
          <button type="button" className={`btn quiet small${taste === true ? " on" : ""}`} aria-pressed={taste === true} disabled={busy} onClick={() => void tell(true)}>
            👍 More like this
          </button>
          <button type="button" className={`btn quiet small${taste === false ? " on" : ""}`} aria-pressed={taste === false} disabled={busy} onClick={() => void tell(false)}>
            👎 Less like this
          </button>
        </div>

        {editing && p.edit ? (
          <div className="field">
            <label htmlFor="post-words">The words that post</label>
            <textarea id="post-words" className="input post-words" rows={7} value={words} onChange={(e) => setWords(e.target.value)} />
            {p.edit.tags !== null ? (
              <>
                <label htmlFor="post-tags">Tags</label>
                <input id="post-tags" className="input" value={tags} onChange={(e) => setTags(e.target.value)} />
              </>
            ) : null}
            {p.source === "clip" ? <div className="hint">This changes the words everywhere this one posts.</div> : null}
            {problems.length ? (
              <div className="notice bad" role="alert">
                {problems.map((x) => (
                  <div key={x}>{x}</div>
                ))}
              </div>
            ) : null}
            <div className="btn-row">
              <button type="button" className="btn dark" disabled={busy} onClick={saveWords}>
                Save the words
              </button>
              <button type="button" className="btn quiet" disabled={busy} onClick={() => setEditing(false)}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <>
            <p className="post-caption" data-post-caption>
              {p.caption || "No caption yet."}
            </p>
            {p.edit ? (
              <button
                type="button"
                className="btn quiet"
                onClick={() => {
                  setWords(p.edit!.caption);
                  setTags(p.edit!.tags ?? "");
                  setProblems([]);
                  setEditing(true);
                }}
              >
                Change the words
              </button>
            ) : p.edit_note ? (
              <p className="hint">{p.edit_note}</p>
            ) : null}
          </>
        )}

        {out ? (
          <p className="hint">
            This one already went out, so it stays where it is.{" "}
            {p.url ? (
              <a href={p.url} target="_blank" rel="noreferrer">
                See it ›
              </a>
            ) : null}
          </p>
        ) : null}
        {off ? (
          <p className="hint">
            {p.source === "photo" ? (
              <>
                You skipped this one, so it will not go out. It waits in the <Link to="/calendar/bin">Rejected bin ›</Link>
              </>
            ) : (
              "This one was taken off the calendar."
            )}
          </p>
        ) : null}

        {p.can.retry ? (
          <button type="button" className="btn" disabled={busy} onClick={() => run(() => post(p.source === "clip" ? `/api/posts/${p.id}/retry` : `/api/photos/posts/${p.id}/retry`), p.source === "clip" ? "We’ll try that post again within the hour." : "Planned again. You get a heads-up before it goes out.")}>
            Try again
          </button>
        ) : null}

        {p.can.move ? (
          <div className="field">
            <label htmlFor="move-day">Move to another day</label>
            <div className="row wrap">
              <select id="move-day" className="select cal-select" value={picked} onChange={(e) => setDay(e.target.value)}>
                {nextDays(today, 35).map((d) => (
                  <option key={d} value={d}>
                    {plainDay(`${d}T12:00:00Z`, "UTC")}
                    {d === current ? " (now)" : ""}
                  </option>
                ))}
              </select>
              <button type="button" className="btn dark" disabled={busy || picked === current} onClick={() => run(() => (p.source === "clip" ? patch(`/api/posts/${p.id}`, { date: picked }) : patch(`/api/photos/posts/${p.id}/move`, { date: picked })), `Moved to ${plainDay(`${picked}T12:00:00Z`, "UTC")}.`, true)}>
                Move
              </button>
            </div>
            <div className="hint">Keeps the same time of day.</div>
          </div>
        ) : null}

        {p.can.swap && others.length ? (
          <div className="field">
            <label htmlFor="swap-with">Swap for a different post</label>
            <div className="row wrap">
              <select id="swap-with" className="select cal-select" value={swapWith} onChange={(e) => setSwapWith(e.target.value)}>
                <option value="">Pick another post</option>
                {others.map((o) => (
                  <option key={o.id} value={o.id}>
                    {plainWhen(o.scheduled_at, tz)} · {o.platform_label} · {o.headline.slice(0, 40)}
                  </option>
                ))}
              </select>
              <button type="button" className="btn dark" disabled={busy || !swapWith} onClick={() => run(() => post("/api/posts/swap", { a: p.id, b: swapWith }), "Swapped. The two posts traded places.")}>
                Swap
              </button>
            </div>
            <div className="hint">The two posts trade days and times.</div>
          </div>
        ) : null}

        {redo && p.source === "clip" && p.can.move ? (
          <div className="field redo-now" data-redo-now>
            <fieldset disabled={busy || p.redoing}>
              <legend>Redo now, same day and time</legend>
              {REDO_PARTS.map((part) => (
                <label key={part} className="check">
                  <input type="checkbox" checked={redoParts.includes(part)} onChange={(e) => setRedoParts((cur) => (e.target.checked ? [...cur, part] : cur.filter((x) => x !== part)))} />
                  {REDO_PART_LABEL[part]}
                </label>
              ))}
            </fieldset>
            <button
              type="button"
              className="btn dark"
              disabled={busy || p.redoing || !redoParts.length}
              onClick={() =>
                run(async () => {
                  const r = await post<{ started: RedoPart[]; skipped: { part: RedoPart; reason: string }[] }>(`/api/posts/${p.id}/redo-now`, { parts: redoParts });
                  setRedoParts([]);
                  for (const s of r.skipped) toast.bad(new Error(`${REDO_PART_LABEL[s.part]}: ${s.reason}`));
                }, "Making it again. It keeps its day and time and goes out once it’s ready.", true)
              }
            >
              Redo now
            </button>
            <div className="hint">{p.redoing ? "This one is being made again. It goes out on its day once it’s ready." : "Only what you tick is made again. It waits out of Buffer until it’s ready."}</div>
          </div>
        ) : null}

        {p.can.remove ? (
          p.source === "clip" ? (
            <button type="button" className="btn danger" disabled={busy} onClick={() => run(() => post(`/api/posts/${p.id}/unschedule`), "Taken off. It is back with your approved posts.")}>
              Take it off the calendar
            </button>
          ) : (
            <button type="button" className="btn danger" disabled={busy} onClick={() => run(() => post(`/api/photos/posts/${p.id}/skip`), "Skipped. That post will not go out. It waits in the Rejected bin.")}>
              Skip this post (it will not go out)
            </button>
          )
        ) : null}

        <button type="button" className="btn quiet" onClick={onClose}>
          ✕ Close
        </button>
      </div>
    </Modal>
  );
}
