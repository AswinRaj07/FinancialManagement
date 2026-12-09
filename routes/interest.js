const express = require('express');
const db = require('../db');
const { v, bad, notFound, today } = require('../lib/http');
const { resolvePerson } = require('../lib/people');

const router = express.Router();

const LIST_SQL = `
  SELECT a.*,
    cur.for_month AS current_month,
    cur.due_date  AS current_due_date,
    cur.status    AS current_status,
    cur.paid      AS current_paid,
    CASE
      WHEN a.status <> 'active' THEN NULL
      WHEN cur.for_month IS NULL THEN month_day((date_trunc('month', a.start_date::timestamp) + interval '1 month')::date, a.interest_day)
      WHEN cur.status = 'paid' THEN month_day((cur.for_month + interval '1 month')::date, a.interest_day)
      ELSE cur.due_date
    END AS next_due_date,
    COALESCE(pend.pending_amount, 0) AS pending_amount,
    COALESCE(pend.pending_months, 0) AS pending_months,
    pend.oldest_pending_due
  FROM v_interest_accounts a
  LEFT JOIN LATERAL (SELECT * FROM interest_months(a.id, $2::date) LIMIT 1) cur ON true
  LEFT JOIN LATERAL (
    SELECT SUM(m.expected - m.paid) AS pending_amount,
           COUNT(*)                 AS pending_months,
           MIN(m.due_date)          AS oldest_pending_due
    FROM interest_months(a.id, $2::date) m
    WHERE m.paid < m.expected AND m.due_date < $2::date
  ) pend ON true`;

async function getAccount(userId, id) {
  const acc = await db.one(`${LIST_SQL} WHERE a.id = $1 AND a.user_id = $3`, [id, today(), userId]);
  if (!acc) throw notFound('Interest account');
  return acc;
}

// GET /interest?status=active|closed
router.get('/', async (req, res) => {
  const status = req.query.status || 'active';
  const rows = await db.many(
    `${LIST_SQL} WHERE a.user_id = $1 AND ($3 = 'all' OR a.status = $3)
     ORDER BY (COALESCE(pend.pending_months, 0) > 0) DESC, cur.due_date NULLS LAST, a.person_name`,
    [req.userId, today(), status]
  );
  const summary = {
    accounts: rows.length,
    total_outstanding: rows.reduce((s, r) => s + (r.status === 'active' ? r.outstanding : 0), 0),
    monthly_interest: rows.reduce((s, r) => s + (r.status === 'active' ? r.monthly_interest : 0), 0),
    pending_amount: rows.reduce((s, r) => s + r.pending_amount, 0),
  };
  res.json({ summary, accounts: rows });
});

router.post('/', async (req, res) => {
  const b = req.body;
  const principal = v.amount(b.principal, 'principal');
  const rate = v.rate(b.rate_percent);
  const startDate = v.date(b.start_date, 'start_date', { optional: true }) || today();
  const interestDay = v.int(b.interest_day ?? Number(startDate.slice(8, 10)), 'interest_day', { min: 1, max: 31 });
  const fundedBy = b.funded_by_credit_id ? Number(b.funded_by_credit_id) : null;

  const id = await db.tx(async (c) => {
    const personId = await resolvePerson(c, req.userId, b);
    if (fundedBy) {
      const cr = await c.query(`SELECT id FROM credits WHERE id = $1 AND user_id = $2 AND direction = 'taken'`, [fundedBy, req.userId]);
      if (!cr.rows[0]) throw bad('funded_by_credit_id must be a credit you have taken');
    }
    const r = await c.query(
      `INSERT INTO interest_accounts (user_id, person_id, principal, rate_percent, start_date, interest_day, funded_by_credit_id, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [req.userId, personId, principal, rate, startDate, interestDay, fundedBy, v.text(b.notes, 'notes', { optional: true })]
    );
    return r.rows[0].id;
  });
  res.status(201).json(await getAccount(req.userId, id));
});

router.get('/:id', async (req, res) => {
  const acc = await getAccount(req.userId, req.params.id);
  const [months, payments, rateChanges] = await Promise.all([
    db.many('SELECT * FROM interest_months($1, $2::date)', [acc.id, today()]),
    db.many('SELECT * FROM interest_payments WHERE account_id = $1 ORDER BY paid_on DESC, id DESC', [acc.id]),
    db.many('SELECT * FROM interest_rate_changes WHERE account_id = $1 ORDER BY changed_on DESC, id DESC', [acc.id]),
  ]);
  let funding = null;
  if (acc.funded_by_credit_id) {
    funding = await db.one('SELECT id, person_name, rate_percent, outstanding FROM v_credits WHERE id = $1', [acc.funded_by_credit_id]);
    if (funding) funding.margin_percent = Math.round((acc.rate_percent - (funding.rate_percent || 0)) * 1000) / 1000;
  }
  res.json({ ...acc, months, payments, rate_changes: rateChanges, funding });
});

// Edit rate, interest day, start date, principal, notes, close/reopen, link funding
router.patch('/:id', async (req, res) => {
  const acc = await getAccount(req.userId, req.params.id);
  const b = req.body;
  await db.tx(async (c) => {
    if (b.rate_percent !== undefined) {
      const rate = v.rate(b.rate_percent);
      if (rate !== acc.rate_percent) {
        await c.query('UPDATE interest_accounts SET rate_percent = $2 WHERE id = $1', [acc.id, rate]);
        await c.query(
          'INSERT INTO interest_rate_changes (account_id, old_rate, new_rate, changed_on) VALUES ($1,$2,$3,$4)',
          [acc.id, acc.rate_percent, rate, v.date(b.rate_changed_on, 'rate_changed_on', { optional: true }) || today()]
        );
      }
    }
    if (b.interest_day !== undefined) {
      await c.query('UPDATE interest_accounts SET interest_day = $2 WHERE id = $1', [acc.id, v.int(b.interest_day, 'interest_day', { min: 1, max: 31 })]);
    }
    if (b.start_date !== undefined) {
      await c.query('UPDATE interest_accounts SET start_date = $2 WHERE id = $1', [acc.id, v.date(b.start_date, 'start_date')]);
    }
    if (b.principal !== undefined) {
      await c.query('UPDATE interest_accounts SET principal = $2 WHERE id = $1', [acc.id, v.amount(b.principal, 'principal')]);
    }
    if (b.notes !== undefined) {
      await c.query('UPDATE interest_accounts SET notes = $2 WHERE id = $1', [acc.id, v.text(b.notes, 'notes', { optional: true })]);
    }
    if (b.funded_by_credit_id !== undefined) {
      const fid = b.funded_by_credit_id ? Number(b.funded_by_credit_id) : null;
      if (fid) {
        const cr = await c.query(`SELECT id FROM credits WHERE id = $1 AND user_id = $2 AND direction = 'taken'`, [fid, req.userId]);
        if (!cr.rows[0]) throw bad('funded_by_credit_id must be a credit you have taken');
      }
      await c.query('UPDATE interest_accounts SET funded_by_credit_id = $2 WHERE id = $1', [acc.id, fid]);
    }
    if (b.status !== undefined) {
      const status = v.oneOf(b.status, 'status', ['active', 'closed']);
      const closedOn = status === 'closed' ? v.date(b.closed_on, 'closed_on', { optional: true }) || today() : null;
      await c.query('UPDATE interest_accounts SET status = $2, closed_on = $3 WHERE id = $1', [acc.id, status, closedOn]);
    }
  });
  res.json(await getAccount(req.userId, acc.id));
});

router.delete('/:id', async (req, res) => {
  const acc = await getAccount(req.userId, req.params.id);
  await db.query('DELETE FROM interest_accounts WHERE id = $1', [acc.id]);
  res.json({ ok: true });
});

// Record interest received (or principal returned)
router.post('/:id/payments', async (req, res) => {
  const acc = await getAccount(req.userId, req.params.id);
  const b = req.body;
  const kind = v.oneOf(b.kind || 'interest', 'kind', ['interest', 'principal']);
  const amount = v.amount(b.amount);
  const paidOn = v.date(b.paid_on, 'paid_on', { optional: true }) || today();
  let forMonth = null;
  if (kind === 'interest') {
    forMonth = v.month(b.for_month, 'for_month', { optional: true });
    if (!forMonth) {
      // Default: the oldest month not yet fully paid, else the current month
      const oldest = await db.one(
        `SELECT for_month FROM interest_months($1, $2::date) WHERE paid < expected ORDER BY for_month LIMIT 1`,
        [acc.id, today()]
      );
      forMonth = oldest ? oldest.for_month : `${paidOn.slice(0, 7)}-01`;
    }
  } else if (amount > acc.outstanding) {
    throw bad(`Principal returned cannot be more than the outstanding Rs.${acc.outstanding}`);
  }
  const row = await db.one(
    `INSERT INTO interest_payments (account_id, kind, amount, paid_on, for_month, mode, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [acc.id, kind, amount, paidOn, forMonth, v.mode(b.mode), v.text(b.note, 'note', { optional: true })]
  );
  res.status(201).json(row);
});

router.put('/:id/payments/:pid', async (req, res) => {
  const acc = await getAccount(req.userId, req.params.id);
  const b = req.body;
  const row = await db.one(
    `UPDATE interest_payments SET amount = $3, paid_on = $4, for_month = COALESCE($5, for_month), mode = $6, note = $7
     WHERE id = $2 AND account_id = $1 RETURNING *`,
    [acc.id, req.params.pid, v.amount(b.amount), v.date(b.paid_on, 'paid_on'),
      v.month(b.for_month, 'for_month', { optional: true }), v.mode(b.mode), v.text(b.note, 'note', { optional: true })]
  );
  if (!row) throw notFound('Payment');
  res.json(row);
});

router.delete('/:id/payments/:pid', async (req, res) => {
  const acc = await getAccount(req.userId, req.params.id);
  const r = await db.query('DELETE FROM interest_payments WHERE id = $2 AND account_id = $1', [acc.id, req.params.pid]);
  if (!r.rowCount) throw notFound('Payment');
  res.json({ ok: true });
});

module.exports = router;
module.exports.getAccount = getAccount;
