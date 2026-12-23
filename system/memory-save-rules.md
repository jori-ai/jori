# What memory may save

Cross-job invariant for every wiki writer (chat, the consolidators, the dream, people pages, any job that runs `wiki save`). Adapted from Hermes Agent's memory review (NousResearch/hermes-agent, MIT, `agent/background_review.py`), 2026-12-19.

1. **Grounded only.** Save what a message or tool result in front of you shows: the user's words, an email, a booking, a record. Never infer the user's traits, mood, skill, role or tastes from the topic, the tone or the tools used. A guess written down misleads every later session.
2. **A one-off is not a standing preference.** A single request ("book the aisle seat this time") stays a one-off unless the user marked it general ("always", "from now on", "never again", "remember that") or stated a standing like or dislike ("I hate red-eyes").
3. **No "X is broken" facts.** Never save that a tool, site, account or feature "doesn't work", "is broken" or "can't be used". Those notes harden into refusals long after the fix. Save the fix or the workaround (the setting, the command, the other route) instead; a lasting fact about the outside world ("the restaurant closed in 2026") is fine.
4. **No failed attempts written up as a method.** If nothing worked, save nothing about how to do it. Save only a method that was seen to work.
5. **Fix in place.** When a page is wrong, correct the sentence that is wrong (or `wiki supersede` the page). Never append "UPDATE: actually ..." below it.
6. **One fact, one place.** Before adding, search for the fact; strengthen the line that is there rather than adding a second copy.

"Hedged" facts (`chat-consolidate`, `hum-consolidate`) still follow rule 1: hedge a fact the user stated whose weight is unclear, never a fact nobody stated.
