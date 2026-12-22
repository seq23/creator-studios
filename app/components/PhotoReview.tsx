// Photo posts waiting for her OK, at the top of Review (studios where photo posts do not go out on
// their own). One card per piece: its picture, where it goes, the words, Approve and No thanks.
// Nothing here posts until she taps Approve; No thanks keeps it in the Rejected bin, undoable.
import { useState } from "react";
import { post } from "../lib/api";
import { fmtDateTime } from "../lib/format";
import { useApp } from "../state";
import { useToast } from "./ui";
import { ITEM_LABEL, SOCIAL_LABEL, type SocialPostView } from "@shared/photoPosts";

export function PhotoReview({ posts, reload }: { posts: SocialPostView[]; reload: () => void | Promise<void> }) {
  const toast = useToast();
  const { refreshCounts } = useApp();
  const [busy, setBusy] = useState<string | null>(null);

  async function act(id: string, path: "approve" | "skip", done: string) {
    setBusy(id);
    try {
      await post(`/api/photos/posts/${id}/${path}`);
      toast.ok(done);
      await reload();
      void refreshCounts();
    } catch (e) {
      toast.bad(e, "That did not work. Try again.");
    } finally {
      setBusy(null);
    }
  }

  if (!posts.length) return null;
  return (
    <section className="review-photos" aria-label="Photo posts to approve">
      <h2>Photo posts to approve · {posts.length}</h2>
      <p className="hint">Made from your photos. Each one posts only after you say yes.</p>
      <ol className="photos-list">
        {posts.map((p) => (
          <li key={p.id} className="photos-card" data-photo-review={p.id}>
            {p.cover_url ? <img className="photos-cover" src={p.cover_url} alt={`${ITEM_LABEL[p.item_kind]} for ${SOCIAL_LABEL[p.platform]}`} loading="lazy" /> : null}
            <p className="photos-card-title">
              {SOCIAL_LABEL[p.platform]} · {ITEM_LABEL[p.item_kind]}
            </p>
            <p className="photos-caption">“{p.caption}”</p>
            <p className="hint">If you approve it, it goes out {fmtDateTime(p.scheduled_at)} or soon after.</p>
            <div className="photos-actions">
              <button type="button" className="btn" data-primary disabled={busy === p.id} onClick={() => void act(p.id, "approve", "Approved. It goes out at its time.")}>
                Approve
              </button>
              <button type="button" className="btn quiet" disabled={busy === p.id} onClick={() => void act(p.id, "skip", "No thanks. It will not post.")}>
                No thanks
              </button>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
