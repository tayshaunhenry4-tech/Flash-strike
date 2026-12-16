-- Stage 3: demo trading records

create table if not exists trades (
  id            bigserial primary key,
  client_id     text not null unique,         -- idempotency key, set BEFORE the order is sent
  position_id   text,
  symbol        text not null,
  side          text not null check (side in ('buy','sell')),
  setup         text not null,
  status        text not null check (status in ('pending','open','closed','failed')),
  created_at    timestamptz not null default now(),
  opened_at     timestamptz,
  closed_at     timestamptz,
  volume        double precision,
  entry         double precision,
  sl0           double precision,             -- stop at order time (never widened)
  sl            double precision,             -- current stop
  tp            double precision,
  exit          double precision,
  initial_risk  double precision,             -- price distance entry -> sl0
  risk_money    double precision,
  level         double precision,
  r             double precision,
  pnl           double precision,
  close_reason  text,
  note          text
);
create index if not exists trades_status_idx on trades (status);
create index if not exists trades_opened_idx on trades (opened_at desc);

create table if not exists day_state (
  day_key             text primary key,       -- UTC date
  start_equity        double precision not null,
  consecutive_losses  integer not null default 0,
  halted_loss_streak  boolean not null default false,
  halted_daily_dd     boolean not null default false,
  updated_at          timestamptz not null default now()
);

create table if not exists decisions (
  id       bigserial primary key,
  at       timestamptz not null default now(),
  symbol   text not null,
  kind     text not null,                     -- no_trade | signal | plan_rejected | order | error ...
  code     text not null,
  text     text,
  details  jsonb not null default '{}'::jsonb
);
create index if not exists decisions_at_idx on decisions (at desc);
