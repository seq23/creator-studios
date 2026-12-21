// Add photos and videos (owner, 13 Nov 2026: "Photos and Dump become one"). One button takes photos
// and videos together and the studio picks the kind for her (new footage); one optional note; the
// line said back; "Make my posts". Old posts to reuse, a full video for YouTube, the voice notes and
// every cutting choice are all still here, under "More options".
// Phone-first: "Choose from camera roll", many files at once, resumable chunked uploads.
import { NicheBriefLine } from "../components/NicheBriefLine";
import { LooksLikeLine } from "../components/LooksLikeLine";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { AssetRow, DumpSummary, SettingsShape } from "@shared/types";
import { del, get, patch, post } from "../lib/api";
import { uploadFile } from "../lib/upload";
import { readVideoSeconds } from "../lib/videoLength";
import { longChoice } from "@shared/longVideo";
import { fmtBytes, plural } from "../lib/format";
import { Card, HelpButton, Notice, PageHead, useLoad, useToast } from "../components/ui";
import { DumpHistory } from "../components/DumpHistory";
import { PLATFORMS, PLATFORM_LABEL } from "@shared/constants";
import { Icon } from "../components/Icon";
import { NotFollowedList, SteerPanel, UnderstoodNote, type SteerLook, type SteerTrack } from "../components/Steer";
import type { QuickFix, SaidBack, SteerControls, Understood } from "@shared/steer";
import { isPhoto, PACK_MAX_PHOTOS } from "@shared/photoPosts";
import { useApp } from "../state";
import "../styles/dump.css";

type Door = "new" | "recycle" | "youtube";

// Which videos she is dumping, in her words (owner, 26 Sep 2026: "super clear which door u r
// choosing"). Nothing is picked until she taps one; the Dump button repeats her choice.
const DOORS: Record<Door, { title: string; line: string; hint: string; picked: string; noun: [string, string] }> = {
  new: {
    title: "New videos I just filmed",
    line: "We cut them into fresh clips.",
    hint: "Pick this for footage you haven't posted anywhere yet. For example: 20 minutes from your kitchen today becomes 10 to 20 short clips.",
    picked: "New videos I just filmed",
    noun: ["new video", "new videos"],
  },
  recycle: {
    title: "Old posts to reuse",
    line: "We give past videos a new life.",
    hint: "Pick this for videos you already posted. For example: last spring's recipe reel gets a new opening and caption, and waits 90 days before it goes back to the same app.",
    picked: "Old posts to reuse",
    noun: ["old post", "old posts"],
  },
  // The full-video door (owner, 26 Sep 2026): the whole video, uncut, as a normal YouTube video.
  youtube: {
    title: "A full video for YouTube",
    line: "We post it whole, not cut up.",
    hint: "Pick this for one long video that goes on YouTube as it is: no cutting, no vertical crop. We write the title, description, chapters and tags from what you say, and give you three thumbnails to pick from. You approve it in New posts to look at. Vertical and 3 minutes or less: it posts through Buffer. Longer or landscape: you upload it yourself in two taps, because YouTube only lets apps post Shorts.",
    picked: "A full video for YouTube",
    noun: ["full video", "full videos"],
  },
};

const DOOR_ICON: Record<Door, "plus" | "arrow" | "review"> = { new: "plus", recycle: "arrow", youtube: "review" };

interface Local {
  file: File;
  fraction: number;
  status: "uploading" | "uploaded" | "failed";
  assetId?: string;
  error?: string;
}

export function Dump() {
  // Work view (switch "workView"): watch each step and every clip with its reasons.
  const workView = !!useApp().me?.workView;
  const { id: routeId } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const [door, setDoor] = useState<Door | null>("new");
  const [moreOpen, setMoreOpen] = useState(false);
  const [hintOpen, setHintOpen] = useState<Door | null>(null);
  const [steer, setSteer] = useState<SteerControls>({});
  // What the studio says back before she sends (always one line), with her one-tap fixes.
  const [understood, setUnderstood] = useState<(Understood & Partial<SaidBack>) | null>(null);
  const understandTimer = useRef<number | null>(null);
  const saidRef = useRef<(Understood & Partial<SaidBack>) | null>(null);
  saidRef.current = understood;
  const readSeq = useRef(0);
  const editing = useLoad(() => get<{ looks: SteerLook[]; music: SteerTrack[] }>("/api/editing"));
  // The Voice over chip's default: the Settings switch, and whether her voice is saved.
  const voiceState = useLoad(() => get<{ auto: "on" | "needs_voice" | "off"; hasSample: boolean; ready?: boolean }>("/api/voice"));
  // The Camera sound chip's default: Settings → Sound.
  const settingsState = useLoad(() => get<SettingsShape>("/api/settings"));
  const [dumpId, setDumpId] = useState<string | null>(routeId ?? null);
  const [notes, setNotes] = useState("");
  // Notes for the voice (Follow-on V): what the voice over should know, fed to its script writer.
  const [voiceNotes, setVoiceNotes] = useState("");
  const [local, setLocal] = useState<Local[]>([]);
  // How long each picked video is (read on this phone before it uploads), so a long one is told what happens to it.
  const [lengths, setLengths] = useState<Record<string, number>>({});
  const lengthAsked = useRef(new Set<string>());
  useEffect(() => {
    for (const l of local) {
      const key = `${l.file.name}:${l.file.size}`;
      if (lengthAsked.current.has(key)) continue;
      lengthAsked.current.add(key);
      // No "still mounted" guard: the list re-renders on every upload tick, which must not drop a read in flight.
      void readVideoSeconds(l.file).then((sec) => sec && setLengths((m) => ({ ...m, [key]: sec })));
    }
  }, [local]);
  const longest = Math.max(0, ...Object.values(lengths));
  const [photoNote, setPhotoNote] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // What you added (paged, searchable, archivable: app/components/DumpHistory.tsx) reloads when this changes.
  const [historyKey, setHistoryKey] = useState(0);
  // Free space before every upload (day 358): every file counted, against the studio's ceiling (her own storage or her share of the host's).
  const storage = useLoad(() => get<{ place: "own" | "host" | "none"; free: number; line: string; light: "green" | "yellow" | "red" }>("/api/uploads/storage"), [dumpId]);
  const current = useLoad(() => (dumpId ? get<{ dump: DumpSummary; assets: AssetRow[] }>(`/api/dumps/${dumpId}`) : Promise.resolve(null)), [dumpId]);
  // Uploads outlive the render that started them; always reload through the latest loader.
  const reloadRef = useRef(current.reload);
  reloadRef.current = current.reload;
  const reloadCurrent = useCallback(() => reloadRef.current(), []);
  const dumpStatus = current.data?.dump.status;
  // The full-video door: this video's size and what's left of the studio's ceiling, before Dump.
  const uploadedIds = (current.data?.assets ?? []).filter((a) => a.upload_status === "uploaded").map((a) => a.id).join(",");
  const space = useLoad(() => (dumpId && door === "youtube" && uploadedIds ? get<{ line: string; fits: boolean }>(`/api/dumps/${dumpId}/space`) : Promise.resolve(null)), [dumpId, door, uploadedIds]);

  useEffect(() => {
    if (current.data) {
      const picked = pickedDoor.current;
      if (picked && picked !== current.data.dump.door && current.data.dump.status === "uploading") {
        void patch(`/api/dumps/${current.data.dump.id}`, { door: picked }).catch(() => undefined);
      } else setDoor(current.data.dump.door);
      setNotes(current.data.dump.notes);
      setVoiceNotes(current.data.dump.voice_notes ?? "");
      setSteer(current.data.dump.steer ?? {});
      // While she is still adding, the line said back on screen stands (it is re-read as things change).
      if (current.data.dump.status !== "uploading" || !saidRef.current) setUnderstood(current.data.dump.understood ?? null);
    }
  }, [current.data]);

  // A dump in progress polls its status while cutting.
  useEffect(() => {
    if (!dumpStatus || !["queued", "cutting"].includes(dumpStatus)) return;
    const t = setInterval(reloadCurrent, 8000);
    return () => clearInterval(t);
  }, [dumpStatus, reloadCurrent]);

  // The door she tapped by hand. A dump made a moment earlier carries the door it was made with: she tapped
  // after that was decided, so her tap wins (and is sent), never snaps back when the dump loads.
  const pickedDoor = useRef<Door | null>(null);
  const ensureDump = useCallback(async (): Promise<string> => {
    if (dumpId) return dumpId;
    if (!door) throw new Error("First pick which videos these are: new videos you just filmed, old posts to reuse, or a full video for YouTube.");
    const r = await post<{ id: string }>("/api/dumps", { door, notes });
    if (voiceNotes.trim()) await patch(`/api/dumps/${r.id}`, { voice_notes: voiceNotes }).catch(() => undefined);
    setDumpId(r.id);
    nav(`/dump/${r.id}`, { replace: true });
    return r.id;
  }, [dumpId, door, notes, voiceNotes, nav]);

  async function sendPhotos(photos: File[]) {
    try {
      const pack = await post<{ id: string }>("/api/photos/packs", { note: "" });
      setPhotoNote(`Uploading ${plural(photos.length, "photo")}…`);
      for (const f of photos.slice(0, PACK_MAX_PHOTOS)) await uploadFile(f, "photo", pack.id, () => undefined);
      setPhotoNote(`${plural(photos.length, "photo")} saved as a photo set. Open it and tap “Make my posts from these photos”.`);
    } catch (e) {
      setPhotoNote(null);
      toast.bad(e, "The photos did not upload. Try again.");
    }
  }

  async function addFiles(files: FileList | File[]) {
    // New footage: photos and videos go into the SAME dump, full quality (studio fix, 23 Oct 2026):
    // the clip engine uses the photos inside clips (endings, details, slideshows). Old posts and the
    // full-video door take videos only; photos picked there go to a new set on Photos as before.
    const photos = Array.from(files).filter((f) => isPhoto(f.type, f.name));
    const together = door === "new";
    if (photos.length && !together) void sendPhotos(photos);
    const list = Array.from(files).filter((f) => f.type.startsWith("video/") || /\.(mov|mp4|m4v|webm|3gp)$/i.test(f.name) || (together && isPhoto(f.type, f.name)));
    if (!list.length) {
      if (!photos.length) toast.bad(new Error("Pick videos (MOV, MP4, WebM) or photos (JPG, PNG, iPhone)."));
      return;
    }
    let id: string;
    try {
      id = await ensureDump();
    } catch (e) {
      toast.bad(e);
      return;
    }
    const start = local.length;
    setLocal((xs) => [...xs, ...list.map((file) => ({ file, fraction: 0, status: "uploading" as const }))]);
    // Upload three at a time so a phone connection is not swamped.
    let idx = 0;
    const worker = async () => {
      while (idx < list.length) {
        const i = idx++;
        const file = list[i];
        const pos = start + i;
        try {
          const h = await uploadFile(file, "video", id, (fraction) => setLocal((xs) => xs.map((x, j) => (j === pos ? { ...x, fraction } : x))));
          setLocal((xs) => xs.map((x, j) => (j === pos ? { ...x, status: "uploaded", fraction: 1, assetId: h.id } : x)));
        } catch (e) {
          setLocal((xs) => xs.map((x, j) => (j === pos ? { ...x, status: "failed", error: e instanceof Error ? e.message : "failed" } : x)));
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    reloadCurrent();
  }

  /** Say it back: her note, her taps and her one-tap fixes read together. The newest answer wins. */
  const readBack = useCallback(async (text: string, chips: SteerControls, id: string | null, change?: { fix?: QuickFix; fixed?: SteerControls }) => {
    const seq = ++readSeq.current;
    const prev = saidRef.current;
    try {
      const r = await post<SaidBack>("/api/dumps/understand", { text, steer: chips, dump_id: id ?? undefined, fixed: change?.fixed ?? prev?.fixed, prev_note: prev?.note_controls, fix: change?.fix });
      if (seq === readSeq.current) setUnderstood(r);
    } catch {
      /* the note is still read when she presses the button */
    }
  }, []);

  async function saveNotes(v: string) {
    setNotes(v);
    // Read shortly after she stops typing (rules, plus the free AI when connected).
    if (understandTimer.current) window.clearTimeout(understandTimer.current);
    understandTimer.current = window.setTimeout(() => void readBack(v, steer, dumpId), 700);
    if (dumpId) await patch(`/api/dumps/${dumpId}`, { notes: v }).catch(() => undefined);
  }

  /** A one-tap fix under the line. Tapping one that is on takes it off again. */
  function tapFix(fix: QuickFix) {
    const fixed = understood?.fixed ?? {};
    const off: SteerControls | null =
      fix === "one" && fixed.count === 1 ? { ...fixed, count: undefined } : fix === "no_words" && fixed.captions === "none" ? { ...fixed, captions: undefined } : fix === "instagram_only" && fixed.platforms?.join() === "instagram" ? { ...fixed, platforms: undefined } : null;
    void readBack(notes, steer, dumpId, off ? { fixed: off } : { fix });
  }

  async function saveVoiceNotes(v: string) {
    setVoiceNotes(v);
    if (dumpId) await patch(`/api/dumps/${dumpId}`, { voice_notes: v }).catch(() => undefined);
  }

  async function pickDoor(d: Door) {
    pickedDoor.current = d;
    setDoor(d);
    if (dumpId) await patch(`/api/dumps/${dumpId}`, { door: d }).catch(() => undefined);
  }

  async function changeSteer(next: SteerControls) {
    setSteer(next);
    void readBack(notes, next, dumpId);
    if (dumpId) await patch(`/api/dumps/${dumpId}`, { steer: next }).catch(() => undefined);
  }

  async function removeAsset(assetId: string) {
    if (!dumpId) return;
    try {
      await del(`/api/dumps/${dumpId}/assets/${assetId}`);
      setLocal((xs) => xs.filter((x) => x.assetId !== assetId));
      reloadCurrent();
    } catch (e) {
      toast.bad(e);
    }
  }

  async function send() {
    if (!dumpId) return;
    setSending(true);
    try {
      await patch(`/api/dumps/${dumpId}`, { notes, steer, understood, voice_notes: voiceNotes });
      await post(`/api/dumps/${dumpId}/dump`);
      toast.ok("Got it. We’ll email you when your posts are ready to look at.");
      setLocal([]);
      reloadCurrent();
      setHistoryKey((n) => n + 1);
    } catch (e) {
      // Saved and waiting (a brand-new studio's one-time look at her niche): the page says so in one
      // calm line; a real problem still shows as a problem.
      reloadCurrent();
      setHistoryKey((n) => n + 1);
      toast.bad(e);
    } finally {
      setSending(false);
    }
  }

  function startNew() {
    setDumpId(null);
    pickedDoor.current = null;
    setLocal([]);
    setNotes("");
    setDoor("new");
    setMoreOpen(false);
    setSteer({});
    setUnderstood(null);
    nav("/dump", { replace: true });
  }

  const dump = current.data?.dump ?? null;
  const assets = current.data?.assets ?? [];
  const editable = !dump || dump.status === "uploading";
  const uploading = local.some((l) => l.status === "uploading");
  const uploadedCount = new Set([...local.filter((l) => l.status === "uploaded").map((l) => l.assetId), ...assets.filter((a) => a.upload_status === "uploaded").map((a) => a.id)]).size;
  const totalBytes = assets.reduce((n, a) => n + a.size_bytes, 0);
  // The one next step: choose videos until something is uploaded, then press Dump.
  const hasVideos = uploadedCount > 0;
  // The line is said back from the start and again whenever what it depends on changes (files added or removed).
  const sayBackFor = editable && door !== "youtube" ? `${dumpId ?? ""}:${uploadedCount}` : null;
  useEffect(() => {
    if (sayBackFor !== null) void readBack(notes, steer, dumpId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sayBackFor, readBack]);

  return (
    <div className="page">
      <PageHead title="Add photos and videos" lede="Pick them from your phone, photos and videos together. The studio makes your posts and emails you when they’re ready to look at.">
        {dump && !editable ? (
          dump.status === "ready" ? (
            <>
              <button className="btn quiet" onClick={startNew}>
                Add more
              </button>
              <Link to="/review" className="btn" data-primary>
                Look at your new posts
              </Link>
            </>
          ) : (
            <button className="btn" data-primary onClick={startNew}>
              Add more
            </button>
          )
        ) : null}
      </PageHead>

      <div className="split">
        <div className="section dump-main">
          {storage.data?.place === "none" ? (
            <Notice tone="warn">
              <span data-needs-own-storage>
                Your studio keeps your files in your own storage, and none is added yet. <Link to="/settings#own-storage">Add your own storage</Link> (free Backblaze B2, about 10 minutes), then come back to upload.
              </span>
            </Notice>
          ) : null}
          <NicheBriefLine />
          {dump?.waiting_line && editable ? (
            <Notice tone="info">
              <span data-saved-waiting>{dump.waiting_line}</span>
            </Notice>
          ) : null}
          {editable ? (
            <>
              <div
                className={`dropzone ${over ? "over" : ""}`}
                aria-disabled={!door}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (door) setOver(true);
                }}
                onDragLeave={() => setOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setOver(false);
                  addFiles(e.dataTransfer.files);
                }}
                onClick={() => inputRef.current?.click()}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => (e.key === "Enter" && door ? inputRef.current?.click() : undefined)}
              >
                <div className="dropzone-title">{door === "youtube" ? "Your full video" : door === "new" ? "Photos and videos together" : "Videos you already posted"}</div>
                <div className="hint">
                  {door === "youtube" ? "one video, landscape or any shape · it goes up whole" : door === "new" ? "any amount · full quality, never shrunk" : "any size · many at once"}
                </div>
                {door === "new" ? <div className="hint">If the upload stops, choose the same files again: it carries on where it stopped.</div> : null}
                {hasVideos ? (
                  <span className="btn quiet dump-choose">
                    <Icon name="plus" size="sm" /> {door === "new" ? "Choose more from my phone" : "Choose more videos"}
                  </span>
                ) : (
                  <span className="btn big dump-choose" data-primary data-add-choose>
                    {door === "new" ? "Choose from my phone" : "Choose videos"}
                  </span>
                )}
                {photoNote && (
                  <Notice tone="ok">
                    {photoNote} <Link to="/photos">See your photo sets ›</Link>
                  </Notice>
                )}
                <input ref={inputRef} type="file" accept="video/*,image/jpeg,image/png,image/heic,image/heif,.heic,.heif" multiple={door !== "youtube"} hidden onChange={(e) => e.target.files && addFiles(e.target.files)} />
              </div>
            </>
          ) : (
            <Notice tone={dump.status === "failed" ? "bad" : dump.status === "ready" ? "ok" : "info"}>
              <span>
                {(dump.status === "queued" || dump.status === "cutting") && dump.error_summary ? (
                  // A named stop she can read (no AI model answered yet): it is tried again by itself.
                  <span data-waiting-line>{dump.error_summary}</span>
                ) : dump.status === "queued" || dump.status === "cutting" ? (
                  <>
                    <strong>Making your posts…</strong> {dump.progress ? `${dump.progress.step} (${dump.progress.done}/${dump.progress.total})` : "usually 10 to 30 minutes"}. We’ll email you when they’re ready. You can leave this page.
                    {workView ? <> <Link to={`/work/${dump.id}`} data-work-link>Watch each step</Link></> : null}
                  </>
                ) : dump.status === "ready" ? (
                  <>
                    <strong>{plural(dump.clips_made, "post")} ready.</strong> <Link to="/review">Look at them now</Link> · <Link to={`/dump/${dump.id}/files`} data-files-link>See what you added</Link>
                    {workView ? <> · <Link to={`/work/${dump.id}`} data-work-link>Why each clip</Link></> : null}
                    {dump.tried ? <span className="tried" data-tried> {dump.tried}</span> : null}
                    {dump.door !== "youtube" ? <LooksLikeLine dumpId={dump.id} looksLike={dump.looks_like} canChange onChanged={() => current.reload()} /> : null}
                  </>
                ) : dump.status === "reviewed" ? (
                  <>
                    You have looked at these posts. <Link to={`/dump/${dump.id}/files`} data-files-link>See what you added</Link>
                  </>
                ) : (
                  <>
                    <strong>Something went wrong making these posts.</strong> {dump.error_summary ?? ""} <Link to="/help/clips-look-wrong">What to do</Link>
                  </>
                )}
              </span>
            </Notice>
          )}

          {dump && !editable ? <NotFollowedList items={dump.not_followed ?? []} /> : null}

          {editable && door && longChoice(longest, door) ? (
            <div className="hint long-choice" data-long-choice role="note">
              <p>{longChoice(longest, door)!.line}</p>
              {longChoice(longest, door)!.limits ? <p data-long-limits>{longChoice(longest, door)!.limits}</p> : null}
              <button type="button" className="btn ghost" data-long-switch={longChoice(longest, door)!.switchTo.door} onClick={() => pickDoor(longChoice(longest, door)!.switchTo.door)}>
                {longChoice(longest, door)!.switchTo.label}
              </button>
            </div>
          ) : null}

          {(local.length > 0 || assets.length > 0) && (
            <Card className="flat">
              <div className="row between">
                <strong>
                  {plural(Math.max(local.length, assets.length), door === "new" ? "file" : "video")}
                  {totalBytes ? ` · ${fmtBytes(totalBytes)}` : ""}
                </strong>
                {uploading ? <span className="pill warn">Uploading · keep this page open</span> : null}
              </div>
              <div className="list">
                {local.map((l, i) => (
                  <div key={`l${i}`} className="list-row">
                    <div className="grow">
                      <div className="title truncate">{l.file.name}</div>
                      <div className={`meter dump-meter${l.status === "failed" ? " bad" : ""}`}>
                        <span style={{ width: `${l.fraction * 100}%` }} />
                      </div>
                    </div>
                    <span className="meta nums dump-pct">{l.status === "uploaded" ? "Uploaded" : l.status === "failed" ? "Failed" : `${Math.round(l.fraction * 100)}%`}</span>
                  </div>
                ))}
                {assets
                  .filter((a) => !local.some((l) => l.assetId === a.id))
                  .map((a) => (
                    <AssetLine key={a.id} asset={a} door={door === "recycle" ? "recycle" : "new"} dumpId={dumpId!} editable={editable} onRemove={() => removeAsset(a.id)} onSaved={reloadCurrent} />
                  ))}
              </div>
            </Card>
          )}

          {editable && door === "youtube" && space.data ? (
            <p className={`hint space-line${space.data.fits ? "" : " look-error"}`} data-space-line>
              {space.data.line}
              {space.data.fits ? "" : ". It won't fit: delete a few old videos first, or use a smaller export."}
            </p>
          ) : null}

          {editable && door === "youtube" ? (
            <div className="row wrap">
              <button className="btn big" data-primary={hasVideos ? true : undefined} disabled={sending || uploading || uploadedCount !== 1 || space.data?.fits === false} onClick={send} data-dump-button>
                {sending ? "Sending…" : "Send 1 full video"}
              </button>
              <span className="hint">{uploadedCount > 1 ? "A full video is one video. Remove the others, or add them as new videos." : "No cutting, no vertical crop: we draft the title, description, chapters, tags and three thumbnails. We'll email you when it's ready to approve."}</span>
            </div>
          ) : null}

          {editable && door !== "youtube" ? (
            <>
              <div className="field">
                <label htmlFor="notes">Anything I should know? (optional)</label>
                <textarea
                  id="notes"
                  className="textarea"
                  rows={3}
                  value={notes}
                  onChange={(e) => saveNotes(e.target.value)}
                  placeholder="e.g. Just one reel of the balloon arch going up, not too long."
                />
                <div className="hint">Say it in your own words: how many, how long, what to show, what to leave out. Leave it empty and the studio decides.</div>
              </div>
              <UnderstoodNote understood={understood} onFix={tapFix} fixed={understood?.fixed} />
              <div className="row wrap">
                <button className="btn big" data-primary={hasVideos && door ? true : undefined} disabled={!door || sending || uploading || uploadedCount === 0} onClick={send} data-dump-button>
                  {sending ? "Sending…" : door === "recycle" ? `Reuse ${uploadedCount || ""} ${uploadedCount === 1 ? DOORS.recycle.noun[0] : DOORS.recycle.noun[1]}`.replace("  ", " ") : "Make my posts"}
                </button>
                <span className="hint">We’ll email you when your posts are ready to look at.</span>
                {storage.data ? (
                  <span className={`hint dump-space${storage.data.light !== "green" ? " warn" : ""}`} data-free-space>
                    Storage: {storage.data.line}.{storage.data.light !== "green" ? <> <Link to={storage.data.place === "host" ? "/settings#own-storage" : "/settings#storage"}>{storage.data.place === "host" ? "Use your own storage" : "What takes the space"}</Link></> : null}
                  </span>
                ) : null}
              </div>
            </>
          ) : null}

          {editable ? (
            <details className="more-options" data-more-options open={moreOpen || door !== "new"} onToggle={(e) => setMoreOpen((e.target as HTMLDetailsElement).open)}>
              <summary>More options ▾</summary>
              <p className="hint">You never have to open this. Everything here is already set to “the studio decides”.</p>
              <h3 className="more-h">What are these?</h3>
              <div className="door-pick" role="radiogroup" aria-label="What are these?">
                {(["new", "recycle", "youtube"] as Door[]).map((d) => (
                  <div key={d} className="door-wrap">
                    <button type="button" role="radio" aria-checked={door === d} className={`door-card${door === d ? " on" : ""}`} data-door={d} onClick={() => pickDoor(d)}>
                      <span className="door-icon" aria-hidden="true">
                        <Icon name={door === d ? "check" : DOOR_ICON[d]} />
                      </span>
                      <span className="door-text">
                        <span className="door-title">{DOORS[d].title}</span>
                        <span className="hint">{DOORS[d].line}</span>
                      </span>
                    </button>
                    <button type="button" className="door-hint-btn" aria-label={`What does "${DOORS[d].title}" mean?`} aria-expanded={hintOpen === d} aria-controls={`door-hint-${d}`} onClick={() => setHintOpen((h) => (h === d ? null : d))}>
                      ?
                    </button>
                    {hintOpen === d ? (
                      <div id={`door-hint-${d}`} className="door-hint" role="note">
                        {DOORS[d].hint}{" "}
                        <button type="button" className="link-btn" onClick={() => setHintOpen(null)}>
                          Got it
                        </button>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
              <p className="door-picked" aria-live="polite" data-door-picked>
                {door ? (
                  <>
                    <Icon name="check" size="sm" /> You picked: {DOORS[door].picked}
                  </>
                ) : null}
              </p>
              {door !== "youtube" ? (
                <>
              <div className="field" data-voice-notes>
                <label htmlFor="voice-notes">Notes for the voice (you can leave this empty)</label>
                <textarea
                  id="voice-notes"
                  className="textarea"
                  rows={2}
                  maxLength={400}
                  value={voiceNotes}
                  onChange={(e) => saveVoiceNotes(e.target.value)}
                  placeholder="e.g. Baby shower in Germantown. Say it was for a girl."
                />
                <div className="hint">The voice over uses these words when it describes your clips. It still only talks about what is on screen.</div>
              </div>
              <SteerPanel
                steer={steer}
                onChange={changeSteer}
                looks={editing.data?.looks ?? []}
                tracks={editing.data?.music ?? []}
                voice={{ choice: voiceState.data?.auto === "off" ? "none" : "quiet", hasVoice: !!(voiceState.data?.ready ?? voiceState.data?.hasSample) }}
                camera={settingsState.data?.sound.camera ?? "keep"}
              />
                </>
              ) : null}
              <p className="hint">
                Have a before and after photo, or want to see your photo sets? <Link to="/photos">Open photo sets ›</Link>
              </p>
            </details>
          ) : null}
        </div>

        <DumpHistory refreshKey={historyKey} />
      </div>
      <HelpButton guide={door === "recycle" ? "recycle-old-videos" : "dump-new-footage"} />
    </div>
  );
}

function AssetLine({ asset, door, dumpId, editable, onRemove, onSaved }: { asset: AssetRow; door: "new" | "recycle"; dumpId: string; editable: boolean; onRemove: () => void; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [platform, setPlatform] = useState(asset.original_platform ?? "");
  const [posted, setPosted] = useState(asset.original_posted_at?.slice(0, 10) ?? "");
  const [views, setViews] = useState(asset.original_views?.toString() ?? "");
  const [note, setNote] = useState(asset.file_note ?? "");
  async function save() {
    await patch(`/api/dumps/${dumpId}/assets/${asset.id}`, { fileNote: note, originalPlatform: platform || undefined, originalPostedAt: posted || undefined, originalViews: views ? Number(views) : undefined }).catch(() => undefined);
    setOpen(false);
    onSaved();
  }
  return (
    <div>
      <div className="list-row">
        <div className="grow">
          <div className="title truncate">{asset.file_name}</div>
          <div className="meta">
            {fmtBytes(asset.size_bytes)}
            {asset.file_note ? ` · ${asset.file_note}` : ""}
            {door === "recycle" && asset.original_platform ? ` · ${asset.original_platform}${asset.original_views ? ` · ${asset.original_views.toLocaleString()} views` : ""}` : ""}
          </div>
          <UnderstoodNote understood={asset.understood ?? null} compact />
        </div>
        {editable ? (
          <>
            <button className="btn quiet small" onClick={() => setOpen((v) => !v)}>
              {door === "recycle" ? "Posted on…" : "Note"}
            </button>
            <button className="icon-btn" aria-label="Remove this video" onClick={onRemove}>
              <Icon name="close" />
            </button>
          </>
        ) : (
          <span className="meta">{asset.upload_status === "uploaded" ? "Uploaded" : asset.upload_status}</span>
        )}
      </div>
      {open ? (
        <div className="section dump-asset-edit">
          <div className="field">
            <label>Note for this video</label>
            <div className="hint">It steers this video's clips, the same way as the dump's note.</div>
            <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Anything we should know? e.g. only the first minute, make it a grid, no music" />
          </div>
          {door === "recycle" ? (
            <div className="grid cols-3">
              <div className="field">
                <label>Where it was posted</label>
                <select className="select" value={platform} onChange={(e) => setPlatform(e.target.value)}>
                  <option value="">Not sure</option>
                  {PLATFORMS.map((p) => (
                    <option key={p} value={p}>
                      {PLATFORM_LABEL[p]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>When (roughly)</label>
                <input className="input" type="date" value={posted} onChange={(e) => setPosted(e.target.value)} />
              </div>
              <div className="field">
                <label>Views, if you know</label>
                <input className="input" inputMode="numeric" value={views} onChange={(e) => setViews(e.target.value.replace(/\D/g, ""))} placeholder="e.g. 12000" />
              </div>
            </div>
          ) : null}
          <div className="btn-row">
            <button className="btn small" onClick={save}>
              Save
            </button>
            <button className="btn quiet small" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
