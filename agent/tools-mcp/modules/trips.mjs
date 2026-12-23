// tools-mcp/modules/trips.mjs — the trip plans, from the trip companion's
// database (bin/trip, lib/trip-db.mjs). The record of what is planned on a trip.
// Audience: these tools answer for the owner (every trip). A session answering
// someone else runs `bin/trip ... --for <their email>` instead; the model never
// widens or narrows the audience through a tool argument.
export const after = "flight_status";

export function tools({ BIN, run }) {
  return [
    {
      name: "trip_day",
      description: "The trip plan for one day, from the trip database (the trip companion app and the trip website read the same rows): every stop with its local time, notes (getting there, hours, heads-up, what to order), priority, bookings and the night's hotel. THE source for what is planned on a trip day. Use it for any question about a trip day, before planning anything on a trip, and before saying something is or isn't planned. The calendar, the travel timeline and the wiki are copies or summaries; when they disagree with this, this wins and you say so.",
      schema: {
        type: "object",
        properties: {
          date: { type: "string", description: "YYYY-MM-DD, or today / tomorrow" },
          trip: { type: "string", description: "Trip id (optional; default every trip on that date)" },
          brief: { type: "boolean", description: "Times and titles only, no notes" },
          guide: { type: "boolean", description: "Also list, after the plan, each stop's guide entries (which guide place the stop is, dishes to eat there) and guide picks near it that aren't planned. Suggestions only" },
        },
        required: ["date"],
      },
      run: (a) => run("node", [`${BIN}/trip`, "day", a.date, ...(a.trip ? ["--trip", a.trip] : []), ...(a.brief ? ["--brief"] : []), ...(a.guide ? ["--guide"] : [])]),
    },
    {
      name: "trip_find",
      description: "Search every trip's plan in the trip database (stops, their notes, day intros, legs, bookings) for words: a place, a dish, a shop, an activity. Returns each hit with its trip, date and time. REQUIRED before saying something is not on a trip plan: search it (and try the place's other names or neighbourhood) and name what you searched in the reply. With no hits the plan does not have it; say that and that you searched the trip database. Also: `trip_find` with words like 'to_book' finds nothing; for bookings use trip_bookings.",
      schema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Words to find (all must appear in the same stop; accents and case ignored)" },
          trip: { type: "string", description: "Trip id (optional)" },
          from: { type: "string", description: "First date YYYY-MM-DD (optional)" },
          to: { type: "string", description: "Last date YYYY-MM-DD (optional)" },
        },
        required: ["query"],
      },
      run: (a) => run("node", [`${BIN}/trip`, "find", a.query, ...(a.trip ? ["--trip", a.trip] : []), ...(a.from ? ["--from", a.from] : []), ...(a.to ? ["--to", a.to] : [])]),
    },
    {
      name: "trip_bookings",
      description: "Bookings on the trips, from the trip database: flights, hotels, trains, tours, restaurants, cars, each with its local date and time, status (confirmed / pending / to_book) and confirmation. Use it for 'what still needs booking', 'is X booked', and before booking anything for a trip.",
      schema: {
        type: "object",
        properties: {
          trip: { type: "string", description: "Trip id (optional)" },
          status: { type: "string", enum: ["confirmed", "pending", "to_book", "cancelled"], description: "Only this status (optional)" },
          from: { type: "string", description: "First date YYYY-MM-DD (optional)" },
          to: { type: "string", description: "Last date YYYY-MM-DD (optional)" },
        },
      },
      run: (a) => run("node", [`${BIN}/trip`, "bookings", ...(a.trip ? ["--trip", a.trip] : []), ...(a.status ? ["--status", a.status] : []), ...(a.from ? ["--from", a.from] : []), ...(a.to ? ["--to", a.to] : [])]),
    },
    {
      name: "trip_flights",
      description: "The flights ahead with their airport side, from the trip database: terminals and gates, live status and delay, the connection into each flight (time available, time needed, comfortable / tight / at risk), the recommended lounge with when to go and WHICH CARD gets each person in, the other lounges with their own cards, the security line (minutes only when the airport measured them, with the time read), checked bags, and a rental car to return first. Use it for any question about a flight, terminal, gate, layover, lounge or which card to use at the airport. 'usually Terminal X' is where the flight normally goes and is not assigned yet: say 'usually'. A detail that isn't there is not known: say so, never fill it in from memory.",
      schema: {
        type: "object",
        properties: {
          days: { type: "number", description: "How many days ahead to look (default 14, at most 60)" },
          trip: { type: "string", description: "Trip id (optional)" },
        },
      },
      run: (a) => run("node", [`${BIN}/trip`, "flights", ...(a.days ? ["--days", String(a.days)] : []), ...(a.trip ? ["--trip", a.trip] : [])]),
    },
    {
      name: "trip_around",
      description: "What the trip's guide (the places, dishes and experiences researched for each stay) has around a planned stop or a point, nearest first, with distance, hours and why; which of those picks are ALREADY PLANNED (and when); and which guide entries the stop itself is or covers. Use it for 'what else is near X', 'anything worth seeing around the hotel', or before suggesting a guide pick (it may be planned for another day). Everything it lists is a suggestion unless it says ALREADY PLANNED.",
      schema: {
        type: "object",
        properties: {
          stop: { type: "string", description: "A planned stop's id (from trip_day / trip_find) or words that find it" },
          at: { type: "string", description: "Instead of a stop: 'lat,lon'" },
          radius: { type: "number", description: "Metres (default 600)" },
          trip: { type: "string", description: "Trip id (optional)" },
        },
      },
      run: (a) => run("node", [`${BIN}/trip`, "around", ...(a.stop ? [a.stop] : []), ...(a.at ? ["--at", a.at] : []), ...(a.radius ? ["--radius", String(a.radius)] : []), ...(a.trip ? ["--trip", a.trip] : [])]),
    },
    {
      name: "trip_gaps",
      description: "Free windows in a trip day's plan (between timed stops, 45 minutes or more) and the guide picks that fit between the stop before and the stop after, by detour. Use it for 'what can we do in the free time', 'anything between lunch and the tour'. Suggestions only: nothing is added to the plan; adding happens in the trip app.",
      schema: {
        type: "object",
        properties: {
          date: { type: "string", description: "YYYY-MM-DD, or today / tomorrow" },
          trip: { type: "string", description: "Trip id (optional)" },
        },
        required: ["date"],
      },
      run: (a) => run("node", [`${BIN}/trip`, "gaps", a.date, ...(a.trip ? ["--trip", a.trip] : [])]),
    },
    {
      name: "trip_list",
      description: "The trips in the trip database: id, name, dates, travellers. Use it to find a trip's id or dates.",
      schema: { type: "object", properties: {} },
      run: () => run("node", [`${BIN}/trip`, "list"]),
    },
  ];
}
