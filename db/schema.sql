-- Hisaab: personal money management
-- PostgreSQL 13+

BEGIN;

CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  phone         TEXT NOT NULL UNIQUE,
  pin_hash      TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Everyone you deal with: borrowers, lenders, chit members
CREATE TABLE IF NOT EXISTS people (
  id            SERIAL PRIMARY KEY,
  user_id       INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  phone         TEXT,
  notes         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS people_user_idx ON people(user_id);

-- ---------------------------------------------------------------
-- Credits: money given to / taken from others (plain loans)
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS credits (
  id              SERIAL PRIMARY KEY,
  user_id         INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  person_id       INT NOT NULL REFERENCES people(id),
  direction       TEXT NOT NULL CHECK (direction IN ('given','taken')),
  amount          NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  rate_percent    NUMERIC(6,3),                  -- monthly %, NULL = no interest
  start_date      DATE NOT NULL DEFAULT CURRENT_DATE,
  due_date        DATE,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','settled')),
  settled_on      DATE,
  notes           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS credits_user_idx ON credits(user_id, direction, status);

CREATE TABLE IF NOT EXISTS credit_payments (
  id              SERIAL PRIMARY KEY,
  credit_id       INT NOT NULL REFERENCES credits(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('interest','principal')),
  amount          NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  paid_on         DATE NOT NULL DEFAULT CURRENT_DATE,
  for_month       DATE,                           -- first day of month (interest only)
  mode            TEXT NOT NULL DEFAULT 'cash' CHECK (mode IN ('cash','upi','bank')),
  note            TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS credit_payments_credit_idx ON credit_payments(credit_id);

-- ---------------------------------------------------------------
-- Interest accounts: money lent out on monthly interest
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS interest_accounts (
  id                    SERIAL PRIMARY KEY,
  user_id               INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  person_id             INT NOT NULL REFERENCES people(id),
  principal             NUMERIC(14,2) NOT NULL CHECK (principal > 0),
  rate_percent          NUMERIC(6,3) NOT NULL CHECK (rate_percent >= 0),   -- monthly %, editable
  start_date            DATE NOT NULL DEFAULT CURRENT_DATE,
  interest_day          SMALLINT NOT NULL DEFAULT 1 CHECK (interest_day BETWEEN 1 AND 31), -- editable
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  closed_on             DATE,
  -- pass-through: this loan is funded by money I borrowed
  funded_by_credit_id   INT REFERENCES credits(id) ON DELETE SET NULL,
  notes                 TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS interest_accounts_user_idx ON interest_accounts(user_id, status);
CREATE INDEX IF NOT EXISTS interest_accounts_funded_idx ON interest_accounts(funded_by_credit_id);

CREATE TABLE IF NOT EXISTS interest_payments (
  id              SERIAL PRIMARY KEY,
  account_id      INT NOT NULL REFERENCES interest_accounts(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL DEFAULT 'interest' CHECK (kind IN ('interest','principal')),
  amount          NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  paid_on         DATE NOT NULL DEFAULT CURRENT_DATE,   -- editable
  for_month       DATE,                                  -- first day of month the interest is for
  mode            TEXT NOT NULL DEFAULT 'cash' CHECK (mode IN ('cash','upi','bank')),
  note            TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS interest_payments_account_idx ON interest_payments(account_id, for_month);

-- History of rate changes, so reports show what rate applied when
CREATE TABLE IF NOT EXISTS interest_rate_changes (
  id              SERIAL PRIMARY KEY,
  account_id      INT NOT NULL REFERENCES interest_accounts(id) ON DELETE CASCADE,
  old_rate        NUMERIC(6,3) NOT NULL,
  new_rate        NUMERIC(6,3) NOT NULL,
  changed_on      DATE NOT NULL DEFAULT CURRENT_DATE
);

-- ---------------------------------------------------------------
-- Chit funds (kulukkal chit): collect 1st-4th, draw on 5th
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chit_funds (
  id                  SERIAL PRIMARY KEY,
  user_id             INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  total_value         NUMERIC(14,2) NOT NULL CHECK (total_value > 0),
  duration_months     SMALLINT NOT NULL CHECK (duration_months > 0),
  start_month         DATE NOT NULL,            -- first day of the first month
  instalment_type     TEXT NOT NULL DEFAULT 'fixed' CHECK (instalment_type IN ('fixed','variable')),
  collect_from_day    SMALLINT NOT NULL DEFAULT 1,
  collect_to_day      SMALLINT NOT NULL DEFAULT 4,
  draw_day            SMALLINT NOT NULL DEFAULT 5,
  status              TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','completed')),
  notes               TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (collect_from_day <= collect_to_day AND collect_to_day < draw_day)
);

CREATE TABLE IF NOT EXISTS chit_members (
  id            SERIAL PRIMARY KEY,
  chit_id       INT NOT NULL REFERENCES chit_funds(id) ON DELETE CASCADE,
  person_id     INT NOT NULL REFERENCES people(id),
  seat_no       SMALLINT NOT NULL,
  UNIQUE (chit_id, seat_no)
);

-- The plan: what every member pays each month and what the winner receives
CREATE TABLE IF NOT EXISTS chit_schedule (
  id                        SERIAL PRIMARY KEY,
  chit_id                   INT NOT NULL REFERENCES chit_funds(id) ON DELETE CASCADE,
  month_no                  SMALLINT NOT NULL,
  month_date                DATE NOT NULL,
  instalment_amount         NUMERIC(14,2) NOT NULL,     -- members who have not won yet
  prized_instalment_amount  NUMERIC(14,2),              -- members who already won (NULL = same)
  payout_amount             NUMERIC(14,2) NOT NULL,     -- what this month's winner receives
  UNIQUE (chit_id, month_no)
);

CREATE TABLE IF NOT EXISTS chit_collections (
  id            SERIAL PRIMARY KEY,
  chit_id       INT NOT NULL REFERENCES chit_funds(id) ON DELETE CASCADE,
  member_id     INT NOT NULL REFERENCES chit_members(id) ON DELETE CASCADE,
  month_no      SMALLINT NOT NULL,
  amount        NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  paid_on       DATE NOT NULL DEFAULT CURRENT_DATE,
  mode          TEXT NOT NULL DEFAULT 'cash' CHECK (mode IN ('cash','upi','bank')),
  note          TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chit_collections_idx ON chit_collections(chit_id, month_no);

CREATE TABLE IF NOT EXISTS chit_draws (
  id                SERIAL PRIMARY KEY,
  chit_id           INT NOT NULL REFERENCES chit_funds(id) ON DELETE CASCADE,
  month_no          SMALLINT NOT NULL,
  winner_member_id  INT NOT NULL REFERENCES chit_members(id),
  draw_date         DATE NOT NULL DEFAULT CURRENT_DATE,
  payout_amount     NUMERIC(14,2) NOT NULL,
  paid_out_on       DATE,
  mode              TEXT CHECK (mode IN ('cash','upi','bank')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (chit_id, month_no),          -- one winner per month
  UNIQUE (chit_id, winner_member_id)   -- a member wins only once
);

-- Draw date changed by the user for one month (NULL = the chit's usual draw day)
ALTER TABLE chit_schedule ADD COLUMN IF NOT EXISTS planned_draw_date DATE;

COMMIT;
