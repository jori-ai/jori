"""day-segments-short-known — a short visit at the user's own place is a stop.

The shape that built it: a 7-minute stop at a supermarket the user had
confirmed before left ONE precise on-foot fix, between a driving fix 40 m off
(arriving) and a driving fix 540 m off five minutes later (leaving). No rest
(that needs two fixes), no visit row, under every naming floor: nothing wrote
it. Synthetic places, coordinates and times.

Run: python3 tests/day-segments-short-known.test.py
"""
import os
import sys
import unittest
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(REPO, "lib"))


def load():
    mod = type(sys)("day_segments_short_known")
    mod.__dict__["__name__"] = "day_segments_short_known"
    mod.__dict__["__file__"] = os.path.join(REPO, "bin", "day-segments")
    with open(os.path.join(REPO, "bin", "day-segments")) as fh:
        exec(compile(fh.read(), "day-segments", "exec"), mod.__dict__)
    return mod


ds = load()
M = 1 / 111320.0
BASE = (10.0, 20.0)
T0 = datetime(2026, 1, 29, 16, 20, tzinfo=timezone.utc)
STORE = {"ts": "2026-01-17T23:40:00+00:00", "name": "Example Fresh Market",
         "centroid": {"lat": BASE[0], "lon": BASE[1]}}


def fix(dn, de, mins, act, acc=3.0):
    return {"t": T0 + timedelta(minutes=mins), "lat": BASE[0] + dn * M, "lon": BASE[1] + de * M * 1.0154,
            "acc": acc, "act": act}


class ShortVisits(unittest.TestCase):
    def test_one_on_foot_fix_between_driving_fixes_is_a_visit(self):
        fixes = [fix(0, 70, 0, "driving"), fix(5, 30, 2.1, "walking"), fix(200, -490, 7.1, "driving")]
        out = ds.short_known_visits(fixes, [], [STORE])
        self.assertEqual(len(out), 1)
        v = out[0]
        self.assertEqual(v["place"]["name"], "Example Fresh Market")
        self.assertTrue(v["short_known"])
        self.assertEqual(v["centroid"], (BASE[0], BASE[1]), "written AT the place, so the 30 m ring names it")
        self.assertGreaterEqual(v["minutes"], 4.0)
        self.assertLess(v["minutes"], 7.2)

    def test_a_walk_past_is_not_a_visit(self):
        # Walking on: the next fix a minute later and close by.
        fixes = [fix(0, -60, 0, "walking"), fix(5, 20, 1, "walking"), fix(10, 100, 2, "walking")]
        self.assertEqual(ds.short_known_visits(fixes, [], [STORE]), [])
        # Walking on through a quiet phone: 3 minutes later, 250 m on, on foot.
        fixes = [fix(0, -60, 0, "walking"), fix(5, 20, 1, "walking"), fix(5, 270, 4, "walking")]
        self.assertEqual(ds.short_known_visits(fixes, [], [STORE]), [])

    def test_a_slow_walk_past_with_sparse_fixes_is_not_a_visit(self):
        # 3.6 km/h with fifteen minutes between fixes, all on foot (the critic's case).
        fixes = [fix(0, -400, 0, "walking"), fix(5, 30, 7, "walking"), fix(10, 900, 22, "walking")]
        self.assertEqual(ds.short_known_visits(fixes, [], [STORE]), [])

    def test_a_sentence_is_not_written_as_a_place(self):
        long = {**STORE, "name": "Stopped for a few minutes to drop something off, then went on"}
        fixes = [fix(0, 70, 0, "driving"), fix(5, 30, 2.1, "walking"), fix(200, -490, 7.1, "driving")]
        self.assertEqual(ds.short_known_visits(fixes, [], [long]), [])

    def test_sitting_at_a_known_place_is_not_a_short_visit(self):
        # An hour of quiet before the still fix: he was already there.
        fixes = [fix(0, 5, -70, "stationary"), fix(0, 5, 0, "stationary"), fix(0, 6, 40, "stationary")]
        self.assertEqual(ds.short_known_visits(fixes, [], [STORE]), [])

    def test_an_imprecise_fix_or_a_stranger_place_writes_nothing(self):
        fixes = [fix(0, 70, 0, "driving"), fix(5, 30, 2.1, "walking", acc=48), fix(200, -490, 7.1, "driving")]
        self.assertEqual(ds.short_known_visits(fixes, [], [STORE]), [])
        fixes = [fix(0, 70, 0, "driving"), fix(5, 30, 2.1, "walking"), fix(200, -490, 7.1, "driving")]
        self.assertEqual(ds.short_known_visits(fixes, [], []), [])

    def test_two_different_known_places_are_never_picked_between(self):
        deli = {"ts": "2026-01-10T12:00:00+00:00", "name": "Example Deli",
                "centroid": {"lat": BASE[0] + 20 * M, "lon": BASE[1] + 30 * M}}
        fixes = [fix(0, 70, 0, "driving"), fix(5, 30, 2.1, "walking"), fix(200, -490, 7.1, "driving")]
        self.assertEqual(ds.short_known_visits(fixes, [], [STORE, deli]), [])

    def test_a_window_another_segment_holds_is_left_alone(self):
        fixes = [fix(0, 70, 0, "driving"), fix(5, 30, 2.1, "walking"), fix(200, -490, 7.1, "driving")]
        chosen = [{"start": T0, "end": T0 + timedelta(minutes=10)}]
        self.assertEqual(ds.short_known_visits(fixes, chosen, [STORE]), [])


if __name__ == "__main__":
    unittest.main()
