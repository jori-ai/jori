#!/usr/bin/env python3
"""An answer about a stop renames that stop's rows, not the stay it sat inside
Confirming a café for 10:00-10:46 one morning also renamed
the flat's 05:21-14:09 visit row, because the overlap clause took any row sharing
five minutes within 500 m. One visit's twin shares most of BOTH windows; a stay
that merely contains the stop does not. The case the clause exists for
(a twin whose centroid was smeared 320 m away) still matches.

Run: python3 tests/location-confirm-stop-in-stay.test.py
"""
import io, json, os, sys, unittest
from contextlib import redirect_stderr

# Synthetic coordinates: metres east/north of an obviously fake origin, so the
# fixtures keep the real traces' geometry without pinning a real place.
import math as _fake_math
_FAKE_ORIGIN = (12.3456, -65.4321)
_FAKE_M_PER_DEG = 6371000 * _fake_math.pi / 180


def fake_pt(e, n):
    lat = _FAKE_ORIGIN[0] + n / _FAKE_M_PER_DEG
    return (lat, _FAKE_ORIGIN[1] + e / (_FAKE_M_PER_DEG * _fake_math.cos(_fake_math.radians(lat))))


def fake_at(e, n):
    lat, lon = fake_pt(e, n)
    return {"lat": lat, "lon": lon}


def fake_row(e, n):
    lat, lon = fake_pt(e, n)
    return {"latitude": lat, "longitude": lon}


def fake_kw(e, n):
    return fake_at(e, n)

# A stand-in project URL: the module builds REST URLs at load; every call is stubbed.
os.environ.setdefault("SUPABASE_URL", "https://example-project.supabase.co")
HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(os.path.dirname(HERE), "bin", "location-confirm")

CAFE = fake_pt(40.85, 1.80)
ROWS = [
    {"id": "b7aeb027", "latitude": CAFE[0], "longitude": CAFE[1],          # the café row itself
     "arrived_at": "2023-10-20T07:00:57+00:00", "departed_at": "2023-10-20T07:39:21+00:00"},
    {"id": "497346c4", **fake_row(0, 0),      # the overnight place, a long stay
     "arrived_at": "2023-10-20T02:21:30+00:00", "departed_at": "2023-10-20T11:02:09+00:00"},
    {"id": "twin-far", **fake_row(-42.59, -329.27),      # same visit, centroid smeared 320 m
     "arrived_at": "2023-10-20T06:47:00+00:00", "departed_at": "2023-10-20T07:37:00+00:00"},
]
ASK = {"ask_id": "lc-visit-e8e278dd", "centroid": {"lat": CAFE[0], "lon": CAFE[1]}, "exact_window": True,
       "first_sample_ts": "2023-10-20T07:00:57+00:00", "last_sample_ts": "2023-10-20T07:39:21+00:00"}


class FakeResp(io.BytesIO):
    status = 204
    def __enter__(self): return self
    def __exit__(self, *a): return False


class StopInStay(unittest.TestCase):
    def setUp(self):
        lc = self.lc = type(sys)("lc")
        lc.__dict__["__file__"] = SCRIPT
        exec(compile(open(SCRIPT).read(), "location-confirm", "exec"), lc.__dict__)
        lc._supabase_key = lambda: "k"
        self.patched = []
        real = lc.urllib.request.urlopen

        def fake(req, timeout=None):
            if getattr(req, "method", None) == "PATCH":
                self.patched.append(req.full_url.split("id=eq.")[1])
                return FakeResp(b"")
            return FakeResp(json.dumps(ROWS).encode())
        lc.urllib.request.urlopen = fake
        self.addCleanup(setattr, lc.urllib.request, "urlopen", real)

    def patch(self):
        with redirect_stderr(io.StringIO()):
            return self.lc._patch_location_history(dict(ASK), "Corner Cafe", "findme_resolve")

    def test_the_stay_around_the_stop_keeps_its_own_name(self):
        self.assertTrue(self.patch())
        self.assertIn("b7aeb027", self.patched)
        self.assertNotIn("497346c4", self.patched, "the flat's morning is not the café")

    def test_a_smeared_twin_of_the_same_visit_still_matches(self):
        self.patch()
        self.assertIn("twin-far", self.patched)

    def test_his_answer_for_the_stay_leaves_the_stop_inside_it_alone(self):
        flat_ask = {"ask_id": "lc-visit-2ea37a1d", "centroid": {**fake_at(0, 0)}, "exact_window": True,
                    "first_sample_ts": "2023-10-20T02:21:30+00:00", "last_sample_ts": "2023-10-20T11:02:09+00:00"}
        with redirect_stderr(io.StringIO()):
            self.lc._patch_location_history(flat_ask, "The Rental Flat", "findme_resolve")
        self.assertIn("497346c4", self.patched)
        self.assertNotIn("b7aeb027", self.patched, "the café inside the morning keeps his answer")

    def test_a_card_answer_keeps_the_full_reach(self):
        """2023-08-08: a card's window, smeared 319 m by the walk in, still names a
        73-minute visit row it only partly overlaps."""
        global ROWS
        keep = ROWS
        ROWS = [{"id": "venue", **fake_row(-18.09, -331.74),
                 "arrived_at": "2023-10-20T07:12:00+00:00", "departed_at": "2023-10-20T08:25:00+00:00"}]
        try:
            card = {"ask_id": "lc-20231020-0700", "centroid": {**fake_at(44.95, 1.34)},
                    "first_sample_ts": "2023-10-20T07:00:00+00:00", "last_sample_ts": "2023-10-20T07:32:00+00:00"}
            with redirect_stderr(io.StringIO()):
                self.lc._patch_location_history(card, "Example Bakery", "user")
            self.assertIn("venue", self.patched)
        finally:
            ROWS = keep

    def test_the_open_row_of_a_live_stop_is_still_named(self):
        """save-current: the ask window starts on the walk in; the venue's row is open."""
        global ROWS
        keep = ROWS
        ROWS = [{"id": "open", "latitude": CAFE[0], "longitude": CAFE[1],
                 "arrived_at": "2023-10-20T07:22:00+00:00", "departed_at": None}]
        try:
            live = dict(ASK, first_sample_ts="2023-10-20T07:00:00+00:00", last_sample_ts="2023-10-20T08:12:00+00:00")
            with redirect_stderr(io.StringIO()):
                self.lc._patch_location_history(live, "Corner Cafe", "user_stated_direct")
            self.assertIn("open", self.patched)
        finally:
            ROWS = keep

    def test_a_walk_in_judged_not_a_stop_is_not_renamed_by_nearness(self):
        """2023-10-23: "Sample Sabich" for 15:40-16:20 also renamed the open walk-in
        row from 15:29, 273 m away, that stop-passage had marked non-stop."""
        global ROWS
        keep = ROWS
        ROWS = [
            {"id": "4a1e407b", **fake_row(51439.29, 20557.15), "place_type": "address",
             "arrived_at": "2023-10-23T12:40:15+00:00", "departed_at": "2023-10-23T13:13:08+00:00"},
            {"id": "eb7b5306", **fake_row(51845.53, 20832.87), "place_type": "non-stop",
             "arrived_at": "2023-10-23T12:29:16+00:00", "departed_at": None},
            {"id": "twin-ns", **fake_row(51439.29, 20557.15), "place_type": "non-stop",
             "arrived_at": "2023-10-23T12:40:15+00:00", "departed_at": "2023-10-23T13:13:08+00:00"},
        ]
        try:
            ask = {"ask_id": "lc-visit-7be5c22b", "centroid": {**fake_at(51439.29, 20557.15)}, "exact_window": True,
                   "first_sample_ts": "2023-10-23T12:40:15+00:00", "last_sample_ts": "2023-10-23T13:13:08+00:00"}
            with redirect_stderr(io.StringIO()):
                self.lc._patch_location_history(ask, "Sample Sabich", "findme_resolve")
            self.assertIn("4a1e407b", self.patched)
            self.assertNotIn("eb7b5306", self.patched, "the walk in is not the sabich stall")
            self.assertIn("twin-ns", self.patched, "a twin he names over a pipeline verdict still takes his answer")
        finally:
            ROWS = keep

    def test_a_stop_inside_a_stay_that_began_minutes_earlier_leaves_the_stay(self):
        """2023-10-27: "Brambles" for the 13:58-14:14 visit also renamed both rows of the
        13:54-17:24 afternoon at the flat 34 m away: they arrived 4 minutes before the
        shop, inside the proximity clause's ±30 min arrival window."""
        global ROWS
        keep = ROWS
        ROWS = [
            {"id": "e0069a15", **fake_row(112.51, -36.01),
             "arrived_at": "2023-10-26T10:58:52+00:00", "departed_at": "2023-10-26T11:07:28+00:00"},
            {"id": "72008b86", **fake_row(39.23, -4.77),
             "arrived_at": "2023-10-26T10:54:33+00:00", "departed_at": "2023-10-26T14:17:58+00:00"},
            {"id": "996272c4", **fake_row(39.23, -4.77),
             "arrived_at": "2023-10-26T10:54:33+00:00", "departed_at": "2023-10-26T14:17:36+00:00"},
            {"id": "twin-same-arrival", **fake_row(112.51, -36.01),
             "arrived_at": "2023-10-26T10:58:52+00:00", "departed_at": "2023-10-26T10:58:56+00:00"},
        ]
        try:
            ask = {"ask_id": "lc-visit-2328b73d", "centroid": {**fake_at(112.51, -36.01)},
                   "exact_window": True,
                   "first_sample_ts": "2023-10-26T10:58:52+00:00", "last_sample_ts": "2023-10-26T11:07:28+00:00"}
            with redirect_stderr(io.StringIO()):
                self.lc._patch_location_history(ask, "Brambles", "findme_resolve")
            self.assertIn("e0069a15", self.patched)
            self.assertNotIn("72008b86", self.patched, "the afternoon at the flat is not the shop")
            self.assertNotIn("996272c4", self.patched, "the afternoon at the flat is not the shop")
            self.assertIn("twin-same-arrival", self.patched, "an iOS twin sharing its arrival still takes his answer")
        finally:
            ROWS = keep

    def test_a_stay_opening_on_the_same_second_elsewhere_keeps_its_name(self):
        """The user's name for an 08:31-08:47 bakery visit also renamed the
        08:31-13:36 row of the morning at the flat, 206 m away: iOS opened all three
        rows on the same second, so the stay needed no minute's lead to slip past
        `outer`. The bakery's own twin, on the same point, still takes his answer;
        an answer for the flat's stay leaves the bakery rows alone."""
        global ROWS
        keep = ROWS
        bakery, flat = fake_pt(92.20, -232.83), fake_pt(-9.37, -17.12)
        ROWS = [
            {"id": "09b27743", "latitude": bakery[0], "longitude": bakery[1],
             "arrived_at": "2023-10-27T05:31:46+00:00", "departed_at": "2023-10-27T05:40:07+00:00"},
            {"id": "b04c9eb0", "latitude": bakery[0], "longitude": bakery[1],
             "arrived_at": "2023-10-27T05:31:46+00:00", "departed_at": "2023-10-27T05:43:42+00:00"},
            {"id": "bff3577f", "latitude": flat[0], "longitude": flat[1],
             "arrived_at": "2023-10-27T05:31:46+00:00", "departed_at": "2023-10-27T10:29:39+00:00"},
        ]
        try:
            ask = {"ask_id": "lc-visit-15a9e77c", "centroid": {"lat": bakery[0], "lon": bakery[1]},
                   "exact_window": True,
                   "first_sample_ts": "2023-10-27T05:31:46+00:00", "last_sample_ts": "2023-10-27T05:40:07+00:00"}
            with redirect_stderr(io.StringIO()):
                self.lc._patch_location_history(ask, "Corner Bakery", "findme_resolve")
            self.assertIn("09b27743", self.patched)
            self.assertIn("b04c9eb0", self.patched, "the bakery's twin on the same point takes his answer")
            self.assertNotIn("bff3577f", self.patched, "the morning at the flat is not the bakery")
            self.patched.clear()
            flat_ask = {"ask_id": "lc-visit-c7d4816d", "centroid": {"lat": flat[0], "lon": flat[1]},
                        "exact_window": True,
                        "first_sample_ts": "2023-10-27T05:31:46+00:00", "last_sample_ts": "2023-10-27T10:29:39+00:00"}
            with redirect_stderr(io.StringIO()):
                self.lc._patch_location_history(flat_ask, "The Rental Flat", "findme_resolve")
            self.assertEqual(self.patched, ["bff3577f"], "the bakery inside the morning keeps his answer")
        finally:
            ROWS = keep

    def test_the_place_he_came_from_keeps_its_own_name(self):
        """2023-11-06: the user's name for an 17:46-18:19 shop visit also renamed the
        17:31-17:53 dog-park row 261 m away (it ended the second the shop row began)
        and a 4-minute 17:22 row 187 m away: both arrived inside the -30 min window
        the proximity clause trusts. The same stay split into two rows on one point
        still takes the answer."""
        global ROWS
        keep = ROWS
        ROWS = [
            {"id": "shop-row", **fake_row(0, 0),
             "arrived_at": "2023-11-05T22:46:31+00:00", "departed_at": "2023-11-05T23:12:34+00:00"},
            {"id": "park-before", **fake_row(184.43, 211.44),
             "arrived_at": "2023-11-05T22:31:56+00:00", "departed_at": "2023-11-05T22:46:31+00:00"},
            {"id": "street-before", **fake_row(-76.38, 183.97),
             "arrived_at": "2023-11-05T22:22:49+00:00", "departed_at": "2023-11-05T22:27:03+00:00"},
            {"id": "same-stay-first-half", **fake_row(7.01, -12.96),
             "arrived_at": "2023-11-05T22:40:00+00:00", "departed_at": "2023-11-05T22:46:31+00:00"},
        ]
        try:
            ask = {"ask_id": "lc-visit-shop-row", "centroid": {**fake_at(0, 0)}, "exact_window": True,
                   "first_sample_ts": "2023-11-05T22:46:31+00:00", "last_sample_ts": "2023-11-05T23:12:34+00:00"}
            with redirect_stderr(io.StringIO()):
                self.lc._patch_location_history(ask, "Corner Market", "findme_resolve")
            self.assertIn("shop-row", self.patched)
            self.assertNotIn("park-before", self.patched, "the dog park before is not the shop")
            self.assertNotIn("street-before", self.patched, "the street before is not the shop")
            self.assertIn("same-stay-first-half", self.patched, "one stay split on the same point takes the answer")
            self.patched.clear()
            os.environ["LC_PLACE_BEFORE"] = "0"
            try:
                with redirect_stderr(io.StringIO()):
                    self.lc._patch_location_history(ask, "Corner Market", "findme_resolve")
                self.assertIn("park-before", self.patched, "the kill switch restores the old reach")
            finally:
                del os.environ["LC_PLACE_BEFORE"]
        finally:
            ROWS = keep

    def test_kill_switch_restores_the_old_reach(self):
        os.environ["LC_OVERLAP_SHARE"] = "0"
        try:
            self.patch()
            self.assertIn("497346c4", self.patched)
        finally:
            del os.environ["LC_OVERLAP_SHARE"]


class LateRerenderLeavesFixLoopDays(unittest.TestCase):
    """2023-11-06: the fix loop's own `findme resolve` for a day it was rebuilding
    dispatched a SILENT re-render of that day, and the two runs wrote the same /tmp
    working files over each other. A day whose fix-loop state is open is left to it."""

    def setUp(self):
        import tempfile
        lc = self.lc = type(sys)("lc")
        lc.__dict__["__file__"] = SCRIPT
        exec(compile(open(SCRIPT).read(), "location-confirm", "exec"), lc.__dict__)
        self.tmp = tempfile.mkdtemp()
        lc.FIX_LOOP_DIR = self.tmp
        lc.CONFIRMED_FILE = os.path.join(self.tmp, "confirmed.json")
        lc.PENDING_FILE = os.path.join(self.tmp, "pending.json")
        lc._patch_location_history = lambda *a, **k: True
        lc._ask_dates_to_rerender = lambda ask: ["2023-11-05", "2023-11-03"]
        self.dispatched = []
        lc._dispatch_silent_rerender = lambda dates: (self.dispatched.extend(dates), len(dates))[1]

    def state(self, date, status, hours_ago=1):
        from datetime import datetime, timedelta, timezone
        at = (datetime.now(tz=timezone.utc) - timedelta(hours=hours_ago)).isoformat()
        with open(os.path.join(self.tmp, f"{date}.json"), "w") as f:
            json.dump({"date": date, "status": status, "updated_at": at}, f)

    def confirm(self):
        ask = {"centroid": fake_at(0, 0), "first_sample_ts": "2023-11-05T22:46:31+00:00",
               "last_sample_ts": "2023-11-05T23:12:34+00:00"}
        with redirect_stderr(io.StringIO()):
            return self.lc._write_confirmation(ask, {"name": "Corner Market", "source": "user_answer"},
                                               "lc-visit-x", remove_pending=False)

    def test_an_open_fix_loop_day_is_not_rerendered(self):
        self.state("2023-11-05", "queued")
        entry = self.confirm()
        self.assertEqual(self.dispatched, ["2023-11-03"])
        self.assertEqual(entry["silent_rerender_left_to_fix_loop"], ["2023-11-05"])

    def test_a_closed_or_stale_fix_loop_day_is_rerendered(self):
        self.state("2023-11-05", "confirmed")
        self.state("2023-11-03", "awaiting_owner", hours_ago=72)
        self.confirm()
        self.assertEqual(sorted(self.dispatched), ["2023-11-03", "2023-11-05"])

    def test_the_kill_switch_rerenders_regardless(self):
        self.state("2023-11-05", "awaiting_owner")
        os.environ["LC_RERENDER_IGNORE_FIX_LOOP"] = "1"
        try:
            self.confirm()
        finally:
            del os.environ["LC_RERENDER_IGNORE_FIX_LOOP"]
        self.assertIn("2023-11-05", self.dispatched)


if __name__ == "__main__":
    unittest.main()
