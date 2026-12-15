// Lanes (Creator Studio rebuild, phase 2; per-studio switch "lanes"). One card per content type:
// long-form YouTube, YouTube Shorts, Instagram Reels, Instagram posts and carousels, TikTok and
// Clipping campaigns. Each shows its queue, next post, what is held, the last 30 days and how many
// approved clips could still go there, with its own rules (posts on its own, longest clip, opening
// line style, caption length, hashtag count) and the way to Add, Look at new posts and its Calendar.
// Every rule starts hands-off: she changes one only if she wants to.
import { useState } from "react";
import { Link } from "react-router-dom";
import { get, patch } from "../lib/api";
import { plural } from "../lib/format";
import { HelpButton, Notice, PageHead, Skeleton, Switch, useLoad, useToast } from "../components/ui";
import { HOOK_STYLES, HOOK_STYLE_LABEL, laneInfo, type HookStyle, type LaneKey, type LaneRules } from "@shared/lanes";
import { plainDay, plainTime } from "@shared/posts";
import type { SettingsShape } from "@shared/types";
import "../styles/lanes.css";

interface LaneSummary {
  key: LaneKey;
  label: string;
  holds: string;
  rules: LaneRules;
  queued: number;
  held: number;
  posted_30d: number;
  views_30d: number | null;
  next_at: string | null;
  ready_clips: number | null;
}

export function Lanes() {
  const lanes = useLoad(() => get<{ lanes: LaneSummary[] }>("/api/lanes"));
  const settings = useLoad(() => get<SettingsShape>("/api/settings"));
  const tz = settings.data?.audience_timezone ?? "America/New_York";
  return (
    <div className="page lanes">
      <PageHead eyebrow="Lanes" title="Your posts by type" lede="Each kind of post has its own queue and rules. They all start hands-off: change a rule only if you want to.">
        <HelpButton guide="how-posting-works" />
      </PageHead>
      {lanes.error ? <Notice tone="warn">Your lanes didn’t load. Refresh the page to try again.</Notice> : null}
      {!lanes.data ? (
        <Skeleton blocks={3} />
      ) : (
        <div className="lane-grid">
          {lanes.data.lanes.map((l) => (
            <LaneCard key={l.key} lane={l} tz={tz} onSaved={lanes.reload} />
          ))}
        </div>
      )}
    </div>
  );
}

function LaneCard({ lane, tz, onSaved }: { lane: LaneSummary; tz: string; onSaved: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<LaneRules>(lane.rules);
  const info = laneInfo(lane.key);
  const save = async (next: Partial<LaneRules>) => {
    setBusy(true);
    try {
      await patch(`/api/lanes/${lane.key}`, next);
      toast.ok(`${lane.label} saved`);
      setEditing(false);
      onSaved();
    } catch (e) {
      toast.bad(e, "That didn’t save. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const calendar = lane.key === "clipping" ? "/clipping" : `/calendar?lane=${lane.key}`;
  return (
    <section className="card lane-card" data-lane={lane.key} aria-label={lane.label}>
      <header className="lane-card-head">
        <h2>{lane.label}</h2>
        <span className={`lane-auto${lane.rules.auto ? " on" : ""}`}>{lane.key === "clipping" ? "Clipping switch" : lane.rules.auto ? "Posts on its own" : "You put posts on"}</span>
      </header>
      <p className="hint">{lane.holds}</p>
      <ul className="lane-stats">
        <li>
          <strong>{lane.queued}</strong> waiting to go out
        </li>
        <li>
          <strong>{lane.next_at ? `${plainDay(lane.next_at, tz)}, ${plainTime(lane.next_at, tz)}` : "Nothing"}</strong> next
        </li>
        <li>
          <strong>{lane.posted_30d}</strong> went out in 30 days{lane.views_30d !== null ? `, ${plural(lane.views_30d, "view")}` : ""}
        </li>
        {lane.held ? (
          <li className="warn">
            <strong>{lane.held}</strong> held: see the reason on the Calendar
          </li>
        ) : null}
        {lane.ready_clips !== null ? (
          <li>
            <strong>{lane.ready_clips}</strong> approved {lane.ready_clips === 1 ? "clip" : "clips"} could still go here
          </li>
        ) : null}
      </ul>
      <p className="lane-rules-line" data-lane-rules>
        {[
          lane.rules.max_seconds ? `Clips up to ${lane.rules.max_seconds} seconds` : "Any length",
          lane.rules.hook_style === "any" ? "any opening line" : HOOK_STYLE_LABEL[lane.rules.hook_style].toLowerCase(),
          `captions up to ${lane.rules.caption_max} characters`,
          lane.rules.hashtag_max === null ? "any number of hashtags" : `at most ${plural(lane.rules.hashtag_max, "hashtag")}`,
        ].join(" · ")}
      </p>
      <div className="row lane-links">
        <Link className="btn small quiet" to="/dump">
          Add
        </Link>
        <Link className="btn small quiet" to="/review">
          Look at new posts
        </Link>
        <Link className="btn small quiet" to={calendar}>
          {lane.key === "clipping" ? "Clipping" : "Calendar"}
        </Link>
        <button type="button" className="btn small quiet" aria-expanded={editing} onClick={() => (setDraft(lane.rules), setEditing((v) => !v))}>
          {editing ? "Close rules" : "Change rules"}
        </button>
      </div>
      {editing ? (
        <form
          className="lane-form"
          onSubmit={(e) => {
            e.preventDefault();
            const { auto, ...rest } = draft;
            void save(lane.key === "clipping" ? rest : { auto, ...rest });
          }}
        >
          {lane.key !== "clipping" ? (
            <Switch checked={draft.auto} onChange={(v) => setDraft({ ...draft, auto: v })} label="Posts on its own" hint="Off: the hourly planner leaves this lane alone, and Fill the calendar still fills it when you press it." />
          ) : null}
          <label>
            Longest clip, in seconds
            <input
              type="number"
              min={5}
              max={info.platform_max_seconds ?? 36000}
              placeholder={info.platform_max_seconds ? undefined : "No limit"}
              value={draft.max_seconds ?? ""}
              onChange={(e) => setDraft({ ...draft, max_seconds: e.target.value === "" ? null : Number(e.target.value) })}
            />
          </label>
          <label>
            Opening line
            <select value={draft.hook_style} onChange={(e) => setDraft({ ...draft, hook_style: e.target.value as HookStyle })}>
              {HOOK_STYLES.map((h) => (
                <option key={h} value={h}>
                  {HOOK_STYLE_LABEL[h]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Longest caption, in characters
            <input type="number" min={50} max={info.platform_caption_max} value={draft.caption_max} onChange={(e) => setDraft({ ...draft, caption_max: Number(e.target.value) })} />
          </label>
          <label>
            Most hashtags
            <input type="number" min={0} max={30} placeholder="No limit" value={draft.hashtag_max ?? ""} onChange={(e) => setDraft({ ...draft, hashtag_max: e.target.value === "" ? null : Number(e.target.value) })} />
          </label>
          <p className="hint">Extra hashtags come off before a post goes out. A caption that is still too long waits on the Calendar with the reason.</p>
          <button className="btn primary small" disabled={busy}>
            {busy ? "Saving…" : `Save ${lane.label}`}
          </button>
        </form>
      ) : null}
    </section>
  );
}
