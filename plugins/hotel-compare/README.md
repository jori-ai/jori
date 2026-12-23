# Hotel prices and card credits

Prices a hotel stay on the booking site, the card travel portals and the hotel's own site, subtracts the card credits the user still has, and recommends one way to book. With stays already booked, it says which are worth switching. It never books, pays or cancels.

- **Turn on:** `jori plugin enable hotel-compare`.
- **Run:** `jori tasks run hotel-compare --task "<hotel or city; check-in; check-out; guests; any current booking>"`.
- **Settings:** `agent/local/config/hotel-compare.json` (every key is explained in `config.defaults.json`): the sources, which credits a hotel booking can earn and on what terms, and the command that says what is left of each.
- **Command:** `plugins/hotel-compare/bin/hotel-compare settings | credits | rank`. Code does the credit rules and the ranking; the playbook (`jobs/hotel-compare.md`) does the reading.
- **Needs:** the ops agent's Chrome. Portals that show prices only to members need the user to sign in to that browser; until then they are skipped and named in the reply.
- **Tests:** `node --test plugins/hotel-compare/tests/`.

How the ranking works: a credit applies only to a rate that meets its terms (portal, pay now, nights, program, brand). Credits that both apply to one rate add up, never past its price. A credit ending soon counts in full; one with months left counts for less, since it could pay for a later stay. Across several stays each credit is spent once, and changing a booking must save at least `switch_min`.
