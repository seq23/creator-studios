// Clipping (owner, 11 Dec 2026; shared/clipping.ts, worker/routes/clipping.ts): paid view campaigns
// that grant clip rights in writing, the clips cut for them, and what they have earned. Shown only in
// a studio whose registry turns Clipping on (Me.clipping); that is the studio's make-up, not a Settings
// switch. Phone first: one column, 44 px targets. Money never shows 0 or $0 for a number not read or
// not known (shared/clippingView.ts).
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ESTIMATE_LABEL, fixFor } from "@shared/clipping";
import { heldWords, owedWords, usd, postWords, rateWords, rightsWords, roomWords, totalWords, viewsWords, type ClipCard, type StatCampaign } from "@shared/clippingView";
import { get, post } from "../lib/api";
import { ago } from "../lib/format";
import { useApp } from "../state";
import { Empty, HelpButton, Modal, Notice, PageHead, Skeleton, Switch, useLoad, useToast } from "../components/ui";
import { AddByLink, Ledger, Submit } from "../components/ClipBusiness";
import "../styles/clipping.css";

interface Campaign {
  id: string;
  name: string;
  campaign_url: string;
  rate_per_1k: number | null;
  cap_per_clip: number | null;
  rights_kind: string | null;
  rights_text: string;
  rights_url: string;
  disclosure: string;
  platforms: string[];
  score_why: string[];
  expected_per_day: number;
  status: "found" | "clipping" | "paused";
  is_test: number;
  rules_seen_at: string | null;
  clips_left_today: number;
  clips_left_why: string | null;
}

interface Home {
  on: boolean;
  running: boolean;
  doItForMe: boolean;
  doItForMeChosen: boolean;
  campaigns: Campaign[];
  discovery: { ran_at: string; read_count: number; kept: number; dropped_no_rights: number; unread?: number; stops: { source: string; stop: string; note: string }[] } | null;
}

type View = "campaigns" | "clips" | "submit" | "money";

/**
 * The Clipping item. In a studio whose Clipping lives in another studio (rebuild phase 5, upgrade
 * clipsLink: Porch & Party links to the host's clips studio), a card that links there and says the
 * on switch is on that studio's Clipping tab; in a studio with Clipping on, the tab itself.
 */
export function Clipping() {
  const { me } = useApp();
  if (me?.clipsLink && me.clipsStudioUrl) return <ClippingLink url={me.clipsStudioUrl} />;
  if (me && !me.clipping) return <ClippingNotSetUp />;
  return <ClippingTab />;
}

/**
 * The Clipping button is in every studio's main nav (owner, 21 Dec 2026), so a studio whose registry
 * has no Clipping yet shows this card instead of sending her Home: the button never goes nowhere.
 */
function ClippingNotSetUp() {
  return (
    <div className="page clipping" data-clipping-not-set-up>
      <PageHead title="Clipping" lede="Paid campaigns that let you clip, the clips cut for them, and what they have earned." />
      <section className="card">
        <h2 className="card-title">Clipping is not set up in this studio yet</h2>
        <p>Nothing is found, cut or posted here. Clipping is switched on in the studio's setup, not here, and this page fills in once it is.</p>
      </section>
      <HelpButton guide="clipping" />
    </div>
  );
}

function ClippingLink({ url }: { url: string }) {
  return (
    <div className="page clipping" data-clips-link>
      <PageHead title="Clipping" lede="Paid campaigns that let you clip, the clips cut for them, and what they have earned." />
      <section className="card">
        <h2 className="card-title">Clipping runs in your clips studio</h2>
        <p>Campaigns, clips, submissions and money are kept in a studio of their own, so this studio's posts stay as they are.</p>
        <p className="hint">The Clipping on switch is at the top of the clips studio's Clipping page. Nothing is found, cut or posted there until it is on.</p>
        <a className="btn block" data-primary href={`${url}/clipping`} target="_blank" rel="noreferrer">
          Open the clips studio
        </a>
      </section>
      <HelpButton guide="clipping" />
    </div>
  );
}

function ClippingTab() {
  const { me } = useApp();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const business = me?.clipBusiness === true;
  const asked = params.get("view");
  const view: View = asked === "clips" ? "clips" : asked === "money" ? "money" : asked === "submit" && business ? "submit" : "campaigns";
  const home = useLoad(() => get<Home>("/api/clipping"));
  const clips = useLoad(() => get<{ clips: ClipCard[] }>("/api/clipping/clips"));
  const [busy, setBusy] = useState<string | null>(null);

  async function act<T>(key: string, fn: () => Promise<T>, done: (r: T) => void) {
    setBusy(key);
    try {
      done(await fn());
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(null);
    }
  }

  const refresh = () =>
    act(
      "refresh",
      () => post<{ note?: string }>("/api/clipping/refresh"),
      (r) => {
        toast.ok(r.note ?? "Looking for campaigns now.");
        home.reload();
      },
    );
  const setRunning = (on: boolean) =>
    act(
      "switch",
      () => post<{ running: boolean }>("/api/clipping/switch", { on }),
      (r) => {
        toast.ok(r.running ? "Clipping is on." : "Clipping is off. Nothing is found, cut or posted until you turn it on.");
        home.reload();
      },
    );
  const setAuto = (on: boolean) =>
    act(
      "auto",
      () => post<{ doItForMe: boolean }>("/api/clipping/do-it-for-me", { on }),
      () => {
        toast.ok(on ? "Do it for me is on." : "Do it for me is off. Each clip waits for your Approve.");
        home.reload();
      },
    );

  const d = home.data;
  const waiting = clips.data?.clips.filter((c) => c.status === "draft").length ?? 0;
  const tab = (v: View, label: string) => (
    <button type="button" role="tab" aria-selected={view === v} className={view === v ? "on" : ""} onClick={() => setParams(v === "campaigns" ? {} : { view: v }, { replace: true })}>
      {label}
    </button>
  );

  return (
    <div className="page clipping">
      <PageHead title="Clipping" lede="Paid campaigns that let you clip, the clips cut for them, and what they have earned.">
        <button type="button" className="btn" data-primary onClick={refresh} disabled={busy === "refresh" || !d?.running}>
          {busy === "refresh" ? "Looking…" : "Refresh"}
        </button>
      </PageHead>

      {/* Porch & Party only (registry clipsStudio, upgrade clipsLink off): its own Clipping runs here, and the host's clips studio is one small link away. */}
      {me?.clipsStudioUrl && !me.clipsLink ? (
        <p className="hint" data-clips-studio-link>
          <a href={`${me.clipsStudioUrl}/clipping`} target="_blank" rel="noreferrer">
            Open your Clips studio
          </a>
        </p>
      ) : null}

      {home.loading && !d ? <Skeleton blocks={2} /> : null}
      {home.error ? <Notice tone="bad">{home.error instanceof Error ? home.error.message : "Clipping could not load."} Pull down to try again.</Notice> : null}

      {d ? (
        <>
          <section className="card clip-switches" aria-label="Clipping switches">
            <div data-switch="running">
              <Switch checked={d.running} onChange={setRunning} label="Clipping on" hint={d.running ? "Finding, cutting and posting are allowed." : "Off: nothing is found, cut or posted."} />
            </div>
            <div data-switch="auto">
              <Switch
                checked={d.doItForMeChosen}
                onChange={setAuto}
                label="Do it for me"
                hint={
                  !d.running
                    ? "Waits until Clipping is on: nothing runs while it is off."
                    : d.doItForMeChosen
                      ? "Clips post by themselves once every check passes (written rights, #ad first, quality, a buyer read, your content rules). A clip that fails one waits here with the reason. You can pull any back."
                      : "Off: every clip waits for your Approve."
                }
              />
            </div>
          </section>

          <DiscoveryLine d={d} />

          <div className="seg clip-tabs" role="tablist" aria-label="Clipping sections">
            {tab("campaigns", `Campaigns (${d.campaigns.length})`)}
            {tab("clips", waiting ? `Clips (${waiting})` : "Clips")}
            {business ? tab("submit", "Submit") : null}
            {tab("money", "Money")}
          </div>

          {view === "campaigns" && business ? <AddByLink onAdded={() => home.reload()} /> : null}
          {view === "campaigns" ? <Campaigns list={d.campaigns} running={d.running} onCut={() => clips.reload()} /> : null}
          {view === "clips" ? <Clips load={clips} /> : null}
          {view === "submit" ? <Submit /> : null}
          {view === "money" ? <Money /> : null}
          {view === "money" && business ? <Ledger /> : null}
        </>
      ) : null}

      <HelpButton guide="clipping" />
    </div>
  );
}

/** When the list last updated and, if it did not, why, in plain words (shared/clipping.ts CLIPPING_FIX). */
function DiscoveryLine({ d }: { d: Home }) {
  if (!d.running) return <Notice tone="warn">Clipping is switched off: nothing is looked for until you turn it on.</Notice>;
  if (!d.discovery) return <p className="hint clip-last">No look for campaigns yet. Tap Refresh to look now.</p>;
  const r = d.discovery;
  return (
    <div className="clip-last" data-discovery>
      <p className="hint">
        Last looked {ago(r.ran_at)}: {r.kept} kept of {r.read_count} read{r.dropped_no_rights ? `, ${r.dropped_no_rights} left out with no written clip rights` : ""}.
      </p>
      {r.unread ? <p className="hint" data-unread>{r.unread} {r.unread === 1 ? "campaign is" : "campaigns are"} not read yet. They are kept, not dropped, and tried again by themselves.</p> : null}
      {r.stops.map((s) => (
        <Notice key={`${s.source}-${s.stop}`} tone="warn">
          {s.note || s.stop} {fixFor(s.stop).fix}
        </Notice>
      ))}
    </div>
  );
}

function Campaigns({ list, running, onCut }: { list: Campaign[]; running: boolean; onCut: () => void }) {
  const toast = useToast();
  const [rules, setRules] = useState<{ c: Campaign; text: string; disclosure: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function cut(c: Campaign) {
    setBusy(c.id);
    try {
      await post(`/api/clipping/campaigns/${c.id}/cut`);
      toast.ok("Cutting now. The clips show under Clips in a few minutes.");
      setRules(null);
      onCut();
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(null);
    }
  }

  /** Clip it: the campaign's rules first (opening them records that they were read), then the cut. */
  async function clipIt(c: Campaign) {
    if (c.rules_seen_at) return cut(c);
    setBusy(c.id);
    try {
      const r = await post<{ rules_text: string; disclosure: string }>(`/api/clipping/campaigns/${c.id}/rules-read`);
      setRules({ c: { ...c, rules_seen_at: new Date().toISOString() }, text: r.rules_text, disclosure: r.disclosure });
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(null);
    }
  }

  if (!list.length)
    return (
      <Empty title="No campaigns yet">
        {running ? "Only campaigns that give you the right to clip, in writing, are shown. Tap Refresh to look now." : "Turn Clipping on to start finding campaigns."}
      </Empty>
    );

  return (
    <>
      <ul className="clip-list" aria-label="Campaigns">
        {list.map((c) => {
          const rights = rightsWords(c);
          const blocked = !running ? "Turn Clipping on to clip." : !rights.ok ? null : c.status === "paused" ? "This campaign is paused." : null;
          return (
            <li key={c.id} className="card clip-campaign" data-campaign={c.id}>
              <div className="clip-campaign-head">
                <h2 className="card-title">
                  {c.campaign_url ? (
                    <a href={c.campaign_url} target="_blank" rel="noreferrer">
                      {c.name}
                    </a>
                  ) : (
                    c.name
                  )}
                </h2>
                {c.is_test ? <span className="pill">TEST</span> : null}
              </div>
              <p className="clip-rate">{rateWords(c.rate_per_1k, c.cap_per_clip)}</p>
              <p className={`clip-rights ${rights.ok ? "ok" : "bad"}`} data-rights={rights.ok ? "ok" : "none"}>
                {rights.words}{" "}
                {rights.ok && c.rights_url ? (
                  <a href={c.rights_url} target="_blank" rel="noreferrer">
                    Read it
                  </a>
                ) : null}
              </p>
              <p className="clip-room" data-room={c.clips_left_today}>
                {roomWords(c.clips_left_today, c.clips_left_why)}
              </p>
              {c.score_why.length || c.expected_per_day > 0 ? (
                <p className="hint" data-why>
                  {c.expected_per_day > 0 ? `Likely about ${usd(c.expected_per_day)} a day. ` : ""}
                  {c.score_why.join(" · ")}
                </p>
              ) : null}
              {blocked ? <p className="hint">{blocked}</p> : null}
              <button type="button" className="btn block" onClick={() => clipIt(c)} disabled={!running || !rights.ok || c.status === "paused" || busy === c.id}>
                {busy === c.id ? "Starting…" : "Clip it"}
              </button>
            </li>
          );
        })}
      </ul>
      {rules ? (
        <Modal title={`${rules.c.name}: the rules`} onClose={() => setRules(null)}>
          <p className="clip-rules">{rules.text || "This campaign wrote no rules beyond its rights line."}</p>
          <p className="hint">Every post starts with {rules.disclosure || "#ad"}, as the campaign asks.</p>
          <button type="button" className="btn block" data-primary onClick={() => cut(rules.c)} disabled={busy === rules.c.id}>
            {busy === rules.c.id ? "Starting…" : "Clip it"}
          </button>
        </Modal>
      ) : null}
    </>
  );
}

function Clips({ load }: { load: ReturnType<typeof useLoad<{ clips: ClipCard[] }>> }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);

  async function run(id: string, path: string, ok: (r: { posts?: unknown[]; skipped?: { why: string }[]; pulled?: number; alreadyOut?: unknown[] }) => string) {
    setBusy(id);
    try {
      const r = await post<{ posts?: unknown[]; skipped?: { why: string }[]; pulled?: number; alreadyOut?: unknown[] }>(path, {});
      toast.ok(ok(r));
      load.reload();
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(null);
    }
  }

  if (load.loading && !load.data) return <Skeleton blocks={2} />;
  if (load.error) return <Notice tone="bad">The clips could not load. Pull down to try again.</Notice>;
  const list = load.data?.clips ?? [];
  if (!list.length) return <Empty title="No clips yet">Tap Clip it on a campaign. Its clips show here in a few minutes.</Empty>;

  return (
    <ul className="clip-list" aria-label="Clips">
      {list.map((c) => {
        const held = heldWords(c);
        const auto = c.auto_outcome === "posted" && !c.pulled_back_at;
        return (
          <li key={c.id} className="card clip-card" data-clip={c.id} data-status={c.status}>
            {c.media_url ? (
              <video src={c.media_url} poster={c.cover_url ?? undefined} controls playsInline preload="none" aria-label="Play this clip" />
            ) : (
              <div className="clip-gone">No video yet</div>
            )}
            <div className="clip-card-body">
              <p className="hint">{c.campaign}</p>
              <h2 className="card-title">{c.hook_text}</h2>
              {held ? (
                <Notice tone="warn">
                  <strong>Held.</strong> {held}
                </Notice>
              ) : null}
              {c.status === "draft" ? (
                <button
                  type="button"
                  className="btn block"
                  data-primary
                  onClick={() =>
                    run(c.id, `/api/clipping/clips/${c.id}/approve`, (r) =>
                      r.posts?.length
                        ? `Approved: ${r.posts.length} post${r.posts.length === 1 ? "" : "s"} going out through Buffer.`
                        : `Approved, nothing went out: ${r.skipped?.[0]?.why ?? "no channel had room"}`,
                    )
                  }
                  disabled={busy === c.id}
                >
                  {busy === c.id ? "Approving…" : "Approve"}
                </button>
              ) : auto ? (
                <>
                  <p className="clip-status">Posted by Do it for me.</p>
                  <button
                    type="button"
                    className="btn quiet block"
                    onClick={() => run(c.id, `/api/clipping/clips/${c.id}/pull-back`, (r) => (r.pulled ? "Pulled back. It waits here for your Approve." : "Already out: it could not be pulled back."))}
                    disabled={busy === c.id}
                  >
                    {busy === c.id ? "Pulling back…" : "Pull back"}
                  </button>
                </>
              ) : (
                <p className="clip-status">{c.pulled_back_at ? "Pulled back." : "Approved: going out through Buffer."}</p>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function Money() {
  const stats = useLoad(() => get<{ label: string; campaigns: StatCampaign[] }>("/api/clipping/stats"));
  if (stats.loading && !stats.data) return <Skeleton blocks={2} />;
  if (stats.error || !stats.data) return <Notice tone="bad">The money view could not load, so nothing is shown rather than a guess. Pull down to try again.</Notice>;
  const total = totalWords(stats.data.campaigns);
  return (
    <div className="clip-money">
      <div className="card clip-total" data-total>
        <p className="card-label">Owed to you, all campaigns</p>
        <p className="clip-total-figure">{total.owed}</p>
        {total.note ? <p className="hint">{total.note}</p> : null}
        <p className="hint">{stats.data.label || ESTIMATE_LABEL}</p>
      </div>
      {stats.data.campaigns.length ? (
        <ul className="clip-list" aria-label="Money per campaign">
          {stats.data.campaigns.map((k) => {
            const posts = k.clips.reduce((n, c) => n + c.posts.length, 0);
            return (
              <li key={k.id} className="card clip-money-campaign" data-money={k.id}>
                <h2 className="card-title">
                  {k.name} {k.is_test ? <span className="pill">TEST</span> : null}
                </h2>
                <p className="hint">{rateWords(k.rate_per_1k, null)}</p>
                <dl className="clip-figures">
                  <div>
                    <dt>Views</dt>
                    <dd data-views>{viewsWords(k.views, k.unread, posts)}</dd>
                  </div>
                  <div>
                    <dt>Owed</dt>
                    <dd data-owed>{owedWords(k.owed, k.rate_per_1k, k.unread, posts)}</dd>
                  </div>
                </dl>
                <ul className="clip-posts">
                  {k.clips.flatMap((c) =>
                    c.posts.map((p) => {
                      const w = postWords(p);
                      return (
                        <li key={p.post_id}>
                          <span>
                            {c.hook} · {p.platform}
                          </span>
                          <span>
                            {w.views} · {w.owed}
                          </span>
                        </li>
                      );
                    }),
                  )}
                </ul>
              </li>
            );
          })}
        </ul>
      ) : (
        <Empty title="Nothing posted yet">Money shows here once a campaign clip has gone out and its views are read.</Empty>
      )}
    </div>
  );
}
