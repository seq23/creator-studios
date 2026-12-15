// Clipping as a business (Creator Studio rebuild phase 5, upgrade clipBusiness; worker/lib/clipBusiness.ts):
// add a campaign by its link from any marketplace, the Submit list of posted campaign clips with her
// own Mark submitted, and the earnings ledger in Money. The studio never reads a marketplace for
// these, never submits for her and never holds or moves a payout. Phone first: one column.
import { useState } from "react";
import { usd } from "@shared/clippingView";
import { del, get, post } from "../lib/api";
import { ago } from "../lib/format";
import { Empty, Modal, Notice, Skeleton, useLoad, useToast } from "./ui";

interface SubmissionRow {
  post_id: string;
  campaign_id: string;
  campaign: string;
  campaign_url: string;
  marketplace: string;
  hook: string;
  platform: string;
  url: string | null;
  posted_at: string | null;
  views: number | null;
  read_at: string | null;
  status: "waiting" | "submitted";
  submitted_at: string | null;
}

interface LedgerCampaign {
  id: string;
  name: string;
  is_test: boolean;
  estimate: number | null;
  unread: number;
  paid: number;
  payouts: { id: string; amount_usd: number; paid_on: string; note: string }[];
}

/** Add a campaign by its link: any marketplace. The written rights line is still required. */
export function AddByLink({ onAdded }: { onAdded: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const blank = { campaign_url: "", name: "", rate_per_1k: "", cap_per_clip: "", source_url: "", rights_kind: "campaign_grant", rights_text: "", rights_url: "" };
  const [f, setF] = useState(blank);
  const set = (k: keyof typeof blank) => (e: { target: { value: string } }) => setF((cur) => ({ ...cur, [k]: e.target.value }));

  async function save() {
    setBusy(true);
    try {
      const r = await post<{ marketplace: string }>("/api/clipping/campaigns/link", { ...f, rate_per_1k: f.rate_per_1k || undefined, cap_per_clip: f.cap_per_clip || undefined });
      toast.ok(`Added from ${r.marketplace}.`);
      setF(blank);
      setOpen(false);
      onAdded();
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className="btn block" data-add-campaign onClick={() => setOpen(true)}>
        Add a campaign by its link
      </button>
      {open ? (
        <Modal title="Add a campaign by its link" onClose={() => setOpen(false)}>
          <p className="hint">Paste the campaign's page from any marketplace. Nothing is read from that site: you fill in what it says.</p>
          <label className="field">
            <span>Campaign link</span>
            <input type="url" inputMode="url" placeholder="https://" value={f.campaign_url} onChange={set("campaign_url")} data-field="campaign_url" />
          </label>
          <label className="field">
            <span>Name (optional)</span>
            <input value={f.name} onChange={set("name")} maxLength={120} />
          </label>
          <label className="field">
            <span>Pay per 1,000 views, in dollars (optional)</span>
            <input inputMode="decimal" value={f.rate_per_1k} onChange={set("rate_per_1k")} />
          </label>
          <label className="field">
            <span>Most it pays per clip (optional)</span>
            <input inputMode="decimal" value={f.cap_per_clip} onChange={set("cap_per_clip")} />
          </label>
          <label className="field">
            <span>Link to the video you will clip (optional)</span>
            <input type="url" inputMode="url" placeholder="https://" value={f.source_url} onChange={set("source_url")} />
          </label>
          <label className="field">
            <span>Who gives you the right to clip</span>
            <select className="input" value={f.rights_kind} onChange={set("rights_kind")}>
              <option value="campaign_grant">The campaign, in writing</option>
              <option value="own_content">It is my own content</option>
            </select>
          </label>
          <label className="field">
            <span>The campaign's words that say you may clip</span>
            <textarea rows={3} maxLength={1000} value={f.rights_text} onChange={set("rights_text")} data-field="rights_text" />
          </label>
          <label className="field">
            <span>Where those words are (optional link)</span>
            <input type="url" inputMode="url" placeholder="https://" value={f.rights_url} onChange={set("rights_url")} />
          </label>
          <button type="button" className="btn block" data-primary disabled={busy || !f.campaign_url.trim()} onClick={save}>
            {busy ? "Adding…" : "Add campaign"}
          </button>
        </Modal>
      ) : null}
    </>
  );
}

/** Posted campaign clips, where to submit each, and her own mark. The studio does not submit for her. */
export function Submit() {
  const toast = useToast();
  const load = useLoad(() => get<{ note: string; rows: SubmissionRow[] }>("/api/clipping/submissions"));
  const [busy, setBusy] = useState<string | null>(null);
  async function mark(r: SubmissionRow, status: "waiting" | "submitted") {
    setBusy(r.post_id);
    try {
      await post(`/api/clipping/submissions/${r.post_id}`, { status });
      toast.ok(status === "submitted" ? "Marked submitted." : "Back to waiting.");
      load.reload();
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(null);
    }
  }
  if (load.loading && !load.data) return <Skeleton blocks={2} />;
  if (load.error || !load.data) return <Notice tone="bad">The submit list could not load. Pull down to try again.</Notice>;
  const waiting = load.data.rows.filter((r) => r.status === "waiting").length;
  return (
    <div className="clip-submit" data-submit>
      <p className="hint">{load.data.note}</p>
      {load.data.rows.length ? (
        <>
          <p className="hint">{waiting ? `${waiting} posted ${waiting === 1 ? "clip waits" : "clips wait"} for you to submit.` : "Every posted clip is marked submitted."}</p>
          <ul className="clip-list" aria-label="Posted clips to submit">
            {load.data.rows.map((r) => (
              <li key={r.post_id} className="card" data-submission={r.post_id} data-status={r.status}>
                <h2 className="card-title">{r.hook}</h2>
                <p className="hint">
                  {r.campaign} · {r.platform}
                  {r.posted_at ? ` · posted ${ago(r.posted_at)}` : ""}
                </p>
                <p data-views>{r.views == null ? "Views not read yet" : `${r.views.toLocaleString()} views${r.read_at ? `, read ${ago(r.read_at)}` : ""}`}</p>
                <div className="row">
                  {r.url ? (
                    <a className="btn small" href={r.url} target="_blank" rel="noreferrer">
                      Open the post
                    </a>
                  ) : null}
                  {r.campaign_url ? (
                    <a className="btn small" href={r.campaign_url} target="_blank" rel="noreferrer">
                      Submit on {r.marketplace || "the campaign"}
                    </a>
                  ) : null}
                </div>
                {r.status === "submitted" ? (
                  <button type="button" className="btn quiet block" disabled={busy === r.post_id} onClick={() => mark(r, "waiting")}>
                    Submitted{r.submitted_at ? ` ${ago(r.submitted_at)}` : ""} · Undo
                  </button>
                ) : (
                  <button type="button" className="btn block" data-primary disabled={busy === r.post_id} onClick={() => mark(r, "submitted")}>
                    Mark submitted
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <Empty title="Nothing posted yet">Clips show here once they post for a campaign, with a link to submit each one.</Empty>
      )}
    </div>
  );
}

/** The ledger: the estimate from the views read beside the payouts she recorded. */
export function Ledger() {
  const toast = useToast();
  const load = useLoad(() => get<{ label: string; line: string; estimate: number | null; unread: number; paid: number; campaigns: LedgerCampaign[] }>("/api/clipping/ledger"));
  const [adding, setAdding] = useState<LedgerCampaign | null>(null);
  const [f, setF] = useState({ amount_usd: "", paid_on: new Date().toISOString().slice(0, 10), note: "" });
  const [busy, setBusy] = useState(false);
  async function save() {
    if (!adding) return;
    setBusy(true);
    try {
      await post("/api/clipping/payouts", { campaign_id: adding.id, ...f });
      toast.ok("Payout recorded.");
      setAdding(null);
      setF({ amount_usd: "", paid_on: new Date().toISOString().slice(0, 10), note: "" });
      load.reload();
    } catch (e) {
      toast.bad(e);
    } finally {
      setBusy(false);
    }
  }
  async function remove(id: string) {
    try {
      await del(`/api/clipping/payouts/${id}`);
      toast.ok("Payout taken out.");
      load.reload();
    } catch (e) {
      toast.bad(e);
    }
  }
  if (load.loading && !load.data) return <Skeleton blocks={1} />;
  if (load.error || !load.data) return <Notice tone="bad">The earnings ledger could not load, so nothing is shown rather than a guess. Pull down to try again.</Notice>;
  const d = load.data;
  return (
    <section className="clip-ledger" aria-label="Earnings ledger" data-ledger>
      <h2>Earnings ledger</h2>
      <div className="card">
        <dl className="clip-figures">
          <div>
            <dt>Estimate</dt>
            <dd data-estimate>{d.estimate == null ? "Unknown" : d.estimate === 0 && d.unread ? "Views not read yet" : d.unread ? `${usd(d.estimate)} so far` : usd(d.estimate)}</dd>
          </div>
          <div>
            <dt>Paid to you</dt>
            <dd data-paid>{d.paid > 0 ? usd(d.paid) : "None recorded yet"}</dd>
          </div>
        </dl>
        <p className="hint">{d.label}</p>
        <p className="hint">{d.line}</p>
      </div>
      {d.campaigns.length ? (
        <ul className="clip-list" aria-label="Ledger per campaign">
          {d.campaigns.map((k) => (
            <li key={k.id} className="card" data-ledger-campaign={k.id}>
              <h3 className="card-title">
                {k.name} {k.is_test ? <span className="pill">TEST</span> : null}
              </h3>
              <p className="hint">
                Estimate {k.estimate == null ? "unknown (no pay rate written down)" : k.estimate === 0 && k.unread ? "waits for views to be read" : usd(k.estimate)}
                {k.unread ? ` · ${k.unread} ${k.unread === 1 ? "post" : "posts"} not read yet` : ""} · {k.paid > 0 ? `paid ${usd(k.paid)}` : "no payout recorded"}
              </p>
              {k.payouts.length ? (
                <ul className="clip-posts">
                  {k.payouts.map((p) => (
                    <li key={p.id}>
                      <span>
                        {p.paid_on} · {usd(p.amount_usd)}
                        {p.note ? ` · ${p.note}` : ""}
                      </span>
                      <button type="button" className="btn small quiet" onClick={() => remove(p.id)} aria-label={`Take out the payout of ${usd(p.amount_usd)} on ${p.paid_on}`}>
                        Take out
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
              <button type="button" className="btn small" onClick={() => setAdding(k)}>
                Record a payout
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <Empty title="Nothing to record yet">Campaigns show here once a clip has posted or you record a payout.</Empty>
      )}
      {adding ? (
        <Modal title={`Record a payout from ${adding.name}`} onClose={() => setAdding(null)}>
          <label className="field">
            <span>Amount you were paid, in dollars</span>
            <input inputMode="decimal" value={f.amount_usd} onChange={(e) => setF({ ...f, amount_usd: e.target.value })} data-field="amount_usd" />
          </label>
          <label className="field">
            <span>Day you were paid</span>
            <input type="date" value={f.paid_on} onChange={(e) => setF({ ...f, paid_on: e.target.value })} />
          </label>
          <label className="field">
            <span>Note (optional)</span>
            <input maxLength={200} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
          </label>
          <button type="button" className="btn block" data-primary disabled={busy || !f.amount_usd} onClick={save}>
            {busy ? "Saving…" : "Record it"}
          </button>
        </Modal>
      ) : null}
    </section>
  );
}
