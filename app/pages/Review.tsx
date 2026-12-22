// Review (section 9). OWNED BY: phase 5. Clips grouped by dump, best score first. Per clip: play,
// approve, reject (with a reason), delete (confirm), edit caption / hashtags / hook (one-tap swap
// to the other hook), untick platforms, Paid partnership (#ad). Bulk: Approve all, Reject all,
// select several. Tabs: New / Approved / Rejected (kept until she deletes them). Phone first: one column, big
// Approve / Reject buttons; desktop: a grid.
import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { ClipRow } from "@shared/types";
import { PLATFORMS, PLATFORM_LABEL, RECIPES, REJECT_REASONS, REJECT_REASON_LABEL, WRONG_WORDS, type Platform, type Recipe } from "@shared/constants";
import { api, del, get, patch, post } from "../lib/api";
import { fmtDate, fmtSeconds, plural } from "../lib/format";
import { Empty, HelpButton, Modal, MoreRow, PageHead, SearchBox, Skeleton, Switch, useLoad, useToast } from "../components/ui";
import { useApp } from "../state";
import { HeldNotice } from "../components/HeldNotice";
import { LookModal } from "../components/LookPicker";
import { HandoffModal } from "../components/HandoffModal";
import { maxWords } from "@shared/autoVoice";
import { FullVideoBody, type FullVideo } from "../components/FullVideoCard";
import { LooksLikeLine } from "../components/LooksLikeLine";
import type { LooksLike } from "@shared/looksLike";
import { TEXT_LIMITS, type PlatformText, type PlatformTextKey } from "@shared/platformText";
import { FIXES, FIX_KEYS, type FixKey } from "@shared/fixes";
import { UNDER_VOICE, UNDER_VOICE_LABEL, type UnderVoice } from "@shared/sound";
import { PhotoReview } from "../components/PhotoReview";
import type { SocialPostView } from "@shared/photoPosts";
import "../styles/review.css";
import "../styles/photos.css";

type Tab = "new" | "approved" | "rejected";

export interface ReviewClip extends ClipRow {
  /** A final photo she added: the clip ends on it (worker/routes/clips.ts final-photo). */
  final_photo?: boolean;
  /** The short lines shown after the hook, before the end card (no voice over). */
  text_beats?: string[];
  reviewed_at: string | null;
  look: string | null;
  look_name: string | null;
  layout: { cells: ({ kind: "self" } | { kind: "clip"; clip_id: string } | { kind: "zoom"; zoom: number })[]; voice: number } | null;
  pending_look: string | null;
  pending_look_name: string | null;
  rerender_error: string | null;
  source_available: boolean;
  edited_with: string | null;
  edited_with_name: string | null;
  editing_note: string | null;
  music_id: string | null;
  pending_music: string | null;
  /** A built-in track under it (studio music), by name. */
  music_library: string | null;
  /** Cut with the camera sound off (music, and a voice over, instead of what the camera heard). */
  muted: boolean;
  /** What she asked to change the last time she tried another version. */
  again_notes: string | null;
  /** Studio intelligence: the story shape and service (null = not sure), and why the studio hid it. */
  shape?: string | null;
  service?: string | null;
  hidden_reason?: string | null;
  /** Her voice over on this clip: being added, in it (the video plays with it), or it did not work. */
  voice_over: "mixing" | "ready" | "failed" | null;
  /** The words of that voice over (Redo opens them to edit), and whether it was made automatically. */
  voice_script: string | null;
  voice_auto: boolean;
  /** What she chose to play under that voice over: the camera's sound "off" (music instead) or "keep"; null = Settings → Sound. */
  voice_camera?: UnderVoice | null;
  /** A full video for YouTube (the third door): never cut; its own card body. */
  full_video: FullVideo | null;
  /** Day 358: the video file was cleared 30 days after posting (cover, numbers and post link stay). */
  file_cleared: boolean;
  /** An unapproved draft cleared on this date unless she approves it or taps Keep. */
  clears_on: string | null;
  // ---- studio fix (worker/routes/clips.ts ReviewClip) ----
  number?: number | null;
  version?: number;
  code?: string;
  label?: string;
  clip_type?: string | null;
  clip_type_label?: string | null;
  score_100?: number;
  score_reasons?: string[];
  words_pending?: boolean;
  uses_ai_images?: boolean;
  styles?: { id: string; look: string | null; look_name: string | null; media_url: string; cover_url: string | null; score_100: number }[];
  versions?: number;
  fixes?: string[];
  sends?: number | null;
  saves?: number | null;
}
interface ReviewGroup {
  /** held_note: "Looks like someone else's video" (worker/domain/sourceCheck.ts), or null. */
  dump: { id: string; door: "new" | "recycle" | "youtube"; created_at: string; ready_at: string | null; status: string; held_note: string | null; looks_like?: LooksLike | null };
  clips: ReviewClip[];
}
interface ReviewList {
  tab: Tab;
  groups: ReviewGroup[];
  counts: { new: number; approved: number; rejected: number; hidden: number };
  /** Day 358: one page at a time; `total` is the true count for this tab, filters and search. */
  total: number;
  limit: number;
  offset: number;
  /** Settings → Sound: what plays under a voice over she adds, unless she picks otherwise. */
  under_voice?: UnderVoice;
}

/** Page two onwards joins the groups already shown (a dump can straddle two pages). */
function mergePages(a: ReviewList, b: ReviewList): ReviewList {
  const groups = a.groups.map((g) => ({ ...g, clips: [...g.clips] }));
  for (const g of b.groups) {
    const same = groups.find((x) => x.dump.id === g.dump.id);
    if (same) same.clips.push(...g.clips);
    else groups.push(g);
  }
  return { ...b, groups, offset: 0 };
}

const SHORT: Record<Platform, string> = { tiktok: "TikTok", instagram: "Instagram", youtube: "YouTube" };
const TAB_LABEL: Record<Tab, string> = { new: "New", approved: "Approved", rejected: "Rejected" };

function sentence(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function Review() {
  const toast = useToast();
  const { refreshCounts } = useApp();
  // ?tab= opens a tab (Home's "Copy the tags in New posts to look at" goes to Approved; day 358 found it ignored).
  const [params] = useSearchParams();
  const [tab, setTab] = useState<Tab>(() => (["new", "approved", "rejected"].includes(params.get("tab") ?? "") ? (params.get("tab") as Tab) : "new"));
  const [search, setSearch] = useState(() => params.get("q") ?? "");
  const [q, setQ] = useState(() => params.get("q") ?? "");
  const [moreBusy, setMoreBusy] = useState(false);
  const [door, setDoor] = useState("");
  const [recipe, setRecipe] = useState("");
  const [platform, setPlatform] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<ReviewClip | null>(null);
  const [rejecting, setRejecting] = useState<string[] | null>(null);
  const [deleting, setDeleting] = useState<ReviewClip | null>(null);
  const [restyling, setRestyling] = useState<ReviewClip | null>(null);
  const [handoff, setHandoff] = useState<ReviewClip | null>(null);
  const [musicFor, setMusicFor] = useState<ReviewClip | null>(null);
  const [voiceFor, setVoiceFor] = useState<ReviewClip | null>(null);
  // Camera sound under the voice overs "Add voice over to all clips" adds, per dump (default: Settings → Sound).
  const [bulkCamera, setBulkCamera] = useState<Record<string, UnderVoice>>({});
  const [anotherFor, setAnotherFor] = useState<ReviewClip | null>(null);
  const [comparing, setComparing] = useState<ReviewClip | null>(null);
  const [startOver, setStartOver] = useState<{ dumpId: string; clips: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const query = useMemo(() => {
    const q = new URLSearchParams({ tab });
    if (door) q.set("door", door);
    if (recipe) q.set("recipe", recipe);
    if (platform) q.set("platform", platform);
    if (showHidden) q.set("hidden", "1");
    if (search) q.set("q", search);
    return q.toString();
  }, [tab, door, recipe, platform, showHidden, search]);
  useEffect(() => {
    const t = setTimeout(() => setSearch(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);
  const list = useLoad(() => get<ReviewList>(`/api/clips?${query}`), [query]);
  // Photo pieces waiting for her OK (studios where photo posts do not go out on their own).
  const photoReview = useLoad(() => get<{ posts: SocialPostView[] }>("/api/photos/review"));
  const photoPosts = photoReview.data?.posts ?? [];
  const shownCount = useMemo(() => (list.data?.groups ?? []).reduce((n, g) => n + g.clips.length, 0), [list.data]);
  async function showMore() {
    if (!list.data) return;
    setMoreBusy(true);
    try {
      const next = await get<ReviewList>(`/api/clips?${query}&offset=${shownCount}`);
      list.setData((d) => (d ? mergePages(d, next) : next));
    } catch (e) {
      toast.bad(e);
    } finally {
      setMoreBusy(false);
    }
  }
  async function keep(ids: string[]) {
    try {
      const r = await post<{ kept: number; until: string }>("/api/clips/keep", { ids });
      toast.ok(`Kept until ${fmtDate(r.until)}.`);
      list.reload();
    } catch (e) {
      toast.bad(e);
    }
  }

  useEffect(() => setSelected(new Set()), [query]);

  // A clip getting a new look re-renders on the runner (about a minute): check back every 15 s
  // until none is pending, so the new version appears without a manual refresh.
  const pending = (list.data?.groups ?? []).some((g) => g.clips.some((c) => c.pending_look || c.editing_note || c.voice_over === "mixing"));
  useEffect(() => {
    if (!pending) return;
    const t = window.setInterval(() => list.reload(), 15_000);
    return () => window.clearInterval(t);
  }, [pending, list.reload]);

  /** Put one clip's fresh copy (a PATCH or Change look answer) into the list right away. */
  function replaceClip(updated: ReviewClip) {
    list.setData((d) => (d ? { ...d, groups: d.groups.map((g) => ({ ...g, clips: g.clips.map((x) => (x.id === updated.id ? { ...x, ...updated } : x)) })) } : d));
  }

  const visible = useMemo(() => (list.data?.groups ?? []).flatMap((g) => g.clips), [list.data]);
  const counts = list.data?.counts ?? { new: 0, approved: 0, rejected: 0, hidden: 0 };

  function after(message: string) {
    toast.ok(message);
    setSelected(new Set());
    list.reload();
    refreshCounts();
  }

  async function run(fn: () => Promise<unknown>, message: string) {
    setBusy(true);
    try {
      await fn();
      after(message);
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(false);
    }
  }

  const approve = (ids: string[]) =>
    run(() => (ids.length === 1 ? post(`/api/clips/${ids[0]}/approve`) : post("/api/clips/bulk", { action: "approve", ids })), ids.length === 1 ? "Approved. It will go on Posts." : `${plural(ids.length, "clip")} approved.`);
  // "Wrong words" is not a no: the post stays in New and its words are written again (worker/routes/clips.ts).
  async function reject(ids: string[], reason: string | null) {
    setBusy(true);
    try {
      const r = ids.length === 1 ? await post<{ rewriting?: boolean }>(`/api/clips/${ids[0]}/reject`, { reason }) : await post<{ rewriting?: number }>("/api/clips/bulk", { action: "reject", ids, reason });
      const rewriting = Number(r?.rewriting ?? 0);
      if (reason === WRONG_WORDS && rewriting) after(ids.length === 1 ? "Writing new words for this post. It stays in New." : `Writing new words for ${plural(rewriting, "post")}. They stay in New.`);
      else after(ids.length === 1 ? "Rejected. It waits in the Rejected bin." : `${plural(ids.length, "clip")} rejected.`);
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(false);
    }
  }
  const restore = (id: string) => run(() => post(`/api/clips/${id}/restore`), "Moved back to New.");
  const remove = (id: string) => run(() => del(`/api/clips/${id}`), "Deleted for good.");

  /** A one-tap fix: the clip is made again with that fix; the current one stays until then and is kept to compare. */
  async function fix(c: ReviewClip, key: FixKey) {
    await run(async () => {
      const r = await post<{ clip: ReviewClip | null }>(`/api/clips/${c.id}/fix`, { fixes: [key] });
      if (r.clip) replaceClip(r.clip);
    }, `Making clip ${c.code || ""} again: ${FIXES[key].label.toLowerCase()}. A few minutes. The one you have stays, and you can compare them after.`.replace("clip  ", "clip "));
  }

  /** Pick another style of the same clip: it becomes the clip, the old one becomes a style. */
  async function pickStyle(c: ReviewClip, styleId: string) {
    await run(async () => {
      const r = await post<{ clip: ReviewClip | null }>(`/api/clips/${c.id}/style`, { style_id: styleId });
      if (r.clip) list.reload();
    }, "Style picked. That look is the clip now.");
  }

  async function togglePlatform(c: ReviewClip, p: Platform) {
    const next = c.platforms.includes(p) ? c.platforms.filter((x) => x !== p) : PLATFORMS.filter((x) => x === p || c.platforms.includes(x));
    if (!next.length) {
      toast.bad(new Error("Leave at least one platform ticked, or reject the clip instead."));
      return;
    }
    try {
      const updated = await patch<ReviewClip>(`/api/clips/${c.id}`, { platforms: next });
      list.setData((d) => (d ? { ...d, groups: d.groups.map((g) => ({ ...g, clips: g.clips.map((x) => (x.id === c.id ? { ...x, platforms: updated.platforms } : x)) })) } : d));
    } catch (e) {
      toast.bad(e);
    }
  }

  function toggleSelect(id: string) {
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }

  const newIds = tab === "new" ? visible.map((c) => c.id) : [];
  const nothingAtAll = !list.loading && !photoReview.loading && photoPosts.length === 0 && counts.new + counts.approved + counts.rejected + counts.hidden === 0;

  return (
    <div className="page review-page">
      <PageHead title="New posts to look at" lede="Say yes to the clips and photo posts you’d post and no to the rest. Nothing posts until you say yes, except photo posts in a studio where they are switched on to go out on their own (you get a heads-up first, and can skip any one in Photos).">
        {tab === "new" && newIds.length > 0 ? (
          <>
            <button className="btn quiet" disabled={busy} onClick={() => setRejecting(newIds)}>
              Reject all
            </button>
            <button className="btn" data-primary disabled={busy} onClick={() => approve(newIds)}>
              {list.data && list.data.total > newIds.length ? `Approve these ${newIds.length}` : `Approve all ${newIds.length}`}
            </button>
          </>
        ) : null}
      </PageHead>

      <div className="review-tabs" role="tablist" aria-label="Which clips">
        {(["new", "approved", "rejected"] as Tab[]).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={`review-tab${tab === t ? " on" : ""}`} onClick={() => setTab(t)}>
            {TAB_LABEL[t]} <span className="badge soft">{counts[t]}</span>
          </button>
        ))}
      </div>

      <div className="review-filters">
        <label className="sr-only" htmlFor="f-door">Door</label>
        <select id="f-door" className="select" value={door} onChange={(e) => setDoor(e.target.value)}>
          <option value="">All footage</option>
          <option value="new">New videos</option>
          <option value="recycle">Old posts</option>
        </select>
        <label className="sr-only" htmlFor="f-recipe">Style</label>
        <select id="f-recipe" className="select" value={recipe} onChange={(e) => setRecipe(e.target.value)}>
          <option value="">All styles</option>
          {(Object.keys(RECIPES) as Recipe[]).map((r) => (
            <option key={r} value={r}>
              {RECIPES[r].label}
            </option>
          ))}
        </select>
        <label className="sr-only" htmlFor="f-platform">Platform</label>
        <select id="f-platform" className="select" value={platform} onChange={(e) => setPlatform(e.target.value)}>
          <option value="">All platforms</option>
          {PLATFORMS.map((p) => (
            <option key={p} value={p}>
              {PLATFORM_LABEL[p]}
            </option>
          ))}
        </select>
        {tab === "new" ? <Switch checked={showHidden} onChange={setShowHidden} label={`Show hidden (under the quality bar)${counts.hidden ? ` · ${counts.hidden}` : ""}`} /> : null}
      </div>
      <div className="list-tools">
        <SearchBox value={q} onChange={setQ} label="Clip number (like 5) or words" />
      </div>

      {tab === "rejected" ? (
        <p className="hint" data-bin-pointer>
          {visible.length > 0 ? "Rejected clips stay until you delete them. Changed your mind? Approve or move one back. " : ""}
          Everything you said no to, photo posts too, is in the <Link to="/calendar/bin">Rejected bin ›</Link>
        </p>
      ) : null}

      {list.loading && !list.data ? <Skeleton blocks={3} columns={3} /> : null}
      {list.error ? <Empty title="Review didn’t load">Check your connection, then pull down or reload the page to try again.</Empty> : null}

      {tab === "new" ? <PhotoReview posts={photoPosts} reload={photoReview.reload} /> : null}

      {list.data && visible.length === 0 ? (
        nothingAtAll ? (
          <Empty title="Nothing to review yet" cta={{ to: "/dump", label: "Add photos and videos" }} primary>
            Add photos and videos and your posts land here, usually 10 to 30 minutes later. We’ll email you.
          </Empty>
        ) : tab === "new" && photoPosts.length > 0 ? null : tab === "new" ? (
          <Empty title="All caught up" cta={{ to: "/calendar", label: "See your posts" }} primary>
            {counts.hidden && !showHidden ? `Every new clip is reviewed. ${plural(counts.hidden, "clip")} scored lower and are hidden; switch on “Show hidden” to see them.` : "Every new clip is reviewed. Approved clips fill the Calendar."}
          </Empty>
        ) : tab === "approved" ? (
          <Empty title="No approved clips here" cta={{ to: "/calendar", label: "See your posts" }}>
            Approve clips in New and they wait here until they post. Posts already planned are on Posts.
          </Empty>
        ) : (
          <Empty title="Nothing rejected">Clips you reject stay here until you delete them, in case you change your mind.</Empty>
        )
      ) : null}

      {list.data?.groups.map((g) => (
        <section key={g.dump.id} className="review-group" data-dump-id={g.dump.id} aria-label={`Dump from ${fmtDate(g.dump.created_at)}`}>
          <h2 className="review-group-head">
            Dump: {fmtDate(g.dump.created_at)} · {g.dump.door === "new" ? "New videos" : g.dump.door === "youtube" ? "Full video for YouTube" : "Old posts"} <span className="hint">· {plural(g.clips.length, "clip")} · best first</span>
          </h2>
          {g.dump.door !== "youtube" ? (
            <p className="review-files-link">
              <Link to={`/dump/${g.dump.id}/files`} data-files-link>
                See what you dumped: every photo and video, and which clips used it →
              </Link>
            </p>
          ) : null}
          {g.dump.door !== "youtube" ? <LooksLikeLine dumpId={g.dump.id} looksLike={g.dump.looks_like} canChange={tab === "new"} onChanged={list.reload} /> : null}
          {g.dump.held_note ? <HeldNotice dumpId={g.dump.id} note={g.dump.held_note} onDone={list.reload} /> : null}
          {tab === "new" && g.dump.door !== "youtube" ? (
            <div className="row wrap review-dump-actions" data-dump-actions>
              <span className="steer-chips" role="radiogroup" aria-label="Camera sound under these voice overs" data-bulk-camera>
                <span className="hint">Camera sound under them:</span>
                {UNDER_VOICE.map((m) => {
                  const on = (bulkCamera[g.dump.id] ?? list.data?.under_voice ?? "off") === m;
                  return (
                    <button key={m} type="button" role="radio" aria-checked={on} className={`steer-chip${on ? " on" : ""}`} disabled={busy} onClick={() => setBulkCamera((b) => ({ ...b, [g.dump.id]: m }))}>
                      {UNDER_VOICE_LABEL[m]}
                    </button>
                  );
                })}
              </span>
              <button className="btn quiet small" disabled={busy} onClick={() => run(async () => {
                const r = await post<{ clips: number }>(`/api/dumps/${g.dump.id}/voice-all`, { camera: bulkCamera[g.dump.id] ?? list.data?.under_voice ?? "off" });
                if (!r.clips) throw new Error("Every clip in this dump already has a voice over, or has someone talking.");
              }, "Adding voice overs to this dump's clips, a few minutes. Each one plays here when it's in.")}>
                Add voice over to all clips in this dump
              </button>
              <button className="btn quiet small" disabled={busy} onClick={() => setStartOver({ dumpId: g.dump.id, clips: g.clips.length })}>
                Start over with these videos
              </button>
            </div>
          ) : null}
          <div className="review-grid">
            {g.clips.map((c) => (
              <ClipCard
                key={c.id}
                clip={c}
                tab={tab}
                busy={busy}
                selected={selected.has(c.id)}
                onSelect={() => toggleSelect(c.id)}
                onApprove={() => approve([c.id])}
                onReject={() => setRejecting([c.id])}
                onRestore={() => restore(c.id)}
                onEdit={() => setEditing(c)}
                onRestyle={() => setRestyling(c)}
                onHandoff={() => setHandoff(c)}
                onMusic={() => setMusicFor(c)}
                onAnother={() => setAnotherFor(c)}
                onVoiceRedo={() => setVoiceFor(c)}
                onVoiceAdd={() => setVoiceFor(c)}
                underVoice={list.data?.under_voice ?? "off"}
                onVoiceCamera={(camera) =>
                  run(async () => {
                    const r = await post<{ clip: ReviewClip | null }>(`/api/clips/${c.id}/voice-over/camera`, { camera });
                    if (r.clip) replaceClip(r.clip);
                  }, camera === "keep" ? "Putting the camera sound back under the voice over, a minute or two." : "Taking the camera sound out from under the voice over, music instead, a minute or two.")
                }
                onKeep={() => keep([c.id])}
                onVoiceRemove={() =>
                  run(async () => {
                    const r = await post<{ clip: ReviewClip | null }>(`/api/clips/${c.id}/voice-over/remove`);
                    if (r.clip) replaceClip(r.clip);
                  }, "Voice over removed. The clip plays with its own sound.")
                }
                onDelete={() => setDeleting(c)}
                onFix={(k) => fix(c, k)}
                onStyle={(id) => pickStyle(c, id)}
                onCompare={() => setComparing(c)}
                onPlatform={(p) => togglePlatform(c, p)}
                onFullChanged={(u) => (u && typeof u === "object" && "id" in u ? replaceClip(u as ReviewClip) : list.reload())}
              />
            ))}
          </div>
        </section>
      ))}

      {selected.size > 0 ? (
        <div className="select-bar" role="region" aria-label="Selected clips">
          <strong>{selected.size} selected</strong>
          <div className="btn-row">
            {tab !== "approved" ? (
              <button className="btn small" disabled={busy} onClick={() => approve([...selected])}>
                Approve
              </button>
            ) : null}
            {tab !== "rejected" ? (
              <button className="btn small quiet" disabled={busy} onClick={() => setRejecting([...selected])}>
                Reject
              </button>
            ) : null}
            <button className="btn small quiet" onClick={() => setSelected(new Set())}>
              Clear
            </button>
          </div>
        </div>
      ) : null}

      {rejecting ? (
        <RejectModal
          count={rejecting.length}
          onClose={() => setRejecting(null)}
          onPick={(reason) => {
            const ids = rejecting;
            setRejecting(null);
            reject(ids, reason);
          }}
        />
      ) : null}
      {deleting ? (
        <Modal title="Delete this clip for good?" onClose={() => setDeleting(null)}>
          <p>This removes the video file permanently. You can’t undo it. To keep it in case you change your mind, reject it instead.</p>
          <div className="btn-row">
            <button
              className="btn danger"
              onClick={() => {
                const id = deleting.id;
                setDeleting(null);
                remove(id);
              }}
            >
              Delete for good
            </button>
            <button className="btn quiet" onClick={() => setDeleting(null)}>
              Keep it
            </button>
          </div>
        </Modal>
      ) : null}
      {list.data && list.data.total > 0 ? <MoreRow shown={shownCount} total={list.data.total} onMore={showMore} busy={moreBusy} noun="clips" /> : null}

      {editing ? (
        <EditModal
          clip={editing}
          onClose={() => setEditing(null)}
          onSaved={(updated) => {
            // The card shows the saved values before the sheet closes: reopening it at once (live
            // test, 25 Sep 2026) showed the old values while the list reloaded, and a second Save
            // undid the first.
            if (updated) replaceClip(updated);
            setEditing(null);
            after("Saved.");
          }}
        />
      ) : null}
      {musicFor ? (
        <MusicModal
          clip={musicFor}
          onClose={() => setMusicFor(null)}
          onQueued={(updated) => {
            if (updated) replaceClip(updated);
            setMusicFor(null);
            toast.ok("Changing the music, about a minute. The current version stays until it's ready.");
            list.reload();
          }}
        />
      ) : null}
      {anotherFor ? (
        <AnotherModal
          clip={anotherFor}
          onClose={() => setAnotherFor(null)}
          onQueued={(updated, withNotes) => {
            if (updated) replaceClip(updated);
            setAnotherFor(null);
            toast.ok(withNotes ? "Making a new version with your notes, a few minutes. The current one stays until it's ready." : "Trying another version, about a minute. The current one stays until it's ready.");
            list.reload();
          }}
        />
      ) : null}
      {startOver ? (
        <StartOverModal
          {...startOver}
          onClose={() => setStartOver(null)}
          onStarted={(removed) => {
            setStartOver(null);
            after(`Starting over: ${plural(removed, "new clip")} removed. New clips arrive in about 10 to 30 minutes; we'll email you.`);
          }}
        />
      ) : null}
      {voiceFor ? (
        <VoiceOverModal
          clip={voiceFor}
          underVoice={list.data?.under_voice ?? "off"}
          onClose={() => setVoiceFor(null)}
          onQueued={(updated) => {
            if (updated) replaceClip(updated);
            setVoiceFor(null);
            toast.ok("Making the voice over in your voice, a few minutes. It plays here when it's in.");
            list.reload();
          }}
        />
      ) : null}
      {handoff ? (
        <HandoffModal
          clip={handoff}
          onClose={() => setHandoff(null)}
          onReplaced={(updated) => {
            if (updated) replaceClip(updated);
            setHandoff(null);
            list.reload();
          }}
        />
      ) : null}
      {restyling ? (
        <LookModal
          clip={restyling}
          onClose={() => setRestyling(null)}
          onQueued={(updated) => {
            if (updated) replaceClip(updated);
            setRestyling(null);
            toast.ok("Re-rendering, about a minute. The current version stays until the new one is ready.");
            list.reload();
          }}
        />
      ) : null}
      {comparing ? (
        <CompareModal
          clip={comparing}
          onClose={() => setComparing(null)}
          onKept={(updated) => {
            if (updated) replaceClip(updated);
            setComparing(null);
            after(`Kept clip ${updated?.code ?? ""}. The other versions stay here to compare.`);
          }}
        />
      ) : null}
      <HelpButton guide="review-and-approve-clips" />
    </div>
  );
}

function ClipCard(props: {
  clip: ReviewClip;
  tab: Tab;
  busy: boolean;
  selected: boolean;
  onSelect: () => void;
  onApprove: () => void;
  onReject: () => void;
  onRestore: () => void;
  onEdit: () => void;
  onRestyle: () => void;
  onHandoff: () => void;
  onMusic: () => void;
  onAnother: () => void;
  onVoiceRedo: () => void;
  onVoiceAdd: () => void;
  onVoiceRemove: () => void;
  /** Camera sound under her voice over, back on ("keep") or off (music instead); Settings → Sound sets where it starts. */
  onVoiceCamera?: (camera: UnderVoice) => void;
  underVoice?: UnderVoice;
  onDelete: () => void;
  onPlatform: (p: Platform) => void;
  onFullChanged: (u: unknown) => void;
  onKeep?: () => void;
  onFix?: (k: FixKey) => void;
  onStyle?: (styleId: string) => void;
  onCompare?: () => void;
}) {
  const { clip: c, tab, busy } = props;
  const seconds = c.end_s - c.start_s;
  // Styles of this clip: tap one to watch it here; "Use this style" makes it the clip.
  const [watching, setWatching] = useState<string | null>(null);
  if (c.full_video) return <FullVideoCardShell {...props} />;
  const styles = c.styles ?? [];
  const shown = styles.find((s) => s.id === watching) ?? null;
  const score = c.score_100 ?? Math.round(c.score);
  const reason = c.score_reasons?.[0];
  const working = busy || !!c.pending_look || !!c.editing_note || !c.source_available;
  return (
    <article className={`clip-card${props.selected ? " selected" : ""}${c.hidden ? " is-hidden" : ""}`} data-clip-id={c.id} data-clip-code={c.code ?? ""} aria-label={`${c.label ? `${c.label}: ` : "Clip: "}${c.hook_text}`}>
      {c.label ? (
        <div className="clip-number" data-clip-label>
          {c.label}
        </div>
      ) : null}
      <div className="clip-media">
        {shown ? (
          <video key={shown.id} src={shown.media_url} poster={shown.cover_url ?? undefined} controls playsInline preload="metadata" aria-label={`Play the ${shown.look_name ?? "other"} style`} />
        ) : c.media_url ? (
          <video src={c.media_url} poster={c.cover_url ?? undefined} controls playsInline preload="none" aria-label="Play this clip" />
        ) : c.file_cleared && c.cover_url ? (
          <div className="clip-cleared">
            <img src={c.cover_url} alt="" loading="lazy" />
            <span className="clip-cleared-note">Posted. The video file was cleared 30 days after posting to save space; its numbers stay on Stats.</span>
          </div>
        ) : (
          <div className="clip-gone">{c.file_cleared ? "Posted. The video file was cleared 30 days after posting to save space." : "File removed"}</div>
        )}
        <label className="clip-select">
          <input type="checkbox" checked={props.selected} onChange={props.onSelect} aria-label="Select this clip" />
        </label>
      </div>
      <div className="clip-body">
        <div className="clip-meta">
          <span className="nums">{fmtSeconds(seconds)}</span>
          <span data-score>
            · Score {score}
            {reason ? `: ${reason}` : ""}
          </span>
          {c.clip_type ? <span className="pill" data-clip-type>{c.clip_type_label ?? sentence(c.clip_type)}</span> : <span className="pill">{RECIPES[c.recipe]?.label ?? c.recipe}</span>}
          {c.words_pending ? (
            <span className="pill warn" data-words-pending>
              Words still being written · Approve opens when they are in
            </span>
          ) : null}
          {c.uses_ai_images ? (
            <span className="pill" data-ai-picture>
              Uses an AI picture · caption says Made with AI
            </span>
          ) : null}
          {c.sends != null || c.saves != null ? (
            <span className="pill ok" data-sends>
              Sent on {c.sends ?? 0} times · Saved {c.saves ?? 0} times
            </span>
          ) : null}
          {c.door === "recycle" ? <span className="pill">Recycled</span> : null}
          {c.hidden ? <span className="pill warn">Under the quality bar</span> : null}
          {c.hidden && c.hidden_reason ? (
            <span className="hint" data-hidden-reason>
              {" "}
              Hidden because {c.hidden_reason}
            </span>
          ) : null}
          {c.clears_on ? (
            <span className="pill warn" data-clears-on>
              Cleared {fmtDate(c.clears_on)} unless you approve or keep it
            </span>
          ) : null}
          {c.clears_on && props.onKeep ? (
            <button type="button" className="btn quiet small" disabled={busy} onClick={props.onKeep}>
              Keep
            </button>
          ) : null}
          {c.paid_partnership ? <span className="pill ok">Paid partnership</span> : null}
          {c.voice_over === "ready" ? (
            <span className="pill ok" data-voice-over="ready">
              With a voice over{c.voice_auto ? " · added automatically" : ""} · Made with AI
            </span>
          ) : null}
          {c.muted ? (
            <span className="pill" data-camera-off>
              Camera sound off{c.music_library ? ` · Music: ${c.music_library}` : ""}
            </span>
          ) : null}
          {c.voice_over === "mixing" ? <span className="pill" data-voice-over="mixing">Adding your voice over…</span> : null}
          {c.voice_over === "failed" ? <span className="pill warn" data-voice-over="failed">Voice over not added · tap Redo to try again</span> : null}
        </div>
        {tab !== "rejected" ? (
          <div className="clip-voice" role="group" aria-label="Voice over">
            {c.voice_over ? (
              <>
                <button className="btn quiet small" disabled={busy || c.voice_over === "mixing"} onClick={props.onVoiceRemove}>
                  Remove voice over
                </button>
                <button className="btn quiet small" disabled={busy || c.voice_over === "mixing"} onClick={props.onVoiceRedo}>
                  Redo voice over
                </button>
                {c.voice_over === "ready" && !c.muted && props.onVoiceCamera ? (
                  (c.voice_camera ?? props.underVoice ?? "off") === "off" ? (
                    <button className="btn quiet small" data-voice-camera="off" disabled={busy} onClick={() => props.onVoiceCamera!("keep")}>
                      Camera sound is off under it · Turn it back on
                    </button>
                  ) : (
                    <button className="btn quiet small" data-voice-camera="keep" disabled={busy} onClick={() => props.onVoiceCamera!("off")}>
                      Camera sound is on under it · Turn it off
                    </button>
                  )
                ) : null}
              </>
            ) : (
              <button className="btn quiet small" disabled={busy || !!c.pending_look || !!c.editing_note} onClick={props.onVoiceAdd}>
                Add voice over
              </button>
            )}
          </div>
        ) : null}
        <div className="clip-look">
          {c.look_name ? (
            <span className="pill look-chip" data-look={c.look ?? undefined}>
              Look: {c.look_name}
            </span>
          ) : null}
          {c.edited_with_name ? (
            <span className="pill look-chip" data-edited-with={c.edited_with ?? undefined}>
              Edited in {c.edited_with_name}
            </span>
          ) : null}
          {c.editing_note ? (
            <span className="pill warn look-pending" role="status">
              {c.editing_note}
            </span>
          ) : null}
          {c.pending_look ? (
            <span className="pill warn look-pending" role="status">
              {c.final_photo && c.pending_look === c.look ? "Adding your final photo, about a minute" : `Re-rendering as ${c.pending_look_name ?? "a new look"}, about a minute`}
            </span>
          ) : null}
        </div>
        {c.rerender_error ? <p className="hint look-error">{c.rerender_error}</p> : null}
        {styles.length ? (
          <div className="clip-styles" role="group" aria-label="Styles of this clip" data-styles>
            <span className="hint">Styles of this clip (tap to watch):</span>
            <button type="button" className={`steer-chip${!shown ? " on" : ""}`} aria-pressed={!shown} onClick={() => setWatching(null)}>
              {c.look_name ?? "This one"} · {score}
            </button>
            {styles.map((s) => (
              <button key={s.id} type="button" className={`steer-chip${shown?.id === s.id ? " on" : ""}`} aria-pressed={shown?.id === s.id} onClick={() => setWatching(s.id)}>
                {s.look_name ?? "Another look"} · {s.score_100}
              </button>
            ))}
            {shown && tab === "new" && props.onStyle ? (
              <button type="button" className="btn small" disabled={busy} onClick={() => props.onStyle!(shown.id)}>
                Use this style
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="clip-hook">{c.hook_text}</div>
        {c.text_beats?.length ? (
          <p className="clip-beats" data-clip-beats>
            <span className="clip-beats-label">Then on screen:</span> {c.text_beats.join(" · ")}
          </p>
        ) : null}
        {c.final_photo ? <p className="clip-beats">Ends on your final photo.</p> : null}
        {c.caption ? <p className="clip-caption">{c.caption}</p> : null}
        {c.hashtags ? <p className="clip-tags hint">{c.hashtags}</p> : null}
        <div className="clip-platforms" role="group" aria-label="Goes to">
          {PLATFORMS.map((p) => (
            <button key={p} type="button" className={`plat${c.platforms.includes(p) ? " on" : ""}`} aria-pressed={c.platforms.includes(p)} aria-label={`Post to ${SHORT[p]}`} disabled={tab === "rejected"} onClick={() => props.onPlatform(p)}>
              {SHORT[p]}
            </button>
          ))}
        </div>
        {tab === "rejected" ? (
          <p className="hint">{c.reject_reason ? `Reason: ${c.reject_reason}.` : ""}</p>
        ) : null}
        <div className="clip-actions">
          {tab === "new" ? (
            <>
              <button className="btn quiet" disabled={busy} onClick={props.onReject}>
                Reject
              </button>
              <button className="btn" disabled={busy || !!c.words_pending} onClick={props.onApprove}>
                Approve
              </button>
            </>
          ) : tab === "approved" ? (
            <>
              <button className="btn quiet" disabled={busy} onClick={props.onRestore}>
                Back to New
              </button>
              <button className="btn quiet" disabled={busy} onClick={props.onReject}>
                Reject
              </button>
            </>
          ) : (
            <>
              <button className="btn quiet" disabled={busy} onClick={props.onRestore}>
                Back to New
              </button>
              <button className="btn" disabled={busy} onClick={props.onApprove}>
                Approve
              </button>
            </>
          )}
        </div>
        {tab === "new" && props.onFix ? (
          <div className="clip-fixes" role="group" aria-label="Make this clip better" data-fixes>
            <span className="hint">Make it better (one tap, a few minutes):</span>
            {FIX_KEYS.map((k) => (
              <button key={k} type="button" className="btn quiet small" disabled={working} onClick={() => props.onFix!(k)} data-fix={k}>
                {FIXES[k].label}
              </button>
            ))}
          </div>
        ) : null}
        {(c.versions ?? 0) > 0 && props.onCompare ? (
          <button type="button" className="btn quiet small clip-compare" onClick={props.onCompare} data-compare>
            Compare versions ({(c.versions ?? 0) + 1}) and keep the best
          </button>
        ) : null}
        <div className="clip-links">
          {tab !== "rejected" ? (
            <button className="link-btn" onClick={props.onEdit}>
              Edit caption & hook
            </button>
          ) : null}
          {tab !== "rejected" ? (
            <button className="link-btn" onClick={props.onRestyle} disabled={!!c.pending_look || !!c.editing_note}>
              Change look
            </button>
          ) : null}
          {tab !== "rejected" ? (
            <button className="link-btn" onClick={props.onAnother} disabled={busy || !!c.pending_look || !!c.editing_note || !c.source_available}>
              Try another version
            </button>
          ) : null}
          {tab !== "rejected" ? (
            <button className="link-btn" onClick={props.onMusic} disabled={!!c.pending_look || !!c.editing_note || !c.source_available}>
              Change music
            </button>
          ) : null}
          {tab !== "rejected" ? <FinalPhotoButton clip={c} disabled={!!c.pending_look || !!c.editing_note || !c.source_available} onChanged={props.onFullChanged} /> : null}
          {tab !== "rejected" ? (
            <button className="link-btn" onClick={props.onHandoff} disabled={!!c.pending_look || !!c.editing_note}>
              Edit in CapCut
            </button>
          ) : null}
          <button className="link-btn danger-text" onClick={props.onDelete}>
            Delete this clip
          </button>
        </div>
      </div>
    </article>
  );
}

/** A full video for YouTube: 16:9 player, its YouTube details, Approve / Reject / Delete. */
function FullVideoCardShell(props: Parameters<typeof ClipCard>[0]) {
  const { clip: c, tab, busy } = props;
  const v = c.full_video!;
  return (
    <article className={`clip-card full${props.selected ? " selected" : ""}`} data-clip-id={c.id} aria-label={`Full video: ${v.title}`}>
      <div className="clip-media wide" style={v.width && v.height ? { aspectRatio: `${v.width} / ${v.height}` } : undefined}>
        {c.media_url && !v.file_deleted ? <video src={c.media_url} poster={v.thumbnails[v.thumb_pick]?.url || undefined} controls playsInline preload="none" aria-label="Play this video" /> : <div className="clip-gone">File removed</div>}
        <label className="clip-select">
          <input type="checkbox" checked={props.selected} onChange={props.onSelect} aria-label="Select this video" />
        </label>
      </div>
      <div className="clip-body">
        <FullVideoBody clip={c} tab={tab} busy={busy} onChanged={props.onFullChanged} />
        <div className="clip-actions">
          {tab === "new" ? (
            <>
              <button className="btn quiet" disabled={busy} onClick={props.onReject}>
                Reject
              </button>
              <button className="btn" disabled={busy} onClick={props.onApprove}>
                Approve
              </button>
            </>
          ) : (
            <>
              <button className="btn quiet" disabled={busy || v.post?.status === "posted"} onClick={props.onRestore}>
                Back to New
              </button>
              {tab === "approved" ? (
                <button className="btn quiet" disabled={busy || v.post?.status === "posted"} onClick={props.onReject}>
                  Reject
                </button>
              ) : (
                <button className="btn" disabled={busy} onClick={props.onApprove}>
                  Approve
                </button>
              )}
            </>
          )}
        </div>
        <div className="clip-links">
          <button className="link-btn danger-text" onClick={props.onDelete}>
            Delete this video
          </button>
        </div>
      </div>
    </article>
  );
}

function RejectModal({ count, onPick, onClose }: { count: number; onPick: (reason: string | null) => void; onClose: () => void }) {
  return (
    <Modal title={count === 1 ? "Why reject this one?" : `Why reject these ${count}?`} onClose={onClose}>
      <p className="hint">Tap a reason. It teaches the cutter what you don’t like.</p>
      <div className="reason-list">
        {REJECT_REASONS.map((r) => (
          <button key={r} className="btn quiet block" onClick={() => onPick(r)}>
            {REJECT_REASON_LABEL[r] ?? sentence(r)}
          </button>
        ))}
      </div>
      <div className="btn-row">
        <button className="btn quiet small" onClick={() => onPick(null)}>
          Reject without a reason
        </button>
        <button className="btn quiet small" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}

function EditModal({ clip, onSaved, onClose }: { clip: ReviewClip; onSaved: (updated: ReviewClip | null) => void; onClose: () => void }) {
  const toast = useToast();
  const [hook, setHook] = useState(clip.hook_text);
  const [hookAlt, setHookAlt] = useState(clip.hook_alt);
  const [caption, setCaption] = useState(clip.caption.replace(/(\s*#ad\b)+\s*$/i, ""));
  const [hashtags, setHashtags] = useState(clip.hashtags);
  const [platforms, setPlatforms] = useState<Platform[]>(clip.platforms);
  const [paid, setPaid] = useState(clip.paid_partnership);
  const [saving, setSaving] = useState(false);
  // Her own text per platform. Blank = that platform uses the shared caption above.
  const [own, setOwn] = useState<PlatformText>(() => {
    const o: PlatformText = {};
    for (const k of ["tiktok", "instagram", "youtube_description"] as const) {
      const v = clip.platform_text?.[k];
      if (v) o[k] = v.replace(/(\s*#ad\b)+\s*$/i, "");
    }
    if (clip.platform_text?.youtube_title) o.youtube_title = clip.platform_text.youtube_title;
    return o;
  });
  const [link, setLink] = useState(clip.link ?? "");
  const setOne = (k: PlatformTextKey, v: string) => setOwn((o) => ({ ...o, [k]: v }));

  function swap() {
    if (!hookAlt) return;
    const old = hook;
    setHook(hookAlt);
    setHookAlt(old);
  }

  async function save() {
    if (!hook.trim()) {
      toast.bad(new Error("The on-screen hook can’t be empty."));
      return;
    }
    if (!platforms.length) {
      toast.bad(new Error("Leave at least one platform ticked, or reject the clip instead."));
      return;
    }
    setSaving(true);
    try {
      const swapped = hookAlt !== clip.hook_alt && hook === clip.hook_alt;
      const platform_text = Object.fromEntries(Object.entries(own).filter(([, v]) => (v ?? "").trim()));
      const updated = await patch<ReviewClip | { ok: true }>(`/api/clips/${clip.id}`, swapped ? { swap_hook: true, caption, hashtags, platforms, paid_partnership: paid, platform_text } : { hook_text: hook, caption, hashtags, platforms, paid_partnership: paid, platform_text });
      if (link.trim() !== (clip.link ?? "")) await patch(`/api/clips/${clip.id}/link`, { link: link.trim() });
      onSaved("id" in updated ? updated : null);
    } catch (e) {
      toast.bad(e);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title="Edit this clip" onClose={onClose}>
      <div className="field">
        <label htmlFor="e-hook">On-screen hook</label>
        <input id="e-hook" className="input" value={hook} maxLength={200} onChange={(e) => setHook(e.target.value)} />
        {hookAlt ? (
          <div className="hook-alt">
            <span className="hint">Other hook: “{hookAlt}”</span>
            <button type="button" className="btn quiet small" onClick={swap} aria-label={`Use the other hook: “${hookAlt}”`}>
              Use the other hook
            </button>
          </div>
        ) : null}
      </div>
      <div className="field">
        <label htmlFor="e-caption">Caption</label>
        <textarea id="e-caption" className="textarea" rows={4} maxLength={2190} value={caption} onChange={(e) => setCaption(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="e-tags">Hashtags</label>
        <input id="e-tags" className="input" value={hashtags} maxLength={500} onChange={(e) => setHashtags(e.target.value)} placeholder="#morning #realtalk" />
      </div>
      {platforms.some((p) => p === "tiktok" || p === "instagram" || (p === "youtube" && !clip.full_video)) ? (
        <fieldset className="field edit-own" data-own-text>
          <legend className="label">A different caption for one platform (optional)</legend>
          <p className="hint">Leave a box empty and that platform uses the caption above. What you type here is sent exactly as written, so add its hashtags yourself.</p>
          {(["tiktok", "instagram"] as const).map((k) =>
            platforms.includes(k) ? (
              <div className="field" key={k}>
                <label htmlFor={`e-own-${k}`}>{PLATFORM_LABEL[k]} caption</label>
                <textarea id={`e-own-${k}`} className="textarea" rows={3} maxLength={TEXT_LIMITS[k]} value={own[k] ?? ""} placeholder="Uses the caption above" onChange={(e) => setOne(k, e.target.value)} />
                <span className="hint nums" data-own-count={k}>{(own[k] ?? "").length} / {TEXT_LIMITS[k]}</span>
              </div>
            ) : null,
          )}
          {platforms.includes("youtube") && !clip.full_video ? (
            <>
              <div className="field">
                <label htmlFor="e-own-yt-title">YouTube title</label>
                <input id="e-own-yt-title" className="input" maxLength={TEXT_LIMITS.youtube_title} value={own.youtube_title ?? ""} placeholder="Uses the on-screen hook" onChange={(e) => setOne("youtube_title", e.target.value)} />
                <span className="hint nums" data-own-count="youtube_title">{(own.youtube_title ?? "").length} / {TEXT_LIMITS.youtube_title}</span>
              </div>
              <div className="field">
                <label htmlFor="e-own-yt-desc">YouTube description</label>
                <textarea id="e-own-yt-desc" className="textarea" rows={3} maxLength={TEXT_LIMITS.youtube_description} value={own.youtube_description ?? ""} placeholder="Uses the caption above" onChange={(e) => setOne("youtube_description", e.target.value)} />
                <span className="hint nums" data-own-count="youtube_description">{(own.youtube_description ?? "").length} / {TEXT_LIMITS.youtube_description}</span>
              </div>
            </>
          ) : null}
        </fieldset>
      ) : null}
      <div className="field">
        <label htmlFor="e-link">Link in this post (optional)</label>
        <input id="e-link" className="input" type="url" inputMode="url" value={link} maxLength={2000} onChange={(e) => setLink(e.target.value)} placeholder="https://your-shop.com/thing" />
        <span className="hint">Your post gets a short link that counts clicks on Stats. Empty = your studio link from Settings, if you set one.</span>
      </div>
      <fieldset className="field edit-platforms">
        <legend className="label">Goes to</legend>
        {PLATFORMS.map((p) => (
          <label key={p} className="check">
            <input type="checkbox" checked={platforms.includes(p)} onChange={(e) => setPlatforms((xs) => (e.target.checked ? PLATFORMS.filter((x) => x === p || xs.includes(x)) : xs.filter((x) => x !== p)))} />
            {PLATFORM_LABEL[p]}
          </label>
        ))}
      </fieldset>
      <Switch checked={paid} onChange={setPaid} label="Paid partnership" hint="Adds #ad to the end of the caption. When it posts, also switch on the app’s own paid-partnership label." />
      <div className="btn-row">
        <button className="btn" data-primary disabled={saving} onClick={save}>
          {saving ? "Saving…" : "Save"}
        </button>
        <button className="btn quiet" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}

/** Change music: no music, or one of her songs; the clip keeps its look. */
function MusicModal({ clip, onClose, onQueued }: { clip: ReviewClip; onClose: () => void; onQueued: (updated: ReviewClip | null) => void }) {
  const toast = useToast();
  const songs = useLoad(() => get<{ music: { id: string; file_name: string }[] }>("/api/editing"));
  const [busy, setBusy] = useState(false);
  async function pick(music: string) {
    setBusy(true);
    try {
      const r = await post<{ clip: ReviewClip | null }>(`/api/clips/${clip.id}/music`, { music });
      onQueued(r.clip);
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(false);
    }
  }
  const list = songs.data?.music ?? [];
  return (
    <Modal title="Change music" onClose={onClose}>
      <p className="hint">Just this clip is made again with the music you pick, in about a minute. Only songs you added under Settings → Editing → My music are used.</p>
      <div className="reason-list">
        <button className="btn quiet block" disabled={busy} aria-pressed={!clip.music_id} onClick={() => pick("none")}>
          No music{!clip.music_id ? " (now)" : ""}
        </button>
        {list.map((t) => (
          <button key={t.id} className="btn quiet block" disabled={busy} aria-pressed={clip.music_id === t.id} onClick={() => pick(t.id)}>
            {t.file_name}
            {clip.music_id === t.id ? " (now)" : ""}
          </button>
        ))}
      </div>
      {!songs.loading && !list.length ? <p className="hint">No songs yet. Add one under Settings → Editing → My music.</p> : null}
      {clip.muted ? <p className="hint">This clip has its camera sound off, so it always has music: with No music, the studio’s own music plays.</p> : null}
      <div className="btn-row">
        <button className="btn quiet" onClick={onClose}>
          Keep it as it is
        </button>
      </div>
    </Modal>
  );
}

/** Compare versions: this clip and every earlier version, each playable; Keep this one puts it back. */
function CompareModal({ clip, onClose, onKept }: { clip: ReviewClip; onClose: () => void; onKept: (updated: ReviewClip | null) => void }) {
  const versions = useLoad(() => get<{ versions: { id: string; code: string; score: number; score_reasons: string[]; hook_text: string; media_url: string; cover_url: string | null }[] }>(`/api/clips/${clip.id}/versions`), [clip.id]);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  async function keep(id: string) {
    setBusy(true);
    try {
      const r = await post<{ clip: ReviewClip | null }>(`/api/clips/${clip.id}/versions/${id}/keep`);
      onKept(r.clip);
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={`Compare versions of clip ${clip.code ?? ""}`.trim()} onClose={onClose}>
      <div className="compare-list" data-compare-list>
        <div className="compare-item">
          <div className="set-label">
            {clip.code ?? "This one"} · now · Score {clip.score_100 ?? Math.round(clip.score)}
          </div>
          <video src={clip.media_url} poster={clip.cover_url ?? undefined} controls playsInline preload="none" aria-label="Play the current version" />
          <p className="hint">{clip.score_reasons?.[0] ?? clip.hook_text}</p>
          <span className="pill ok">In use</span>
        </div>
        {versions.data?.versions.map((v) => (
          <div key={v.id} className="compare-item">
            <div className="set-label">
              {v.code} · Score {v.score}
            </div>
            <video src={v.media_url} poster={v.cover_url ?? undefined} controls playsInline preload="none" aria-label={`Play version ${v.code}`} />
            <p className="hint">{v.score_reasons[0] ?? v.hook_text}</p>
            <button type="button" className="btn small" disabled={busy} onClick={() => keep(v.id)}>
              Keep this one ({v.code})
            </button>
          </div>
        ))}
      </div>
      <div className="btn-row">
        <button type="button" className="btn quiet" onClick={onClose}>
          ✕ Close
        </button>
      </div>
    </Modal>
  );
}

/** Try another version: optional notes on what to change (moment, hook, pace, look). Empty = a new look. */
function AnotherModal({ clip, onClose, onQueued }: { clip: ReviewClip; onClose: () => void; onQueued: (updated: ReviewClip | null, withNotes: boolean) => void }) {
  const toast = useToast();
  const [notes, setNotes] = useState(clip.again_notes ?? "");
  const [busy, setBusy] = useState(false);
  async function go() {
    setBusy(true);
    try {
      const r = await post<{ clip: ReviewClip | null }>(`/api/clips/${clip.id}/another`, notes.trim() ? { notes: notes.trim() } : {});
      onQueued(r.clip, !!notes.trim());
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Try another version" onClose={onClose}>
      <div className="field">
        <label htmlFor="another-notes">What should change? (you can leave this empty)</label>
        <textarea id="another-notes" className="textarea" rows={3} value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Start with the best moment. Shorter. A calmer feel. A different first line." />
        <div className="hint">{notes.trim() ? "We cut this video again with your notes: a different moment, words on screen, pace or look. A few minutes." : "Empty: the same moment in a different look, in about a minute."} Your current clip stays until the new one is ready.</div>
      </div>
      <div className="btn-row">
        <button className="btn" data-primary disabled={busy} onClick={go}>
          {busy ? "Starting…" : "Make another version"}
        </button>
        <button className="btn quiet" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}

/** Start over: confirm in plain words; the dump's New clips go, the same videos are cut again. */
function StartOverModal({ dumpId, clips, onClose, onStarted }: { dumpId: string; clips: number; onClose: () => void; onStarted: (removed: number) => void }) {
  const toast = useToast();
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  async function go() {
    setBusy(true);
    try {
      const r = await post<{ removed: number }>(`/api/dumps/${dumpId}/start-over`, notes.trim() ? { notes: notes.trim() } : {});
      onStarted(r.removed);
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Start this dump over?" onClose={onClose}>
      <p>
        The {plural(clips, "new clip")} from this dump will be removed. Clips you approved or posted stay, and your videos stay. We cut the same videos again with your current settings and email you
        when the new clips are ready (about 10 to 30 minutes).
      </p>
      <div className="field">
        <label htmlFor="start-over-notes">Anything to do differently? (you can leave this empty)</label>
        <textarea id="start-over-notes" className="textarea" rows={3} value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Shorter clips. Start each one with the best moment." />
      </div>
      <div className="btn-row">
        <button className="btn danger" disabled={busy} onClick={go}>
          {busy ? "Starting…" : "Yes, start over"}
        </button>
        <button className="btn quiet" onClick={onClose}>
          Keep these clips
        </button>
      </div>
    </Modal>
  );
}

/** Redo a voice over: her words in a box (the script we wrote, or the one she wrote last), voiced and mixed again. */
function VoiceOverModal({ clip, onClose, onQueued, underVoice = "off" }: { clip: ReviewClip; onClose: () => void; onQueued: (updated: ReviewClip | null) => void; underVoice?: UnderVoice }) {
  const toast = useToast();
  const adding = !clip.voice_over;
  // What plays under the voice: her last pick on this clip, else Settings → Sound (default: camera off, music instead).
  const [camera, setCamera] = useState<UnderVoice>(clip.voice_camera ?? underVoice);
  const [script, setScript] = useState(clip.voice_script ?? "");
  const [busy, setBusy] = useState(false);
  // Add voice over: a script to start from (the free AI, fitted to the clip), and whether her voice is saved.
  const draft = useLoad(() => (adding ? post<{ script: string; has_voice: boolean }>(`/api/clips/${clip.id}/voice-over/draft`) : Promise.resolve(null)), [clip.id]);
  useEffect(() => {
    if (draft.data?.script) setScript((s) => s || draft.data!.script);
  }, [draft.data]);
  const seconds = clip.end_s - clip.start_s;
  const most = maxWords(seconds);
  const words = script.trim() ? script.trim().split(/\s+/).length : 0;
  async function save() {
    setBusy(true);
    try {
      const r = await post<{ clip: ReviewClip | null }>(`/api/clips/${clip.id}/voice-over`, clip.muted ? { script } : { script, camera });
      onQueued(r.clip);
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Edit the script" onClose={onClose}>
      {draft.data && !draft.data.has_voice ? (
        <p className="hint" data-auto-voice="needs_voice">
          <a href="/voice#voice-steps">Record your voice first</a>, then come back: the script below is kept only while this box is open.
        </p>
      ) : null}
      <p className="hint">
        {adding ? "A voice over in your voice, mixed into just this clip. Change the words as you like." : "Change the words and we make the voice over again in your voice, then put it back on this clip."} The clip is {Math.round(seconds)} seconds, room for about {most} words. It is labelled as AI audio when it posts.
      </p>
      <div className="field">
        <label htmlFor="v-script">Voice over script</label>
        <textarea id="v-script" className="textarea" rows={5} maxLength={1200} value={script} onChange={(e) => setScript(e.target.value)} />
        <span className={`hint${words > most ? " look-error" : ""}`} data-word-count>
          {words} of about {most} words
        </span>
      </div>
      {!clip.muted ? (
        <div className="field">
          <span className="set-label">Camera sound under it</span>
          <div className="steer-chips" role="radiogroup" aria-label="Camera sound under the voice over" data-voice-camera-pick>
            {UNDER_VOICE.map((m) => (
              <button key={m} type="button" role="radio" aria-checked={camera === m} className={`steer-chip${camera === m ? " on" : ""}`} onClick={() => setCamera(m)}>
                {UNDER_VOICE_LABEL[m]}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <div className="btn-row">
        <button className="btn" data-primary disabled={busy || words === 0} onClick={save}>
          {busy ? "Starting…" : adding ? "Voice it and mix it in" : "Re-voice and re-mix"}
        </button>
        <button className="btn quiet" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}

/**
 * Add a final photo (owner, 7 Nov 2026): the clip is made again ending on a photo of the finished
 * setup, held with a gentle push-in under the end card. "Remove final photo" makes it again without.
 */
function FinalPhotoButton({ clip, disabled, onChanged }: { clip: ReviewClip; disabled: boolean; onChanged: (u: unknown) => void }) {
  const toast = useToast();
  const [sending, setSending] = useState(false);
  const inputId = `final-photo-${clip.id}`;
  const send = async (file: File | null) => {
    if (!file) return;
    setSending(true);
    try {
      const r = await api<{ clip: ReviewClip | null }>(`/api/clips/${clip.id}/final-photo`, { method: "POST", body: file, headers: { "Content-Type": file.type || "image/jpeg" } });
      toast.ok("Making it again with your photo at the end. This one stays until the new one is ready.");
      onChanged(r.clip);
    } catch (e) {
      toast.bad(e);
    } finally {
      setSending(false);
    }
  };
  const remove = async () => {
    setSending(true);
    try {
      const r = await del<{ clip: ReviewClip | null }>(`/api/clips/${clip.id}/final-photo`);
      toast.ok("Making it again without the final photo.");
      onChanged(r.clip);
    } catch (e) {
      toast.bad(e);
    } finally {
      setSending(false);
    }
  };
  if (clip.final_photo)
    return (
      <button className="link-btn" onClick={remove} disabled={disabled || sending}>
        Remove final photo
      </button>
    );
  return (
    <>
      <label className={`link-btn${disabled || sending ? " is-disabled" : ""}`} htmlFor={inputId} aria-disabled={disabled || sending}>
        {sending ? "Sending your photo…" : "Add a final photo"}
      </label>
      <input id={inputId} type="file" accept="image/jpeg,image/png,image/webp" hidden disabled={disabled || sending} onChange={(e) => void send(e.target.files?.[0] ?? null)} />
    </>
  );
}

