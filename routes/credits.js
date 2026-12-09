const express = require('express');
const db = require('../db');
const { v, bad, notFound, today } = require('../lib/http');
const { resolvePerson } = require('../lib/people');

const router = express.Router();

async function getCredit(userId, id) {
  const c = await db.one('SELECT * FROM v_credits WHERE id = $1 AND user_id = $2', [id, userId]);
  if (!c) throw notFound('Credit');
  return c;
}

// GET /credits?direction=given|taken&status=open|settled|all
router.get('/', async (req, res) => {
  const direction = req.query.direction || 'all';
  const status = req.query.status || 'all';
  const rows = await db.many(
    `SELECT * FROM v_credits
     WHERE user_id = $1 AND ($2 = 'all' OR direction = $2) AND ($3 = 'all' OR status = $3)
     ORDER BY (status = 'open') DESC, due_date NULLS LAST, start_date DESC`,
    [req.userId, direction, status]
  );
  const open = rows.filter((r) => r.status === 'open');
  const summary = {
    given_outstanding: open.filter((r) => r.direction === 'given').reduce((s, r) => s + r.outstanding, 0),
    taken_outstanding: open.filter((r) => r.direction === 'taken').reduce((s, r) => s + r.outstanding, 0),
  };

  // Pass-through pairs: money borrowed and re-lent on interest
  const passThrough = await db.many(
    `SELECT c.id AS credit_id, c.person_name AS borrowed_from, c.rate_percent AS borrowed_rate,
            a.id AS account_id, a.person_name AS lent_to, a.rate_percent AS lent_rate,
            LEAST(c.outstanding, a.outstanding) AS amount,
            a.rate_percent - COALESCE(c.rate_percent, 0) AS margin_percent,
            ROUND(LEAST(c.outstanding, a.outstanding) * (a.rate_percent - COALESCE(c.rate_percent, 0)) / 100, 2) AS margin_monthly
     FROM v_credits c
     JOIN v_interest_accounts a ON a.funded_by_credit_id = c.id AND a.status = 'active'
     WHERE c.user_id = $1 AND c.status = 'open'
     ORDER BY c.id`,
    [req.userId]
  );
  res.json({ summary, credits: rows, pass_through: passThrough });
});

router.post('/', async (req, res) => {
  const b = req.body;
  const direction = v.oneOf(b.direction, 'direction', ['given', 'taken']);
  const amount = v.amount(b.amount);
  const rate = v.rate(b.rate_percent, 'rate_percent', { optional: true });
  const startDate = v.date(b.start_date, 'start_date', { optional: true }) || today();
  const dueDate = v.date(b.due_date, 'due_date', { optional: true });
  if (dueDate && dueDate < startDate) throw bad('Due date cannot be before the start date');

  const id = await db.tx(async (c) => {
    const personId = await resolvePerson(c, req.userId, b);
    const r = await c.query(
      `INSERT INTO credits (user_id, person_id, direction, amount, rate_percent, start_date, due_date, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [req.userId, personId, direction, amount, rate, startDate, dueDate, v.text(b.notes, 'notes', { optional: true })]
    );
    const creditId = r.rows[0].id;

    // Optional: re-lend this borrowed money straight away as an interest account
    if (direction === 'taken' && b.relend && b.relend.person_name) {
      const rl = b.relend;
      const relendPerson = await resolvePerson(c, req.userId, { person_id: rl.person_id, person_name: rl.person_name });
      const rlStart = v.date(rl.start_date, 'relend.start_date', { optional: true }) || startDate;
      await c.query(
        `INSERT INTO interest_accounts (user_id, person_id, principal, rate_percent, start_date, interest_day, funded_by_credit_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [req.userId, relendPerson, v.amount(rl.principal ?? amount, 'relend.principal'), v.rate(rl.rate_percent, 'relend.rate_percent'),
          rlStart, v.int(rl.interest_day ?? Number(rlStart.slice(8, 10)), 'relend.interest_day', { min: 1, max: 31 }), creditId]
      );
    }
    return creditId;
  });
  res.status(201).json(await getCredit(req.userId, id));
});

router.get('/:id', async (req, res) => {
  const credit = await getCredit(req.userId, req.params.id);
  const [payments, linked] = await Promise.all([
    db.many('SELECT * FROM credit_payments WHERE credit_id = $1 ORDER BY paid_on DESC, id DESC', [credit.id]),
    db.many(
      `SELECT id, person_name, outstanding, rate_percent, monthly_interest,
              rate_percent - COALESCE($2::numeric, 0) AS margin_percent
       FROM v_interest_accounts WHERE funded_by_credit_id = $1 AND status = 'active'`,
      [credit.id, credit.rate_percent]
    ),
  ]);
  const marginMonthly = linked.reduce(
    (s, a) => s + Math.round(Math.min(a.outstanding, credit.outstanding) * a.margin_percent) / 100, 0
  );
  res.json({ ...credit, payments, linked_accounts: linked, margin_monthly: Math.round(marginMonthly * 100) / 100 });
});

// Edit amount, rate, dates, notes; settle / reopen
router.patch('/:id', async (req, res) => {
  const credit = await getCredit(req.userId, req.params.id);
  const b = req.body;
  const amount = b.amount !== undefined ? v.amount(b.amount) : credit.amount;
  const rate = b.rate_percent !== undefined ? v.rate(b.rate_percent, 'rate_percent', { optional: true }) : credit.rate_percent;
  const startDate = b.start_date !== undefined ? v.date(b.start_date, 'start_date') : credit.start_date;
  const dueDate = b.due_date !== undefined ? v.date(b.due_date, 'due_date', { optional: true }) : credit.due_date;
  const notes = b.notes !== undefined ? v.text(b.notes, 'notes', { optional: true }) : credit.notes;
  const status = b.status !== undefined ? v.oneOf(b.status, 'status', ['open', 'settled']) : credit.status;
  const settledOn = status === 'settled' ? (credit.settled_on || v.date(b.settled_on, 'settled_on', { optional: true }) || today()) : null;
  if (dueDate && dueDate < startDate) throw bad('Due date cannot be before the start date');

  await db.query(
    `UPDATE credits SET amount=$2, rate_percent=$3, start_date=$4, due_date=$5, notes=$6, status=$7, settled_on=$8 WHERE id=$1`,
    [credit.id, amount, rate, startDate, dueDate, notes, status, settledOn]
  );
  res.json(await getCredit(req.userId, credit.id));
});

router.delete('/:id', async (req, res) => {
  const credit = await getCredit(req.userId, req.params.id);
  await db.query('DELETE FROM credits WHERE id = $1', [credit.id]);
  res.json({ ok: true });
});

// Record a payment: interest paid/received, or principal repaid
router.post('/:id/payments', async (req, res) => {
  const credit = await getCredit(req.userId, req.params.id);
  const b = req.body;
  const kind = v.oneOf(b.kind || 'principal', 'kind', ['interest', 'principal']);
  const amount = v.amount(b.amount);
  if (kind === 'principal' && amount > credit.outstanding) {
    throw bad(`Principal cannot be more than the outstanding Rs.${credit.outstanding}`);
  }
  const paidOn = v.date(b.paid_on, 'paid_on', { optional: true }) || today();
  const forMonth = kind === 'interest' ? (v.month(b.for_month, 'for_month', { optional: true }) || `${paidOn.slice(0, 7)}-01`) : null;

  const row = await db.tx(async (c) => {
    const r = await c.query(
      `INSERT INTO credit_payments (credit_id, kind, amount, paid_on, for_month, mode, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [credit.id, kind, amount, paidOn, forMonth, v.mode(b.mode), v.text(b.note, 'note', { optional: true })]
    );
    // Auto-settle when the principal is fully repaid
    if (kind === 'principal' && Math.abs(amount - credit.outstanding) < 0.005) {
      await c.query(`UPDATE credits SET status = 'settled', settled_on = $2 WHERE id = $1`, [credit.id, paidOn]);
    }
    return r.rows[0];
  });
  res.status(201).json(row);
});

router.delete('/:id/payments/:pid', async (req, res) => {
  const credit = await getCredit(req.userId, req.params.id);
  const r = await db.query('DELETE FROM credit_payments WHERE id = $2 AND credit_id = $1', [credit.id, req.params.pid]);
  if (!r.rowCount) throw notFound('Payment');
  // Reopen if it was settled and principal is no longer fully paid
  await db.query(
    `UPDATE credits SET status = 'open', settled_on = NULL
     WHERE id = $1 AND status = 'settled' AND (SELECT outstanding FROM v_credits WHERE id = $1) > 0`,
    [credit.id]
  );
  res.json({ ok: true });
});

module.exports = router;
module.exports.getCredit = getCredit;
