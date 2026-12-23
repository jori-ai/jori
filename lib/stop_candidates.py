"""stop_candidates — one candidate list for "which place was this stop?".

Every tool that asks the user where a stop was, or tries to name it without
asking, builds its shortlist here: `stop-identify` (the tap card), and
`location-current-stop` (the live ask that `location-confirm-precheck` and
`location-confirm-resolve` judge). Before this, each had its own list and each
had its own blind spot:

  * Google Places within 30 m only, OSM only when Google came back EMPTY. A
    shop in the same plaza (Google, 20 m) hid the supermarket the user was
    actually parked at (OSM, 77 m to the pin) — one Google hit and the
    supermarket never became a candidate.
  * The user's own confirmed places matched only inside 25-30 m. That ring is
    right for a shopfront on a dense street (see stop-identify's RECUR_RADIUS_M
    note), and wrong for a place the size of a supermarket: a stop in its car
    park sat 55-62 m from an earlier confirmation made at the entrance, so the
    user's own answer never reached the question.

What this module returns, all GEOMETRY (Rule #0b: no reading of names):

  google     Google Places within GOOGLE_RADIUS_M (passed in; the caller owns
             the budget-guarded fetch).
  osm        OSM places that are destinations, never demoted ones: any place
             whose polygon contains the point; a large-footprint kind
             (FOOTPRINT_KINDS: supermarkets, warehouse clubs, malls, airports)
             within FOOTPRINT_EDGE_M of its outline or FOOTPRINT_RADIUS_M of its
             pin; anything else within GOOGLE_RADIUS_M. ALWAYS, not only when
             Google is empty.
  known      the user's own confirmed places (confirmed-stops.json) within
             FOOTPRINT_RADIUS_M, each with how many times it was confirmed,
             the last date, and its distance. Two spellings of one answer are
             one place (the same fold location-segment's _confirmed_ambiguous
             uses); two DIFFERENT names in range make `ambiguous` true.
  recognised the single known place this stop is AT, or None. Within
             NEAR_CONFIRMED_M of the confirmation, or — for a place the size of
             a supermarket — the confirmation lies in a large-footprint OSM
             place's outline and the stop lies within that same place's reach.
             Never when two different known places are in range: the
             dense-street rule still holds.

Callers decide what to do with a recognition (stop-identify asks one tap with
the known place as the default; the live path hands the history to its model).
This module never writes and never names a stop by itself.

Config: none. `JORI_CONFIRMED_STOPS_FILE` overrides the confirmed-stops path
(the same variable resolve-day reads), so a replay can use a filtered copy.
"""
import json
import math
import os
import unicodedata

GOOGLE_RADIUS_M = 30.0          # a shopfront: where a tap list must start
NEAR_CONFIRMED_M = 30.0         # an earlier answer this close is this spot
FOOTPRINT_RADIUS_M = 120.0      # a large place's pin, or a known place, is offered this far
FOOTPRINT_EDGE_M = 60.0         # a car park's depth outside a mapped outline
CONFIRMATION_IN_PLACE_M = 5.0   # a confirmation INSIDE the outline (GPS pad) was made AT it; 30 m let a restaurant next door claim a supermarket

# Places the size of a car park and more. Machine vocabularies only (OSM shop/
# amenity/aeroway values and Google Places types), matched by set membership.
OFFER_KNOWN_M = 60.0            # a known place this close is offered (and is a rival)
MAX_KNOWN_LEAD = 2              # the user's own places lead, but never fill the card

FOOTPRINT_KINDS = {
    "supermarket", "hypermarket", "grocery_store", "wholesale", "warehouse_store",
    "warehouse_club", "department_store", "shopping_mall", "mall", "airport",
    "aerodrome", "hardware_store", "home_improvement_store", "doityourself",
    "garden_centre", "furniture_store", "furniture",
}


def meters(la1, lo1, la2, lo2):
    return math.hypot((la2 - la1) * 111320.0,
                      (lo2 - lo1) * 111320.0 * math.cos(math.radians((la1 + la2) / 2)))


def fold_name(s):
    """Case, accents and punctuation folded (location-segment's _fold_name).
    Formatting only: decides nothing about what a name means."""
    t = unicodedata.normalize("NFKD", str(s or ""))
    t = "".join(c for c in t if not unicodedata.combining(c)).casefold()
    return " ".join("".join(c if c.isalnum() else " " for c in t).split())


def _same_answer(a, b):
    """One answer worded two ways is one place — location-segment's rule:
    a folded name contained in the other's."""
    return bool(a) and bool(b) and (a in b or b in a)


def confirmed_stops_path():
    env = os.environ.get("JORI_CONFIRMED_STOPS_FILE")
    if env:
        return env
    here = os.path.dirname(os.path.abspath(__file__))
    try:
        import places_local
        return places_local.data_path("confirmed-stops.json")
    except Exception:
        return os.path.join(os.path.dirname(here), "data", "confirmed-stops.json")


def load_confirmed(path=None, before=None):
    """The confirmed-stops entries; `before` (ISO) keeps only entries written
    earlier — what a replay of a past day would have known."""
    try:
        with open(path or confirmed_stops_path()) as f:
            raw = json.load(f)
    except Exception:
        return []
    rows = raw if isinstance(raw, list) else (raw.get("entries") or []) if isinstance(raw, dict) else []
    if before:
        rows = [r for r in rows if str(r.get("ts") or "") < before]
    return rows


def _entry_point(e):
    c = e.get("centroid") or e.get("coords")
    if isinstance(c, dict):
        return c.get("lat"), c.get("lon")
    if isinstance(c, (list, tuple)) and len(c) == 2:
        return c[0], c[1]
    return None, None


def known_places_near(lat, lon, entries, radius=FOOTPRINT_RADIUS_M):
    """The user's own confirmed places within `radius`, one per place, nearest
    first: {name, lat, lon, distance_m, times, last_date, source}."""
    groups = []
    for e in entries or []:
        name = str(e.get("name") or "").strip()
        elat, elon = _entry_point(e)
        if not name or elat is None or elon is None:
            continue
        d = meters(lat, lon, elat, elon)
        if d > radius:
            continue
        f = fold_name(name)
        if not f:
            continue
        when = str(e.get("ts") or "")[:10] or None
        g = next((g for g in groups if _same_answer(g["_fold"], f)), None)
        if g is None:
            groups.append({"name": name, "lat": elat, "lon": elon, "distance_m": d,
                           "times": 1, "last_date": when, "_fold": f, "_dists": [d],
                           "source": "confirmed_history"})
            continue
        g["times"] += 1
        g["_dists"].append(d)
        if when and (not g["last_date"] or when > g["last_date"]):
            g["last_date"] = when
        if d < g["distance_m"]:
            g.update(lat=elat, lon=elon, distance_m=d)
    for g in groups:
        g.pop("_fold", None)
        g.pop("_dists", None)
        g["distance_m"] = round(g["distance_m"], 1)
    groups.sort(key=lambda g: g["distance_m"])
    return groups


def history_label(k):
    """The sublabel a known place carries on a card: the user's own history."""
    times = "once" if k["times"] == 1 else f"{k['times']} times"
    last = f", last {k['last_date']}" if k.get("last_date") else ""
    return f"you confirmed it {times}{last} · {round(k['distance_m'])} m"


def _edge_m(place, lat, lon):
    """Distance from a point to a place's outline (0 inside); its pin when it
    has no outline."""
    import osm_places
    poly = place.get("polygon")
    if not poly:
        return osm_places.meters((lat, lon), (place["lat"], place["lon"]))
    if osm_places.point_in_polygon(lat, lon, poly):
        return 0.0
    best = float("inf")
    n = len(poly)
    for i in range(n):
        (a0, a1), (b0, b1) = poly[i], poly[(i + 1) % n]
        # project onto the segment in a local metric frame
        kx = 111320.0 * math.cos(math.radians(lat))
        ax, ay = (a1 - lon) * kx, (a0 - lat) * 111320.0
        bx, by = (b1 - lon) * kx, (b0 - lat) * 111320.0
        dx, dy = bx - ax, by - ay
        L = dx * dx + dy * dy
        t = 0.0 if L == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / L))
        best = min(best, math.hypot(ax + t * dx, ay + t * dy))
    return best


def is_footprint(kind):
    return bool(kind) and kind in FOOTPRINT_KINDS


def reaches(place, lat, lon):
    """Is this point at the place, for a place of its size? (Geometry only.)"""
    edge = _edge_m(place, lat, lon)
    if edge == 0.0:
        return True
    if is_footprint(place.get("kind")):
        pin = meters(lat, lon, place["lat"], place["lon"])
        return edge <= FOOTPRINT_EDGE_M or pin <= FOOTPRINT_RADIUS_M
    return edge <= GOOGLE_RADIUS_M


def osm_candidates(lat, lon, places):
    """OSM destinations the stop is at, by each place's own size. `places` is
    osm_places.nearby(...) output."""
    out = []
    for p in places or []:
        if p.get("category") == "demoted" or p.get("bbox_only"):
            continue
        try:
            if not reaches(p, lat, lon):
                continue
            edge = _edge_m(p, lat, lon)
        except Exception:
            continue
        out.append({
            "name": p["name"], "distance_m": round(edge, 1),
            "pin_m": round(meters(lat, lon, p["lat"], p["lon"]), 1),
            "types": [p["kind"]] if p.get("kind") else [],
            "primary_type": p.get("kind") or "",
            "type_display": (p.get("kind") or "").replace("_", " "),
            "reviews": 0, "place_id": p.get("osm_id"), "source": "osm",
            "footprint": is_footprint(p.get("kind")), "_place": p,
        })
    out.sort(key=lambda c: c["distance_m"])
    return out


def _known_osm_place(k, osm_places_list):
    """The large-footprint OSM place a confirmation was made AT, if any."""
    best = None
    for p in osm_places_list or []:
        if p.get("category") == "demoted" or not is_footprint(p.get("kind")):
            continue
        try:
            e = _edge_m(p, k["lat"], k["lon"])
        except Exception:
            continue
        if e <= CONFIRMATION_IN_PLACE_M and (best is None or e < best[1]):
            best = (p, e)
    return best[0] if best else None


def stop_candidates(lat, lon, google=None, osm=None, entries=None):
    """The one list. `google`: Places rows already fetched within
    GOOGLE_RADIUS_M (each with name, distance_m, types/primary_type, …);
    `osm`: osm_places.nearby() output (radius ≥ FOOTPRINT_RADIUS_M);
    `entries`: confirmed-stops rows.

    Returns {known, ambiguous, recognised, candidates}: `candidates` lists the
    known places first (source "confirmed_history", with `history`), then the
    Google and OSM rows ranked by the caller."""
    in_reach = known_places_near(lat, lon, entries)
    osm_c = osm_candidates(lat, lon, osm)

    # Which OSM outline each known place was confirmed inside (same place).
    for k in in_reach:
        p = _known_osm_place(k, osm)
        if p is not None:
            k["osm_place"] = {"name": p["name"], "kind": p.get("kind"), "osm_id": p.get("osm_id")}
            k["_place"] = p
    # A known place is this stop's candidate only when it is near the door
    # (OFFER_KNOWN_M), or it was confirmed inside a large place's outline
    # that reaches the stop. Anything else within 120 m is a neighbour: on a
    # dense street that ring holds a dozen of them.
    # A different known place within OFFER_KNOWN_M is a rival: it is offered
    # too, and it makes the stop ambiguous (never picked between in code).
    known = [k for k in in_reach if k["distance_m"] <= OFFER_KNOWN_M
             or (k.get("_place") is not None and reaches(k["_place"], lat, lon))]
    ambiguous = len(known) > 1

    recognised = None
    if len(known) == 1:
        k = known[0]
        if k["distance_m"] <= NEAR_CONFIRMED_M:
            recognised = {"name": k["name"], "how": "near_confirmation", "known": k}
        elif k.get("_place") is not None and reaches(k["_place"], lat, lon):
            recognised = {"name": k["name"], "how": "same_footprint", "known": k,
                          "place": k["osm_place"]}

    # An OSM outline a known place was confirmed inside IS that place: offer
    # the user's own name for it, once.
    same = {k["osm_place"]["osm_id"] for k in known if k.get("osm_place")}
    osm_c = [c for c in osm_c if c["place_id"] not in same]

    lead = known[:MAX_KNOWN_LEAD]
    cands = [{
        "name": k["name"], "distance_m": k["distance_m"], "types": [], "primary_type":
        (k.get("osm_place") or {}).get("kind") or "", "type_display": "", "reviews": 0,
        "place_id": f"known:{fold_name(k['name'])}", "source": "confirmed_history",
        "history": {"times": k["times"], "last_date": k["last_date"],
                    "distance_m": k["distance_m"]},
        "sublabel": history_label(k),
    } for k in lead]
    seen = {fold_name(c["name"]) for c in cands}
    rows = [{**c, "source": c.get("source") or "google"} for c in (google or [])
            if (c.get("distance_m") or 0) <= GOOGLE_RADIUS_M] + osm_c
    for c in rows:
        f = fold_name(c.get("name"))
        if not f or f in seen:
            continue
        seen.add(f)
        cands.append({k: v for k, v in c.items() if k != "_place"})
    for k in in_reach:
        k.pop("_place", None)
    return {"known": known, "ambiguous": ambiguous, "recognised": recognised, "candidates": cands}
