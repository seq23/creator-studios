"""Clipping discovery (owner, 11 Dec 2026: "i need a discovery engine that refreshes and shwos me good
clipping opps im not going to search for them myself"). Daily, plus the tab's Refresh button.

Reads ONE marketplace's public pages (the spec names it; shared/clipping.ts CONTENT_REWARDS):
robots.txt first (a disallowed list page is a named stop, never read), the public campaign list, and
the terms page that carries the written licence. Never /api/, never Whop, never a page behind a bot
checkpoint. A campaign is kept only when:
  - the licence sentence is on the terms page read in this run, word for word (quote_is_in_source,
    the mirror of shared/clipping.ts quoteIsInSource), and
  - the free model reads the campaign's own text as providing footage to clip, quoting the words
    that say so, and that quote is found word for word in the campaign's text, and
  - the source link the model picks is one of the links actually in that text.
A model that cannot be reached keeps nothing (MODEL_UNAVAILABLE): unsure is never "rights granted".
Models: jobs/ai.py only (OpenRouter free models, then the studio's Workers AI share). $0.
Logs show step names and counts only.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.robotparser
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))

# One run a day per studio (plus the Refresh button and up to three retries the same day): small batches,
# each asked of the named free models in turn. A model that is gone is skipped for the whole job, so four
# batches rarely cost more than ten calls; sixteen is the cap.
os.environ.setdefault("OPENROUTER_JOB_BUDGET", "16")

import ai as A  # noqa: E402
from common import Job, _http, log, run  # noqa: E402

READ_TOP = 20  # campaigns the model reads per run, best paying first
BATCH = 5  # campaigns per model call: a small free model answers five reliably, twenty it does not (bench 21 Dec 2026)
READ_SECONDS = 720  # no new batch starts after this: the rest stay "not read yet" and what was read is still reported
PAUSE_S = 1.0  # between page reads (polite)
_URL = re.compile(r"https://[^\s\"'<>)\]]+")


def quote_is_in_source(quote: str, source: str) -> bool:
    """Mirror of shared/clipping.ts quoteIsInSource: whitespace and curly quotes normalised, nothing else."""

    def norm(s: str) -> str:
        s = s.replace("‘", "'").replace("’", "'").replace("“", '"').replace("”", '"')
        return re.sub(r"\s+", " ", s).strip().lower()

    q = norm(quote or "")
    return len(q) >= 12 and q in norm(source or "")


def flight_text(html: str) -> str:
    """The page's embedded data (Next.js flight chunks), decoded to plain JSON text."""
    out = []
    for c in re.findall(r'self\.__next_f\.push\(\[1,"(.*?)"\]\)', html, re.S):
        try:
            out.append(json.loads('"' + c + '"'))
        except ValueError:
            continue
    return "".join(out)


def parse_listing(html: str) -> list[dict[str, Any]]:
    """Every {"campaign": {...}} card on the public list, once each, CPM campaigns only."""
    text = flight_text(html)
    dec = json.JSONDecoder()
    seen: dict[str, dict[str, Any]] = {}
    for m in re.finditer(r'\{\s*"campaign"\s*:\s*\{', text):
        try:
            obj, _ = dec.raw_decode(text, m.start())
        except ValueError:
            continue
        c = obj.get("campaign") if isinstance(obj, dict) else None
        if not isinstance(c, dict) or not c.get("id") or c.get("type") != "cpm":
            continue
        seen.setdefault(str(c["id"]), c)
    return list(seen.values())


def page_text(html: str) -> str:
    """The whole visible text of a page (no length cut: the licence line may sit far down)."""
    import html as _html

    t = re.sub(r"(?is)<(script|style|noscript)[^>]*>.*?</\1>", " ", html or "")
    return re.sub(r"\s+", " ", _html.unescape(re.sub(r"(?s)<[^>]+>", " ", t))).strip()


def _flight_str(v: Any) -> str:
    """A flight-data string: a leading "$" is sent as "$$"."""
    s = str(v or "")
    return s[1:] if s.startswith("$$") else s


def _num(v: Any) -> float | None:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def card_facts(c: dict[str, Any]) -> dict[str, Any]:
    """The numbers ranking needs, straight from the card (no guessing a missing one)."""
    cap = _num(c.get("maxPayoutCents"))
    return {
        "external_id": str(c["id"]),
        "name": _flight_str(c.get("title"))[:120],
        "brand": _flight_str(c.get("brand"))[:80],
        "rate_per_1k": _num(c.get("payoutSortRaw")),
        "cap_per_clip": cap / 100 if cap and cap > 0 else None,
        "budget_total": _num(c.get("budgetTotalRaw")),
        "budget_left": _num(c.get("availableBudgetRaw")),
        "competitors": int(c["creatorCountRaw"]) if isinstance(c.get("creatorCountRaw"), int) else None,
        "platforms": [p for p in (c.get("platforms") or []) if p in ("tiktok", "instagram", "youtube")],
        "rules_text": _flight_str(c.get("description"))[:8000],
        "needs_application": c.get("requiresApplication") is True,
    }


def links_in(text: str) -> list[str]:
    return list(dict.fromkeys(u.rstrip(".,;") for u in _URL.findall(text or "")))


def worth_reading(f: dict[str, Any]) -> float:
    """Order for the model's reading: rate x budget left (both must exist)."""
    return (f["rate_per_1k"] or 0) * min(f["budget_left"] or 0, 50_000)


SYSTEM = (
    "You read paid clipping campaigns for a short-video clipper. For each campaign, decide from its own "
    "text whether the brand provides footage to clip (links to its videos, channel or stream, or says "
    "to clip its content). Quote the exact words from the campaign text that show it (copy them "
    "character for character, at least 4 words), or an empty string when it does not. Pick the one "
    "link from the text that is the footage to clip (empty when none). Rate how well it fits the "
    "clipper's niche from 0 to 1 (0.5 when the niche is not given). Answer with JSON only: "
    '{"campaigns":[{"id":"...","footage_quote":"...","source_url":"...","niche_fit":0.0}]}'
)


def read_batch(spec: dict[str, Any], batch: list[dict[str, Any]], ask: Callable[..., tuple[str | None, str]] = A.ask_openrouter) -> dict[str, dict[str, Any]] | None:
    """The model's reading of one small batch, per campaign id, or None when no model gave an answer that
    checks out: JSON, a campaigns list, every entry a campaign of THIS batch, at least one answered."""
    niche = spec.get("niche") or {}
    ids = {f["external_id"] for f in batch}
    items = [{"id": f["external_id"], "name": f["name"], "text": f["rules_text"][:900]} for f in batch]
    user = json.dumps({"niche": niche, "campaigns": items}, ensure_ascii=False)
    payload = {"messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": user}], "max_tokens": 1500, "temperature": 0}

    def usable(text: str) -> bool:
        data = A.first_json(text)
        rows = data.get("campaigns") if data else None
        return isinstance(rows, list) and bool(rows) and all(isinstance(r, dict) and str(r.get("id")) in ids for r in rows)

    text, _model = ask(spec.get("llm_key"), lambda model: {**payload, "model": model}, A.models_for("clip_discover"), "clip_discover", usable=usable)
    if not text or not usable(text):
        return None
    return {str(r.get("id")): r for r in A.first_json(text)["campaigns"]}


def read_with_model(spec: dict[str, Any], facts: list[dict[str, Any]], ask: Callable[..., tuple[str | None, str]] = A.ask_openrouter, clock: Callable[[], float] = time.monotonic) -> tuple[dict[str, dict[str, Any]], list[dict[str, Any]]]:
    """(reading per campaign id, campaigns not read yet). A campaign the model skipped, or whose batch no
    model answered, is NOT READ: it is never counted as read and never dropped (retried later the same day)."""
    reading: dict[str, dict[str, Any]] = {}
    unread: list[dict[str, Any]] = []
    started = clock()
    for i in range(0, len(facts), BATCH):
        batch = facts[i : i + BATCH]
        if clock() - started >= READ_SECONDS:
            unread.extend(batch)
            continue
        got = read_batch(spec, batch, ask)
        if got is None:
            unread.extend(batch)
            continue
        reading.update(got)
        unread.extend(f for f in batch if f["external_id"] not in got)
    return reading, unread


def judge(facts: list[dict[str, Any]], reading: dict[str, dict[str, Any]], grant: str, terms_url: str, campaign_base: str) -> tuple[list[dict[str, Any]], int]:
    """Code keeps a campaign only when the model's quote and link are really in its text."""
    kept: list[dict[str, Any]] = []
    dropped = 0
    for f in facts:
        r = reading.get(f["external_id"]) or {}
        quote = str(r.get("footage_quote") or "")
        src = str(r.get("source_url") or "")
        if not quote_is_in_source(quote, f["rules_text"]) or src not in links_in(f["rules_text"]):
            dropped += 1
            continue
        fit = r.get("niche_fit")
        kept.append(
            {
                **{k: v for k, v in f.items() if k != "needs_application"},
                "campaign_url": campaign_base + f["external_id"],
                "source_url": src,
                "niche_fit": max(0.0, min(1.0, float(fit))) if isinstance(fit, (int, float)) and not isinstance(fit, bool) else None,
                "rights_kind": "campaign_grant",
                "rights_text": grant,
                "rights_url": terms_url,
                "footage_quote": quote[:300],
                "needs_application": f["needs_application"],
            }
        )
    return kept, dropped


def discover(spec: dict[str, Any], get: Callable[[str], tuple[int, str]] = lambda u: _http(u, timeout=45), ask: Callable[..., Any] = A.ask_openrouter, pause: float = PAUSE_S) -> dict[str, Any]:
    m = spec["marketplace"]
    origin, list_url = m["origin"], m["origin"] + m["listPath"]
    out: dict[str, Any] = {"marketplace": m["marketplace"], "read_count": 0, "campaigns": [], "dropped_no_rights": 0, "stops": []}

    def stop(code: str, note: str) -> dict[str, Any]:
        out["stops"].append({"source": m["marketplace"], "stop": code, "note": note})
        log("clip_discover.stop", stop=code)
        return out

    status, robots = get(origin + "/robots.txt")
    rp = urllib.robotparser.RobotFileParser()
    rp.parse(robots.splitlines() if status == 200 else [])
    if status != 200 or not rp.can_fetch("*", list_url) or not rp.can_fetch("*", m["termsUrl"]):
        return stop("ROBOTS_DISALLOW", "The marketplace's robots.txt could not be read or no longer allows its campaign list, so it was not read.")
    time.sleep(pause)
    status, html = get(list_url)
    cards = parse_listing(html) if status == 200 else []
    out["read_count"] = len(cards)
    if not cards:
        return stop("LIST_UNREADABLE", f"The campaign list answered {status} with no campaigns we could read.")
    time.sleep(pause)
    status, terms = get(m["termsUrl"])
    if status != 200 or not quote_is_in_source(m["grant"], page_text(terms)):
        out["dropped_no_rights"] = len(cards)
        return stop("TERMS_CHANGED", "The marketplace's licence sentence is no longer on its terms page, so no campaign is shown until it is checked again.")
    facts = [card_facts(c) for c in cards]
    # Open to clip now: paid per view, budget left, a platform we post to, and no application to wait on.
    open_ = [f for f in facts if (f["rate_per_1k"] or 0) > 0 and (f["budget_left"] or 0) >= 5 and f["platforms"] and not f["needs_application"]]
    out["seen_ids"] = [f["external_id"] for f in facts]
    open_.sort(key=worth_reading, reverse=True)
    top = open_[:READ_TOP]
    reading, unread = read_with_model(spec, top, ask)
    out["unread"] = len(unread)
    out["unread_ids"] = [f["external_id"] for f in unread]
    if unread and not reading:
        return stop("MODEL_UNAVAILABLE", "No free model could read the campaigns just now, so none was kept and none was thrown away. They are kept and tried again later.")
    read_facts = [f for f in top if f["external_id"] in reading]
    kept, dropped = judge(read_facts, reading, m["grant"], m["termsUrl"], origin + m["campaignPath"])
    out["campaigns"], out["dropped_no_rights"] = kept, dropped
    log("clip_discover.done", read=len(cards), open=len(open_), kept=len(kept), dropped=dropped, unread=len(unread))
    if unread:
        out["stops"].append({"source": m["marketplace"], "stop": "SOME_UNREAD", "note": f"{len(unread)} campaign(s) could not be read by a free model yet. They are kept and tried again later."})
    if not kept and not unread:
        stop("NOTHING_FOUND", "Campaigns were read, but none showed footage to clip with its link in its own text.")
    return out


def main(job: Job, spec: dict[str, Any]) -> dict[str, Any]:
    job.progress("reading", 0, 1)
    return discover(spec)


if __name__ == "__main__":
    run(main)
