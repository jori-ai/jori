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
      description: "The trip plan for one day, from the trip database (the trip companion app and trip.silo.co read the same rows): every stop with its local time, notes (getting there, hours, heads-up, what to order), priority, bookings and the night's hotel. THE source for what is planned on a trip day. Use it for any question about a trip day, before planning anything on a trip, and before saying something is or isn't planned. The calendar, the travel timeline and the wiki are copies or summaries; when they disagree with this, this wins and you say so.",
      schema: {
        type: "object",
        properties: {
          date: { type: "string", description: "YYYY-MM-DD, or today / tomorrow" },
          trip: { type: "string", description: "Trip id (optional; default every trip on that date)" },
          brief: { type: "boolean", description: "Times and titles only, no notes" },
        },
        required: ["date"],
      },
      run: (a) => run("node", [`${BIN}/trip`, "day", a.date, ...(a.trip ? ["--trip", a.trip] : []), ...(a.brief ? ["--brief"] : [])]),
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
      name: "trip_list",
      description: "The trips in the trip database: id, name, dates, travellers. Use it to find a trip's id or dates.",
      schema: { type: "object", properties: {} },
      run: () => run("node", [`${BIN}/trip`, "list"]),
    },
  ];
}
