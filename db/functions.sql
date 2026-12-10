-- Hisaab: views and functions holding the money logic.
-- Safe to re-run (CREATE OR REPLACE).

BEGIN;

-- ---------------------------------------------------------------
-- Interest accounts with computed balances
-- ---------------------------------------------------------------
CREATE OR REPLACE VIEW v_interest_accounts AS
SELECT
  a.*,
  p.name  AS person_name,
  p.phone AS person_phone,
  a.principal - COALESCE(pr.returned, 0)                          AS outstanding,
  ROUND((a.principal - COALESCE(pr.returned, 0)) * a.rate_percent / 100, 2) AS monthly_interest,
  COALESCE(ir.received, 0)                                         AS interest_received,
  ir.last_paid_on,
  fc.rate_percent  AS funded_rate_percent,
  fp.name          AS funded_by_name
FROM interest_accounts a
JOIN people p ON p.id = a.person_id
LEFT JOIN LATERAL (
  SELECT SUM(amount) AS returned FROM interest_payments x
  WHERE x.account_id = a.id AND x.kind = 'principal'
) pr ON true
LEFT JOIN LATERAL (
  SELECT SUM(amount) AS received, MAX(paid_on) AS last_paid_on FROM interest_payments x
  WHERE x.account_id = a.id AND x.kind = 'interest'
) ir ON true
LEFT JOIN credits fc ON fc.id = a.funded_by_credit_id
LEFT JOIN people  fp ON fp.id = fc.person_id;

-- Due date for a month: the given day, clamped to the month's last day
CREATE OR REPLACE FUNCTION month_day(p_month DATE, p_day INT)
RETURNS DATE LANGUAGE sql IMMUTABLE AS $$
  SELECT make_date(EXTRACT(YEAR FROM p_month)::int, EXTRACT(MONTH FROM p_month)::int,
    LEAST(p_day, EXTRACT(DAY FROM (date_trunc('month', p_month::timestamp) + interval '1 month - 1 day'))::int));
$$;

-- Month-by-month interest status for one account.
-- Interest for a month is due on interest_day of that month
-- (clamped to the month's last day). The first month due is the
-- month after the loan started.
CREATE OR REPLACE FUNCTION interest_months(p_account_id INT, p_today DATE DEFAULT CURRENT_DATE)
RETURNS TABLE (
  for_month  DATE,
  due_date   DATE,
  expected   NUMERIC,
  paid       NUMERIC,
  status     TEXT
) LANGUAGE sql STABLE AS $$
  WITH acc AS (
    SELECT * FROM v_interest_accounts WHERE id = p_account_id
  ),
  m AS (
    SELECT gs::date AS for_month, acc.*
    FROM acc,
    generate_series(
      date_trunc('month', acc.start_date::timestamp) + interval '1 month',
      date_trunc('month', COALESCE(acc.closed_on, p_today)::timestamp),
      interval '1 month') gs
  ),
  m2 AS (
    SELECT m.*, month_day(m.for_month, m.interest_day) AS due
    FROM m
  ),
  m3 AS (
    SELECT m2.*,
      -- Rate in force on the due date (rate history keeps old months correct)
      COALESCE(
        (SELECT rc.new_rate FROM interest_rate_changes rc
          WHERE rc.account_id = m2.id AND rc.changed_on <= m2.due
          ORDER BY rc.changed_on DESC, rc.id DESC LIMIT 1),
        (SELECT rc.old_rate FROM interest_rate_changes rc
          WHERE rc.account_id = m2.id ORDER BY rc.changed_on, rc.id LIMIT 1),
        m2.rate_percent) AS rate_then,
      -- Principal still outstanding at the start of that month
      m2.principal - COALESCE((SELECT SUM(x.amount) FROM interest_payments x
          WHERE x.account_id = m2.id AND x.kind = 'principal' AND x.paid_on < m2.for_month), 0) AS principal_then
    FROM m2
  ),
  m4 AS (
    SELECT m3.*, ROUND(m3.principal_then * m3.rate_then / 100, 2) AS exp FROM m3
  )
  SELECT
    m4.for_month,
    m4.due AS due_date,
    m4.exp AS expected,
    COALESCE(pd.amt, 0) AS paid,
    CASE
      WHEN COALESCE(pd.amt, 0) >= m4.exp THEN 'paid'
      WHEN COALESCE(pd.amt, 0) > 0 THEN 'partial'
      WHEN p_today > m4.due THEN 'overdue'
      ELSE 'due'
    END AS status
  FROM m4
  LEFT JOIN LATERAL (
    SELECT SUM(amount) AS amt FROM interest_payments x
    WHERE x.account_id = m4.id AND x.kind = 'interest' AND x.for_month = m4.for_month
  ) pd ON true
  ORDER BY m4.for_month DESC;
$$;

-- ---------------------------------------------------------------
-- Credits with computed balances and pass-through links
-- ---------------------------------------------------------------
CREATE OR REPLACE VIEW v_credits AS
SELECT
  c.*,
  p.name  AS person_name,
  p.phone AS person_phone,
  COALESCE(pp.principal_paid, 0) AS principal_paid,
  COALESCE(pp.interest_paid, 0)  AS interest_paid,
  c.amount - COALESCE(pp.principal_paid, 0) AS outstanding,
  CASE WHEN c.rate_percent IS NULL THEN 0
       ELSE ROUND((c.amount - COALESCE(pp.principal_paid, 0)) * c.rate_percent / 100, 2) END AS monthly_interest,
  pp.last_paid_on,
  COALESCE(lk.linked_count, 0) AS linked_count
FROM credits c
JOIN people p ON p.id = c.person_id
LEFT JOIN LATERAL (
  SELECT
    SUM(amount) FILTER (WHERE kind = 'principal') AS principal_paid,
    SUM(amount) FILTER (WHERE kind = 'interest')  AS interest_paid,
    MAX(paid_on) AS last_paid_on
  FROM credit_payments x WHERE x.credit_id = c.id
) pp ON true
LEFT JOIN LATERAL (
  SELECT COUNT(*) AS linked_count FROM interest_accounts ia WHERE ia.funded_by_credit_id = c.id
) lk ON true;

-- ---------------------------------------------------------------
-- Chit funds
-- ---------------------------------------------------------------
-- Which month of the chit we are in (1..duration), by calendar.
CREATE OR REPLACE FUNCTION chit_current_month(p_chit_id INT, p_today DATE DEFAULT CURRENT_DATE)
RETURNS INT LANGUAGE sql STABLE AS $$
  SELECT GREATEST(1, LEAST(f.duration_months,
    (EXTRACT(YEAR FROM age(date_trunc('month', p_today::timestamp), f.start_month::timestamp)) * 12
     + EXTRACT(MONTH FROM age(date_trunc('month', p_today::timestamp), f.start_month::timestamp)))::int + 1))
  FROM chit_funds f WHERE f.id = p_chit_id;
$$;

-- Status of every member for one month: what they owe (normal or
-- prized amount), what they paid, whether on time, and whether they
-- can enter this month's draw.
CREATE OR REPLACE FUNCTION chit_month_status(p_chit_id INT, p_month_no INT)
RETURNS TABLE (
  member_id        INT,
  person_id        INT,
  person_name      TEXT,
  seat_no          SMALLINT,
  due_amount       NUMERIC,
  paid_amount      NUMERIC,
  last_paid_on     DATE,
  paid_on_time     BOOLEAN,
  won_month        SMALLINT,
  is_winner        BOOLEAN,
  status           TEXT,
  eligible         BOOLEAN
) LANGUAGE sql STABLE AS $$
  WITH f AS (SELECT * FROM chit_funds WHERE id = p_chit_id),
  s AS (SELECT * FROM chit_schedule WHERE chit_id = p_chit_id AND month_no = p_month_no),
  deadline AS (
    -- Paying up to and including the draw date is on time; late only after the draw date
    SELECT COALESCE(s.planned_draw_date,
      make_date(EXTRACT(YEAR FROM s.month_date)::int, EXTRACT(MONTH FROM s.month_date)::int, f.draw_day::int)) AS d
    FROM s, f
  ),
  mem AS (
    SELECT m.id, m.person_id, p.name, m.seat_no, d.month_no AS won_month
    FROM chit_members m
    JOIN people p ON p.id = m.person_id
    LEFT JOIN chit_draws d ON d.chit_id = m.chit_id AND d.winner_member_id = m.id
    WHERE m.chit_id = p_chit_id
  ),
  due AS (
    SELECT mem.*,
      CASE WHEN mem.won_month IS NOT NULL AND mem.won_month < p_month_no
           THEN COALESCE(s.prized_instalment_amount, s.instalment_amount)
           ELSE s.instalment_amount END AS due_amount
    FROM mem, s
  ),
  pay AS (
    SELECT c.member_id,
      SUM(c.amount) AS paid,
      SUM(c.amount) FILTER (WHERE c.paid_on <= (SELECT d FROM deadline)) AS paid_in_window,
      MAX(c.paid_on) AS last_paid_on
    FROM chit_collections c
    WHERE c.chit_id = p_chit_id AND c.month_no = p_month_no
    GROUP BY c.member_id
  )
  SELECT
    due.id, due.person_id, due.name, due.seat_no,
    due.due_amount,
    COALESCE(pay.paid, 0),
    pay.last_paid_on,
    COALESCE(pay.paid_in_window, 0) >= due.due_amount,
    due.won_month,
    COALESCE(due.won_month = p_month_no, false),
    CASE WHEN COALESCE(pay.paid, 0) >= due.due_amount THEN 'paid'
         WHEN COALESCE(pay.paid, 0) > 0 THEN 'partial'
         ELSE 'pending' END,
    -- eligible: paid in full by the collection deadline and has not won before
    (COALESCE(pay.paid_in_window, 0) >= due.due_amount)
      AND (due.won_month IS NULL OR due.won_month = p_month_no)
  FROM due
  LEFT JOIN pay ON pay.member_id = due.id
  ORDER BY due.seat_no;
$$;

COMMIT;
