// Settings for a creator who does a little of everything (21 Dec 2026): how brands pay her (printed on
// her invoices), Keep my originals, the YouTube category and the words the studio uses. Every change
// is one save through /api/settings; the owner only (the server checks again).
import { useEffect, useState } from "react";
import type { SettingsShape } from "@shared/types";
import { PAY_HOW_MAX, YOUTUBE_CATEGORIES } from "@shared/creatorSettings";
import { RAW_RETENTION_DAYS } from "@shared/constants";
import { Card, Switch } from "./ui";

export function CreatorSettings({ draft, owner, onSave }: { draft: SettingsShape; owner: boolean; onSave: (p: Partial<SettingsShape>) => void | Promise<void> }) {
  const [pay, setPay] = useState(draft.pay_how ?? "");
  useEffect(() => setPay(draft.pay_how ?? ""), [draft.pay_how]);
  const changed = pay.trim() !== (draft.pay_how ?? "");
  return (
    <section className="section" aria-label="Getting paid and your files" data-creator-settings>
      <h2>Getting paid and your files</h2>
      <Card>
        <div className="field">
          <label htmlFor="pay-how">How brands pay me</label>
          <div className="hint">Printed at the bottom of every invoice you make, for example “Zelle: you@example.com” or your bank details. Only you and anyone you invite see it here.</div>
          <textarea id="pay-how" className="input" rows={3} maxLength={PAY_HOW_MAX} value={pay} onChange={(e) => setPay(e.target.value)} disabled={!owner} placeholder="Zelle, PayPal or bank details" />
          <div className="set-input-row">
            <span className="hint">{pay.length} of {PAY_HOW_MAX} letters</span>
            <button className="btn quiet" disabled={!owner || !changed} onClick={() => onSave({ pay_how: pay.trim() })}>
              Save
            </button>
          </div>
        </div>
      </Card>
      <Card>
        <Switch
          label="Keep my originals"
          hint={`On = the photos and videos you dump stay in your own storage and are never cleared, and you get no clear-out emails. Off = they clear ${RAW_RETENTION_DAYS} days after your clips are made, after two emails to warn you. Files on the shared storage always follow its shorter rule.`}
          checked={draft.keep_originals !== false}
          onChange={(v) => owner && onSave({ keep_originals: v })}
        />
      </Card>
      <Card>
        <div className="set-row">
          <div className="set-text">
            <div className="set-label">YouTube category</div>
            <div className="hint">The category YouTube files your videos under. Change it any time; videos already posted keep theirs.</div>
          </div>
          <select className="input" aria-label="YouTube category" value={draft.youtube_category ?? "26"} disabled={!owner} onChange={(e) => onSave({ youtube_category: e.target.value })}>
            {YOUTUBE_CATEGORIES.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
        <div className="set-row">
          <div className="set-text">
            <div className="set-label">Words I use</div>
            <div className="hint">Creator words say “a few facts about you”, “rate card” and “Brand Brain”. Business words say “business”, “price list” and “Client Brain”.</div>
          </div>
          <select className="input" aria-label="Words I use" value={draft.wording ?? "business"} disabled={!owner} onChange={(e) => onSave({ wording: e.target.value as "business" | "creator" })}>
            <option value="business">Business words</option>
            <option value="creator">Creator words</option>
          </select>
        </div>
      </Card>
    </section>
  );
}
