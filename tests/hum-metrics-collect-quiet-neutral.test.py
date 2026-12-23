#!/usr/bin/env python3
"""quiet_is_neutral: a lane nobody reacts to is not a decaying lane."""
import importlib.machinery
import importlib.util
import os
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))
loader = importlib.machinery.SourceFileLoader(
    "hmc_quiet", os.path.join(HERE, "..", "bin", "hum-metrics-collect"))
spec = importlib.util.spec_from_loader("hmc_quiet", loader)
hmc = importlib.util.module_from_spec(spec)
loader.exec_module(hmc)


def row(day):
    return {"date": f"2030-01-{day:02d}",
            "lane_yield": {"art": {"surfaced": 1, "reactions": {}}}}


class QuietNeutral(unittest.TestCase):
    def types(self, **kw):
        state = {"daily": [row(d) for d in range(1, 7)]}
        return [e["type"] for e in hmc.detect_decay(state, row(7), **kw)]

    def test_silence_is_decay_by_default(self):
        self.assertIn("lane_decay_silent", self.types())

    def test_silence_is_not_decay_when_neutral(self):
        self.assertNotIn("lane_decay_silent", self.types(quiet_is_neutral=True))


if __name__ == "__main__":
    unittest.main()
