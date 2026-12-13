-- Stage 1: market data + connection audit trail

create table if not exists candles (
  symbol       text        not null,
  timeframe    text        not null check (timeframe in ('1m','5m','15m')),
  time         timestamptz not null,           -- candle open time (UTC)
  open         double precision not null,
  high         double precision not null,
  low          double precision not null,
  close        double precision not null,
  tick_volume  integer,
  spread       integer,
  volume       double precision,
  updated_at   timestamptz not null default now(),
  primary key (symbol, timeframe, time)
);

create index if not exists candles_lookup_idx on candles (symbol, timeframe, time desc);

create table if not exists broker_events (
  id      bigserial primary key,
  at      timestamptz not null default now(),
  kind    text not null,
  detail  jsonb not null default '{}'::jsonb
);

create index if not exists broker_events_at_idx on broker_events (at desc);
