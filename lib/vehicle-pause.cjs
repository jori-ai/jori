"use strict";
// A pause between two drives is a stop.
//
// A drop-off at a house on the way somewhere leaves a short visit row from the phone's
// own visit detector and, inside it, two fixes minutes apart that are still tagged
// `driving` (the motion reading lags a car that has just parked). Three rules each
// removed such a stop for a defensible reason: an iOS visit under 10 minutes is the
// detector's blip (ORPHAN_VISIT_MIN_MIN), an unnamed stop under 10 minutes is dropped
// (SHORT_STOP_MIN), and driving-tagged fixes in an unnamed window read as traffic
// (dropUnrestedStops). The stop then vanished into the drive's duration.
//
// What separates it from the blips the 10-minute bar exists to drop (a walk through a
// neighbourhood leaves a visit row every few minutes): the detector says it dwelled AND
// the fixes on both sides are a vehicle, well away. A pause between two legs of a drive
// is a destination however short. The evidence is about the stop, never about its name.
//
// Geometry and the phone's own motion tags only; no word of anyone's language is read
// here (Rule #0b). Input fixes are {t (ms), lat, lon, acc, activity, kind}; a photo or a
// visit row among them is not a fix and is ignored. History and measurements:
// system/changelog.md, 2026-12-01.
//
// JORI_VEHICLE_PAUSE=0 turns it off.

const { haversineMeters } = require("./stop-rests.js");

// The visit row has to last this long: a drop-off at a curb is a few minutes, and a
// row under this is the detector's blip at a light.
const VEHICLE_PAUSE_MIN_MIN = 5;
// The fix on each side must be this near in time (the tracker logs every ~5 min
// while driving) and this far from the row: a leg in and a leg out, not jitter.
const VEHICLE_PAUSE_LEG_MIN = 15;
const VEHICLE_PAUSE_LEG_APART_M = 250;
// Every fix inside the window stays near the row: a car that moved on inside the
// window was never paused.
const VEHICLE_PAUSE_STAY_M = 300;
// A fix looser than this places nobody (a cell-tower fix arrives at 1000 m+).
const VEHICLE_PAUSE_ACC_MAX_M = 100;
const VEHICLE_ACTIVITIES = new Set(["driving", "automotive"]);

const isFix = (p) => p && p.kind !== "photo" && p.kind !== "visit"
  && Number.isFinite(p.t) && Number.isFinite(p.lat) && Number.isFinite(p.lon)
  && (p.acc == null || p.acc <= VEHICLE_PAUSE_ACC_MAX_M);

/**
 * @param row   {startMs, endMs, lat, lon}: the phone's visit row (or the window being judged)
 * @param fixes the day's fixes around it, any order
 * @returns {{minutes:number, before:object, after:object, fixes_inside:number}|null}
 */
function vehiclePause(row, fixes) {
  if (process.env.JORI_VEHICLE_PAUSE === "0") return null;
  if (!row || !Number.isFinite(row.startMs) || !Number.isFinite(row.endMs)
      || !Number.isFinite(row.lat) || !Number.isFinite(row.lon)) return null;
  const minutes = (row.endMs - row.startMs) / 60000;
  if (!(minutes >= VEHICLE_PAUSE_MIN_MIN)) return null;

  const real = (fixes || []).filter(isFix).sort((a, b) => a.t - b.t);
  const apart = (p) => haversineMeters(row.lat, row.lon, p.lat, p.lon);

  // Inside the window: all of it near the row.
  const inside = real.filter((p) => p.t >= row.startMs && p.t <= row.endMs);
  if (inside.some((p) => apart(p) > VEHICLE_PAUSE_STAY_M)) return null;

  const legMs = VEHICLE_PAUSE_LEG_MIN * 60000;
  const before = [...real].reverse().find((p) => p.t < row.startMs);
  const after = real.find((p) => p.t > row.endMs);
  const leg = (p, within) => p && within <= legMs && VEHICLE_ACTIVITIES.has(p.activity)
    && apart(p) >= VEHICLE_PAUSE_LEG_APART_M;
  if (!leg(before, before ? row.startMs - before.t : Infinity)) return null;
  if (!leg(after, after ? after.t - row.endMs : Infinity)) return null;

  const describe = (p, gapMs) => ({ at: new Date(p.t).toISOString(), apart_m: Math.round(apart(p)),
    activity: p.activity, minutes_away: Math.round(gapMs / 600) / 100 });
  return {
    minutes: Math.round(minutes * 10) / 10,
    before: describe(before, row.startMs - before.t),
    after: describe(after, after.t - row.endMs),
    fixes_inside: inside.length,
  };
}

module.exports = {
  vehiclePause,
  VEHICLE_PAUSE_MIN_MIN, VEHICLE_PAUSE_LEG_MIN, VEHICLE_PAUSE_LEG_APART_M,
  VEHICLE_PAUSE_STAY_M, VEHICLE_PAUSE_ACC_MAX_M,
};
