-- 0193 card benefits: the card-benefits plugin (plugins/card-benefits).
-- What each card we hold entitles us to (effective-dated, so a past period is
-- judged by the terms in force then), the evidence that we used it (built in
-- code from plaid_transactions, AwardWallet and the owner's own notes), and the
-- owner's decisions on bank rows. Bank-derived: service role only, never read
-- by the site mirror or the app.
--
-- CATALOG
--   cb_products          a card product ("Amex Platinum (US)")
--   cb_product_fees      its annual fee, by date
--   cb_benefits          a benefit's identity (product + slug); never renamed away
--   cb_benefit_versions  its terms, by date (no two versions overlap)
--   cb_rules             how a bank row shows the benefit was used
-- OUR CARDS
--   cb_accounts          a card account we hold
--   cb_account_products  which product the account is, by date (a product change keeps the account)
--   cb_account_links     which Plaid account it is, by date (a relink adds a row)
--   cb_cardholders       the plastic on the account: mask, holder, role
--   cb_account_benefits  our settings for one benefit on one account
-- EVIDENCE AND RESULTS
--   cb_usage             one use of a benefit (derived rows are rebuilt every run)
--   cb_decisions         the owner's call on one bank row, keyed by a fingerprint
--   cb_issuer_balances   AwardWallet "remaining" snapshots, by day
--   cb_period_status     one row per account × benefit × period, written by the engine
--   cb_proposals         a proposed catalog change; nothing changes until approved
--   cb_runs              one row per engine run

create table if not exists public.cb_products (
  id          text primary key,                 -- 'amex-platinum-us'
  issuer      text not null,
  name        text not null,
  network     text,
  source_url  text,
  note        text,
  created_at  timestamptz not null default now()
);

create table if not exists public.cb_product_fees (
  product_id     text not null references public.cb_products (id) on delete cascade,
  effective_from date not null,
  effective_to   date,
  annual_fee     numeric(10,2) not null,
  source_url     text,
  primary key (product_id, effective_from)
);

create table if not exists public.cb_benefits (
  id          text primary key,                 -- '<product>/<slug>'
  product_id  text not null references public.cb_products (id) on delete cascade,
  slug        text not null,
  title       text not null,
  kind        text not null check (kind in ('statement_credit', 'certificate', 'membership')),
  per         text not null default 'account' check (per in ('account', 'cardholder')),
  aw_label    text,                             -- AwardWallet sub-account name that reports what is left, if any
  created_at  timestamptz not null default now(),
  unique (product_id, slug)
);

create table if not exists public.cb_benefit_versions (
  id                  bigserial primary key,
  benefit_id          text not null references public.cb_benefits (id) on delete cascade,
  effective_from      date not null,
  effective_to        date,                       -- last day in force; null = still in force
  amount              numeric(10,2) not null,     -- per period, in `unit`
  unit                text not null default 'usd' check (unit in ('usd', 'count')),
  period_type         text not null check (period_type in
                        ('monthly', 'quarterly', 'semiannual', 'annual_calendar', 'cardmember_year', 'every_n_years', 'one_time')),
  period_n            int,                        -- every_n_years: n
  schedule            jsonb,                      -- per-period amounts that differ: {"12": 35} (month → amount)
  attribution         text not null default 'credit_date'
                        check (attribution in ('purchase_date', 'purchase_posted', 'credit_date')),
  safe_use_days       int not null default 3,     -- last safe day = period end minus this
  enrollment_required boolean not null default false,
  terms               text,                       -- one line on what qualifies
  source_url          text,
  verified_at         date,
  created_at          timestamptz not null default now(),
  check (effective_to is null or effective_to >= effective_from)
);
create index if not exists cb_benefit_versions_benefit_idx on public.cb_benefit_versions (benefit_id, effective_from);
create extension if not exists btree_gist;
do $$ begin
  alter table public.cb_benefit_versions add constraint cb_benefit_versions_no_overlap
    exclude using gist (benefit_id with =, daterange(effective_from, coalesce(effective_to + 1, 'infinity'::date), '[)') with &&);
exception when duplicate_object then null; end $$;

create table if not exists public.cb_rules (
  id             bigserial primary key,
  benefit_id     text not null references public.cb_benefits (id) on delete cascade,
  side           text not null check (side in ('credit', 'purchase', 'use')),
                                               -- credit: the issuer's credit line; purchase: a spend that earns a
                                               -- later credit; use: a spend that is itself the use (a promo at checkout)
  pattern        text not null,                -- case-insensitive regex over "<name> <merchant_name>"
  amount_min     numeric(10,2),                -- absolute amount bounds
  amount_max     numeric(10,2),
  lag_days       int not null default 45,      -- purchase → credit window
  effective_from date not null default '2000-01-01',
  effective_to   date,
  origin         text not null default 'seed' check (origin in ('seed', 'learned', 'manual')),
  note           text,
  created_at     timestamptz not null default now()
);
create index if not exists cb_rules_benefit_idx on public.cb_rules (benefit_id);

create table if not exists public.cb_accounts (
  id         text primary key,                   -- 'reserve', 'plat-chelsea'
  nickname   text not null,
  holder     text,
  purpose    text,                               -- 'Chelsea', 'personal'
  status     text not null default 'active' check (status in ('active', 'closing', 'closed')),
  opened_on  date,
  closed_on  date,
  created_at timestamptz not null default now()
);

create table if not exists public.cb_account_products (
  account_id     text not null references public.cb_accounts (id) on delete cascade,
  product_id     text not null references public.cb_products (id),
  effective_from date not null,
  effective_to   date,
  primary key (account_id, effective_from)
);

create table if not exists public.cb_account_links (
  account_id       text not null references public.cb_accounts (id) on delete cascade,
  plaid_account_id text not null,
  effective_from   date not null default '2000-01-01',
  effective_to     date,
  primary key (account_id, plaid_account_id)
);
create index if not exists cb_account_links_plaid_idx on public.cb_account_links (plaid_account_id);

create table if not exists public.cb_cardholders (
  account_id text not null references public.cb_accounts (id) on delete cascade,
  mask       text not null,
  holder     text,
  role       text not null default 'primary' check (role in ('primary', 'authorized_user')),
  primary key (account_id, mask)
);

create table if not exists public.cb_account_benefits (
  account_id          text not null references public.cb_accounts (id) on delete cascade,
  benefit_id          text not null references public.cb_benefits (id) on delete cascade,
  enrolled_on         date,
  opted_out           boolean not null default false,
  opted_out_reason    text,
  usage_plan          text,                     -- "Disney bundle on the Plat pays this"
  counts_toward_score boolean not null default true,
  cardmember_anchor   date,                     -- override: a cardmember year starts on this month/day
  alias               text,                     -- the id other tools know it by (hotel-compare credits, hum)
  updated_at          timestamptz not null default now(),
  primary key (account_id, benefit_id)
);

create table if not exists public.cb_usage (
  id            bigserial primary key,
  account_id    text not null references public.cb_accounts (id) on delete cascade,
  benefit_id    text not null references public.cb_benefits (id) on delete cascade,
  period_start  date not null,
  period_end    date not null,
  amount        numeric(10,2) not null,         -- signed: a reversal is negative
  state         text not null check (state in ('posted', 'awaiting_credit', 'manual')),
  purchase_ref  text,                           -- plaid transaction id of the qualifying purchase
  credit_ref    text,                           -- plaid transaction id of the credit
  event_date    date not null,
  derived       boolean not null default true,  -- true: rebuilt by every run
  note          text,
  created_by    text,
  created_at    timestamptz not null default now()
);
create index if not exists cb_usage_period_idx on public.cb_usage (account_id, benefit_id, period_start);

create table if not exists public.cb_decisions (
  fingerprint     text primary key,             -- mask|date|amount|descriptor
  transaction_id  text,                         -- last id seen for it
  decision        text not null check (decision in ('assign', 'dismiss', 'not_credit')),
  benefit_id      text references public.cb_benefits (id) on delete set null,
  account_id      text references public.cb_accounts (id) on delete set null,
  note            text,
  decided_by      text not null,
  decided_at      timestamptz not null default now()
);

create table if not exists public.cb_issuer_balances (
  account_id  text not null references public.cb_accounts (id) on delete cascade,
  benefit_id  text not null references public.cb_benefits (id) on delete cascade,
  as_of_date  date not null,
  remaining   numeric(10,2),
  expires_on  date,
  label       text,                             -- AwardWallet's own sub-account name
  read_at     timestamptz,                      -- when AwardWallet last read it from the issuer
  primary key (account_id, benefit_id, as_of_date)
);

create table if not exists public.cb_period_status (
  account_id    text not null references public.cb_accounts (id) on delete cascade,
  benefit_id    text not null references public.cb_benefits (id) on delete cascade,
  period_start  date not null,
  period_end    date not null,
  entitled      numeric(10,2) not null,
  captured      numeric(10,2) not null,
  awaiting      numeric(10,2) not null,
  remaining     numeric(10,2) not null,
  state         text not null,                  -- used | partial | missed | open | upcoming | not_enrolled | opted_out
  last_safe_day date not null,
  counts        boolean not null,
  computed_at   timestamptz not null default now(),
  primary key (account_id, benefit_id, period_start)
);

create table if not exists public.cb_proposals (
  id          bigserial primary key,
  kind        text not null check (kind in ('add_benefit', 'change_benefit', 'retire_benefit', 'add_product', 'add_card', 'add_rule')),
  title       text not null,
  diff        jsonb not null,
  sources     jsonb not null default '[]',
  found_by    text not null,                    -- news | new_card | pre_fee | seed | owner
  status      text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  decided_by  text,
  decided_at  timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists cb_proposals_status_idx on public.cb_proposals (status);

create table if not exists public.cb_runs (
  id          bigserial primary key,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  watermark   timestamptz,                      -- max(plaid_transactions.updated_at) read
  summary     jsonb
);

alter table public.cb_products         enable row level security;
alter table public.cb_product_fees     enable row level security;
alter table public.cb_benefits         enable row level security;
alter table public.cb_benefit_versions enable row level security;
alter table public.cb_rules            enable row level security;
alter table public.cb_accounts         enable row level security;
alter table public.cb_account_products enable row level security;
alter table public.cb_account_links    enable row level security;
alter table public.cb_cardholders      enable row level security;
alter table public.cb_account_benefits enable row level security;
alter table public.cb_usage            enable row level security;
alter table public.cb_decisions        enable row level security;
alter table public.cb_issuer_balances  enable row level security;
alter table public.cb_period_status    enable row level security;
alter table public.cb_proposals        enable row level security;
alter table public.cb_runs             enable row level security;
