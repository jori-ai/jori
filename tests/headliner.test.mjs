// headliner: the travel-anywhere exception needs the artist themselves, not their name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { nameHits, headlinerIn } from "../lib/headliner.mjs";

const ARTISTS = ["The Vale", "Orrin", "Zoë Marlow"];

test("names match as whole words, ignoring case, accents and a leading 'the'", () => {
  assert.deepEqual(nameHits("An Evening with Orrin", ARTISTS), ["Orrin"]);
  assert.deepEqual(nameHits("ZOE MARLOW: live", ARTISTS), ["Zoë Marlow"]);
  assert.deepEqual(nameHits("Borrowing night", ARTISTS), []);
  assert.deepEqual(nameHits("The Valentine Story", ARTISTS), []);
});

test("a name in a longer listing counts only when the judge says the artist performs", async () => {
  const listing = "Soul Brunch: A Tribute to Zoë Marlow";
  assert.equal(await headlinerIn(listing, ARTISTS, { judge: async () => false }), null);
  assert.equal(await headlinerIn("Zoë Marlow World Tour", ARTISTS, { judge: async () => true }), "Zoë Marlow");
});

test("a bare artist name needs no judge; a judge that fails keeps the hit", async () => {
  const never = async () => { throw new Error("must not be asked"); };
  assert.equal(await headlinerIn("Orrin", ARTISTS, { judge: never }), "Orrin");
  assert.equal(await headlinerIn("The Vale", ARTISTS, { judge: never }), "The Vale");
});

test("no listed name: no judge, no headliner", async () => {
  assert.equal(await headlinerIn("Guess Again comedy night", ARTISTS, { judge: async () => true }), null);
});
