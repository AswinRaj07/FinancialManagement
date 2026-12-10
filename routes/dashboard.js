const express = require('express');
const db = require('../db');
const { today } = require('../lib/http');

const router = express.Router();

router.get('/', async (req, res) => {
  const uid = req.userId;
  const t = today();
  const monthStart = `${t.slice(0, 7)}-01`;

  const [interest, credits, chits, recent, upcoming, user] = await Promise.all([
    db.one(
      `SELECT
         COUNT(*) AS accounts,
         COALESCE(SUM(a.outstanding), 0) AS lent_out,
         COALESCE(SUM(cur.expected), 0) AS due_this_month,
         COALESCE(SUM(cur.paid), 0) AS received_this_month,
         COALESCE(SUM(pend.amt), 0) AS overdue_amount,
         COUNT(*) FILTER (WHERE pend.amt > 0) AS overdue_accounts
       FROM v_interest_accounts a
       LEFT JOIN LATERAL (SELECT * FROM interest_months(a.id, $2::date) WHERE for_month = $3::date) cur ON true
       LEFT JOIN LATERAL (
         SELECT SUM(m.expected - m.paid) AS amt FROM interest_months(a.id, $2::date) m
         WHERE m.paid < m.expected AND m.due_date < $2::date
       ) pend ON true
       WHERE a.user_id = $1 AND a.status = 'active'`,
      [uid, t, monthStart]
    ),
    db.one(
      `SELECT
         COALESCE(SUM(outstanding) FILTER (WHERE direction = 'given'), 0) AS given_outstanding,
         COALESCE(SUM(outstanding) FILTER (WHERE direction = 'taken'), 0) AS taken_outstanding,
         COUNT(*) FILTER (WHERE direction = 'taken' AND due_date IS NOT NULL AND due_date <= $2::date + 7) AS taken_due_soon
       FROM v_credits WHERE user_id = $1 AND status = 'open'`,
      [uid, t]
    ),
    db.many(
      `SELECT f.id, f.name, x.cm AS current_month, f.duration_months, f.draw_day, s.month_date, s.payout_amount, s.planned_draw_date,
              st.paid_count, st.members, d.id AS draw_id, wp.name AS winner_name, d.paid_out_on
       FROM chit_funds f
       CROSS JOIN LATERAL (SELECT chit_current_month(f.id, $2::date) AS cm) x
       JOIN chit_schedule s ON s.chit_id = f.id AND s.month_no = x.cm
       LEFT JOIN LATERAL (
         SELECT COUNT(*) FILTER (WHERE status = 'paid') AS paid_count, COUNT(*) AS members
         FROM chit_month_status(f.id, x.cm)
       ) st ON true
       LEFT JOIN chit_draws d ON d.chit_id = f.id AND d.month_no = x.cm
       LEFT JOIN chit_members wm ON wm.id = d.winner_member_id
       LEFT JOIN people wp ON wp.id = wm.person_id
       WHERE f.user_id = $1 AND f.status = 'running'
       ORDER BY f.name`,
      [uid, t]
    ),
    // Latest activity across everything. direction: 'in' = money to me, 'out' = money from me
    db.many(
      `SELECT * FROM (
         SELECT 'interest' AS type, ip.id, ip.paid_on AS date, ip.amount, 'in' AS direction,
                CASE WHEN ip.kind = 'interest' THEN 'Interest received' ELSE 'Principal returned' END || ' - ' || a.person_name AS title,
                a.id AS ref_id, ip.created_at
         FROM interest_payments ip JOIN v_interest_accounts a ON a.id = ip.account_id WHERE a.user_id = $1
         UNION ALL
         SELECT 'chit', cc.id, cc.paid_on, cc.amount, 'in',
                p.name || ' paid ' || f.name || ' month ' || cc.month_no, f.id, cc.created_at
         FROM chit_collections cc JOIN chit_funds f ON f.id = cc.chit_id
         JOIN chit_members m ON m.id = cc.member_id JOIN people p ON p.id = m.person_id WHERE f.user_id = $1
         UNION ALL
         SELECT 'chit_payout', d.id, COALESCE(d.paid_out_on, d.draw_date), d.payout_amount, 'out',
                f.name || ' payout - ' || p.name, f.id, d.created_at
         FROM chit_draws d JOIN chit_funds f ON f.id = d.chit_id
         JOIN chit_members m ON m.id = d.winner_member_id JOIN people p ON p.id = m.person_id
         WHERE f.user_id = $1 AND d.paid_out_on IS NOT NULL
         UNION ALL
         SELECT 'credit', c.id, c.start_date, c.amount, CASE WHEN c.direction = 'given' THEN 'out' ELSE 'in' END,
                CASE WHEN c.direction = 'given' THEN 'Credit given to ' ELSE 'Credit taken from ' END || c.person_name, c.id, c.created_at
         FROM v_credits c WHERE c.user_id = $1
         UNION ALL
         SELECT 'credit_payment', cp.id, cp.paid_on, cp.amount,
                CASE WHEN c.direction = 'given' THEN 'in' ELSE 'out' END,
                CASE WHEN c.direction = 'given' THEN 'Received from ' ELSE 'Paid to ' END || c.person_name ||
                  CASE WHEN cp.kind = 'interest' THEN ' (interest)' ELSE '' END, c.id, cp.created_at
         FROM credit_payments cp JOIN v_credits c ON c.id = cp.credit_id WHERE c.user_id = $1
         UNION ALL
         SELECT 'loan', a.id, a.start_date, a.principal, 'out', 'Lent on interest to ' || a.person_name, a.id, a.created_at
         FROM v_interest_accounts a WHERE a.user_id = $1
       ) t ORDER BY date DESC, created_at DESC LIMIT 15`,
      [uid]
    ),
    // Next 10 days: interest due dates and credits I must repay
    db.many(
      `SELECT * FROM (
         SELECT 'interest_due' AS type, a.id AS ref_id, a.person_name AS name, m.due_date AS date, (m.expected - m.paid) AS amount
         FROM v_interest_accounts a CROSS JOIN LATERAL interest_months(a.id, $2::date) m
         WHERE a.user_id = $1 AND a.status = 'active' AND m.paid < m.expected AND m.due_date BETWEEN $2::date AND $2::date + 10
         UNION ALL
         SELECT 'repay_due', c.id, c.person_name, c.due_date, c.outstanding
         FROM v_credits c WHERE c.user_id = $1 AND c.status = 'open' AND c.direction = 'taken' AND c.due_date <= $2::date + 10
       ) u ORDER BY date LIMIT 10`,
      [uid, t]
    ),
    db.one('SELECT name FROM users WHERE id = $1', [uid]),
  ]);

  res.json({
    user,
    today: t,
    interest,
    credits,
    chits: chits.map((c) => ({ ...c, draw_date: c.planned_draw_date || `${c.month_date.slice(0, 8)}${String(c.draw_day).padStart(2, '0')}` })),
    recent,
    upcoming,
  });
});

module.exports = router;
