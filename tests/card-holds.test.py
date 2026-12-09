"""card holds — a card the speak gate held is not built and judged again.

One stop was put to the speak gate every 30
minutes, six times, and held six times as already answered. A held card is never
written to the chat, so segment-ask's "already asked" check never saw it. Now the
gate's verdict is kept per card key with a fingerprint (lib/card_holds.py): while
it stands the same card is suppressed before the gate; changed facts reopen it.

Run: python3 tests/card-holds.test.py
"""
import io
import json
import os
import sys
import tempfile
import types
import unittest
from argparse import Namespace
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ROOT, "lib"))
import card_holds  # noqa: E402

CHOICE = os.path.join(ROOT, "bin", "choice")
SEGMENT_ASK = os.path.join(ROOT, "bin", "segment-ask")


def load(script, name):
    mod = type(sys)(name)
    mod.__dict__["__name__"] = name
    mod.__dict__["__file__"] = script
    with open(script) as fh:
        exec(compile(fh.read(), script, "exec"), mod.__dict__)
    return mod


class Ledger(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        os.environ["JORI_CARD_HOLDS"] = os.path.join(self.dir, "holds.json")
        os.environ["JORI_CARD_EVENTS"] = os.path.join(self.dir, "events.jsonl")

    def test_fingerprint_ignores_sublabels_and_follows_the_facts(self):
        a = card_holds.fingerprint("Where?", [{"label": "Cafe", "sublabel": "16m"}], {"start": "s", "end": "e"})
        b = card_holds.fingerprint("Where?", [{"label": "Cafe", "sublabel": "23m"}], {"start": "s", "end": "e"})
        self.assertEqual(a, b)
        self.assertNotEqual(a, card_holds.fingerprint("Where?", [{"label": "Bar"}], {"start": "s", "end": "e"}))
        self.assertNotEqual(a, card_holds.fingerprint("Where?", [{"label": "Cafe"}], {"start": "s", "end": "x"}))
        self.assertNotEqual(a, card_holds.fingerprint("Where?", [{"label": "Cafe"}], {"start": "s", "end": "e"},
                                                      facts="due 2026-12-10"))

    def test_resolve_stands_two_weeks_drop_three_days_then_two_weeks_once_held_twice(self):
        t0 = datetime(2026, 12, 1, 12, tzinfo=timezone.utc)
        card_holds.record_hold("location_stop", "v1", "fp", "resolve", "home", now=t0)
        self.assertTrue(card_holds.standing("location_stop", "v1", "fp", now=t0 + timedelta(days=13)))
        self.assertIsNone(card_holds.standing("location_stop", "v1", "fp", now=t0 + timedelta(days=15)))
        card_holds.record_hold("project_task_change", "pt-1:rescheduled", "fp", "drop", "routine", now=t0)
        self.assertTrue(card_holds.standing("project_task_change", "pt-1:rescheduled", "fp", now=t0 + timedelta(days=2)))
        self.assertIsNone(card_holds.standing("project_task_change", "pt-1:rescheduled", "fp", now=t0 + timedelta(days=4)))
        h = card_holds.record_hold("project_task_change", "pt-1:rescheduled", "fp", "drop", "again",
                                   now=t0 + timedelta(days=4))
        self.assertEqual(h["times"], 2)
        self.assertTrue(card_holds.standing("project_task_change", "pt-1:rescheduled", "fp",
                                            now=t0 + timedelta(days=15)))

    def test_a_changed_fingerprint_is_not_held_but_the_ref_still_counts_for_segment_ask(self):
        card_holds.record_hold("location_stop", "v1", "fp-old", "resolve", "home")
        self.assertIsNone(card_holds.standing("location_stop", "v1", "fp-new"))
        self.assertTrue(card_holds.standing("location_stop", "v1"))
        self.assertEqual(card_holds.held_refs("location_stop"), {"v1"})
        self.assertEqual(card_holds.held_refs("project_task_change"), set())

    def test_send_and_rewrite_verdicts_are_not_holds(self):
        self.assertIsNone(card_holds.record_hold("location_stop", "v1", "fp", "send"))
        self.assertIsNone(card_holds.record_hold("location_stop", "v1", "fp", "rewrite"))
        self.assertEqual(card_holds.held_refs("location_stop"), set())


class ChoiceSend(unittest.TestCase):
    """`choice send` with the gate and Supabase stubbed."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        os.environ["JORI_CARD_HOLDS"] = os.path.join(self.dir, "holds.json")
        os.environ["JORI_CARD_EVENTS"] = os.path.join(self.dir, "events.jsonl")
        os.environ["JORI_QUESTION_HOLD_RELEASE"] = "1"  # no question-hold gate in a test
        self.ch = load(CHOICE, "choice_holds_under_test")
        self.gate_calls = []
        self.inserted = []
        self.verdict = {"deliver": False, "verdict": "resolve", "reason": "already named Home"}
        test = self

        def fake_run(cmd, *a, **kw):
            if "speak-gate-live" in " ".join(map(str, cmd)) and "gate" in cmd:
                test.gate_calls.append(kw.get("input"))
                return types.SimpleNamespace(stdout=json.dumps(test.verdict), stderr="", returncode=0)
            return types.SimpleNamespace(stdout="", stderr="", returncode=0)

        self.ch.subprocess = types.SimpleNamespace(run=fake_run)

        def fake_req(path, method="GET", body=None):
            test.inserted.append(body)
            return [{"id": "m-1"}]

        self.ch.req = fake_req

    def tearDown(self):
        os.environ.pop("JORI_QUESTION_HOLD_RELEASE", None)

    def send(self, prompt="09:00-12:30 (210 min) - which of these was it?", ref="v1", facts=None):
        a = Namespace(kind="location_stop", ref=ref, prompt=prompt, text=None, subject_json=None,
                      image_url=None, option=["Home", "Cafe One|16m"], option_image=[],
                      no_place_photos=True, default=None, expires_h=12, channel="chat",
                      push=None, no_push=True, urgent=False, facts=facts)
        out = io.StringIO()
        with redirect_stdout(out):
            self.ch.cmd_send(a)
        return json.loads(out.getvalue())

    def events(self):
        with open(os.environ["JORI_CARD_EVENTS"]) as fh:
            return [json.loads(l) for l in fh if l.strip()]

    def test_a_resolved_card_is_suppressed_before_the_gate_next_cycle(self):
        first = self.send()
        self.assertEqual(first["by"], "speak-gate")
        self.assertEqual(len(self.gate_calls), 1)
        second = self.send()
        self.assertEqual(second["by"], "card-backoff")
        self.assertEqual(len(self.gate_calls), 1, "the gate must not judge the same card twice")
        self.assertEqual(self.inserted, [], "a held card is never written to the chat")
        self.assertEqual([(e["outcome"], e["by"]) for e in self.events()],
                         [("held", "speak-gate"), ("suppressed", "backoff")])

    def test_changed_facts_are_judged_again(self):
        self.send(facts="due 2026-12-10")
        self.send(facts="due 2026-12-14")
        self.assertEqual(len(self.gate_calls), 2)

    def test_a_delivered_card_leaves_no_hold(self):
        self.verdict = {"deliver": True, "verdict": "send", "text": None, "review_file": None}
        out = self.send()
        self.assertEqual(out["message_id"], "m-1")
        self.send()
        self.assertEqual(len(self.gate_calls), 2)

    def test_a_card_without_a_ref_is_never_held_back(self):
        self.send(ref=None)
        self.send(ref=None)
        self.assertEqual(len(self.gate_calls), 2)


class SegmentAsk(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        os.environ["JORI_CARD_HOLDS"] = os.path.join(self.dir, "holds.json")
        os.environ.setdefault("SUPABASE_URL", "https://example.invalid")
        self.sa = load(SEGMENT_ASK, "segment_ask_holds_under_test")

    def test_a_held_stop_counts_as_asked(self):
        card_holds.record_hold("location_stop", "v-held", "fp", "resolve", "home")
        self.sa.get = lambda path: []
        self.assertIn("v-held", self.sa.already_asked())

    def test_no_ledger_is_no_held_refs(self):
        self.sa.get = lambda path: []
        self.assertEqual(self.sa.already_asked(), set())


if __name__ == "__main__":
    unittest.main()
