"""segment-ask known_answer — a stop the records already answer is not turned into a card.

The speak gate resolved most location cards as already answerable after they were
built: a duplicate visit row of a stop already named, a stop at the airport around
a booked flight, the car-rental pickup. `known_answer` compares times only, and it
writes nothing to the stop: the answer goes to the card events log.

Run: python3 tests/segment-ask-known.test.py
"""
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(os.path.dirname(HERE), "bin", "segment-ask")
os.environ.setdefault("SUPABASE_URL", "https://example.invalid")


def load():
    mod = type(sys)("segment_ask_known_under_test")
    mod.__dict__["__name__"] = "segment_ask_known_under_test"
    mod.__dict__["__file__"] = SCRIPT
    with open(SCRIPT) as fh:
        exec(compile(fh.read(), SCRIPT, "exec"), mod.__dict__)
    return mod


TZ = timezone(timedelta(hours=2))  # a synthetic zone


def t(h, m=0, day=6):
    return datetime(2026, 12, day, h, m, tzinfo=TZ)


class KnownAnswer(unittest.TestCase):
    def setUp(self):
        self.sa = load()

    def test_a_duplicate_of_a_named_stop_is_known(self):
        wins = [(t(8, 53), t(12, 33), "Home", "named")]
        self.assertIn("Home", self.sa.known_answer(t(9, 0), t(12, 31), wins, []))

    def test_a_small_overlap_is_not_enough(self):
        wins = [(t(7, 53), t(9, 13), "Cafe", "user-confirmed")]
        self.assertIsNone(self.sa.known_answer(t(9, 0), t(12, 31), wins, []))

    def test_a_stretch_marked_not_a_stop(self):
        wins = [(t(17, 53), t(18, 23), "", "non-stop")]
        self.assertIn("not a stop", self.sa.known_answer(t(17, 58), t(18, 22), wins, []))

    def test_a_stop_inside_a_booked_flight_window(self):
        flight = {"type": "flight", "status": "confirmed",
                  "depart": "2026-12-05T09:36:00+02:00", "arrive": "2026-12-05T12:27:00+02:00"}
        self.assertIn("flight", self.sa.known_answer(t(12, 38, 5), t(12, 57, 5), [], [flight]))
        self.assertIn("flight", self.sa.known_answer(t(8, 43, 5), t(9, 23, 5), [], [flight]))
        self.assertIsNone(self.sa.known_answer(t(8, 3, 5), t(9, 23, 5), [], [flight]),
                          "a stop more than an hour before departure may be a cafe on the way")
        self.assertIsNone(self.sa.known_answer(t(13, 23, 5), t(13, 53, 5), [], [flight]))
        self.assertIsNone(self.sa.known_answer(t(6, 53, 5), t(7, 53, 5), [], [flight]))

    def test_a_cancelled_booking_answers_nothing(self):
        flight = {"type": "flight", "status": "cancelled",
                  "depart": "2026-12-05T09:36:00+02:00", "arrive": "2026-12-05T12:27:00+02:00"}
        self.assertIsNone(self.sa.known_answer(t(12, 38, 5), t(12, 57, 5), [], [flight]))

    def test_the_car_rental_pickup(self):
        car = {"type": "car_rental", "status": "confirmed", "depart": "2026-12-04T09:49:00+02:00"}
        self.assertIn("car rental", self.sa.known_answer(t(9, 32, 4), t(9, 50, 4), [], [car]))
        self.assertIsNone(self.sa.known_answer(t(10, 53, 4), t(11, 23, 4), [], [car]))

    def test_a_booking_time_without_an_offset_is_skipped_not_a_crash(self):
        naive = {"type": "flight", "status": "confirmed", "depart": "2027-01-10T12:00:00", "arrive": "2027-01-10"}
        car = {"type": "car_rental", "status": "confirmed", "depart": "2027-01-10"}
        self.assertIsNone(self.sa.known_answer(t(12, 38), t(12, 57), [], [naive, car]))

    def test_an_accommodation_booking_is_not_a_journey(self):
        stay = {"type": "accommodation", "status": "confirmed", "depart": "2026-12-06T15:00:00+02:00"}
        self.assertIsNone(self.sa.known_answer(t(14, 43), t(15, 23), [], [stay]))

    def test_known_lines_go_to_the_card_events_log(self):
        path = os.path.join(tempfile.mkdtemp(), "events.jsonl")
        os.environ["JORI_CARD_EVENTS"] = path
        try:
            self.sa.log_known("v1", "overlaps a stop already named: Home")
        finally:
            os.environ.pop("JORI_CARD_EVENTS", None)
        with open(path) as fh:
            row = json.loads(fh.readline())
        self.assertEqual((row["kind"], row["ref"], row["outcome"], row["by"]),
                         ("location_stop", "v1", "suppressed", "known-answer"))


if __name__ == "__main__":
    unittest.main()
