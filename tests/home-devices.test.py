"""home-devices: the heartbeat sweep over a synthetic roster (fake sites, MACs,
IPs and camera names; every subprocess is stubbed — nothing is probed, no
device is touched, no mail is sent).

Covers: off when no roster; DOWN only after DOWN_AFTER failed sweeps and UP on
the first good one; the down_after_min hold; a temporary down_after that lapses; ARP proof by the device's own or
an alt MAC; a device with no lease record found in the ARP table or at its last
good address (own MAC only), or at its roster address, whichever is current, or
by a rate-limited scan of the LAN, and "couldn't check" rather than DOWN when the
lease list itself is broken, while several devices failing at their addresses
still go DOWN together; a remote site's anchor gating the rest; camera
connection matched case-insensitively and the low-battery / recharged pair;
cloud checks "not judged" without a homectl; alerts to the instance owner
(alert_to overrides); the outage log (a row on DOWN, a completed row on UP, both
timed from the first missed sweep, nothing for a nap under the hold or a dry
run) and the `outages` report; named locks read in one call; the daily tier
(never emailed, seeded when missing at its first check, one summary section a
day after its hour, kept when the hand-off fails); client lists (not judged
while their router is down or when they show none of the expected devices,
read at most every every_min, a refused password not retried until it
changes); a maintenance window; a home's internet judged by its TTLock gateways
(down only when every one is offline, not judged when TTLock can't be read,
TTLock named as the likelier cause when the whole account is offline); a
home's internet outage as one email down and one back (devices that trip before
the anchor held and folded in, devices that lag the return waited for, a home
with no signal judged by all its devices, two homes in one sweep in one email);
a site's witness telling "the router is offline" from "the internet is down".

Run: python3 tests/home-devices.test.py
"""
import contextlib
import datetime as dt
import fcntl
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(os.path.dirname(HERE), "bin", "home-devices")

ROSTER = {
    "lock_cloud_script": "fake-lock.py",
    "ring_battery_alert_pct": 25,
    "sites": {
        "home": {"label": "Home", "kind": "router", "router_ssh": "root@192.0.2.1", "router_ip": "192.0.2.1", "ring_prefix": "hm "},
        "flat": {"label": "Flat", "kind": "cloud"},
        "barn": {"label": "Barn", "kind": "cloud"},
        "cabin": {"label": "Cabin", "kind": "remote", "ring_prefix": "cb ", "unreachable_cause": "Cause is one of: the cabin's internet or its gateway."},
    },
    "devices": [
        {"site": "home", "name": "Test router", "check": "router"},
        {"site": "home", "name": "Test lamp", "mac": "02:00:00:00:00:01"},
        {"site": "home", "name": "Test extender client", "mac": "02:00:00:00:00:02", "alt_macs": ["02:00:00:00:00:a2"]},
        {"site": "home", "name": "Test doorbell", "mac": "02:00:00:00:00:03", "down_after_min": 60},
        {"site": "home", "name": "Test lock", "check": "lock_cloud"},
        {"site": "cabin", "name": "Test anchor", "check": "remote", "anchor": True, "ip": "198.51.100.5", "ports": [443]},
        {"site": "cabin", "name": "Test switch", "check": "remote", "ip": "198.51.100.36", "ports": [80]},
        {"site": "cabin", "name": "Test camera", "check": "ring", "ring_name": "cb porch"},
        {"site": "flat", "name": "Cable internet", "check": "ttlock_internet", "gateways": [101, 102], "down_note": "Codes queue until it is back."},
        {"site": "barn", "name": "Fiber internet", "check": "ttlock_internet", "gateways": [201]},
    ],
    "ignore": {"02:00:00:00:00:99": "a phone"},
}
LEASES = {"02:00:00:00:00:01": "192.0.2.11", "02:00:00:00:00:02": "192.0.2.12", "02:00:00:00:00:03": "192.0.2.13"}


class Fake:
    """Stands in for subprocess.run: the router, ping, nc, the homectl python and email-send."""

    def __init__(self):
        self.lan = {ip: "ping" for ip in LEASES.values()}  # ip -> "ping" | "arp <mac>" | "none"
        self.leases = dict(LEASES)  # what the router's lease file holds
        self.neigh = []  # the router's `ip neigh` lines: "<ip> dev br-lan lladdr <mac> <STATE>"
        self.scan = []  # the neighbour table after a LAN scan, same line shape
        self.scans = 0
        self.remote_up = {"198.51.100.5": True, "198.51.100.36": True}
        self.ring = {"CB Porch": {"conn": "online", "battery": 80}}
        self.lock = True
        self.gateways = {101: True, 102: True, 201: True}  # TTLock gateway id -> online; None = account unreadable
        self.ssh_ok = True
        self.witness = True  # the cabin server's own address answers
        self.emails = []
        self.email_envs = []
        self.email_out = ""  # what email-send prints ("Held: not sent ..." when the gate holds it)
        self.calls = []
        self.digests = []  # what home-devices handed to `speak-gate-live digest`
        self.digest_out = '{"ok": true, "id": "x"}'

    def __call__(self, argv, input=None, capture_output=False, text=False, timeout=None, cwd=None, errors=None, env=None):
        self.calls.append(argv)
        out, rc = "", 0
        exe = os.path.basename(argv[0])
        if exe == "ssh":
            cmd = argv[-1]
            if not self.ssh_ok:
                return Res(255, "", "ssh: connect timed out")
            if "dhcp.leases" in cmd:
                out = "".join(f"1700000000 {m} {ip} host{i} *\n" for i, (m, ip) in enumerate(self.leases.items()))
            elif cmd.startswith("ip neigh show dev"):
                out = "".join(line + "\n" for line in self.neigh)
            elif cmd.startswith("IFACES="):
                self.scans += 1
                if self.scan is None:
                    return Res(1, "", "scan failed")
                out = "".join(line + "\n" for line in self.scan)
            else:
                out = "".join(f"{ip} {self.lan.get(ip, 'none')}\n" for ip in (input or "").split())
        elif exe == "ping":
            rc = 0 if self.remote_up.get(argv[-1], argv[-1] == "192.0.2.1") else 1
        elif exe == "nc":
            rc = 0 if argv[-2] == "203.0.113.5" and self.witness else 1
        elif exe == "python":
            code = argv[2]
            if "RingClient" in code:
                out = json.dumps(self.ring)
            else:  # lock_cloud: {lock key: connected}; "_default" = the script's own lock
                out = json.dumps(self.lock if isinstance(self.lock, dict) else {"_default": self.lock})
        elif exe == "lock-health":
            assert argv[1:] == ["gateways", "--json"], argv
            if self.gateways is None:
                out, rc = json.dumps({"ok": False, "error": "token expired"}), 1
            else:
                out = json.dumps({"ok": True, "gateways": [{"id": i, "name": f"G{i}", "online": o} for i, o in self.gateways.items()]})
        elif exe == "speak-gate-live":
            self.digests.append(json.loads(input))
            out = self.digest_out
        elif exe == "email-send":
            self.emails.append(argv)
            self.email_envs.append(env)
            out = self.email_out
        else:
            raise AssertionError(f"unexpected subprocess {argv}")
        return Res(rc, out, "")


class Res:
    def __init__(self, rc, out, err):
        self.returncode, self.stdout, self.stderr = rc, out, err


class HomeDevicesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.local = os.path.join(self.tmp, "local")
        self.install = os.path.join(self.tmp, "install")
        os.makedirs(os.path.join(self.local, "config"))
        os.makedirs(os.path.join(self.install, "bin"))
        # A homectl venv: bin/homectl -> <tree>/.venv/bin/homectl, python beside it.
        venv = os.path.join(self.tmp, "hc", ".venv", "bin")
        os.makedirs(venv)
        for f in ("homectl", "python"):
            open(os.path.join(venv, f), "w").close()
        os.symlink(os.path.join(venv, "homectl"), os.path.join(self.install, "bin", "homectl"))
        self.env = {k: os.environ.get(k) for k in ("JORI_HOME", "JORI_LOCAL_DIR", "HOMECTL_BIN", "JORI_OWNER_EMAIL", "JORI_TZ", "JORI_HOST", "JORI_HOST_LABEL", "HOME_DEVICES_EMAIL_SEND", "HOME_DEVICES_DIGEST")}
        for k in self.env:
            os.environ.pop(k, None)
        os.environ["JORI_HOME"] = self.install
        os.environ["JORI_LOCAL_DIR"] = self.local
        os.environ["HOME_DEVICES_EMAIL_SEND"] = os.path.join(self.install, "bin", "email-send")
        os.environ["HOME_DEVICES_DIGEST"] = os.path.join(self.install, "bin", "speak-gate-live")
        self.write("instance.json", {"owner_email": "owner@example.com", "tz": "UTC", "host": "test-host", "host_label": "the test host"})
        self.write("config/home-devices.json", ROSTER)
        self.fake = Fake()
        self.t = dt.datetime(2026, 1, 5, 12, 0, tzinfo=dt.timezone.utc)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)
        for k, v in self.env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def write(self, rel, data):
        with open(os.path.join(self.local, rel), "w") as f:
            json.dump(data, f)

    def load(self):
        loader = importlib.machinery.SourceFileLoader("home_devices_under_test", SCRIPT)
        spec = importlib.util.spec_from_loader(loader.name, loader)
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        mod.subprocess.run = self.fake  # the module's own reference to subprocess
        mod.now_iso = lambda: self.t.isoformat(timespec="seconds")
        return mod

    def sweep(self, mod, minutes=2):
        mod.RING["data"] = "unfetched"
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            mod.cmd_sweep(type("A", (), {"dry_run": False})(), mod.roster_cfg())
        self.t += dt.timedelta(minutes=minutes)
        return out.getvalue()

    def state(self):
        with open(os.path.join(self.install, "data", "home-devices-state.json")) as f:
            return json.load(f)

    def subjects(self):
        return [a[a.index("--subject") + 1] for a in self.fake.emails]

    def test_off_without_roster(self):
        os.remove(os.path.join(self.local, "config", "home-devices.json"))
        mod = self.load()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            for cmd in ("sweep", "status", "unlisted"):
                sys.argv = ["home-devices", cmd]
                mod.main()
        self.assertEqual(out.getvalue().count("no home devices configured"), 3)
        self.assertEqual(self.fake.calls, [])

    def test_all_up_sends_nothing_and_writes_state(self):
        mod = self.load()
        self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        state = self.state()
        self.assertEqual({k: v["status"] for k, v in state["devices"].items()}, {d["name"]: "up" for d in ROSTER["devices"]})
        self.assertEqual(state["devices"]["Test lock"]["detail"], "cloud: connected")
        self.assertEqual(state["devices"]["Test camera"]["detail"], "Ring: online")

    def test_ttlock_internet_down_only_when_every_gateway_is_offline(self):
        mod = self.load()
        self.fake.gateways[101] = False  # one flaky gateway: still up
        for _ in range(3):
            self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        self.assertEqual(self.state()["devices"]["Cable internet"]["detail"], "TTLock: 1 of 2 gateways online")
        self.fake.gateways[102] = False
        for _ in range(4):  # 6 and 8 min: the kept reading; 10 and 12: two misses
            self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        self.sweep(mod)
        self.assertEqual(self.subjects(), ["Internet down at Flat"])
        body = self.fake.emails[0][self.fake.emails[0].index("--body") + 1]
        self.assertIn("TTLock: all 2 gateways offline", body)
        self.assertIn("Codes queue until it is back.", body)
        self.fake.gateways[102] = True
        for _ in range(5):  # once DOWN it is back to one reading every 10 min
            self.sweep(mod)
        self.assertEqual(self.subjects()[-1], "Internet back at Flat (down 14m)")

    def ttlock_reads(self):
        return sum(1 for a in self.fake.calls if os.path.basename(a[0]) == "lock-health")

    def test_ttlock_is_read_every_ten_minutes_not_every_sweep(self):
        mod = self.load()
        for _ in range(30):  # an hour of sweeps
            self.sweep(mod)
        self.assertEqual(self.ttlock_reads(), 6)
        self.assertEqual(self.state()["devices"]["Cable internet"]["checked"], self.state()["last_sweep"])

    def test_ttlock_refusing_every_call_is_not_asked_every_sweep(self):
        mod = self.load()
        self.fake.gateways = None
        for _ in range(30):
            self.sweep(mod)
        self.assertEqual(self.ttlock_reads(), 6)
        self.assertEqual(self.fake.emails, [])

    def test_ttlock_blip_needs_three_readings_of_its_own(self):
        mod = self.load()
        self.fake.gateways.update({101: False, 102: False})
        self.sweep(mod)
        self.fake.gateways[102] = True  # back before the second reading
        for _ in range(4):
            self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        self.assertEqual(self.ttlock_reads(), 2)

    def test_ttlock_every_min_is_the_rosters_to_set(self):
        self.write("config/home-devices.json", {**ROSTER, "ttlock_every_min": 20})
        mod = self.load()
        for _ in range(30):
            self.sweep(mod)
        self.assertEqual(self.ttlock_reads(), 3)

    def test_ttlock_internet_unreadable_or_account_wide_outage(self):
        mod = self.load()
        self.fake.gateways = None  # the account can't be read: not judged, never DOWN
        for _ in range(4):
            self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        self.assertEqual(self.state()["devices"]["Cable internet"]["detail"], "TTLock cloud unavailable")
        self.fake.gateways = {101: False, 102: False, 201: False, 301: False}
        for _ in range(4):
            self.sweep(mod)
        body = self.fake.emails[0][self.fake.emails[0].index("--body") + 1]
        self.assertIn("more likely TTLock itself", body)

    def test_down_after_three_misses_then_back_up(self):
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "none"
        self.sweep(mod)
        self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        self.sweep(mod)
        self.assertEqual(self.subjects(), ["Offline: Home Test lamp"])
        argv = self.fake.emails[0]
        self.assertEqual(argv[argv.index("--to") + 1], "owner@example.com")
        body = argv[argv.index("--body") + 1]
        self.assertIn("Checked from the test host every 2 minutes", body)
        self.assertIn("Current view: ssh test-host ", body)
        self.fake.lan["192.0.2.11"] = "ping"
        self.sweep(mod)
        self.assertEqual(self.subjects()[-1], "Back online: Home Test lamp")

    def test_alerts_skip_the_speak_gate(self):
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "none"
        for _ in range(3):
            self.sweep(mod)
        self.assertEqual(self.subjects(), ["Offline: Home Test lamp"])
        self.assertEqual((self.fake.email_envs[0] or {}).get("SPEAK_GATE_EMAIL"), "0")

    def test_a_held_email_is_logged_as_not_sent_and_not_retried(self):
        mod = self.load()
        self.fake.email_out = "Held: not sent — the speak gate held it (digest: routine)."
        self.fake.lan["192.0.2.11"] = "none"
        self.sweep(mod)
        self.sweep(mod)
        err = io.StringIO()
        mod.RING["data"] = "unfetched"
        with contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(err):
            mod.cmd_sweep(type("A", (), {"dry_run": False})(), mod.roster_cfg())
        self.assertNotIn("emailed", out.getvalue())
        self.assertIn("NOT emailed, held by the speak gate", err.getvalue())
        self.assertEqual(self.state()["pending"], [])
        self.assertEqual(len(self.fake.emails), 1)

    def test_alert_to_overrides_owner(self):
        self.write("config/home-devices.json", {**ROSTER, "alert_to": "alerts@example.com"})
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "none"
        for _ in range(3):
            self.sweep(mod)
        argv = self.fake.emails[0]
        self.assertEqual(argv[argv.index("--to") + 1], "alerts@example.com")

    def test_hold_suppresses_a_short_nap(self):
        mod = self.load()
        self.fake.lan["192.0.2.13"] = "none"
        for _ in range(5):  # 10 minutes of misses, under the 60-minute hold
            self.sweep(mod)
        self.fake.lan["192.0.2.13"] = "ping"
        self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        self.fake.lan["192.0.2.13"] = "none"
        for _ in range(3):
            self.sweep(mod, minutes=30)
        self.assertEqual(self.subjects(), ["Offline: Home Test doorbell"])

    def test_down_after_lowers_the_bar_until_it_lapses(self):
        roster = json.loads(json.dumps(ROSTER))
        roster["devices"][1].update(down_after=1, down_after_until=(self.t + dt.timedelta(minutes=5)).isoformat())
        self.write("config/home-devices.json", roster)
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "none"
        self.sweep(mod)  # one miss inside the window is enough
        self.assertEqual(self.subjects(), ["Offline: Home Test lamp"])
        self.fake.lan["192.0.2.11"] = "ping"
        self.sweep(mod)
        self.sweep(mod)  # now past the window
        self.fake.lan["192.0.2.11"] = "none"
        self.sweep(mod)
        self.sweep(mod)
        self.assertEqual(len(self.fake.emails), 2)  # Offline, Back online; back on three misses
        self.sweep(mod)
        self.assertEqual(self.subjects()[-1], "Offline: Home Test lamp")

    def test_arp_proof_by_alt_mac_and_wrong_mac(self):
        mod = self.load()
        self.fake.lan["192.0.2.12"] = "arp 02:00:00:00:00:a2"
        self.fake.lan["192.0.2.11"] = "arp 02:00:00:00:00:77"
        res = mod.check_all(mod.roster_cfg())
        self.assertEqual(res["Test extender client"], (True, "192.0.2.12 ARP"))
        self.assertEqual(res["Test lamp"], (False, "192.0.2.11 answered by another MAC 02:00:00:00:00:77"))

    def test_missing_lease_falls_back_to_the_arp_table(self):
        # dnsmasq restarted and lost two records; both devices are still on the LAN.
        mod = self.load()
        del self.fake.leases["02:00:00:00:00:01"]
        del self.fake.leases["02:00:00:00:00:02"]
        self.fake.lan["192.0.2.21"] = "ping"
        self.fake.lan["192.0.2.22"] = "ping"
        self.fake.neigh = [
            "192.0.2.98 dev br-lan lladdr 02:00:00:00:00:01 STALE",  # an older address of the lamp
            "192.0.2.21 dev br-lan lladdr 02:00:00:00:00:01 REACHABLE",  # the fresh one wins
            "192.0.2.22 dev br-lan lladdr 02:00:00:00:00:a2 REACHABLE",  # the extender, at one address only
            "fe80::1 dev br-lan lladdr 02:00:00:00:00:03 REACHABLE",  # IPv6 is no evidence
        ]
        res = mod.check_all(mod.roster_cfg())
        self.assertEqual(res["Test lamp"], (True, "192.0.2.21 ping (no lease record, from ARP table)"))
        self.assertEqual(res["Test extender client"], (True, "192.0.2.22 ping (no lease record, from ARP table)"))
        self.assertEqual(res["Test doorbell"], (True, "192.0.2.13 ping"))  # still has its lease

    def test_an_extender_seen_at_several_addresses_is_not_taken_for_one_device(self):
        # An extender answers for every device behind it, so its MAC at two
        # addresses does not say which is this device's: it is not taken, and
        # with half the lease list gone the device is not judged rather than
        # judged at a guessed address.
        mod = self.load()
        del self.fake.leases["02:00:00:00:00:01"]
        del self.fake.leases["02:00:00:00:00:02"]
        self.fake.lan["192.0.2.21"] = "ping"
        self.fake.lan["192.0.2.22"] = "ping"
        self.fake.neigh = [
            "192.0.2.21 dev br-lan lladdr 02:00:00:00:00:01 REACHABLE",
            "192.0.2.99 dev br-lan lladdr 02:00:00:00:00:a2 STALE",
            "192.0.2.22 dev br-lan lladdr 02:00:00:00:00:a2 REACHABLE",
        ]
        res = mod.check_all(mod.roster_cfg())
        self.assertEqual(res["Test lamp"], (True, "192.0.2.21 ping (no lease record, from ARP table)"))
        self.assertIsNone(res["Test extender client"][0])
        self.assertIn("couldn't check", res["Test extender client"][1])

    def test_missing_lease_and_no_usable_arp_entry_is_still_down(self):
        mod = self.load()
        self.fake.neigh = ["192.0.2.31 dev br-lan lladdr 02:00:00:00:00:03 FAILED"]
        # One record missing at a time: a lease list missing two of these three
        # devices reads as broken (test_broken_lease_list_with_no_trace_is_not_judged).
        for mac, name in (("02:00:00:00:00:01", "Test lamp"), ("02:00:00:00:00:03", "Test doorbell")):
            self.fake.leases = dict(LEASES)
            del self.fake.leases[mac]
            self.assertEqual(mod.check_all(mod.roster_cfg())[name], (False, "no DHCP lease"))

    def test_missing_lease_with_a_dead_arp_entry_is_down(self):
        mod = self.load()
        del self.fake.leases["02:00:00:00:00:01"]
        self.fake.lan["192.0.2.41"] = "none"
        self.fake.neigh = ["192.0.2.41 dev br-lan lladdr 02:00:00:00:00:01 STALE"]
        res = mod.check_all(mod.roster_cfg())
        self.assertEqual(res["Test lamp"], (False, "192.0.2.41 no ping, no ARP (no lease record, from ARP table)"))

    def test_empty_lease_list_devices_answer_at_their_last_address(self):
        # dnsmasq restarted with an empty lease list and the ARP table has
        # nothing for them; each device still answers, with its own MAC (or the
        # extender's), at the address it had when last judged up.
        mod = self.load()
        self.sweep(mod)
        self.assertEqual(self.state()["devices"]["Test lamp"]["ip"], "192.0.2.11")
        self.fake.leases = {}
        self.fake.lan["192.0.2.11"] = "ping 02:00:00:00:00:01"
        self.fake.lan["192.0.2.12"] = "arp 02:00:00:00:00:a2"
        self.fake.lan["192.0.2.13"] = "arp 02:00:00:00:00:03"
        for _ in range(5):
            self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        devs = self.state()["devices"]
        for name in ("Test lamp", "Test extender client", "Test doorbell"):
            self.assertEqual((devs[name]["status"], devs[name]["fails"]), ("up", 0), name)
        self.assertEqual(devs["Test lamp"]["detail"], "192.0.2.11 ping (no lease record, at its last good address)")
        self.assertEqual(devs["Test extender client"]["detail"], "192.0.2.12 ARP (no lease record, at its last good address)")
        self.assertEqual(devs["Test doorbell"]["ip"], "192.0.2.13")

    def test_broken_lease_list_with_no_trace_is_not_judged(self):
        # A state file from before last good addresses were kept: the lamp had
        # missed one sweep. Then the lease list comes back empty and nothing
        # else knows where the devices are.
        os.makedirs(os.path.join(self.install, "data"))
        with open(os.path.join(self.install, "data", "home-devices-state.json"), "w") as f:
            json.dump({"devices": {"Test lamp": {"status": "up", "fails": 1, "failing_since": "2026-01-05T11:51:00+00:00",
                                                 "detail": "192.0.2.11 no ping, no ARP", "last_seen": "2026-01-05T11:49:00+00:00"}},
                       "pending": []}, f)
        mod = self.load()
        self.fake.leases = {}
        for _ in range(5):
            self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        devs = self.state()["devices"]
        want = "couldn't check: the router's lease list is missing 3 of 3 devices (DHCP restart?)"
        for name in ("Test lamp", "Test extender client", "Test doorbell"):
            self.assertEqual((devs[name]["status"], devs[name]["detail"]), ("up", want), name)
        self.assertEqual(devs["Test lamp"]["fails"], 1)  # not counted while not judged
        self.assertEqual(devs["Test router"]["detail"], "SSH OK")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            mod.cmd_status(None, mod.roster_cfg())
        line = next(ln for ln in out.getvalue().splitlines() if "Test lamp" in ln)
        self.assertEqual(line.split()[0], "??", line)
        self.assertIn(want, line)

    def test_intact_lease_list_several_silent_devices_still_go_down(self):
        # A real outage (an extender losing power) takes several devices down
        # at once; their leases are intact, so each is a miss as always.
        mod = self.load()
        for ip in LEASES.values():
            self.fake.lan[ip] = "none"
        self.sweep(mod, minutes=30)  # 30-minute steps clear the doorbell's 60-minute hold too
        self.sweep(mod, minutes=30)
        self.assertEqual(self.fake.emails, [])
        self.sweep(mod, minutes=30)
        self.assertEqual(self.subjects(), ["Offline: Home Test lamp; Home Test extender client; Home Test doorbell"])

    def test_one_missing_lease_is_not_a_broken_lease_list(self):
        mod = self.load()
        del self.fake.leases["02:00:00:00:00:01"]
        for _ in range(3):
            self.sweep(mod)
        self.assertEqual(self.subjects(), ["Offline: Home Test lamp"])
        self.assertEqual(self.state()["devices"]["Test lamp"]["detail"], "no DHCP lease")

    def test_long_down_devices_do_not_make_the_lease_list_look_broken(self):
        # Three devices gone for days have no leases; the list is otherwise
        # intact. The lamp, up until now, loses its lease with no trace: that is
        # one of the three devices we expect in the list, so it is a miss.
        gone = [{"site": "home", "name": f"Test gone {i}", "mac": f"02:00:00:00:00:0{i}"} for i in (4, 5, 6)]
        self.write("config/home-devices.json", {**ROSTER, "devices": ROSTER["devices"] + gone})
        os.makedirs(os.path.join(self.install, "data"))
        down = {"status": "down", "fails": 500, "since": "2026-01-01T00:00:00+00:00", "failing_since": "2026-01-01T00:00:00+00:00", "detail": "no DHCP lease"}
        with open(os.path.join(self.install, "data", "home-devices-state.json"), "w") as f:
            json.dump({"devices": {**{g["name"]: dict(down) for g in gone}, "Test lamp": {"status": "up", "fails": 0}}, "pending": []}, f)
        mod = self.load()
        del self.fake.leases["02:00:00:00:00:01"]
        self.sweep(mod)
        self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        self.sweep(mod)
        self.assertEqual(self.subjects(), ["Offline: Home Test lamp"])
        devs = self.state()["devices"]
        self.assertEqual((devs["Test lamp"]["status"], devs["Test lamp"]["detail"]), ("down", "no DHCP lease"))
        self.assertEqual({devs[g["name"]]["status"] for g in gone}, {"down"})

    def test_last_address_answered_by_another_mac_is_not_proof(self):
        mod = self.load()
        self.sweep(mod)  # all up: their addresses are remembered
        del self.fake.leases["02:00:00:00:00:01"]  # one of three missing: the lease list is fine
        moved = (False, "no DHCP lease (its last address 192.0.2.11 now answers with another MAC 02:00:00:00:00:77)")
        for answer in ("arp 02:00:00:00:00:77", "ping 02:00:00:00:00:77"):
            self.fake.lan["192.0.2.11"] = answer
            self.assertEqual(mod.check_all(mod.roster_cfg(), self.state())["Test lamp"], moved)
        # With the lease list broken, the same answer is "couldn't check", never up.
        self.fake.leases = {}
        self.fake.lan["192.0.2.12"] = "ping 02:00:00:00:00:02"
        self.fake.lan["192.0.2.13"] = "ping 02:00:00:00:00:03"
        res = mod.check_all(mod.roster_cfg(), self.state())
        self.assertEqual(res["Test lamp"], (None, "couldn't check: the router's lease list is missing 3 of 3 devices (DHCP restart?)"))
        self.assertEqual(res["Test doorbell"], (True, "192.0.2.13 ping (no lease record, at its last good address)"))
        # A ping there with no MAC shown proves something answers, not what.
        self.fake.lan["192.0.2.11"] = "ping"
        self.assertEqual(mod.check_all(mod.roster_cfg(), self.state())["Test lamp"],
                         (None, "couldn't check: something answers ping at its last address 192.0.2.11, but the router showed no MAC"))
        # Nothing answering there at all is a miss, as at a leased address.
        self.fake.lan["192.0.2.11"] = "none"
        self.assertEqual(mod.check_all(mod.roster_cfg(), self.state())["Test lamp"],
                         (False, "192.0.2.11 no ping, no ARP (no lease record, at its last good address)"))

    def fixed_lamp(self, **extra):
        """The roster with the lamp on a fixed address this router never leases."""
        devs = [{**d, "ip": "192.0.2.11", "lease": False, **extra} if d["name"] == "Test lamp" else d for d in ROSTER["devices"]]
        self.write("config/home-devices.json", {**ROSTER, "devices": devs})

    def lamp(self):
        return self.state()["devices"]["Test lamp"]

    def test_a_stale_roster_address_falls_back_to_the_last_good_one(self):
        self.fixed_lamp()
        mod = self.load()
        # Seen at its new address through the ARP table, then quiet there.
        self.fake.neigh = ["192.0.2.61 dev br-lan lladdr 02:00:00:00:00:01 REACHABLE"]
        self.fake.lan["192.0.2.61"] = "ping 02:00:00:00:00:01"
        self.sweep(mod)
        self.assertEqual(self.lamp()["ip"], "192.0.2.61")
        self.fake.neigh = []
        for old in ("none", "ping 02:00:00:00:00:77", "ping"):  # silent, another device's, no MAC shown
            self.fake.lan["192.0.2.11"] = old
            for _ in range(4):
                self.sweep(mod)
            self.assertEqual((self.lamp()["status"], self.lamp()["fails"], self.lamp()["detail"]),
                             ("up", 0, "192.0.2.61 ping (no lease record, at its last good address)"), old)
        self.assertEqual(self.fake.emails, [])
        self.assertEqual(self.fake.scans, 0)  # found without one

    def test_a_stale_last_good_address_does_not_hide_the_roster_one(self):
        self.fixed_lamp()
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "arp 02:00:00:00:00:01"
        self.fake.lan["192.0.2.61"] = "ping 02:00:00:00:00:77"
        state = {"devices": {"Test lamp": {"status": "up", "ip": "192.0.2.61"}}}
        self.assertEqual(mod.check_all(mod.roster_cfg(), state)["Test lamp"],
                         (True, "192.0.2.11 ARP (no lease record, at its last good address)"))

    def test_own_mac_beats_an_extender_answering_at_the_other_address(self):
        self.fixed_lamp(alt_macs=["02:00:00:00:00:a2"])
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "arp 02:00:00:00:00:a2"
        self.fake.lan["192.0.2.61"] = "ping 02:00:00:00:00:01"
        addrs = {}
        state = {"devices": {"Test lamp": {"status": "up", "ip": "192.0.2.61"}}}
        self.assertTrue(mod.check_all(mod.roster_cfg(), state, addrs)["Test lamp"][0])
        self.assertEqual(addrs["Test lamp"], "192.0.2.61")

    def test_another_mac_at_both_addresses_is_a_miss(self):
        self.fixed_lamp()
        mod = self.load()
        self.fake.lan["192.0.2.11"] = self.fake.lan["192.0.2.61"] = "ping 02:00:00:00:00:77"
        state = {"devices": {"Test lamp": {"status": "up", "ip": "192.0.2.61"}}}
        ok, detail = mod.check_all(mod.roster_cfg(), state)["Test lamp"]
        self.assertIs(ok, False)
        self.assertIn("now answers with another MAC", detail)

    def test_a_scan_finds_a_device_that_moved_while_quiet(self):
        self.fixed_lamp()
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "none"
        self.fake.lan["192.0.2.62"] = "ping 02:00:00:00:00:01"
        self.fake.scan = ["192.0.2.62 dev br-lan lladdr 02:00:00:00:00:01 REACHABLE"]
        for _ in range(5):
            self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        self.assertEqual((self.lamp()["status"], self.lamp()["ip"]), ("up", "192.0.2.62"))
        self.assertEqual(self.fake.scans, 1)  # remembered from then on

    def test_a_scan_is_rate_limited_and_a_real_outage_still_alerts(self):
        self.fixed_lamp()
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "none"
        for _ in range(3):
            self.sweep(mod)
        self.assertEqual(self.subjects(), ["Offline: Home Test lamp"])
        for _ in range(12):  # sweeps at 0..28 min: still the first scan
            self.sweep(mod)
        self.assertEqual(self.fake.scans, 1)
        self.sweep(mod)  # 30 min after it
        self.assertEqual(self.fake.scans, 2)

    def test_a_scan_takes_only_the_devices_own_mac(self):
        self.fixed_lamp(alt_macs=["02:00:00:00:00:a2"])
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "none"
        self.fake.lan["192.0.2.62"] = "arp 02:00:00:00:00:a2"
        self.fake.scan = ["192.0.2.62 dev br-lan lladdr 02:00:00:00:00:a2 REACHABLE"]
        self.assertIs(mod.check_all(mod.roster_cfg(), {"devices": {}})["Test lamp"][0], False)
        # In the table but gone by the time it is probed: no proof either.
        self.fake.scan = ["192.0.2.63 dev br-lan lladdr 02:00:00:00:00:01 STALE"]
        self.assertIs(mod.check_all(mod.roster_cfg(), {"devices": {}})["Test lamp"][0], False)
        self.assertEqual(self.fake.scans, 2)

    def test_a_failed_scan_leaves_the_verdict_alone(self):
        self.fixed_lamp()
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "none"
        self.fake.scan = None
        self.assertEqual(mod.check_all(mod.roster_cfg(), {"devices": {}})["Test lamp"],
                         (False, "192.0.2.11 no ping, no ARP (no lease record, at its last good address)"))

    def test_a_leased_device_that_is_silent_is_not_scanned_for(self):
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "none"
        self.sweep(mod)
        self.assertEqual(self.fake.scans, 0)

    def test_router_unreachable_judges_nothing_behind_it(self):
        mod = self.load()
        self.fake.ssh_ok = False
        res = mod.check_all(mod.roster_cfg())
        self.assertEqual(res["Test router"], (True, "answers ping, SSH failed"))
        self.assertEqual(res["Test lamp"], (None, "router unreachable, not judged"))

    def test_remote_anchor_down_gates_the_site(self):
        mod = self.load()
        self.fake.remote_up["198.51.100.5"] = False
        res = mod.check_all(mod.roster_cfg())
        self.assertEqual(res["Test anchor"][0], False)
        self.assertEqual(res["Test switch"], (None, "site unreachable, not judged"))
        for _ in range(3):
            self.sweep(mod)
        self.assertEqual(self.subjects(), ["Internet down at Cabin"])
        body = self.fake.emails[0][self.fake.emails[0].index("--body") + 1]
        self.assertIn("Cause is one of: the cabin's internet or its gateway.", body)

    # ── one email per home when its internet goes ──

    def body(self, i=-1):
        argv = self.fake.emails[i]
        return argv[argv.index("--body") + 1]

    def test_internet_outage_is_one_email_down_and_one_back(self):
        mod = self.load()
        self.fake.remote_up["198.51.100.5"] = False  # the cabin's anchor
        self.fake.ring["CB Porch"]["conn"] = "offline"  # its camera goes with it
        for _ in range(8):
            self.sweep(mod)
        self.assertEqual(self.subjects(), ["Internet down at Cabin"])
        body = self.body()
        self.assertIn("Cabin: down since", body)
        self.assertIn("Test anchor: 198.51.100.5 no ping, no TCP", body)
        self.assertIn("they won't each email", body)
        self.assertEqual(self.state()["devices"]["Test camera"]["status"], "down")  # still tracked per device
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            mod.cmd_status(None, mod.roster_cfg())
        self.assertIn("site Cabin: internet DOWN", out.getvalue())
        # The line comes back; the camera reconnects a sweep later: one email, not one per device.
        self.fake.remote_up["198.51.100.5"] = True
        self.sweep(mod)
        self.assertEqual(len(self.fake.emails), 1)  # waiting for the camera to settle
        self.fake.ring["CB Porch"]["conn"] = "online"
        self.sweep(mod)
        self.assertEqual(self.subjects(), ["Internet down at Cabin", "Internet back at Cabin (down 16m)"])
        self.assertIn("Every device there is back online.", self.body())
        for _ in range(5):
            self.sweep(mod)
        self.assertEqual(len(self.fake.emails), 2)
        self.assertNotIn("sites", self.state())
        # The outage log still has a row per device.
        rows = [json.loads(l) for l in open(os.path.join(self.install, "data", "home-devices-outages.jsonl"))]
        self.assertEqual({r["device"] for r in rows}, {"Test anchor", "Test camera"})

    def test_device_that_trips_before_the_anchor_is_folded_in(self):
        mod = self.load()
        self.fake.ring["CB Porch"]["conn"] = "offline"  # the camera's cloud notices first
        self.sweep(mod)
        self.fake.remote_up["198.51.100.5"] = False
        for _ in range(6):
            self.sweep(mod)
        self.assertEqual(self.subjects(), ["Internet down at Cabin"])
        self.assertNotIn("OFFLINE", self.body())  # the camera is not its own alert
        self.assertCountEqual(self.state()["sites"]["cabin"]["folded"], ["Test camera", "Test anchor"])

    def test_held_device_is_released_when_the_signal_recovers(self):
        mod = self.load()
        self.fake.ring["CB Porch"]["conn"] = "offline"
        self.sweep(mod)
        self.fake.remote_up["198.51.100.5"] = False
        self.sweep(mod)
        self.sweep(mod)  # camera DOWN now, anchor failing: held
        self.assertEqual(self.fake.emails, [])
        self.fake.remote_up["198.51.100.5"] = True  # just a blip on the line
        self.sweep(mod)
        self.assertEqual(self.subjects(), ["Offline: Cabin Test camera"])
        self.assertNotIn("held", self.state())

    def test_device_still_down_after_the_internet_returns(self):
        mod = self.load()
        self.fake.remote_up["198.51.100.5"] = False
        self.fake.ring["CB Porch"]["conn"] = "offline"
        for _ in range(4):
            self.sweep(mod)
        self.fake.remote_up["198.51.100.5"] = True
        for _ in range(6):  # 12 minutes: past the settle window
            self.sweep(mod)
        self.assertEqual(self.subjects(), ["Internet down at Cabin", "Internet back at Cabin (down 8m)"])
        self.assertIn("Still offline since the internet came back: Test camera", self.body())
        self.fake.ring["CB Porch"]["conn"] = "online"
        self.sweep(mod)
        self.assertEqual(self.subjects()[-1], "Back online: Cabin Test camera")

    def test_line_that_drops_again_while_settling_is_the_same_outage(self):
        mod = self.load()
        self.fake.remote_up["198.51.100.5"] = False
        self.fake.ring["CB Porch"]["conn"] = "offline"
        for _ in range(4):
            self.sweep(mod)
        self.fake.remote_up["198.51.100.5"] = True
        self.sweep(mod)
        self.fake.remote_up["198.51.100.5"] = False
        for _ in range(4):
            self.sweep(mod)
        self.assertEqual(self.subjects(), ["Internet down at Cabin"])
        self.fake.remote_up["198.51.100.5"] = True
        self.fake.ring["CB Porch"]["conn"] = "online"
        self.sweep(mod)
        self.assertEqual(len(self.fake.emails), 2)
        self.assertTrue(self.subjects()[-1].startswith("Internet back at Cabin"))

    # ── a witness: the anchor offline is not always the internet down ──

    def with_witness(self):
        roster = json.loads(json.dumps(ROSTER))
        roster["sites"]["cabin"]["witness"] = {"name": "Test server", "host": "203.0.113.5", "port": 22}
        self.write("config/home-devices.json", roster)
        return self.load()

    def test_anchor_offline_while_the_witness_answers_is_not_internet_down(self):
        mod = self.with_witness()
        self.sweep(mod)
        self.assertFalse([c for c in self.fake.calls if c[0] == "nc" and "203.0.113.5" in c])  # not asked while all is well
        self.fake.remote_up["198.51.100.5"] = False
        self.sweep(mod)
        self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        for _ in range(4):
            self.sweep(mod)
        self.assertEqual(self.subjects(), ["Cabin is still online, but its Test anchor is offline"])
        self.assertIn("Test server answers over its own connection", self.body())
        self.assertNotIn("INTERNET DOWN", self.body())
        self.assertNotIn("Cause is one of", self.body())
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            mod.cmd_status(None, mod.roster_cfg())
        self.assertNotIn("internet DOWN", out.getvalue())
        self.assertIn("site Cabin: online, Test anchor DOWN", out.getvalue())
        self.fake.remote_up["198.51.100.5"] = True
        self.sweep(mod)
        self.assertEqual(self.subjects()[1:], ["Back online: Cabin Test anchor (offline 12m)"])
        self.assertNotIn("INTERNET", self.body())
        self.assertNotIn("witness", self.state())

    def test_both_silent_is_internet_down(self):
        mod = self.with_witness()
        self.fake.remote_up["198.51.100.5"] = self.fake.witness = False
        for _ in range(5):
            self.sweep(mod)
        self.assertEqual(self.subjects(), ["Internet down at Cabin"])
        self.fake.witness = True  # back a sweep before the anchor: no extra email
        self.sweep(mod)
        self.fake.remote_up["198.51.100.5"] = True
        self.sweep(mod)
        self.assertEqual(self.subjects()[1:], ["Internet back at Cabin (down 12m)"])

    def test_witness_back_just_as_the_outage_is_called_is_still_internet_down(self):
        mod = self.with_witness()
        self.fake.remote_up["198.51.100.5"] = self.fake.witness = False
        self.sweep(mod)
        self.sweep(mod)
        self.fake.witness = True
        self.sweep(mod)
        self.assertEqual(self.subjects(), ["Internet down at Cabin"])

    def test_home_that_goes_offline_after_its_anchor_and_returns_without_it(self):
        mod = self.with_witness()
        self.fake.remote_up["198.51.100.5"] = False
        for _ in range(4):
            self.sweep(mod)
        self.fake.witness = False
        self.sweep(mod)
        self.sweep(mod)
        self.assertEqual(len(self.fake.emails), 1)
        self.sweep(mod)
        self.assertEqual(self.subjects()[1:], ["Internet down at Cabin"])
        self.assertIn("Test server stopped answering too", self.body())
        self.fake.witness = True
        for _ in range(5):
            self.sweep(mod)
        self.assertEqual(self.subjects()[2:], ["Cabin is back online, but its Test anchor is offline"])
        self.assertIn("The internet there is back", self.body())

    def test_two_homes_down_in_one_sweep_share_one_email(self):
        mod = self.load()
        self.fake.gateways = {101: False, 102: False, 201: False, 301: True}
        for _ in range(3):
            self.sweep(mod)
        self.assertEqual(self.subjects(), ["Internet down at Flat, Barn"])
        self.assertIn("Codes queue until it is back.", self.body())

    def test_home_without_a_signal_goes_down_when_every_device_does(self):
        roster = json.loads(json.dumps(ROSTER))
        roster["sites"]["shed"] = {"label": "Shed", "kind": "remote"}
        roster["devices"] += [
            {"site": "shed", "name": "Shed switch", "check": "remote", "ip": "198.51.100.40", "ports": [80]},
            {"site": "shed", "name": "Shed camera", "check": "remote", "ip": "198.51.100.41", "ports": [80]},
        ]
        self.write("config/home-devices.json", roster)
        mod = self.load()
        self.fake.remote_up["198.51.100.40"] = False
        self.sweep(mod)
        self.fake.remote_up["198.51.100.41"] = False
        for _ in range(4):
            self.sweep(mod)
        self.assertEqual(self.subjects(), ["Internet down at Shed"])
        self.fake.remote_up["198.51.100.40"] = self.fake.remote_up["198.51.100.41"] = True
        self.sweep(mod)
        self.assertTrue(self.subjects()[-1].startswith("Internet back at Shed"))
        # One device alone is just that device.
        self.fake.remote_up["198.51.100.40"] = False
        for _ in range(3):
            self.sweep(mod)
        self.assertEqual(self.subjects()[-1], "Offline: Shed Shed switch")

    def test_lamp_down_at_a_home_with_working_internet_emails_alone(self):
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "none"
        for _ in range(3):
            self.sweep(mod)
        self.assertEqual(self.subjects(), ["Offline: Home Test lamp"])

    def test_camera_offline_and_battery_pair(self):
        mod = self.load()
        self.fake.ring = {"CB Porch": {"conn": "offline", "battery": 20}}
        res = mod.check_all(mod.roster_cfg())
        self.assertEqual(res["Test camera"], (False, "Ring: offline"))
        mod.RING["data"] = "unfetched"
        self.sweep(mod)
        self.assertEqual(self.subjects(), ["Low battery: Cabin CB Porch 20%"])
        self.fake.ring = {"CB Porch": {"conn": "online", "battery": 27}}
        self.sweep(mod)
        self.assertEqual(len(self.fake.emails), 1)  # 27 < 25 + 5: not yet "recharged"
        self.fake.ring = {"CB Porch": {"conn": "online", "battery": 31}}
        self.sweep(mod)
        self.assertEqual(self.subjects()[-1], "Recharged: Cabin CB Porch")

    def test_cloud_checks_not_judged_without_homectl(self):
        os.remove(os.path.join(self.install, "bin", "homectl"))
        mod = self.load()
        self.assertEqual(mod.homectl_env(mod.roster_cfg()), (None, None))
        res = mod.check_all(mod.roster_cfg())
        self.assertEqual(res["Test lock"], (None, "cloud API unavailable"))
        self.assertEqual(res["Test camera"], (None, "Ring cloud unavailable"))

    def test_homectl_env_from_symlink(self):
        mod = self.load()
        py, cwd = mod.homectl_env(mod.roster_cfg())
        self.assertEqual(py, os.path.join(self.tmp, "hc", ".venv", "bin", "python"))
        self.assertEqual(cwd, os.path.join(self.tmp, "hc"))

    def test_no_recipient_prints_and_clears(self):
        self.write("instance.json", {"tz": "UTC"})
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "none"
        self.sweep(mod)
        self.sweep(mod)
        out = self.sweep(mod)
        self.assertIn("no alert recipient", out)
        self.assertEqual(self.fake.emails, [])
        state = self.state()
        self.assertEqual(state["pending"], [])

    def test_unlisted_skips_roster_and_ignored(self):
        mod = self.load()
        self.fake.leases.update({"02:00:00:00:00:99": "192.0.2.99", "02:00:00:00:00:55": "192.0.2.55"})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            mod.cmd_unlisted(None, mod.roster_cfg())
        self.assertIn("02:00:00:00:00:55", out.getvalue())
        self.assertNotIn("02:00:00:00:00:99", out.getvalue())
        self.assertNotIn("02:00:00:00:00:01", out.getvalue())

    def outage_rows(self):
        try:
            with open(os.path.join(self.install, "data", "home-devices-outages.jsonl")) as f:
                return [json.loads(line) for line in f]
        except FileNotFoundError:
            return []

    def outages_report(self, mod, **kw):
        out = io.StringIO()
        args = type("A", (), {"device": kw.get("device"), "days": kw.get("days", 100000)})()
        with contextlib.redirect_stdout(out):
            mod.cmd_outages(args, mod.roster_cfg())
        return out.getvalue()

    def test_outage_log_rows_down_then_recovered_from_first_miss(self):
        mod = self.load()
        self.sweep(mod)  # 12:00 all up
        self.fake.lan["192.0.2.11"] = "none"
        for _ in range(3):  # first miss 12:02, DOWN at the third, 12:06
            self.sweep(mod)
        rows = self.outage_rows()
        self.assertEqual(rows, [{"device": "Test lamp", "site": "Home", "down_at": "2026-01-05T12:02:00+00:00",
                                 "up_at": None, "duration_seconds": None, "last_seen": "2026-01-05T12:00:00+00:00"}])
        self.sweep(mod)  # 12:08 still down: no new row
        self.assertEqual(len(self.outage_rows()), 1)
        self.fake.lan["192.0.2.11"] = "ping"
        self.sweep(mod)  # 12:10 back
        rows = self.outage_rows()
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[1], {"device": "Test lamp", "site": "Home", "down_at": "2026-01-05T12:02:00+00:00",
                                   "up_at": "2026-01-05T12:10:00+00:00", "duration_seconds": 480,
                                   "last_seen": "2026-01-05T12:00:00+00:00"})

    def test_outage_log_uses_failing_since_under_the_lowered_bar(self):
        roster = json.loads(json.dumps(ROSTER))
        roster["devices"][1].update(down_after=1, down_after_until=(self.t + dt.timedelta(hours=1)).isoformat())
        self.write("config/home-devices.json", roster)
        mod = self.load()
        self.fake.lan["192.0.2.11"] = "none"
        self.sweep(mod)  # one miss at 12:00 is a drop
        self.fake.lan["192.0.2.11"] = "ping"
        self.sweep(mod)  # back at 12:02
        rows = self.outage_rows()
        self.assertEqual([(r["down_at"], r["up_at"], r["duration_seconds"]) for r in rows],
                         [("2026-01-05T12:00:00+00:00", None, None),
                          ("2026-01-05T12:00:00+00:00", "2026-01-05T12:02:00+00:00", 120)])

    def test_outage_log_ignores_a_nap_under_the_hold_and_a_dry_run(self):
        mod = self.load()
        self.fake.lan["192.0.2.13"] = "none"
        for _ in range(5):  # under the doorbell's 60-minute hold
            self.sweep(mod)
        self.fake.lan["192.0.2.13"] = "ping"
        self.sweep(mod)
        self.assertEqual(self.outage_rows(), [])
        self.fake.lan["192.0.2.11"] = "none"
        self.sweep(mod)
        self.sweep(mod)
        with contextlib.redirect_stdout(io.StringIO()):
            mod.cmd_sweep(type("A", (), {"dry_run": True})(), mod.roster_cfg())  # the third miss, probed only
        self.assertEqual(self.outage_rows(), [])

    def test_outages_report_counts_median_longest_and_still_down(self):
        mod = self.load()
        path = os.path.join(self.install, "data", "home-devices-outages.jsonl")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        base = dt.datetime(2026, 1, 5, 0, 0, tzinfo=dt.timezone.utc)

        def row(dev, start_min, mins, last_seen=None):
            d = base + dt.timedelta(minutes=start_min)
            up = None if mins is None else (d + dt.timedelta(minutes=mins)).isoformat()
            return {"device": dev, "site": "Home", "down_at": d.isoformat(), "up_at": up,
                    "duration_seconds": None if mins is None else mins * 60, "last_seen": last_seen}

        rows = [row("Test lamp", 0, None), row("Test lamp", 0, 6),  # one drop: open row, then its recovered row
                row("Test lamp", 60, 10), row("Test lamp", 120, 20),
                row("Test lamp", 300, None),  # still down
                row("Test lock", 30, 4)]
        with open(path, "w") as f:
            f.write("not json\n" + "".join(json.dumps(r) + "\n" for r in rows))
        out = self.outages_report(mod)
        self.assertIn("Home Test lamp: 4 drops (1 still down)", out)
        self.assertIn("total 36m, median 10m, longest 20m", out)
        self.assertIn("still down (", out)
        self.assertIn("Home Test lock: 1 drop\n", out)
        only = self.outages_report(mod, device="lock")
        self.assertIn("Test lock", only)
        self.assertNotIn("Test lamp", only)
        self.assertIn("no drops logged", self.outages_report(mod, days=1))

    def test_outages_report_with_no_log(self):
        mod = self.load()
        self.assertIn("no drops logged", self.outages_report(mod))

    # ── named locks, the daily tier, client lists, maintenance ──────────────

    def tiered(self, reader=None):
        """The roster plus a listed LAN behind a router at the cabin, read by a
        stand-in reader module, and two named locks."""
        roster = json.loads(json.dumps(ROSTER))
        roster["daily_summary_at"] = "23:43"
        roster["sites"]["cabin"]["client_list"] = {"reader_script": os.path.join(self.tmp, "reader.py"),
                                                   "label": "Router", "via": "Cabin router", "every_min": 10,
                                                   "password_env": "TEST_ROUTER_PW"}
        roster["devices"] += [
            {"site": "cabin", "name": "Cabin router", "check": "remote", "ip": "198.51.100.36"},
            {"site": "cabin", "name": "Lock A", "check": "lock_cloud", "lock": "lock_a"},
            {"site": "cabin", "name": "Plug 1", "check": "client_list", "mac": "02:00:00:00:00:01", "tier": "daily", "down_after_min": 20},
            {"site": "cabin", "name": "Plug 2", "check": "client_list", "mac": "02:00:00:00:00:02", "tier": "daily", "down_after_min": 20},
            {"site": "cabin", "name": "Bulb 3", "check": "client_list", "mac": "02:00:00:00:00:03", "tier": "daily", "down_after_min": 20},
        ]
        self.write("config/home-devices.json", roster)
        self.listed = {"macs": ["02:00:00:00:00:01", "02:00:00:00:00:03"]}  # Plug 2 missing from the start
        self.reads = []
        with open(os.path.join(self.tmp, "reader.py"), "w") as f:
            f.write("import json, os\n"
                    "def read(cl, pw):\n"
                    f"    p = {os.path.join(self.tmp, 'listed.json')!r}\n"
                    "    open(p + '.log', 'a').write(pw + '\\n')\n"
                    "    return json.load(open(p))\n")
        os.environ["TEST_ROUTER_PW"] = "pw1"
        self.fake.lock = {"_default": True, "lock_a": True}
        self.set_listed(self.listed)

    def set_listed(self, v):
        with open(os.path.join(self.tmp, "listed.json"), "w") as f:
            json.dump(v, f)

    def reads_done(self):
        try:
            return open(os.path.join(self.tmp, "listed.json.log")).read().split()
        except FileNotFoundError:
            return []

    def test_named_locks_read_in_one_call(self):
        self.tiered()
        mod = self.load()
        self.fake.lock = {"_default": True, "lock_a": False}
        res = mod.check_all(mod.roster_cfg())
        self.assertEqual(res["Test lock"], (True, "cloud: connected"))
        self.assertEqual(res["Lock A"], (False, "cloud: NOT connected"))
        self.assertEqual(sum(1 for c in self.fake.calls if os.path.basename(c[0]) == "python" and "device_state" in c[2]), 1)

    def test_daily_tier_never_emails_and_seeds_missing_devices(self):
        self.tiered()
        mod = self.load()
        self.sweep(mod)
        st = self.state()["devices"]
        self.assertEqual(st["Plug 2"]["status"], "down")  # missing at its first check: recorded, not reported
        self.assertTrue(st["Plug 2"]["seeded"])
        self.assertEqual(st["Plug 1"]["status"], "up")
        self.set_listed({"macs": ["02:00:00:00:00:03"]})  # Plug 1 switched off at the wall
        for _ in range(15):
            self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        self.assertEqual(self.state()["devices"]["Plug 1"]["status"], "down")
        self.assertEqual([e["kind"] for e in self.state()["daily_events"]], ["down"])
        self.assertEqual(len(self.reads_done()), 4)  # 0, +10, +20, +30 min: never more often than every 10

    def test_daily_section_goes_to_the_summary_once_after_its_hour(self):
        self.tiered()
        mod = self.load()
        self.t = dt.datetime(2026, 1, 5, 23, 30, tzinfo=dt.timezone.utc)
        self.sweep(mod, minutes=12)
        self.set_listed({"macs": ["02:00:00:00:00:01", "02:00:00:00:00:02", "02:00:00:00:00:03"]})
        self.sweep(mod, minutes=2)  # 23:42: Plug 2 seen at last; not yet the hour
        self.assertEqual(self.fake.digests, [])
        self.sweep(mod, minutes=10)  # 23:37
        self.sweep(mod, minutes=2)   # 23:54: after 23:43
        self.assertEqual(len(self.fake.digests), 1)
        text = self.fake.digests[0]["text"]
        self.assertIn("Cabin, daily device watch", text)
        self.assertIn("Plug 2: missing when the watch began, first seen at", text)
        self.assertNotIn("\u2014", text)
        self.assertEqual(self.state()["daily_events"], [])
        self.sweep(mod)
        self.assertEqual(len(self.fake.digests), 1)  # once a day
        self.assertEqual(self.fake.emails, [])

    def test_daily_section_lists_a_device_every_day_while_it_stays_offline(self):
        self.tiered()
        mod = self.load()
        self.t = dt.datetime(2026, 1, 5, 20, 0, tzinfo=dt.timezone.utc)
        self.set_listed({"macs": ["02:00:00:00:00:01", "02:00:00:00:00:02", "02:00:00:00:00:03"]})
        self.sweep(mod, minutes=30)
        self.set_listed({"macs": ["02:00:00:00:00:02", "02:00:00:00:00:03"]})  # Plug 1 drops off and stays off
        for _ in range(40):
            self.sweep(mod, minutes=10)
        self.assertEqual(self.fake.emails, [])
        first = [d["text"] for d in self.fake.digests]
        self.assertEqual(len(first), 1)
        self.assertIn("Plug 1: offline since", first[0])
        self.t = dt.datetime(2026, 1, 6, 23, 55, tzinfo=dt.timezone.utc)  # the next day, after the hour
        self.sweep(mod)
        self.assertEqual(len(self.fake.digests), 2)
        self.assertIn("Plug 1: offline since", self.fake.digests[1]["text"])
        self.assertEqual(self.fake.emails, [])

    def test_daily_section_kept_when_the_hand_off_fails(self):
        self.tiered()
        mod = self.load()
        self.fake.digest_out = '{"ok": false, "error": "db down"}'
        self.t = dt.datetime(2026, 1, 5, 23, 51, tzinfo=dt.timezone.utc)
        self.set_listed({"macs": ["02:00:00:00:00:01", "02:00:00:00:00:02", "02:00:00:00:00:03"]})
        self.sweep(mod)
        self.assertEqual(len(self.fake.digests), 1)
        self.assertNotIn("daily_digest_on", self.state())
        self.fake.digest_out = '{"ok": true, "id": "y"}'
        self.sweep(mod)
        self.assertEqual(len(self.fake.digests), 2)
        self.assertEqual(self.state()["daily_digest_on"], "2026-01-05")

    def hold_sweep_lock(self, mod, age_min=0):
        """Stand in for a sweep that is still running: its flock, taken from here."""
        os.makedirs(os.path.dirname(mod.SWEEP_LOCK), exist_ok=True)
        held = open(mod.SWEEP_LOCK, "a+")
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if age_min:
            old = time.time() - age_min * 60
            os.utime(mod.SWEEP_LOCK, (old, old))
        return held

    def test_a_sweep_that_finds_another_still_running_does_nothing(self):
        # cron starts one every 2 minutes; a slow one overlapped the next, both held the same
        # old state and both queued the daily section (2026-11-20, two minutes apart).
        self.tiered()
        mod = self.load()
        self.t = dt.datetime(2026, 1, 5, 23, 51, tzinfo=dt.timezone.utc)
        self.set_listed({"macs": ["02:00:00:00:00:01", "02:00:00:00:00:02", "02:00:00:00:00:03"]})
        held = self.hold_sweep_lock(mod)
        try:
            probed = len(self.fake.calls)
            out = self.sweep(mod)
            self.assertIn("sweep skipped", out)
            self.assertEqual(len(self.fake.calls), probed)  # nothing probed, nothing handed over
            self.assertEqual(self.fake.digests, [])
            self.assertFalse(os.path.exists(mod.STATE))  # and no state written over the running sweep's
        finally:
            held.close()
        out = self.sweep(mod)  # the first sweep is done: this one runs
        self.assertNotIn("sweep skipped", out)
        self.assertEqual(len(self.fake.digests), 1)
        self.sweep(mod)
        self.assertEqual(len(self.fake.digests), 1)  # still once a day

    def test_a_wedged_sweep_does_not_silence_the_watch(self):
        mod = self.load()
        held = self.hold_sweep_lock(mod, age_min=mod.SWEEP_STALE_MIN + 5)
        try:
            out = self.sweep(mod)
        finally:
            held.close()
        self.assertNotIn("sweep skipped", out)
        self.assertEqual(self.state()["devices"]["Test lamp"]["status"], "up")  # it ran and wrote its state

    def test_a_dry_run_ignores_the_lock(self):
        mod = self.load()
        held = self.hold_sweep_lock(mod)
        try:
            out = io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                mod.cmd_sweep(type("A", (), {"dry_run": True, "daily_text": False})(), mod.roster_cfg())
        finally:
            held.close()
        self.assertNotIn("sweep skipped", out.getvalue())
        self.assertIn("Test lamp", out.getvalue())

    def test_client_list_not_judged_while_its_router_is_down(self):
        self.tiered()
        mod = self.load()
        self.fake.remote_up["198.51.100.36"] = False
        res = mod.check_all(mod.roster_cfg())
        self.assertEqual(res["Plug 1"], (None, "not judged: Cabin router not answering"))
        self.assertEqual(self.reads_done(), [])  # no login at all

    def test_client_list_refused_password_not_retried_until_it_changes(self):
        self.tiered()
        mod = self.load()
        self.set_listed({"error": "password refused", "auth_failed": True})
        for _ in range(12):
            self.sweep(mod, minutes=5)
        self.assertEqual(self.reads_done(), ["pw1"])
        self.assertIsNone(mod.check_all(mod.roster_cfg())["Plug 1"][0])
        self.assertNotIn("pw1", open(mod.CLIENT_LISTS).read())  # only a salted hash is kept
        os.environ["TEST_ROUTER_PW"] = "pw2"
        self.set_listed({"macs": ["02:00:00:00:00:01"]})
        self.sweep(mod)
        self.assertEqual(self.reads_done(), ["pw1", "pw2"])

    def test_client_list_with_none_of_the_expected_devices_is_not_judged(self):
        self.tiered()
        mod = self.load()
        self.set_listed({"macs": ["02:00:00:00:00:99"]})
        res = mod.check_all(mod.roster_cfg())
        self.assertIsNone(res["Plug 1"][0])
        self.assertIn("none of the expected devices", res["Plug 1"][1])

    def test_maintenance_window_mutes_failures_until_it_ends(self):
        roster = json.loads(json.dumps(ROSTER))
        roster["sites"]["cabin"]["maintenance_until"] = (self.t + dt.timedelta(minutes=30)).isoformat()
        self.write("config/home-devices.json", roster)
        mod = self.load()
        self.fake.remote_up["198.51.100.36"] = False
        for _ in range(10):
            self.sweep(mod)
        self.assertEqual(self.fake.emails, [])
        for _ in range(10):
            self.sweep(mod)
        self.assertEqual(len(self.fake.emails), 1)  # after the window, alerted as usual

    # ── the daily section stays short on a day many devices changed ─────────

    def daily_roster(self, plugs, bulbs, extra=()):
        roster = json.loads(json.dumps(ROSTER))
        roster["sites"]["den"] = {"label": "Den", "kind": "cloud"}
        roster["devices"] += [{"site": "den", "name": f"Smart plug 02:00:00:00:01:{i:02x} (Den)", "tier": "daily"} for i in range(plugs)]
        roster["devices"] += [{"site": "den", "name": f"Smart bulb 02:00:00:00:02:{i:02x} (Den)", "tier": "daily"} for i in range(bulbs)]
        roster["devices"] += [{"site": "den", "name": n, "tier": "daily"} for n in extra]
        self.write("config/home-devices.json", roster)

    def test_daily_section_groups_a_long_list_and_still_names_every_device_offline(self):
        # 14 plugs offline since before the last summary, 10 bulbs that were off
        # and came back, 2 bulbs that went off since, the washer off, 3 online.
        self.daily_roster(14, 15, extra=("Washer", "Dryer", "Kettle"))
        mod = self.load()
        before, today = "2026-01-04T09:00:00+00:00", "2026-01-05T21:00:00+00:00"
        devices, events = {}, []
        for i in range(14):
            devices[f"Smart plug 02:00:00:00:01:{i:02x} (Den)"] = {"status": "down", "since": before}
        for i in range(10):
            n = f"Smart bulb 02:00:00:00:02:{i:02x} (Den)"
            devices[n] = {"status": "up"}
            events.append({"kind": "up", "name": n, "at": "2026-01-05T11:54:00+00:00", "since": before, "seeded": False})
        for i in (10, 11):
            n = f"Smart bulb 02:00:00:00:02:{i:02x} (Den)"
            devices[n] = {"status": "down", "since": today}
            events.append({"kind": "down", "name": n, "at": today})
        devices["Washer"] = {"status": "down", "since": before}
        text = mod.daily_text(mod.roster_cfg(), {"devices": devices, "daily_events": events}, "2026-01-05T23:55:00+00:00")
        lines = [l for l in text.splitlines() if l.startswith("- ")]
        self.assertLess(len(lines), 6, text)
        for i in range(14):
            self.assertIn(f"01:{i:02x}", text)  # every device still offline is named
        self.assertIn("Smart plug (Den): 14 still offline since Jan 4, 9:00 AM:", text)
        self.assertIn("Smart bulb (Den): 2 went offline at 9:00 PM: 02:00:00:00:02:0a, 02:00:00:00:02:0b.", text)
        self.assertIn("- Washer: offline since Jan 4, 9:00 AM.", text)
        self.assertIn("- 10 were offline for a while and came back (Smart bulb: 10)", text)
        self.assertNotIn("02:00:00:00:02:05", text)  # a device that came back is counted, not listed
        self.assertIn("The other 5 were online.", text)
        self.assertNotIn("\u2014", text)

    def test_daily_section_keeps_one_line_per_device_when_short(self):
        self.daily_roster(3, 0)
        mod = self.load()
        devices = {f"Smart plug 02:00:00:00:01:{i:02x} (Den)": {"status": "down", "since": "2026-01-04T09:00:00+00:00"} for i in range(3)}
        text = mod.daily_text(mod.roster_cfg(), {"devices": devices, "daily_events": []}, "2026-01-05T23:55:00+00:00")
        self.assertIn("- Smart plug 02:00:00:00:01:00 (Den): offline since Jan 4, 9:00 AM.", text)
        self.assertEqual(len([l for l in text.splitlines() if l.startswith("- ")]), 3)

    def test_device_type_is_read_from_the_name_shape(self):
        mod = self.load()
        self.assertEqual(mod._kind_and_id("Smart plug 0a:1b:2c (Den)"), ("Smart plug", "0a:1b:2c", "(Den)"))
        self.assertEqual(mod._kind_and_id("Unidentified device 9f:48"), ("Unidentified device", "9f:48", ""))
        self.assertEqual(mod._kind_and_id("Washer"), (None, "Washer", ""))
        self.assertEqual(mod._kind_and_id("0a:1b:2c"), (None, "0a:1b:2c", ""))
        self.assertEqual(mod._kind_and_id("Camera 12:00 noon"), ("Camera", "12:00", "noon"))

if __name__ == "__main__":
    unittest.main()
