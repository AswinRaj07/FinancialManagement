const express = require('express');
const db = require('../db');
const { v, notFound } = require('../lib/http');

const router = express.Router();

// GET /people?q=sur
router.get('/', async (req, res) => {
  const q = (req.query.q || '').trim();
  const rows = await db.many(
    `SELECT id, name, phone, notes FROM people
     WHERE user_id = $1 AND ($2 = '' OR name ILIKE '%' || $2 || '%')
     ORDER BY lower(name) LIMIT 200`,
    [req.userId, q]
  );
  res.json(rows);
});

router.post('/', async (req, res) => {
  const row = await db.one(
    'INSERT INTO people (user_id, name, phone, notes) VALUES ($1, $2, $3, $4) RETURNING *',
    [req.userId, v.text(req.body.name, 'name', { max: 100 }), v.text(req.body.phone, 'phone', { optional: true, max: 20 }),
      v.text(req.body.notes, 'notes', { optional: true })]
  );
  res.status(201).json(row);
});

router.put('/:id', async (req, res) => {
  const row = await db.one(
    `UPDATE people SET name = $3, phone = $4, notes = $5
     WHERE id = $1 AND user_id = $2 RETURNING *`,
    [req.params.id, req.userId, v.text(req.body.name, 'name', { max: 100 }),
      v.text(req.body.phone, 'phone', { optional: true, max: 20 }), v.text(req.body.notes, 'notes', { optional: true })]
  );
  if (!row) throw notFound('Person');
  res.json(row);
});

// Everything linked to one person, across all modules
router.get('/:id', async (req, res) => {
  const person = await db.one('SELECT * FROM people WHERE id = $1 AND user_id = $2', [req.params.id, req.userId]);
  if (!person) throw notFound('Person');
  const [interest, credits, chits] = await Promise.all([
    db.many('SELECT id, outstanding, rate_percent, monthly_interest, status FROM v_interest_accounts WHERE person_id = $1', [person.id]),
    db.many('SELECT id, direction, amount, outstanding, status FROM v_credits WHERE person_id = $1', [person.id]),
    db.many(
      `SELECT f.id, f.name, m.seat_no FROM chit_members m JOIN chit_funds f ON f.id = m.chit_id
       WHERE m.person_id = $1`,
      [person.id]
    ),
  ]);
  res.json({ ...person, interest, credits, chits });
});

module.exports = router;
