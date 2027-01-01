// Settings (section 4): posting caps (up to the studio's Buffer plan, shared/bufferPlan.ts), times, audience time zone, runway threshold,
// emails, connections + Health panel, feature switches, help, helper login.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { HealthItem, SettingsShape } from "@shared/types";
import type { PostsSummary } from "@shared/posts";
import { get, patch, post } from "../lib/api";
import { ago, fmtDate } from "../lib/format";
import { foldHealth } from "../lib/health";
import { Card, Dot, Empty, HelpButton, PageHead, Skeleton, Stepper, Switch, useLoad, useToast } from "../components/ui";
import { useApp } from "../state";
import { PLATFORMS, PLATFORM_LABEL } from "@shared/constants";
import { planCap, planWords } from "@shared/bufferPlan";
import { Icon } from "../components/Icon";
import { EditingCard } from "../components/EditingSettings";
import { AUTO_VOICE_HINT, NO_RECORDING_HINT } from "@shared/autoVoice";
import { StorageSection } from "../components/StorageSection";
import { SoundCard } from "../components/SoundSettings";
import { CreatorSettings } from "../components/CreatorSettings";
import { ClipRulesCard } from "../components/ClipRulesSettings";
import "../styles/settings.css";

export function Settings() {
  const { me, refreshMe } = useApp();
  const toast = useToast();
  const s = useLoad(() => get<SettingsShape>("/api/settings"));
  const health = useLoad(() => get<HealthItem[]>("/api/settings/health"));
  // The one set of numbers (the same Home and the Calendar show): never a count worked out here.
  const counts = useLoad(() => get<{ summary: PostsSummary }>("/api/posts/summary"));
  // Under Automatic voice overs: on with no recording saved, a studio voice speaks until hers exists.
  const voiceState = useLoad(() => get<{ auto: "on" | "needs_voice" | "off"; hasSample?: boolean }>("/api/voice"));
  const [draft, setDraft] = useState<SettingsShape | null>(null);
  const [emails, setEmails] = useState("");
  const [helper, setHelper] = useState("");
  const [tags, setTags] = useState("");
  const owner = me?.role === "owner";
  // Open mode has no login, so the helper is who "Email my helper" writes to, not a second login.
  const openMode = me?.authMode === "open";

  useEffect(() => {
    if (s.data) {
      setDraft(s.data);
      setEmails(s.data.notify_emails.join(", "));
      setHelper(s.data.helper_email ?? "");
      setTags((s.data.approved_hashtags ?? []).join(" "));
    }
  }, [s.data]);

  async function save(partial: Partial<SettingsShape>) {
    try {
      const next = await patch<SettingsShape>("/api/settings", partial);
      setDraft(next);
      s.setData(next);
      if (partial.features) await refreshMe();
      voiceState.reload();
      toast.ok("Saved.");
    } catch (e) {
      toast.bad(e);
    }
  }

  const head = (
    <PageHead title="Settings" lede="How often to post, where emails go, what is connected and who can help.">
      <Link to="/settings/connections" className="btn" data-primary>
        Connect accounts
      </Link>
    </PageHead>
  );

  if (!draft)
    return (
      <div className="page">
        {head}
        <div className="settings-cols">
          <Skeleton blocks={3} />
          <Skeleton blocks={2} />
        </div>
        <HelpButton guide="settings-and-switches" />
      </div>
    );
  const total = PLATFORMS.reduce((n, p) => n + draft.weekly_caps[p], 0);

  return (
    <div className="page">
      {head}

      <div className="settings-cols">
        <div className="settings-col">
          <section className="section">
            <h2>Posting</h2>
            {draft.upgrades?.pausePosting ? (
              <Card>
                {/* The studio-wide stop (phase 1): off = nothing new goes out anywhere; Buffer gives back what it holds. */}
                <Switch
                  label={draft.posting_on !== false && draft.posting_hold ? "Your own posting switch" : "Posting on"}
                  hint={draft.posting_on !== false && draft.posting_hold === "held" ? "Stopped from Boss OS: nothing new goes out until it is started again there, whatever this switch says. Every post keeps its place in line."
                    : draft.posting_on !== false && draft.posting_hold === "unreadable" ? "Waiting: the Boss OS stop switch could not be checked, so nothing new goes out until it can, whatever this switch says."
                    : draft.posting_on === false ? `${draft.posting_back_on ? `Paused until ${new Date(`${draft.posting_back_on}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" })}, then it turns on by itself.` : "Paused."} Nothing new goes out to TikTok, Instagram or YouTube. Posts loaded into Buffer came back to your calendar and wait there. Turn it on and they go out again.` : "On = posts go out on their own at their times. Turn it off to stop all posting at once; nothing is lost."}
                  checked={draft.posting_on !== false}
                  onChange={(v) => owner && save({ posting_on: v })}
                />
              </Card>
            ) : null}
            {draft.upgrades?.postCheck ? (
              <Card>
                <div className="field">
                  <label htmlFor="tags">Hashtags you allow</label>
                  <div className="set-input-row">
                    <input id="tags" className="input" value={tags} placeholder="#partyrentals #memphisevents" onChange={(e) => setTags(e.target.value)} disabled={!owner} />
                    <button className="btn quiet" disabled={!owner} onClick={() => save({ approved_hashtags: tags.split(/[\s,]+/).filter(Boolean) })}>
                      Save
                    </button>
                  </div>
                  <div className="hint">Every post is checked right before it goes out: stock filler words are never posted, and only these hashtags go with it. Empty = the studio leaves out tags that say nothing (#creator, #fyp, your city alone).</div>
                </div>
              </Card>
            ) : null}
            <Card>
              {PLATFORMS.map((p) => (
                <div key={p} className="set-row">
                  <div className="set-text">
                    <div className="set-label">{PLATFORM_LABEL[p]} per week</div>
                    <div className="hint">up to {planCap(draft.buffer_plan, p)} on {planWords(draft.buffer_plan)}</div>
                  </div>
                  <Stepper label={`${PLATFORM_LABEL[p]} posts per week`} value={draft.weekly_caps[p]} max={planCap(draft.buffer_plan, p)} onChange={(n) => owner && save({ weekly_caps: { ...draft.weekly_caps, [p]: n } })} />
                </div>
              ))}
              <div className="hint nums">
                Your limits add up to {total} posts a week.{" "}
                {counts.data ? (
                  <span data-count="week">
                    This week: <span data-count="posted">{counts.data.summary.postedThisWeek} posted</span> · <span data-count="to-go">{counts.data.summary.toGo} still to go out</span>.{" "}
                  </span>
                ) : null}
                Raise a platform only if its reach holds for two straight weeks.
              </div>
            </Card>
            <Card>
              <div className="set-row">
                <div className="set-text">
                  <div className="set-label">Posting times</div>
                  <div className="hint">{draft.posting_slots_source === "research" ? "From your research brief (auto)" : "Custom"}</div>
                </div>
                <span className="pill">{draft.posting_slots_source === "research" ? "Auto" : "Custom"}</span>
              </div>
              <div className="set-row">
                <div className="set-text">
                  <div className="set-label">Audience time zone</div>
                  <div className="hint">All posting times are in your audience’s local time.</div>
                </div>
                <span className="mono">{draft.audience_timezone}</span>
              </div>
            </Card>
          </section>

          <section className="section">
            <h2>Emails</h2>
            <Card>
              <div className="set-row">
                <div className="set-text">
                  <div className="set-label">Email me when runway is under</div>
                  <div className="hint">Runway = weeks of approved clips left.</div>
                </div>
                <div className="row">
                  <Stepper label="weeks of runway" value={draft.runway_threshold_weeks} min={1} max={8} onChange={(n) => owner && save({ runway_threshold_weeks: n })} />
                  <span>weeks</span>
                </div>
              </div>
              {draft.upgrades?.emailDigest ? (
                <div className="set-row" data-digest>
                  <div className="set-text">
                    <div className="set-label">One email a week, only when there is news</div>
                    <div className="hint">What went out, what is coming and anything that needs you, in one email. Between Mondays you only hear from us when something really needs you, like a post that did not go out. Sign-in codes come at once.</div>
                  </div>
                  <div className="row">
                    <select className="input" aria-label="How often" value={draft.digest_days ?? "monday"} disabled={!owner} onChange={(e) => save({ digest_days: e.target.value as "daily" | "monday" })}>
                      <option value="monday">Mondays</option>
                      <option value="daily">Each day</option>
                    </select>
                    <select className="input" aria-label="What time" value={draft.digest_hour ?? 8} disabled={!owner} onChange={(e) => save({ digest_hour: Number(e.target.value) })}>
                      {Array.from({ length: 17 }, (_, i) => i + 5).map((h) => (
                        <option key={h} value={h}>
                          {h === 12 ? "12 noon" : h < 12 ? `${h} am` : `${h - 12} pm`}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              ) : null}
              <div className="field">
                <label htmlFor="emails">Emails go to</label>
                <div className="set-input-row">
                  <input id="emails" className="input" value={emails} onChange={(e) => setEmails(e.target.value)} disabled={!owner} />
                  <button className="btn quiet" disabled={!owner} onClick={() => save({ notify_emails: emails.split(/[,\s]+/).filter(Boolean) })}>
                    Save
                  </button>
                </div>
                <div className="hint">Separate several addresses with commas.</div>
              </div>
            </Card>
          </section>

          <section className="section">
            <h2>Features</h2>
            <Card>
              <Switch label="Automatic voice overs" hint={AUTO_VOICE_HINT} checked={draft.features.voice} onChange={(v) => owner && save({ features: { ...draft.features, voice: v } })} />
              <div className="set-row" data-voice-mode>
                <div className="set-text">
                  <div className="set-label">How voice overs are added</div>
                  <div className="hint">With Offer, a quiet clip shows a voice over choice in Review and nothing is added until you pick one. With Add them for me, quiet clips get one on their own.</div>
                </div>
                <select className="input" aria-label="How voice overs are added" value={draft.voice_mode ?? "offer"} disabled={!owner} onChange={(e) => save({ voice_mode: e.target.value as "auto" | "offer" })}>
                  <option value="offer">Offer them in Review</option>
                  <option value="auto">Add them for me</option>
                </select>
              </div>
              {draft.upgrades?.longEdit ? (
                <div className="set-row" data-long-edit>
                  <div className="set-text">
                    <div className="set-label">Long YouTube videos</div>
                    <div className="hint">Edited trims long pauses, retakes and filler lines and matches the chapters to the cuts. The whole video is always kept, so you can pick it in Review.</div>
                  </div>
                  <div className="row">
                    <select className="input" aria-label="Long YouTube videos" value={draft.long_edit?.mode ?? "edited"} disabled={!owner} onChange={(e) => save({ long_edit: { ...(draft.long_edit ?? { mode: "edited", hook: true }), mode: e.target.value as "edited" | "whole" } })}>
                      <option value="edited">Edited for me</option>
                      <option value="whole">Post them whole</option>
                    </select>
                    <select className="input" aria-label="Teaser up front" value={draft.long_edit?.hook === false ? "no" : "yes"} disabled={!owner || draft.long_edit?.mode === "whole"} onChange={(e) => save({ long_edit: { ...(draft.long_edit ?? { mode: "edited", hook: true }), hook: e.target.value === "yes" } })}>
                      <option value="yes">With a short teaser up front</option>
                      <option value="no">No teaser</option>
                    </select>
                  </div>
                </div>
              ) : null}
              {voiceState.data?.auto === "on" && voiceState.data.hasSample === false ? (
                <p className="hint" data-auto-voice="studio_voice">
                  {NO_RECORDING_HINT} <Link to="/voice#voice-steps">Record your voice</Link>
                </p>
              ) : null}
              <Switch label="Deeper web research" hint="Off = the brief uses the free web search only. On = Perplexity search through OpenRouter too, about $0.25 per brief, only when OpenRouter is connected." checked={draft.features.deeper_research} onChange={(v) => owner && save({ features: { ...draft.features, deeper_research: v } })} />
              <Switch label="Weekly recap email" hint={draft.upgrades?.emailDigest ? "On = Monday’s email also carries last week’s top clip, runway and what’s scheduled. Off = left out." : "Off = no Monday email. On = every Monday: last week’s top clip, runway, what’s scheduled."} checked={draft.features.weekly_recap} onChange={(v) => owner && save({ features: { ...draft.features, weekly_recap: v } })} />
            </Card>
            <Card>
              <div className="set-row">
                <div className="set-text">
                  <div className="set-label">Recycle wait per platform</div>
                  <div className="hint">An old video never goes back to the same platform inside this window.</div>
                </div>
                <div className="row">
                  <input className="input set-days" type="number" min={30} max={365} aria-label="Recycle wait in days" value={draft.recycle_cooldown_days} disabled={!owner} onChange={(e) => setDraft({ ...draft, recycle_cooldown_days: Number(e.target.value) })} onBlur={() => owner && save({ recycle_cooldown_days: draft.recycle_cooldown_days })} />
                  <span>days</span>
                </div>
              </div>
            </Card>
          </section>
        </div>

        <div className="settings-col">
          <ClipRulesCard owner={owner} />
          <SoundCard sound={draft.sound} owner={owner} onSave={save} hasSample={!!voiceState.data?.hasSample} />
          <EditingCard owner={owner} />
          <StorageSection owner={owner} />
          <CreatorSettings draft={draft} owner={owner} onSave={save} />
          <HealthSection health={health.data} onChange={(rows) => health.setData(rows)} />

          <section className="section">
            <h2>Help + people</h2>
            <Card>
              <div className="list">
                <Link to="/help/getting-started" className="list-row">
                  <div className="grow title">How the dashboard works (illustrated guide)</div>
                  <Icon name="arrow" size="sm" />
                </Link>
                <Link to="/help/reconnect-an-account" className="list-row">
                  <div className="grow title">Fix a disconnected account</div>
                  <Icon name="arrow" size="sm" />
                </Link>
              </div>
            </Card>
            <Card>
              <div className="field">
                <label htmlFor="helper">{openMode ? "Your helper" : "Helper login"}</label>
                <div className="hint">{openMode ? "Who “Email my helper” writes to. You can remove them any time." : "A second person who can log in to help. You can remove them any time."}</div>
                <div className="set-input-row">
                  <input id="helper" className="input" type="email" value={helper} onChange={(e) => setHelper(e.target.value)} disabled={!owner} placeholder="helper@example.com" />
                  <button className="btn quiet" disabled={!owner} onClick={() => save({ helper_email: helper.trim() || null })}>
                    Save
                  </button>
                  {draft.helper_email ? (
                    <button className="btn danger" disabled={!owner} onClick={() => save({ helper_email: null })}>
                      Remove
                    </button>
                  ) : null}
                </div>
              </div>
            </Card>
          </section>
        </div>
      </div>
      <HelpButton guide="settings-and-switches" />
    </div>
  );
}

// ---------- Health (section 11): every light, plain names, a How to fix link on anything not green.
// The labels and the fold live in app/lib/health.ts, shared with Home's card.

const LIGHT_WORD: Record<HealthItem["light"], string> = { green: "Working", yellow: "Needs a look", red: "Not working", grey: "Not set up" };
const STALE_WORD = "Worked when last checked";

function HealthSection({ health, onChange }: { health: HealthItem[] | null; onChange: (rows: HealthItem[]) => void }) {
  const toast = useToast();
  const { refreshCounts } = useApp();
  const [checking, setChecking] = useState(false);
  const rows = foldHealth(health);
  const bad = rows.filter((r) => r.light === "red").length;

  async function recheck() {
    setChecking(true);
    try {
      onChange(await post<HealthItem[]>("/api/settings/health/recheck"));
      // The sidebar's "All systems OK" reads the same lights; refresh it now, not in 60 s
      // (live test 25 Sep 2026: Buffer red on this list, "All systems OK" beside it).
      await refreshCounts();
      toast.ok("Checked everything.");
    } catch (e) {
      toast.bad(e);
    } finally {
      setChecking(false);
    }
  }

  return (
    <section className="section" aria-label="Connections and health">
      <div className="section-head">
        <h2>Connections + health</h2>
        <button className="btn quiet small" onClick={recheck} disabled={checking}>
          {checking ? "Checking…" : "Check everything now"}
        </button>
      </div>
      {bad ? <div className="hint">{bad === 1 ? "One thing needs you." : `${bad} things need you.`} Each red light has a How to fix link.</div> : null}
      {rows.length > 0 ? (
        <Card className="flat">
          <div className="list">
            {rows.map((h) => (
              <div key={h.name} className="list-row" data-health={h.name}>
                <Dot light={h.light} words={h.stale ? STALE_WORD : undefined} />
                <div className="grow">
                  <div className="title">{h.label}</div>
                  <div className="meta">
                    <span className={`light-word ${h.light}`} aria-hidden="true">{h.stale ? STALE_WORD : LIGHT_WORD[h.light]}</span> ·{" "}
                    {h.stale ? `${fmtDate(h.checked_at)}. Press “Check everything now” to check again.` : `${h.note} · checked ${ago(h.checked_at)}`}
                  </div>
                </div>
                {h.fix_guide && h.light !== "green" ? (
                  <Link className="btn quiet small" to={`/help/${h.fix_guide}`}>
                    How to fix
                  </Link>
                ) : null}
              </div>
            ))}
          </div>
        </Card>
      ) : (
        <Empty title="Nothing connected yet" secondary={{ to: "/settings/connections", label: "Connect Buffer" }}>
          Start with Buffer, then press Check everything now.
        </Empty>
      )}
    </section>
  );
}
