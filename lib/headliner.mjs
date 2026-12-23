// headliner.mjs — is a listing really one of the "worth traveling anywhere for" artists?
//
// A hit lifts the travel gate in every event lane, so it must be the artist themselves.
// Code finds the name (whole words); a model reads the listing to tell the artist from a
// tribute act, a themed night or other words that happen to match. Jev site
// `headliner-artist` first, Haiku below its threshold. No answer at all keeps the hit:
// the geo-gates fail open. Bin: bin/headliner.

import { decide } from "./jev-shadow.mjs";
import { boolOf, answerConfidence, jevQuestions } from "./jev.mjs";
import { localLlmChat } from "./local-llm.mjs";

export const SITE = "headliner-artist";

export function norm(s) {
  return String(s || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "") // lang-regex-ok: strips diacritics from an artist-name key
    .toLowerCase()
    .replace(/^the\s+/, "") // lang-regex-ok: artist-name key normalization
    .replace(/[^a-z0-9]+/g, " ") // lang-regex-ok: artist-name key normalization
    .trim();
}

/** The listed artists whose name appears in the listing as whole words. */
export function nameHits(listing, artists) {
  const hay = ` ${norm(listing)} `;
  return (artists || []).filter((a) => norm(a) && hay.includes(` ${norm(a)} `));
}

/** The model's reading: is `artist` themselves performing at `listing`? */
async function performsInPerson(listing, artist) {
  const r = await decide({
    site: SITE,
    id: listing,
    state: { listing, artist },
    interpret: (answers) => {
      const a = answers.in_person;
      const b = boolOf(a);
      if (b === null) throw new Error("jev: no in_person answer");
      return { value: b, confidence: answerConfidence(a) };
    },
    legacy: async () => {
      const out = await localLlmChat({
        system: `${jevQuestions(SITE).in_person.instructions} Reply with one word: YES or NO.`,
        user: JSON.stringify({ listing, artist }),
        timeoutMs: 45000,
      });
      const word = out.trim().toUpperCase();
      if (word.startsWith("YES")) return true;
      if (word.startsWith("NO")) return false;
      throw new Error(`unreadable answer: ${word.slice(0, 20)}`);
    },
  });
  return r.value !== false;
}

/** The first listed artist who is really on the bill, or null. */
export async function headlinerIn(listing, artists, { judge = performsInPerson } = {}) {
  for (const artist of nameHits(listing, artists)) {
    if (norm(listing) === norm(artist)) return artist; // a bare artist name needs no reading
    try {
      if (await judge(listing, artist)) return artist;
    } catch {
      return artist; // no reading possible: fail open
    }
  }
  return null;
}
