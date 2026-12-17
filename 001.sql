CREATE TABLE IF NOT EXISTS accounts (
 email text primary key, role text not null check(role in ('super','admin','support','customer')),
 profile jsonb not null
);
CREATE TABLE IF NOT EXISTS plans (
 id text primary key, name text not null, paise bigint not null check(paise>0),
 cpu integer not null check(cpu>0), ram integer not null check(ram>0), disk integer not null check(disk>0),
 active boolean not null default true
);
CREATE TABLE IF NOT EXISTS purchases (
 id uuid primary key, email text not null references accounts, plan text not null references plans,
 engine text not null check(engine in ('Docker','Incus LXC')),
 image text not null check(image in ('Debian 12','Ubuntu 24.04')),
 name text not null, months integer not null check(months in (1,3,12)),
 cpu integer not null,ram integer not null,disk integer not null,
 paise bigint not null check(paise>=0), currency text not null default 'INR' check(currency='INR'),
 status text not null default 'reserved', gateway_id text unique,
 hold_until timestamptz not null default now()+interval '15 minutes',
 created timestamptz not null default now()
);
CREATE TABLE IF NOT EXISTS receipts (
 purchase uuid primary key references purchases, gateway_id text unique not null,
 paise bigint not null, paid_at timestamptz not null default now()
);
CREATE TABLE IF NOT EXISTS workloads (
 purchase uuid primary key references purchases, state text not null, expires timestamptz not null
);
CREATE TABLE IF NOT EXISTS outbox (
 id uuid primary key, purchase uuid not null references purchases, kind text not null,
 delivered timestamptz, unique(purchase,kind)
);
CREATE TABLE IF NOT EXISTS operations (
 id uuid primary key, purchase uuid not null references workloads(purchase),
 actor text not null references accounts(email), action text not null check(action in ('start','stop','restart','suspend','resume')),
 status text not null default 'pending',created timestamptz not null default now(),finished timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending ON operations(purchase) WHERE status='pending';

CREATE TABLE IF NOT EXISTS service_health(name text primary key,seen timestamptz not null);
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS retry_at timestamptz;

ALTER TABLE purchases ADD COLUMN IF NOT EXISTS node text NOT NULL DEFAULT 'local';
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS settings jsonb NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS places(id text PRIMARY KEY, name text NOT NULL, region text NOT NULL, address text NOT NULL);
INSERT INTO places VALUES ('local','Local VPS','Unspecified','127.0.0.1') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS activity(seq bigserial PRIMARY KEY, at timestamptz DEFAULT now(),actor text,action text,target text, result text DEFAULT 'ok');
CREATE TABLE IF NOT EXISTS archives(id uuid PRIMARY KEY,purchase uuid REFERENCES purchases,created timestamptz DEFAULT now(),bytes bigint,description text,checksum text);
