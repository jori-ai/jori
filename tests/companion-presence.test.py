"""Who was with the user, from Find My against the user's own trail.

A day's summary kept asking whether a companion was with the user first thing
and on an evening walk, when they were together all day. bin/companion-presence
samples Find My every 10 minutes; lib/companion_presence.py compares each
reading with where the user's trail puts the user and adds the person to the
user's visit rows. These pin the geometry and the tagging rule: together across
a row adds the name, any apart reading inside a row blocks it, a reading the
user's trail cannot place yet decides nothing, and nothing is ever removed.
Synthetic people and coordinates.

Run: python3 tests/companion-presence.test.py
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(REPO, "lib"))
import companion_presence as cp  # noqa: E402

FLAT = (12.34560, -65.43210)
CAFE = (12.34721, -65.42763)       # a café ~518 m from the flat
MIN = cp.MIN
T0 = cp.parse_ms("2026-10-17T05:00:00Z")


def at(minutes):
    return T0 + minutes * MIN


def fix(minutes, pos, acc=15):
    return {"segment_type": "transit", "arrived_at": cp.iso(at(minutes)), "latitude": pos[0],
            "longitude": pos[1], "accuracy_m": acc}


def visit(rid, a, b, pos, place_type="named", companions=None, acc=20):
    return {"id": rid, "segment_type": "visit", "place_type": place_type,
            "arrived_at": cp.iso(at(a)), "departed_at": None if b is None else cp.iso(at(b)),
            "latitude": pos[0], "longitude": pos[1], "accuracy_m": acc, "companions": companions}


def reading(minutes, pos, person="Sam", acc=10):
    return {"person": person, "at": cp.iso(at(minutes)), "lat": pos[0], "lon": pos[1], "acc_m": acc}


def offset(pos, metres_north):
    return (pos[0] + metres_north / 111_320.0, pos[1])


def run(rows, samples, now_min=600, known=frozenset({"Sam", "Kim"}), aliases=None):
    fixes = cp.fixes_from_rows(rows)
    spans = cp.visit_spans(rows)
    readings = cp.classify(samples, fixes, spans)
    visits = [r for r in rows if r["segment_type"] == "visit"]
    return readings, cp.row_additions(visits, readings, at(now_min), aliases=aliases or {}, known=set(known))


class Verdict(unittest.TestCase):
    def test_thresholds(self):
        self.assertEqual(cp.verdict(60, 30), "together")
        self.assertEqual(cp.verdict(150, 30), None)            # the next café is not "together"
        self.assertEqual(cp.verdict(250, 260), None)           # capped at 200 m however vague
        self.assertEqual(cp.verdict(50, 350), None)            # too vague to say together
        self.assertEqual(cp.verdict(500, 30), "apart")
        self.assertEqual(cp.verdict(500, 300), None)           # apart needs 2x the uncertainty


class Rows(unittest.TestCase):
    def test_together_across_a_visit_adds_her(self):
        rows = [visit("flat", 0, 120, FLAT)]
        samples = [reading(m, offset(FLAT, 20)) for m in range(5, 120, 10)]
        _, adds = run(rows, samples)
        self.assertEqual([(a["id"], a["person"], a["companions"]) for a in adds], [("flat", "Sam", ["Sam"])])

    def test_one_apart_reading_inside_blocks_the_row(self):
        # 2026-10-17 shape: a long row at the flat with a solo walk out of it. resolve-day
        # can carve the walk out of that row and would carry the name onto it.
        rows = [visit("flat", 0, 240, FLAT, acc=40)] + [fix(m, CAFE) for m in (110, 114, 118, 122, 126)]
        samples = [reading(m, offset(FLAT, 10)) for m in range(5, 240, 10)]
        readings, adds = run(rows, samples)
        apart = [r for r in readings if r["verdict"] == "apart"]
        self.assertEqual([cp.iso(r["t"])[11:16] for r in apart], ["06:55", "07:05"])
        self.assertEqual(adds, [])

    def test_apart_at_the_edge_is_arrival_skew(self):
        rows = [visit("cafe", 0, 60, CAFE), fix(2, CAFE), fix(4, CAFE)]
        samples = [reading(3, FLAT)] + [reading(m, CAFE) for m in range(10, 60, 10)]
        _, adds = run(rows, samples)
        self.assertEqual([a["id"] for a in adds], ["cafe"])

    def test_half_cover_needed(self):
        rows = [visit("flat", 0, 240, FLAT)]
        samples = [reading(m, FLAT) for m in (10, 20, 30)]       # 40 min of a 4 h row
        _, adds = run(rows, samples)
        self.assertEqual(adds, [])

    def test_never_removes_and_reads_aliases(self):
        rows = [visit("flat", 0, 60, FLAT, companions=["Sam Example", "Lee"])]
        samples = [reading(m, FLAT) for m in range(5, 60, 10)] + \
                  [reading(m, FLAT, person="Kim") for m in range(5, 60, 10)]
        _, adds = run(rows, samples, aliases={"Sam Example": "Sam"})
        self.assertEqual([(a["person"], a["companions"]) for a in adds], [("Kim", ["Sam Example", "Lee", "Kim"])])

    def test_only_known_people(self):
        rows = [visit("flat", 0, 60, FLAT)]
        samples = [reading(m, FLAT, person="Stranger") for m in range(5, 60, 10)]
        _, adds = run(rows, samples)
        self.assertEqual(adds, [])

    def test_open_row_needs_thirty_minutes_at_eighty_percent(self):
        rows = [visit("flat", 0, None, FLAT), fix(0, FLAT), fix(90, FLAT)]
        early = [reading(m, FLAT) for m in (5, 15)]
        _, adds = run(rows, early, now_min=20)
        self.assertEqual(adds, [])
        later = [reading(m, FLAT) for m in range(5, 90, 10)]
        _, adds = run(rows, later, now_min=95)
        self.assertEqual([(a["id"], a["open"]) for a in adds], [("flat", True)])

    def test_non_stop_row_is_tagged_but_never_places_the_user(self):
        walk_mid = offset(FLAT, 300)
        rows = [visit("walk", 0, 30, walk_mid, place_type="non-stop")]
        samples = [reading(m, walk_mid) for m in (5, 15, 25)]
        readings, adds = run(rows, samples)
        self.assertTrue(all(not r["placed"] for r in readings))   # no fixes: undecided, not "together"
        self.assertEqual(adds, [])
        rows += [fix(m, walk_mid) for m in (4, 6, 14, 16, 24, 26)]
        _, adds = run(rows, samples)
        self.assertEqual([a["id"] for a in adds], ["walk"])


class Provisional(unittest.TestCase):
    def test_open_row_name_comes_off_when_the_person_leaves(self):
        # Both home in the morning, the open row is tagged; then the person goes out
        # while the user stays (otherwise the whole stay reads "with Sam").
        rows = [visit("flat", 0, None, FLAT)] + [fix(m, FLAT) for m in range(0, 300, 4)]
        samples = [reading(m, FLAT) for m in range(5, 60, 10)]
        readings, adds = run(rows, samples, now_min=60)
        self.assertEqual([(a["id"], a["open"]) for a in adds], [("flat", True)])
        prov = {"flat": ["Sam"]}
        later = samples + [reading(m, CAFE) for m in range(65, 200, 10)]
        readings, _ = run(rows, later, now_min=200)
        withdraw, keep = cp.review_provisional(rows, readings, prov, at(200))
        self.assertEqual((withdraw, keep), ([("flat", "Sam")], {}))

    def test_still_together_stays_provisional_until_closed_and_placed(self):
        rows = [visit("flat", 0, None, FLAT)] + [fix(m, FLAT) for m in range(0, 120, 4)]
        readings, _ = run(rows, [reading(m, FLAT) for m in range(5, 120, 10)], now_min=120)
        self.assertEqual(cp.review_provisional(rows, readings, {"flat": ["Sam"]}, at(120)),
                         ([], {"flat": ["Sam"]}))
        closed = [visit("flat", 0, 120, FLAT)] + rows[1:]
        readings, _ = run(closed, [reading(m, FLAT) for m in range(5, 120, 10)], now_min=125)
        self.assertEqual(cp.review_provisional(closed, readings, {"flat": ["Sam"]}, at(125)), ([], {}))

    def test_a_row_that_began_before_the_window_is_not_judged(self):
        # Its early apart readings have aged out; cover alone would add her.
        rows = [visit("flat", 0, 660, FLAT)]
        samples = [reading(m, FLAT) for m in range(190, 660, 10)]
        _, adds = run(rows, samples)
        self.assertEqual([a["id"] for a in adds], ["flat"])
        visits = [r for r in rows if r["segment_type"] == "visit"]
        readings = cp.classify(samples, [], cp.visit_spans(rows))
        self.assertEqual(cp.row_additions(visits, readings, at(700), known={"Sam"}, window_start_ms=at(185)), [])

    def test_blocked_pair_is_never_added(self):
        rows = [visit("flat", 0, 60, FLAT)]
        readings = cp.classify([reading(m, FLAT) for m in range(5, 60, 10)], [], cp.visit_spans(rows))
        self.assertEqual(cp.row_additions(rows, readings, at(100), known={"Sam"}, blocked={("flat", "Sam")}), [])


class SteadyNear(unittest.TestCase):
    """A companion sat 102-114 m from a long stay for 80 min (the next seats over
    at a concert), every reading 'too close to call', and nobody was tagged."""

    ROW = [visit("show", 0, 95, FLAT, acc=3)]

    def adds(self, samples, rows=None):
        return run(rows or self.ROW, samples)

    def test_replay_of_a_steady_near_concert_tags_her(self):
        # (minute into the row, metres from the stay): the eight real readings, then two together.
        dist = [(13, 109), (16, 111), (36, 114), (36, 114), (46, 105), (56, 102), (76, 109), (86, 60), (96, 69)]
        samples = [reading(m, offset(FLAT, d), acc=7) for m, d in dist]
        readings, adds = self.adds(samples)
        self.assertEqual([r["verdict"] for r in readings][:6], [None] * 6)       # none says together alone
        self.assertTrue(all(r.get("near") for r in readings[:6]))
        self.assertEqual([(a["id"], a["person"]) for a in adds], [("show", "Sam")])
        self.assertGreaterEqual(adds[0]["cover"], 0.8)

    def test_the_shared_threshold_is_unchanged(self):
        self.assertEqual(cp.verdict(110, 30), None)            # still not together on its own
        self.assertEqual(cp.verdict(150, 30), None)

    def test_a_person_150m_away_only_briefly_is_not_tagged(self):
        samples = [reading(m, offset(FLAT, 150), acc=7) for m in (40, 50)]
        _, adds = self.adds(samples)
        self.assertEqual(adds, [])

    def test_alternating_with_a_vague_distance_is_not_tagged(self):
        samples = [reading(m, offset(FLAT, 120 if i % 2 == 0 else 300), acc=7)
                   for i, m in enumerate(range(5, 95, 10))]
        _, adds = self.adds(samples)
        self.assertEqual(adds, [])

    def test_alternating_apart_is_not_tagged(self):
        samples = [reading(m, offset(FLAT, 120 if i % 2 == 0 else 700), acc=7)
                   for i, m in enumerate(range(5, 95, 10))]
        _, adds = self.adds(samples)
        self.assertEqual(adds, [])

    def test_the_next_cafe_is_not_together(self):
        # 250 m is past the near band however steady: undecided, never tagged.
        samples = [reading(m, offset(FLAT, 250), acc=7) for m in range(5, 95, 10)]
        readings, adds = self.adds(samples)
        self.assertEqual(adds, [])
        self.assertFalse(any(r.get("near") for r in readings))

    def test_a_short_stay_needs_real_together_readings(self):
        rows = [visit("brief", 0, 20, FLAT, acc=3)]
        samples = [reading(m, offset(FLAT, 120), acc=7) for m in (3, 10, 17)]
        _, adds = self.adds(samples, rows)
        self.assertEqual(adds, [])

    def test_near_needs_a_stay_not_a_moving_fix(self):
        rows = [visit("walk", 0, 95, FLAT, acc=3)] + [fix(m, FLAT) for m in range(0, 95, 3)]
        samples = [reading(m, offset(FLAT, 120), acc=7) for m in range(5, 95, 10)]
        readings, adds = self.adds(samples, rows)
        self.assertFalse(any(r.get("near") for r in readings))
        self.assertEqual(adds, [])


class Trail(unittest.TestCase):
    def test_a_visit_row_does_not_outrank_his_own_fixes(self):
        # A solo walk inside a long row at the flat, with fixes 8 min apart.
        walk = offset(FLAT, 700)
        rows = [visit("flat", 0, 240, FLAT), fix(112, walk), fix(128, walk)]
        readings, _ = run(rows, [reading(120, FLAT)])
        self.assertNotEqual(readings[0].get("basis"), "visit")
        self.assertNotEqual(readings[0]["verdict"], "together")

    def test_precise_fixes_inside_a_visit_overrule_a_point_that_is_off(self):
        # The row's point is 150 m from where both fixes during the visit were.
        rows = [visit("cafe", 0, 60, offset(FLAT, 150)), fix(4, FLAT), fix(53, offset(FLAT, 40))]
        readings, adds = run(rows, [reading(m, FLAT) for m in (11, 31, 41)])
        self.assertEqual({(r["verdict"], r["basis"]) for r in readings}, {("together", "still")})
        self.assertEqual([(a["id"], a["person"]) for a in adds], [("cafe", "Sam")])

    def test_the_row_point_stands_unless_two_precise_fixes_of_that_visit_say_otherwise(self):
        row = offset(FLAT, 150)
        for fixes in ([fix(4, FLAT, acc=90), fix(53, FLAT)],          # one fix too vague
                      [fix(-30, FLAT), fix(53, FLAT)],                # one from before the visit
                      [fix(4, offset(FLAT, 100)), fix(53, FLAT)]):    # one close to the row's point
            readings, _ = run([visit("cafe", 0, 60, row)] + fixes, [reading(31, row)])
            self.assertEqual(readings[0]["basis"], "visit", fixes)

    def test_a_reading_the_users_trail_cannot_place_yet_decides_nothing(self):
        # Deferred upload: the user's fixes after the reading have not arrived.
        rows = [fix(0, FLAT)]
        readings, _ = run(rows, [reading(60, CAFE)])
        self.assertFalse(readings[0]["placed"])
        self.assertIsNone(readings[0]["verdict"])
        readings, _ = run(rows + [fix(120, CAFE), fix(58, CAFE), fix(62, CAFE)], [reading(60, CAFE)])
        self.assertEqual(readings[0]["verdict"], "together")

    def test_silence_is_stillness(self):
        rows = [fix(0, FLAT), fix(300, offset(FLAT, 30))]
        readings, _ = run(rows, [reading(150, FLAT)])
        self.assertEqual((readings[0]["verdict"], readings[0]["basis"]), ("together", "still"))

    def test_driving_together_interpolates(self):
        # 15 m/s, a fix every 30 s, the person's reading between two of the user's.
        rows = [fix(m / 2, offset(FLAT, 450 * m)) for m in range(0, 20)]
        readings, _ = run(rows, [reading(4.25, offset(FLAT, 450 * 8.5))])
        self.assertEqual(readings[0]["verdict"], "together")

    def test_vague_reading_decides_nothing(self):
        rows = [fix(0, FLAT), fix(10, FLAT)]
        readings, _ = run(rows, [reading(5, FLAT, acc=900)])
        self.assertIsNone(readings[0]["verdict"])


class Stretches(unittest.TestCase):
    def test_apart_splits_a_stretch(self):
        rs = [{"person": "Sam", "t": at(m), "verdict": v} for m, v in
              [(0, "together"), (10, "together"), (20, "apart"), (30, None), (40, "together")]]
        s = cp.stretches(rs)["Sam"]
        self.assertEqual([(x["n"]) for x in s], [2, 1])
        self.assertEqual(s[0]["start"], at(0) - cp.STRETCH_PAD_MS)

    def test_cover(self):
        self.assertAlmostEqual(cp.cover(at(0), at(60), [at(10), at(30), at(50)]), 48 / 60)


class Cli(unittest.TestCase):
    def test_show_and_who_read_the_readings_files(self):
        with tempfile.TemporaryDirectory() as d:
            readings = [{"person": "Sam", "t": cp.iso(cp.parse_ms("2026-10-17T16:00:00Z") + m * MIN),
                         "verdict": "together", "placed": True} for m in range(0, 60, 10)]
            with open(os.path.join(d, "readings-2026-10-17.json"), "w") as f:
                json.dump(readings, f)
            env = {**os.environ, "COMPANION_PRESENCE_DIR": d}
            cli = os.path.join(REPO, "bin", "companion-presence")
            out = subprocess.run([sys.executable, cli, "who", "2026-10-17", "19:00", "19:50",
                                  "--tz", "Asia/Jerusalem", "--json"], env=env, capture_output=True, text=True)
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertEqual(json.loads(out.stdout)["people"]["Sam"]["answer"], "together")
            out = subprocess.run([sys.executable, cli, "show", "2026-10-17", "--tz", "Asia/Jerusalem"],
                                 env=env, capture_output=True, text=True)
            self.assertIn("Sam: together 18:55-19:55", out.stdout)



def ev(person, state, m0, m1, source):
    return {"person": person, "state": state, "t0": at(m0), "t1": at(m1), "source": source}


def segs(record, person):
    return [((x["t0"] - T0) // MIN, (x["t1"] - T0) // MIN, x["state"], x["by"], x["overruled"])
            for x in record[person]]


class HouseholdRecord(unittest.TestCase):
    """The one record of who was with the user: every source kept with its name,
    the strongest deciding where they disagree (said > findmy > records > photo)."""

    def test_find_my_apart_beats_a_row_name_and_the_row_fills_the_rest(self):
        r = cp.household_record([ev("Sam", "together", 0, 240, "records"),
                                 ev("Sam", "apart", 60, 180, "findmy")], at(0), at(240))
        self.assertEqual(segs(r, "Sam"), [(0, 60, "together", ["records"], []),
                                          (60, 180, "apart", ["findmy"], ["records"]),
                                          (180, 240, "together", ["records"], [])])

    def test_a_stated_arrival_beats_find_my_inside_the_stay(self):
        visits = [{"id": "v1", "segment_type": "visit", "arrived_at": cp.iso(at(0)), "departed_at": cp.iso(at(360))}]
        said = cp.evidence_from_arrivals([{"person": "Sam", "t": cp.iso(at(90))}], visits, at(600))
        r = cp.household_record(said + [ev("Sam", "together", 0, 360, "findmy")], at(0), at(360))
        self.assertEqual(segs(r, "Sam"), [(0, 90, "apart", ["said"], ["findmy"]),
                                          (90, 360, "together", ["said"], [])])

    def test_a_stated_arrival_outside_every_row_is_ten_minutes_either_side(self):
        said = cp.evidence_from_arrivals([{"person": "Sam", "t": cp.iso(at(100))}], [], at(600))
        self.assertEqual([(e["t0"], e["t1"], e["state"]) for e in said], [(at(90), at(110), "together")])

    def test_same_rank_disagreement_decides_nothing_and_no_evidence_is_unknown(self):
        r = cp.household_record([ev("Sam", "together", 0, 60, "findmy"), ev("Sam", "apart", 30, 90, "findmy")],
                                at(0), at(120))
        self.assertEqual([x[2] for x in segs(r, "Sam")], ["together", "unknown", "apart", "unknown"])
        self.assertEqual(segs(r, "Sam")[-1], (90, 120, "unknown", [], []))

    def test_one_stretch_in_one_state_lists_every_source_that_decided_part_of_it(self):
        r = cp.household_record([ev("Sam", "together", 0, 60, "records"), ev("Sam", "together", 30, 90, "findmy")],
                                at(0), at(90))
        self.assertEqual(segs(r, "Sam"), [(0, 90, "together", ["findmy", "records"], [])])

    def test_photos_count_only_people_the_user_photographed_not_pets_or_the_user(self):
        canon = lambda n: None if n == "Me" else {"Sammy": "Sam"}.get(n, n)
        photos = [
            {"taken_at": cp.iso(at(30)), "persons": ["Sammy", "Rex", "Me"], "self_captured": True},
            {"taken_at": cp.iso(at(60)), "persons": ["Kim"], "self_captured": False},   # sent to the user
            {"taken_at": cp.iso(at(70)), "persons": ["Kim"], "self_captured": True, "hidden": True},
        ]
        got = cp.evidence_from_photos(photos, canon, pets=["Rex"])
        self.assertEqual([(e["person"], e["t0"], e["t1"]) for e in got], [("Sam", at(20), at(40))])

    def test_a_row_name_find_my_added_is_not_counted_twice(self):
        visits = [{"id": "v1", "segment_type": "visit", "arrived_at": cp.iso(at(0)), "departed_at": cp.iso(at(60)),
                   "companions": ["Sam", "Kim"]}]
        got = cp.evidence_from_rows(visits, {("v1", "Sam")}, at(600))
        self.assertEqual([(e["person"], e["source"]) for e in got], [("Kim", "records")])

    def test_find_my_readings_become_together_and_apart_stretches(self):
        rs = [{"person": "Sam", "t": at(m), "verdict": v} for m, v in [(0, "together"), (10, "together"), (40, "apart")]]
        got = sorted((e["state"], e["t0"], e["t1"]) for e in cp.evidence_from_readings(rs))
        pad = cp.STRETCH_PAD_MS
        self.assertEqual(got, [("apart", at(40) - pad, at(40) + pad), ("together", at(0) - pad, at(10) + pad)])

    def test_record_command_reads_the_readings_and_the_stated_arrivals(self):
        with tempfile.TemporaryDirectory() as d, tempfile.TemporaryDirectory() as corr:
            base = cp.parse_ms("2026-10-17T13:00:00Z")
            readings = [{"person": "Sam", "t": cp.iso(base + m * MIN), "verdict": "together", "placed": True}
                        for m in range(0, 120, 10)]
            with open(os.path.join(d, "readings-2026-10-17.json"), "w") as f:
                json.dump(readings, f)
            with open(os.path.join(corr, "2026-10-17.jsonl"), "w") as f:
                f.write(json.dumps({"text": "x", "arrivals": {"Kim": "2026-10-17T19:00:00+03:00"}}) + "\n")
            env = {**os.environ, "COMPANION_PRESENCE_DIR": d, "JORI_DAY_CORRECTIONS_DIR": corr}
            cli = os.path.join(REPO, "bin", "companion-presence")
            out = subprocess.run([sys.executable, cli, "record", "2026-10-17", "--tz", "Asia/Jerusalem",
                                  "--json", "--files-only"], env=env, capture_output=True, text=True)
            self.assertEqual(out.returncode, 0, out.stderr)
            rec = json.loads(out.stdout)
            sam = [x for x in rec["people"]["Sam"] if x["state"] == "together"]
            self.assertEqual(len(sam), 1)
            self.assertEqual(sam[0]["by"], ["findmy"])
            kim = [x for x in rec["people"]["Kim"] if x["state"] == "together"]
            self.assertEqual(kim[0]["by"], ["said"])
            self.assertEqual(rec["sources"]["records"], {"skipped": "--files-only"})
            self.assertIn("not_read", rec["sources"]["calendar"])


if __name__ == "__main__":
    unittest.main(verbosity=1)
