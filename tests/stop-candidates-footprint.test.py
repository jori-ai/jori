"""stop-candidates-footprint — the user's own place is a candidate, at a place's own size.

The shape that built it: a 24-minute stop in a supermarket's wide car park sat
55-62 m from where the user had confirmed that supermarket a week earlier (the
confirmation was made at the entrance, inside the store's outline). The 25-30 m
"same spot" rings could not see it, Google's 30 m list held a sushi bar in the
same plaza, and OSM was asked only when Google came back empty, so neither the
supermarket nor the user's own answer ever reached the question.

Synthetic places and coordinates throughout.

Run: python3 tests/stop-candidates-footprint.test.py
"""
import json
import os
import sys
import tempfile
import types
import unittest
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(REPO, "lib"))

VENUES = []
_fake_places = types.ModuleType("places_nearby")
_fake_places.nearby = lambda lat, lon, radius=30, max_results=20: list(VENUES)
sys.modules["places_nearby"] = _fake_places

import stop_candidates as sc  # noqa: E402

M = 1 / 111320.0
BASE = (10.0, 20.0)
KX = 1 / (111320.0 * 0.98480775)  # metres → degrees of longitude at 10°N


def at(dn, de):
    return (BASE[0] + dn * M, BASE[1] + de * KX)


def square(cn, ce, half):
    """An outline `half` metres either side of (cn, ce) metres from BASE."""
    return [at(cn - half, ce - half), at(cn - half, ce + half), at(cn + half, ce + half), at(cn + half, ce - half)]


# A store whose outline runs 0..90 m north of BASE; its car park is south of it.
STORE = {"osm_id": "way/1", "name": "Example Fresh", "kind": "supermarket", "category": "destination",
         "lat": at(45, 0)[0], "lon": at(45, 0)[1], "polygon": square(45, 0, 45)}
SHOP = {"osm_id": "node/2", "name": "Example Pharmacy", "kind": "pharmacy", "category": "service",
        "lat": at(-50, 60)[0], "lon": at(-50, 60)[1], "polygon": None}
CONF_STORE = {"ts": "2026-01-20T22:00:00+00:00", "name": "Example Fresh Market",
              "centroid": dict(zip(("lat", "lon"), at(5, 0)))}
LOT = at(-50, 0)  # the stop: 55 m south of the confirmation, 50 m outside the outline
SUSHI = {"name": "Example Sushi", "place_id": "g1", "distance_m": 20.0, "types": ["restaurant"],
         "primary_type": "sushi_restaurant", "reviews": 300}


class TheList(unittest.TestCase):
    def test_wide_lot_is_recognised_by_the_stores_outline(self):
        r = sc.stop_candidates(*LOT, google=[], osm=[STORE], entries=[CONF_STORE])
        self.assertFalse(r["ambiguous"])
        self.assertEqual(r["recognised"]["name"], "Example Fresh Market")
        self.assertEqual(r["recognised"]["how"], "same_footprint")
        c0 = r["candidates"][0]
        self.assertEqual(c0["source"], "confirmed_history")
        self.assertEqual(c0["history"]["times"], 1)
        self.assertIn("you confirmed it once, last 2026-01-20", c0["sublabel"])
        # The outline he confirmed inside is that place: offered once, in his words.
        self.assertNotIn("Example Fresh", [c["name"] for c in r["candidates"]])

    def test_osm_is_asked_even_when_google_has_a_hit(self):
        r = sc.stop_candidates(*LOT, google=[SUSHI], osm=[STORE], entries=[])
        names = [c["name"] for c in r["candidates"]]
        self.assertIn("Example Sushi", names)
        self.assertIn("Example Fresh", names, "a supermarket 50 m off its outline is still a candidate")
        self.assertIsNone(r["recognised"])

    def test_a_small_place_is_not_stretched_to_a_footprint(self):
        r = sc.stop_candidates(*LOT, google=[], osm=[SHOP], entries=[])
        self.assertEqual(r["candidates"], [], "a pharmacy 60 m off is not where he was")

    def test_two_different_known_places_are_never_picked_between(self):
        other = {"ts": "2026-01-10T12:00:00+00:00", "name": "Example Deli",
                 "centroid": dict(zip(("lat", "lon"), at(-40, 30)))}
        r = sc.stop_candidates(*LOT, google=[], osm=[STORE], entries=[CONF_STORE, other])
        self.assertTrue(r["ambiguous"])
        self.assertIsNone(r["recognised"])
        self.assertEqual([c["source"] for c in r["candidates"][:2]], ["confirmed_history"] * 2)

    def test_one_answer_worded_two_ways_is_one_place(self):
        again = {"ts": "2026-01-25T22:00:00+00:00", "name": "example fresh market",
                 "centroid": dict(zip(("lat", "lon"), at(8, 3)))}
        r = sc.stop_candidates(*LOT, google=[], osm=[STORE], entries=[CONF_STORE, again])
        self.assertFalse(r["ambiguous"])
        self.assertEqual(r["known"][0]["times"], 2)
        self.assertEqual(r["known"][0]["last_date"], "2026-01-25")

    def test_a_neighbour_known_place_is_not_a_candidate(self):
        far = {"ts": "2026-01-10T12:00:00+00:00", "name": "Example Corner Cafe",
               "centroid": dict(zip(("lat", "lon"), at(-50, 100)))}
        r = sc.stop_candidates(*LOT, google=[], osm=[], entries=[far])
        self.assertIsNone(r["recognised"])
        self.assertEqual(r["candidates"], [], "100 m off with no outline: a neighbour, not this stop")

    def test_a_dense_street_never_fills_the_list_with_known_places(self):
        many = [{"ts": f"2026-01-{10 + i:02d}T12:00:00+00:00", "name": f"Example Shop {i}",
                 "centroid": dict(zip(("lat", "lon"), at(-50 + i * 3, i * 3)))} for i in range(6)]
        r = sc.stop_candidates(*LOT, google=[SUSHI], osm=[], entries=many)
        self.assertTrue(r["ambiguous"])
        self.assertIsNone(r["recognised"])
        srcs = [c["source"] for c in r["candidates"]]
        self.assertEqual(srcs.count("confirmed_history"), sc.MAX_KNOWN_LEAD)
        self.assertIn("Example Sushi", [c["name"] for c in r["candidates"]], "the venue at the door stays")

    def test_a_restaurant_confirmed_beside_a_supermarket_is_not_the_supermarket(self):
        beside = {"ts": "2026-01-14T12:00:00+00:00", "name": "Example Noodles",
                  "centroid": dict(zip(("lat", "lon"), at(-20, 0)))}  # 20 m outside the outline
        r = sc.stop_candidates(*at(-75, 0), google=[], osm=[STORE], entries=[beside])
        self.assertIsNone(r["recognised"])

    def test_a_replay_sees_only_what_was_known_then(self):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump([CONF_STORE, {**CONF_STORE, "ts": "2026-02-01T00:00:00+00:00", "name": "Later"}], f)
        try:
            rows = sc.load_confirmed(path=f.name, before="2026-01-31T00:00:00Z")
            self.assertEqual([r["name"] for r in rows], ["Example Fresh Market"])
        finally:
            os.unlink(f.name)


def load(script, name):
    mod = type(sys)(name)
    mod.__dict__["__name__"] = name
    mod.__dict__["__file__"] = os.path.join(REPO, "bin", script)
    with open(os.path.join(REPO, "bin", script)) as fh:
        src = fh.read()
    exec(compile(src, script, "exec"), mod.__dict__)
    return mod


class TheTapCard(unittest.TestCase):
    def setUp(self):
        global VENUES
        VENUES = []
        self.entries = [CONF_STORE]
        self.osm = [STORE]
        si = load("stop-identify", "stop_identify_footprint")
        self.si = si
        si._context = lambda *a, **k: ""
        si._calendar_hint = lambda *a, **k: None
        si.match_named_location = lambda lat, lon: None
        si.match_named_location_by_address = lambda lat, lon, labels=None: None
        si.prior_confirmations = lambda lat, lon, key, exclude_id=None: []
        si.repeat_stay_name = lambda *a, **k: None
        si.sleeps_here = lambda *a, **k: (0, [])
        si.scheduled_lodging = lambda day: None
        si.scheduled_lodging_stay = lambda day: None
        si.booked_lodging_option = lambda *a, **k: None
        si.rest_anchor = lambda v, arr, dep: None
        si._osm_nearby = lambda lat, lon, radius: list(self.osm)
        sc_load = sc.load_confirmed
        si_sc = sys.modules["stop_candidates"]
        self._orig = si_sc.load_confirmed
        si_sc.load_confirmed = lambda path=None, before=None: list(self.entries)
        self.addCleanup(lambda: setattr(si_sc, "load_confirmed", self._orig))

    def classify(self, lat, lon, mins=24):
        v = {"id": "00000000-0000-0000-0000-00000000000a", "latitude": lat, "longitude": lon,
             "arrived_at": "2026-01-29T15:56:00+00:00",
             "departed_at": f"2026-01-29T{15 + (56 + mins) // 60}:{(56 + mins) % 60:02d}:00+00:00",
             "place_name": "1 Example Ave", "place_type": "address"}
        return self.si.classify(v, "key", saved=[], tz=ZoneInfo("UTC"))

    def test_his_place_again_is_one_tap_with_it_as_default(self):
        out = self.classify(*LOT)
        self.assertEqual(out["verdict"], "confirm")
        self.assertEqual(out["confidence"], "known-place")
        self.assertEqual(out["name"], "Example Fresh Market")
        self.assertEqual(out["default_id"], "__yes__")
        self.assertIn("you confirmed it once", out["options"][0]["sublabel"])

    def test_a_nearer_shop_in_googles_list_does_not_hide_it(self):
        global VENUES
        VENUES = [SUSHI]
        out = self.classify(*LOT)
        self.assertEqual(out["verdict"], "choose")
        self.assertEqual(out["options"][0]["label"], "Example Fresh Market", "his own place leads")
        self.assertIn("Example Sushi", [o["label"] for o in out["options"]])
        self.assertIsNone(out["default_id"], "a shop at the door makes it a real choice")

    def test_two_known_places_ask_with_both_first_and_no_default(self):
        self.entries = [CONF_STORE, {"ts": "2026-01-10T12:00:00+00:00", "name": "Example Deli",
                                     "centroid": dict(zip(("lat", "lon"), at(-40, 30)))}]
        out = self.classify(*LOT)
        self.assertEqual(out["verdict"], "choose")
        self.assertEqual({o["label"] for o in out["options"][:2]}, {"Example Fresh Market", "Example Deli"})
        self.assertIsNone(out["default_id"])

    def test_a_lone_neighbour_known_place_is_never_named(self):
        self.entries = [{"ts": "2026-01-10T12:00:00+00:00", "name": "Example Corner Cafe",
                         "centroid": dict(zip(("lat", "lon"), at(-50, 100)))}]
        self.osm = []
        out = self.classify(*LOT)
        self.assertNotEqual(out["verdict"], "skip-known")
        self.assertNotIn("Example Corner Cafe", [o["label"] for o in out.get("options") or []])


if __name__ == "__main__":
    unittest.main()
