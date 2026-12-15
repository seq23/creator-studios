// Work (Creator Studio rebuild, phase 2; per-studio switch "workView"). Every recent upload with a
// meter per stage (upload, transcript, finding moments, cutting, captions, checks), and for one
// upload every clip: its preview, the source file and timestamps, what picked the moments, every
// reason behind its score, and the clips that fell under the bar or were turned down, each with its
// reason. Nothing is hidden. Each clip (or a ticked group) can be kept, deleted, changed in New
// posts, or partly kept: trim the start or end, keep the cut with new words, or recut keeping the
// caption. The screen refreshes itself while anything is still being made.
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { get, post } from "../lib/api";
import { plural } from "../lib/format";
import { Empty, HelpButton, Modal, Notice, PageHead, Skeleton, useLoad, useToast } from "../components/ui";
import type { WorkStage } from "@shared/work";
import { MAX_REASON_CHARS } from "@shared/feedback";
import "../styles/lanes.css";

interface WorkDump {
  id: string;
  created_at: string;
  notes: string;
  status: string;
  clips_made: number;
  fraction: number;
  stages: WorkStage[];
}

interface WorkClip {
  id: string;
  code: string;
  status: string;
  under_bar: boolean;
  reason: string | null;
  score: number;
  score_reasons: string[];
  file_name: string | null;
  source: { start_s: number; end_s: number }[];
  seconds: number;
  hook_text: string;
  caption: string;
  hashtags: string;
  words_pending: boolean;
  look: string | null;
  music: string | null;
  sound_on: boolean;
  voice_over: boolean;
  cover_url: string | null;
  video_url: string | null;
  working: boolean;
  problem: string | null;
  full_video: boolean;
  locked: boolean;
  thumb?: 1 | -1 | null;
  thumb_reason?: string;
}

interface WorkDetail {
  dump: WorkDump;
  decided_by: { engine: Record<string, string>; calls: Record<string, number> };
  clips: WorkClip[];
  passed_over: WorkClip[];
  left_out: string;
  feedback_on?: boolean;
}

const busyStage = (stages: WorkStage[]) => stages.some((s) => s.state === "working");
const ENGINE_LABEL: Record<string, string> = { transcript: "Listening", picker: "Picked the moments", crop: "Framing", subtitles: "Captions on screen" };

/** Refresh every few seconds while something is still being made. */
function usePoll(on: boolean, reload: () => void) {
  useEffect(() => {
    if (!on) return;
    const t = window.setInterval(reload, 5000);
    return () => window.clearInterval(t);
  }, [on, reload]);
}

export function Work() {
  const { id } = useParams();
  return id ? <WorkOne id={id} /> : <WorkList />;
}

function StageMeters({ stages }: { stages: WorkStage[] }) {
  return (
    <ol className="work-stages">
      {stages.map((s) => (
        <li key={s.key} className={`work-stage ${s.state}`} data-stage={s.key} data-state={s.state}>
          <span className="work-stage-label">{s.label}</span>
          <span className="work-meter" role="meter" aria-label={s.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(s.fraction * 100)}>
            <span style={{ width: `${Math.round(s.fraction * 100)}%` }} />
          </span>
          <span className="hint">{s.note}</span>
        </li>
      ))}
    </ol>
  );
}

function WorkList() {
  const list = useLoad(() => get<{ dumps: WorkDump[] }>("/api/work"));
  usePoll(!!list.data?.dumps.some((d) => busyStage(d.stages)), list.reload);
  return (
    <div className="page work">
      <PageHead eyebrow="Work" title="What the studio is making" lede="Every upload, each step as it happens, and every clip with the reasons behind it.">
        <HelpButton guide="review-and-approve-clips" />
      </PageHead>
      {list.error ? <Notice tone="warn">This didn’t load. Refresh the page to try again.</Notice> : null}
      {!list.data ? (
        <Skeleton blocks={2} />
      ) : list.data.dumps.length === 0 ? (
        <Empty title="Nothing being made yet" cta={{ to: "/dump", label: "Add photos and videos" }}>
          Add your photos and videos and you can watch each step here.
        </Empty>
      ) : (
        <ul className="work-list">
          {list.data.dumps.map((d) => (
            <li key={d.id} className="card work-dump" data-dump={d.id}>
              <Link to={`/work/${d.id}`} className="work-dump-head">
                <strong>{d.notes || new Date(d.created_at).toLocaleString()}</strong>
                <span className="hint">
                  {d.clips_made ? plural(d.clips_made, "clip") : "No clips yet"} · {Math.round(d.fraction * 100)}% done
                </span>
              </Link>
              <StageMeters stages={d.stages} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

type PartlyMode = "trim" | "redo_words" | "recut_keep_words";

function WorkOne({ id }: { id: string }) {
  const toast = useToast();
  const one = useLoad(() => get<WorkDetail>(`/api/work/${id}`), [id]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [trimming, setTrimming] = useState<WorkClip | null>(null);
  const [busy, setBusy] = useState(false);
  usePoll(!!one.data && (busyStage(one.data.dump.stages) || one.data.clips.some((c) => c.working)), one.reload);

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      toast.ok(label);
      setPicked(new Set());
      one.reload();
    } catch (e) {
      toast.bad(e, "That didn’t work. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const keep = (ids: string[]) => run(ids.length === 1 ? "Kept" : `Kept ${ids.length}`, () => post("/api/clips/bulk", { action: "approve", ids }));
  const remove = (ids: string[]) => run(ids.length === 1 ? "Deleted" : `Deleted ${ids.length}`, () => post("/api/clips/bulk", { action: "delete", ids }));
  const partly = (ids: string[], mode: PartlyMode, extra: Record<string, number> = {}) =>
    run(mode === "trim" ? "Trimming: the new cut takes a few minutes" : mode === "redo_words" ? "Writing new words" : "Recutting, your caption stays", () =>
      ids.length === 1 ? post(`/api/clips/${ids[0]}/partly`, { mode, ...extra }) : post("/api/clips/bulk", { action: mode, ids, ...extra }),
    );

  // Thumbs while it makes (switch "liveFeedback"): a thumb and a short reason steer the clips still
  // being written for this upload and the next cuts. Optional: nothing waits on it.
  const thumbs = async (clipId: string, thumb: 1 | -1 | 0, reason: string) => {
    setBusy(true);
    try {
      const r = await post<{ ok: true; thumb: number; waiting: number }>(`/api/work/${id}/feedback`, { clip_id: clipId, thumb, reason });
      toast.ok(thumb === 0 ? "Thumb taken off" : r.waiting ? `Noted. ${plural(r.waiting, "clip")} still being made will follow it.` : "Noted. Your next uploads will follow it.");
      one.reload();
    } catch (e) {
      toast.bad(e, "That didn’t save. Try again.");
    } finally {
      setBusy(false);
    }
  };

  if (one.error) return <div className="page work"><Notice tone="warn">That upload is gone or didn’t load. <Link to="/work">Back to Work</Link></Notice></div>;
  if (!one.data) return <div className="page work"><Skeleton blocks={3} /></div>;
  const d = one.data;
  const all = [...d.clips, ...d.passed_over];
  const ids = [...picked].filter((x) => all.some((c) => c.id === x));
  const decided = Object.entries(d.decided_by.engine);
  const calls = Object.entries(d.decided_by.calls).reduce((n, [, v]) => n + v, 0);
  const card = (c: WorkClip) => (
    <ClipCard
      key={c.id}
      clip={c}
      picked={picked.has(c.id)}
      onPick={(on) => setPicked((s) => { const n = new Set(s); if (on) n.add(c.id); else n.delete(c.id); return n; })}
      busy={busy}
      onKeep={() => keep([c.id])}
      onDelete={() => remove([c.id])}
      onPartly={(m) => (m === "trim" ? setTrimming(c) : partly([c.id], m))}
      onThumb={d.feedback_on ? (thumb, reason) => thumbs(c.id, thumb, reason) : undefined}
    />
  );
  return (
    <div className="page work">
      <PageHead crumb={<Link to="/work">Work</Link>} eyebrow="One upload" title={d.dump.notes || new Date(d.dump.created_at).toLocaleString()} lede={`${plural(d.clips.length, "clip")} made, ${plural(d.passed_over.length, "clip")} under your bar or turned down.`}>
        <HelpButton guide="review-and-approve-clips" />
      </PageHead>
      <StageMeters stages={d.dump.stages} />
      {decided.length ? (
        <p className="work-decided" data-decided-by>
          {decided.map(([k, v]) => `${ENGINE_LABEL[k] ?? k}: ${v}`).join(" · ")}
          {calls ? ` · ${plural(calls, "AI call")}` : ""}
        </p>
      ) : null}
      {ids.length ? (
        <div className="work-bulk" role="toolbar" aria-label="Ticked clips" data-work-bulk>
          <strong>{plural(ids.length, "clip")} ticked</strong>
          <button className="btn small" disabled={busy} onClick={() => keep(ids)}>Keep</button>
          <button className="btn small quiet" disabled={busy} onClick={() => partly(ids, "redo_words")}>New words</button>
          <button className="btn small quiet" disabled={busy} onClick={() => partly(ids, "recut_keep_words")}>Recut, keep caption</button>
          <button className="btn small danger" disabled={busy} onClick={() => remove(ids)}>Delete</button>
          <button className="link-btn" onClick={() => setPicked(new Set())}>Clear</button>
        </div>
      ) : null}
      <h2 className="work-h">Clips</h2>
      {d.clips.length ? <div className="work-clips">{d.clips.map(card)}</div> : <p className="hint">No clips yet. They show here as soon as the cut finishes.</p>}
      {d.passed_over.length ? (
        <>
          <h2 className="work-h">Under your bar or turned down</h2>
          <div className="work-clips">{d.passed_over.map(card)}</div>
        </>
      ) : null}
      {d.left_out ? (
        <>
          <h2 className="work-h">Videos it left out</h2>
          <p className="work-left-out">{d.left_out}</p>
        </>
      ) : null}
      {trimming ? (
        <TrimSheet
          clip={trimming}
          busy={busy}
          onClose={() => setTrimming(null)}
          onTrim={(a, b) => {
            setTrimming(null);
            void partly([trimming.id], "trim", { cut_start_s: a, cut_end_s: b });
          }}
        />
      ) : null}
    </div>
  );
}

const ts = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

function ClipCard({ clip: c, picked, onPick, busy, onKeep, onDelete, onPartly, onThumb }: { clip: WorkClip; picked: boolean; onPick: (on: boolean) => void; busy: boolean; onKeep: () => void; onDelete: () => void; onPartly: (m: PartlyMode) => void; onThumb?: (thumb: 1 | -1 | 0, reason: string) => void }) {
  const done = c.status === "approved" || c.status === "scheduled" || c.status === "posted";
  const can = !c.working && !c.locked && !c.full_video;
  return (
    <article className={`card work-clip${c.under_bar ? " under" : ""}`} data-clip={c.id} aria-label={`Clip ${c.code}`}>
      <label className="work-pick">
        <input type="checkbox" checked={picked} onChange={(e) => onPick(e.target.checked)} aria-label={`Tick clip ${c.code}`} />
        <strong>Clip {c.code}</strong>
        <span className="hint">
          {c.seconds}s · score {Math.round(c.score * 100)}
        </span>
      </label>
      {c.video_url ? <video className="work-video" src={c.video_url} poster={c.cover_url ?? undefined} controls preload="none" playsInline /> : c.cover_url ? <img className="work-video" src={c.cover_url} alt="" /> : <div className="work-video empty">No preview yet</div>}
      {c.working ? <p className="hint">A new version is being made. This one plays until it is ready.</p> : null}
      {c.problem ? <Notice tone="warn">{c.problem}</Notice> : null}
      {c.reason ? <p className="work-reason" data-reason>{c.reason}</p> : null}
      <p className="work-source">
        From {c.file_name ?? "your video"}, {c.source.map((s) => `${ts(s.start_s)} to ${ts(s.end_s)}`).join(", then ")}
      </p>
      {c.hook_text ? <p className="work-hook">“{c.hook_text}”</p> : null}
      <p className="work-caption">{c.words_pending ? "Words are being written." : c.caption || "No caption yet."}</p>
      <p className="hint">
        {[c.look ? `Look: ${c.look}` : null, c.sound_on ? "camera sound on" : "camera sound off", c.music ? "with music" : null, c.voice_over ? "voice-over" : null].filter(Boolean).join(" · ")}
      </p>
      {c.score_reasons.length ? (
        <details className="work-why">
          <summary>Why it scored {Math.round(c.score * 100)}</summary>
          <ul>
            {c.score_reasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </details>
      ) : null}
      <div className="row work-actions">
        {!done ? <button className="btn small" disabled={busy} onClick={onKeep}>Keep</button> : <span className="hint">Kept</span>}
        <Link className="btn small quiet" to={`/review?q=${encodeURIComponent(c.code)}${done ? "&tab=approved" : ""}`}>
          Change
        </Link>
        {can ? (
          <>
            <button className="btn small quiet" disabled={busy} onClick={() => onPartly("trim")}>Trim</button>
            {c.status === "draft" ? <button className="btn small quiet" disabled={busy} onClick={() => onPartly("redo_words")}>New words</button> : null}
            <button className="btn small quiet" disabled={busy} onClick={() => onPartly("recut_keep_words")}>Recut, keep caption</button>
          </>
        ) : null}
        <button className="btn small danger quiet" disabled={busy} onClick={onDelete}>Delete</button>
      </div>
      {onThumb ? <Thumbs clip={c} busy={busy} onThumb={onThumb} /> : null}
      {c.locked ? <p className="hint">Lined up to go out: take it off the Calendar to change it.</p> : null}
    </article>
  );
}

function Thumbs({ clip: c, busy, onThumb }: { clip: WorkClip; busy: boolean; onThumb: (thumb: 1 | -1 | 0, reason: string) => void }) {
  const [reason, setReason] = useState(c.thumb_reason ?? "");
  useEffect(() => setReason(c.thumb_reason ?? ""), [c.thumb_reason]);
  const press = (t: 1 | -1) => onThumb(c.thumb === t ? 0 : t, reason);
  return (
    <div className="thumbs" data-thumbs={c.id}>
      <span className="hint">More like this?</span>
      <button className="btn small quiet" aria-pressed={c.thumb === 1} disabled={busy} onClick={() => press(1)} data-thumb="up">Thumbs up</button>
      <button className="btn small quiet" aria-pressed={c.thumb === -1} disabled={busy} onClick={() => press(-1)} data-thumb="down">Thumbs down</button>
      <input
        type="text"
        maxLength={MAX_REASON_CHARS}
        placeholder="Why, in a few words (optional)"
        aria-label={`Why, for clip ${c.code}`}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        onBlur={() => {
          if (c.thumb && reason.trim() !== (c.thumb_reason ?? "")) onThumb(c.thumb, reason);
        }}
      />
    </div>
  );
}

function TrimSheet({ clip, busy, onClose, onTrim }: { clip: WorkClip; busy: boolean; onClose: () => void; onTrim: (start: number, end: number) => void }) {
  const [a, setA] = useState(0);
  const [b, setB] = useState(0);
  const left = Math.round((clip.seconds - a - b) * 10) / 10;
  return (
    <Modal title={`Trim clip ${clip.code}`} onClose={onClose}>
      <p className="hint">Same moment, same look and words: only the start or the end changes. It takes a few minutes, and the current clip plays until then.</p>
      <label>
        Seconds off the start
        <input type="number" min={0} step={0.5} value={a} onChange={(e) => setA(Math.max(0, Number(e.target.value)))} />
      </label>
      <label>
        Seconds off the end
        <input type="number" min={0} step={0.5} value={b} onChange={(e) => setB(Math.max(0, Number(e.target.value)))} />
      </label>
      <p data-trim-left>{left >= 3 ? `The clip will be ${left} seconds.` : "That leaves less than 3 seconds. Take off less."}</p>
      <button className="btn primary" disabled={busy || left < 3 || (a === 0 && b === 0)} onClick={() => onTrim(a, b)}>
        Trim it
      </button>
    </Modal>
  );
}
