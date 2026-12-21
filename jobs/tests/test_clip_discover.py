"""Clipping discovery (jobs/clip_discover.py): only campaigns whose written rights are really on the
page are kept; robots, terms and model outages end in a named stop with nothing kept."""
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import clip_discover as D  # noqa: E402

GRANT = "Where a Brand provides footage or assets for a Campaign, the Brand grants you a limited, revocable, non-exclusive license to use that footage only to create and post the Campaign’s Clip."
M = {"marketplace": "content_rewards", "origin": "https://cr.test", "listPath": "/c/discover", "campaignPath": "/c/campaigns/", "termsUrl": "https://cr.test/terms", "grant": GRANT}


def card(i, desc, rate=1.0, left=5000.0, kind="cpm", title=None):
    return {"campaign": {"id": f"c{i}", "title": title or f"Campaign {i}", "brand": "B", "type": kind, "payoutSortRaw": rate, "maxPayoutCents": 50000,
                         "availableBudgetRaw": left, "budgetTotalRaw": 10000, "creatorCountRaw": 40, "platforms": ["tiktok", "youtube"], "description": desc}}


def listing(cards):
    flight = json.dumps({"state": {"data": cards}})
    return '<html><script>self.__next_f.push([1,' + json.dumps(flight) + '])</script></html>'


GOOD = "Get paid to clip the podcast. Clip from here: https://www.youtube.com/@goodshow"
CARDS = [card(1, GOOD, title="$$5,000 Good Show"), card(2, "Clip our stuff, links in the server."), card(3, "Clip this: https://www.youtube.com/@other", kind="flat"), card(4, "No budget https://x.test/a", left=1)]
TERMS = "<html><p>17.1 Brand footage to you. " + GRANT.replace("’", "&#x27;") + "</p></html>"
ROBOTS = "User-Agent: *\nAllow: /\nDisallow: /api/\n"


class Pages:
    def __init__(self, **over):
        self.pages = {"https://cr.test/robots.txt": ROBOTS, "https://cr.test/c/discover": listing(CARDS), "https://cr.test/terms": TERMS, **over}
        self.asked = []

    def get(self, url):
        self.asked.append(url)
        v = self.pages.get(url)
        return (200, v) if v is not None else (404, "")


def honest(key, payload_for, models, kind, usable=None):
    items = json.loads(payload_for("m")["messages"][1]["content"])["campaigns"]
    out = []
    for it in items:
        links = D.links_in(it["text"])
        out.append({"id": it["id"], "footage_quote": "Get paid to clip the podcast" if links else "", "source_url": links[0] if links else "", "niche_fit": 0.8})
    return json.dumps({"campaigns": out}), "free"


def run(pages, ask=honest):
    return D.discover({"marketplace": M, "llm_key": None, "niche": {}}, get=pages.get, ask=ask, pause=0)


class Discover(unittest.TestCase):
    def test_keeps_only_a_campaign_with_footage_and_its_link_in_its_own_text(self):
        r = run(Pages())
        self.assertEqual([c["external_id"] for c in r["campaigns"]], ["c1"])
        c = r["campaigns"][0]
        self.assertEqual((c["rights_kind"], c["rights_text"], c["rights_url"]), ("campaign_grant", GRANT, "https://cr.test/terms"))
        self.assertEqual(c["source_url"], "https://www.youtube.com/@goodshow")
        self.assertEqual(c["campaign_url"], "https://cr.test/c/campaigns/c1")
        self.assertEqual(c["name"], "$5,000 Good Show")
        self.assertEqual(r["stops"], [])

    def test_never_reads_the_api_or_anything_but_robots_list_and_terms(self):
        p = Pages()
        run(p)
        self.assertEqual(p.asked, ["https://cr.test/robots.txt", "https://cr.test/c/discover", "https://cr.test/terms"])

    def test_robots_disallowing_the_list_is_a_named_stop_and_the_list_is_never_read(self):
        p = Pages(**{"https://cr.test/robots.txt": "User-Agent: *\nDisallow: /c/\n"})
        r = run(p)
        self.assertEqual([s["stop"] for s in r["stops"]], ["ROBOTS_DISALLOW"])
        self.assertNotIn("https://cr.test/c/discover", p.asked)
        self.assertEqual(r["campaigns"], [])

    def test_robots_unreadable_is_a_stop_not_permission(self):
        r = run(Pages(**{"https://cr.test/robots.txt": None}))
        self.assertEqual([s["stop"] for s in r["stops"]], ["ROBOTS_DISALLOW"])

    def test_terms_without_the_licence_sentence_keeps_nothing(self):
        r = run(Pages(**{"https://cr.test/terms": "<p>17.1 We changed this.</p>"}))
        self.assertEqual(r["campaigns"], [])
        self.assertEqual([s["stop"] for s in r["stops"]], ["TERMS_CHANGED"])
        self.assertEqual(r["dropped_no_rights"], r["read_count"])

    def test_no_model_keeps_nothing(self):
        r = run(Pages(), ask=lambda *a, **k: (None, ""))
        self.assertEqual(r["campaigns"], [])
        self.assertEqual([s["stop"] for s in r["stops"]], ["MODEL_UNAVAILABLE"])
        # 21 Dec 2026: an outage threw every campaign away as "no rights". Now they are not read yet, none dropped.
        self.assertEqual((r["dropped_no_rights"], r["unread"], sorted(r["unread_ids"])), (0, 2, ["c1", "c2"]))

    def test_an_invented_quote_or_link_is_dropped(self):
        def liar(key, payload_for, models, kind, usable=None):
            items = json.loads(payload_for("m")["messages"][1]["content"])["campaigns"]
            return json.dumps({"campaigns": [{"id": it["id"], "footage_quote": "The brand grants full rights to clip", "source_url": "https://www.youtube.com/@goodshow"} for it in items]}), "free"

        r = run(Pages(), ask=liar)
        self.assertEqual(r["campaigns"], [])
        self.assertEqual([s["stop"] for s in r["stops"]], ["NOTHING_FOUND"])

        def wrong_link(key, payload_for, models, kind, usable=None):
            items = json.loads(payload_for("m")["messages"][1]["content"])["campaigns"]
            return json.dumps({"campaigns": [{"id": it["id"], "footage_quote": "Get paid to clip the podcast", "source_url": "https://evil.test/v"} for it in items]}), "free"

        self.assertEqual(run(Pages(), ask=wrong_link)["campaigns"], [])

    def many(self, n):
        cards = [card(i, f"Get paid to clip the podcast. Clip from here: https://www.youtube.com/@show{i}", rate=1.0 + i / 100) for i in range(1, n + 1)]
        return Pages(**{"https://cr.test/c/discover": listing(cards)})

    def test_twelve_campaigns_are_asked_in_batches_of_five_and_each_answer_is_checked(self):
        sizes = []

        def counting(key, payload_for, models, kind, usable=None):
            sizes.append(len(json.loads(payload_for("m")["messages"][1]["content"])["campaigns"]))
            return honest(key, payload_for, models, kind, usable)

        r = run(self.many(12), ask=counting)
        self.assertEqual(sizes, [5, 5, 2])
        self.assertEqual(len(r["campaigns"]), 12)
        self.assertEqual(r["unread"], 0)

    def test_a_slow_day_stops_starting_batches_and_reports_what_was_read(self):
        asked = []

        def answer(key, payload_for, models, kind, usable=None):
            got = json.loads(payload_for("m")["messages"][1]["content"])["campaigns"]
            asked.append(len(got))
            return json.dumps({"campaigns": [{"id": c["id"]} for c in got]}), "m"

        facts = [{"external_id": f"c{i}", "name": "n", "rules_text": "t"} for i in range(12)]
        ticks = iter([0, 0, D.READ_SECONDS, D.READ_SECONDS])
        reading, unread = D.read_with_model({}, facts, answer, clock=lambda: next(ticks))
        self.assertEqual(asked, [5])
        self.assertEqual(len(reading), 5)
        self.assertEqual([f["external_id"] for f in unread], [f"c{i}" for i in range(5, 12)])

    def test_a_batch_no_model_answers_is_unread_not_dropped_and_the_others_are_kept(self):
        calls = []

        def second_fails(key, payload_for, models, kind, usable=None):
            calls.append(1)
            return (None, "") if len(calls) == 2 else honest(key, payload_for, models, kind, usable)

        r = run(self.many(12), ask=second_fails)
        self.assertEqual(len(r["campaigns"]), 7)
        self.assertEqual((r["unread"], r["dropped_no_rights"]), (5, 0))
        self.assertEqual(len(r["unread_ids"]), 5)
        self.assertEqual([s["stop"] for s in r["stops"]], ["SOME_UNREAD"])
        self.assertTrue(set(r["unread_ids"]).isdisjoint(c["external_id"] for c in r["campaigns"]))

    def test_a_campaign_the_model_skipped_is_unread(self):
        def skips_last(key, payload_for, models, kind, usable=None):
            data = json.loads(honest(key, payload_for, models, kind)[0])
            data["campaigns"] = data["campaigns"][:-1]
            return json.dumps(data), "free"

        r = run(self.many(5), ask=skips_last)
        self.assertEqual((len(r["campaigns"]), r["unread"], r["dropped_no_rights"]), (4, 1, 0))

    def test_the_check_refuses_an_answer_about_other_campaigns_or_none(self):
        seen = {}

        def probe(key, payload_for, models, kind, usable=None):
            seen["usable"] = usable
            return None, ""

        run(self.many(3), ask=probe)
        ok = seen["usable"]
        self.assertTrue(ok('{"campaigns":[{"id":"c1"}]}'))
        self.assertFalse(ok('{"campaigns":[{"id":"zzz"}]}'))
        self.assertFalse(ok('{"campaigns":[]}'))
        self.assertFalse(ok("not json"))

    def test_an_unreadable_list_is_a_stop(self):
        r = run(Pages(**{"https://cr.test/c/discover": "<html>blocked</html>"}))
        self.assertEqual([s["stop"] for s in r["stops"]], ["LIST_UNREADABLE"])

    def test_spent_budget_and_flat_campaigns_are_not_read(self):
        p = Pages()
        seen = []

        def spy(key, payload_for, models, kind, usable=None):
            seen.extend(it["id"] for it in json.loads(payload_for("m")["messages"][1]["content"])["campaigns"])
            return honest(key, payload_for, models, kind, usable)

        run(p, ask=spy)
        self.assertEqual(sorted(seen), ["c1", "c2"])

    def test_quote_mirror_matches_the_worker_rule(self):
        self.assertTrue(D.quote_is_in_source("the Brand grants you", "x THE  brand grants\nyou y"))
        self.assertFalse(D.quote_is_in_source("short", "short"))


if __name__ == "__main__":
    unittest.main()
