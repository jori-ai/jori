"""card_holds — a tap-to-answer card the speak gate held is not built again.

`choice send` runs every card through the speak gate before the user sees it.
When the gate holds one (`resolve`: the records already answer it; `drop`: not
worth asking; `digest`: summary material), nothing is written to the chat, so
nothing remembered that the card had been judged. The next cycle built the same
card and paid for the same judgment: one stop went
to the gate six times in a row and was held six times, and a held card is
also a folded "held" line in the conversation each time.

This ledger keeps the gate's verdict per card key (`<kind>:<ref>`) with a
fingerprint of what the card said. While the hold stands, `choice send`
suppresses the same card before the gate; a card whose facts changed (another
prompt, other options, another window, or other `--facts`) has a new
fingerprint and is judged afresh.

How long a hold stands:
  resolve           14 days (the answer is on record; asking again is a re-ask)
  drop / digest      3 days, 14 once held twice within 14 days

Every suppression and every gate hold is also appended to the card events log
(`data/card-events.jsonl`, one JSON object per line: ts, kind, ref, outcome,
by, verdict?, reason?). `bin/card-stats` counts it.

State: data/card-holds.json  {"v": 1, "holds": {"<kind>:<ref>": {...}}}
Test seams: JORI_CARD_HOLDS (the ledger file), JORI_CARD_EVENTS (the log).
"""
import hashlib
import json
import os
from datetime import datetime, timedelta, timezone

try:  # the installation's data dir (JORI_HOME), as every bin/ python tool uses
    import places_local
    _DATA = places_local.data_path
except Exception:  # pragma: no cover - lib/ not on sys.path
    def _DATA(*parts):
        return os.path.join(os.environ.get("JORI_HOME") or os.path.expanduser("~/Dev/jori"), "data", *parts)

HOLD_VERDICTS = ("resolve", "drop", "digest")
RESOLVE_DAYS = 14
DROP_DAYS = 3
REHELD_MIN = 2
REHELD_WITHIN_DAYS = 14
REHELD_DAYS = 14
KEEP = 400  # newest holds kept in the file


def holds_path():
    return os.environ.get("JORI_CARD_HOLDS") or _DATA("card-holds.json")


def events_path():
    return os.environ.get("JORI_CARD_EVENTS") or _DATA("card-events.jsonl")


def key(kind, ref):
    return f"{kind}:{ref}" if ref else None


def fingerprint(prompt=None, options=None, subject=None, facts=None):
    """What the card says, minus the decoration: the prompt, the options' labels and
    stored values (sublabels carry distances and photos, which drift run to run), the
    subject's window, and the caller's own `--facts`."""
    opts = [[o.get("label"), o.get("value")] for o in (options or [])]
    subj = subject if isinstance(subject, dict) else {}
    body = json.dumps([str(prompt or "").strip(), opts, subj.get("start"), subj.get("end"), facts or None],
                      ensure_ascii=False, sort_keys=True)
    return hashlib.sha1(body.encode("utf-8")).hexdigest()[:16]


def _now(now=None):
    return now or datetime.now(timezone.utc)


def _parse(ts):
    try:
        return datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    except ValueError:
        return None


def load(path=None):
    try:
        with open(path or holds_path()) as fh:
            data = json.load(fh)
        if isinstance(data, dict) and isinstance(data.get("holds"), dict):
            return data
    except (OSError, ValueError):
        pass
    return {"v": 1, "holds": {}}


def _save(data, path=None):
    p = path or holds_path()
    os.makedirs(os.path.dirname(p), exist_ok=True)
    holds = data.get("holds", {})
    if len(holds) > KEEP:
        newest = sorted(holds.items(), key=lambda kv: kv[1].get("held_at") or "", reverse=True)[:KEEP]
        data["holds"] = dict(newest)
    tmp = f"{p}.tmp.{os.getpid()}"
    with open(tmp, "w") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=1)
    os.replace(tmp, p)


def hold_days(h):
    if not h:
        return 0
    if h.get("verdict") == "resolve":
        return RESOLVE_DAYS
    return REHELD_DAYS if int(h.get("times") or 1) >= REHELD_MIN else DROP_DAYS


def standing(kind, ref, fp=None, now=None, data=None):
    """The hold that still keeps this card out, or None. With `fp` the hold counts only
    for the same fingerprint (a card whose facts changed is judged again); without it
    any standing hold on the key counts (a caller asking "was this stop held?")."""
    k = key(kind, ref)
    if not k:
        return None
    h = (data or load()).get("holds", {}).get(k)
    if not h:
        return None
    at = _parse(h.get("held_at"))
    if not at or _now(now) - at >= timedelta(days=hold_days(h)):
        return None
    if fp is not None and h.get("fingerprint") != fp:
        return None
    return h


def held_refs(kind, now=None, data=None, within_h=None):
    """Refs of `kind` with a standing hold (any fingerprint). `within_h`: only holds
    made in the last that many hours (a caller that only asks about recent things)."""
    out = set()
    d = data or load()
    t = _now(now)
    for k, h in d.get("holds", {}).items():
        if h.get("kind") != kind or not h.get("ref"):
            continue
        if within_h is not None:
            at = _parse(h.get("held_at"))
            if not at or t - at >= timedelta(hours=within_h):
                continue
        if standing(kind, h["ref"], now=now, data=d):
            out.add(str(h["ref"]))
    return out


def record_hold(kind, ref, fp, verdict, reason=None, now=None, path=None):
    """Remember a gate hold. Held again within REHELD_WITHIN_DAYS counts `times`."""
    k = key(kind, ref)
    if not k or verdict not in HOLD_VERDICTS:
        return None
    t = _now(now)
    data = load(path)
    prev = data["holds"].get(k)
    times = 1
    if prev:
        at = _parse(prev.get("held_at"))
        if at and t - at < timedelta(days=REHELD_WITHIN_DAYS):
            times = int(prev.get("times") or 1) + 1
    h = {"kind": kind, "ref": str(ref), "fingerprint": fp, "verdict": verdict,
         "reason": str(reason or "")[:300], "held_at": t.isoformat(), "times": times}
    data["holds"][k] = h
    _save(data, path)
    return h


def log_event(kind, ref, outcome, by, verdict=None, reason=None, now=None, path=None, extra=None):
    """Append one line to the card events log. Never raises."""
    row = {"ts": _now(now).isoformat(), "kind": kind, "ref": str(ref) if ref else None,
           "outcome": outcome, "by": by}
    if verdict:
        row["verdict"] = verdict
    if reason:
        row["reason"] = str(reason)[:300]
    if extra:
        row.update(extra)
    try:
        p = path or events_path()
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "a") as fh:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    except OSError:
        pass
    return row
