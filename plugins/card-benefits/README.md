# Card benefits

Tracks the credits and perks of every credit card the household holds, period
by period, from the bank rows Plaid already syncs (the `finance` plugin), and
shows them on a page: what is open and its last safe day, what was used, what
was lost, and each card's score against its fee. The goal is 100% use as part
of normal spending.

Deterministic: periods, matching, totals and scores are code (`lib/`), tested
in `tests/`. A model never writes a figure. It may only *propose* catalog
changes (a new card's benefits, a change from card news), which change nothing
until the owner approves them on the Review page.

## How it works

- **Catalog** (`cb_products`, `cb_benefits`, `cb_benefit_versions`, `cb_rules`):
  each benefit's terms are effective-dated versions, so a past period is judged
  by the terms in force then. `catalog/us-cards.json` is a starter catalog.
- **Our cards** (`cb_accounts`, …): written from an accounts file of this
  installation's own (`agent/local/config/card-benefits-accounts.json`; format
  in `lib/catalog.mjs`). A card is linked to Plaid by mask; one account can have
  several cardholders (an authorized user's card) and change product.
- **Engine** (`lib/engine.mjs`): every run rebuilds all bank-derived usage
  from `plaid_transactions` (24 months) and writes `cb_usage` and
  `cb_period_status`. The owner's decisions (`cb_decisions`) are keyed by a
  fingerprint, so a relink or a pending→posted id change keeps them.
- **Matching** (`lib/match.mjs`): credit lines, qualifying purchases that await
  a credit, purchases that are themselves the use (promos at checkout),
  reversals, refunds (and possible clawbacks), and anything else that came in
  goes to Review.
- **Issuer balances**: AwardWallet sub-accounts that report what is left of a
  credit are snapshotted daily (`cb_issuer_balances`) and shown beside our
  own figure, never added to it.

## Commands

```
card-benefits sync [--dry-run] [--if-changed]
card-benefits status | open | review | report [--month YYYY-MM] | credits
card-benefits used <account> <benefit-slug> [--amount N] [--date D] [--note …]
card-benefits decide <transaction_id> assign <account> <benefit-slug> [--learn] | dismiss
card-benefits catalog load|propose <file>
card-benefits accounts load <file>
```

`credits` prints `[{id, left, ends}]` keyed by each benefit's `alias`, the shape
hotel-compare's `credits_command` reads.

## The page

Served by the memory site at `/x/card-benefits/` and, where the install routes
it, on its own hostname (`pages.hostname`: `benefits.<domain>`). The owner can
open it; add others in `agent/local/config/plugin-pages.json`. See
docs/writing-a-plugin.md, "A page of its own".

## Setting it up on an install

1. `bin/jori-migrate --only 0193 --apply --project <ref>`
2. `jori plugin enable card-benefits`
3. `card-benefits catalog load plugins/card-benefits/catalog/us-cards.json`
   (or `catalog propose` to review each product first)
4. Write the accounts file, then `card-benefits accounts load <file>`
5. `card-benefits sync`, then open the page.
