const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { v, bad, notFound, today } = require('../lib/http');
const { resolvePerson } = require('../lib/people');

const router = express.Router();

function addMonths(firstOfMonth, n) {
  const [y, m] = firstOfMonth.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 10);
}

function dayOf(firstOfMonth, day) {
  return `${firstOfMonth.slice(0, 8)}${String(day).padStart(2, '0')}`;
}

async function getChit(userId, id) {
  const chit = await db.one(
    `SELECT f.*, chit_current_month(f.id, $3::date) AS current_month,
            (SELECT COUNT(*) FROM chit_members m WHERE m.chit_id = f.id) AS member_count
     FROM chit_funds f WHERE f.id = $1 AND f.user_id = $2`,
    [id, userId, today()]
  );
  if (!chit) throw notFound('Chit fund');
  return chit;
}

// Draw date for a month: the date the user set, else the chit's usual draw day
function drawDateOf(s, chit) {
  return s.planned_draw_date || dayOf(s.month_date, chit.draw_day);
}

function monthNo(chit, raw) {
  return v.int(raw, 'month', { min: 1, max: chit.duration_months });
}

// Build the plan rows from the request, or an even split for fixed chits
function buildSchedule(b, total, duration, startMonth) {
  if (Array.isArray(b.schedule) && b.schedule.length) {
    if (b.schedule.length !== duration) throw bad(`Schedule must have ${duration} months`);
    return b.schedule.map((r, i) => ({
      month_no: i + 1,
      month_date: addMonths(startMonth, i),
      instalment_amount: v.amount(r.instalment_amount, `Month ${i + 1} instalment`),
      prized_instalment_amount: v.amount(r.prized_instalment_amount, `Month ${i + 1} prized instalment`, { optional: true }),
      payout_amount: v.amount(r.payout_amount, `Month ${i + 1} payout`),
    }));
  }
  const commission = v.rate(b.commission_percent ?? 0, 'commission_percent');
  const inst = Math.round((total / duration) * 100) / 100;
  const payout = Math.round(total * (1 - commission / 100) * 100) / 100;
  return Array.from({ length: duration }, (_, i) => ({
    month_no: i + 1,
    month_date: addMonths(startMonth, i),
    instalment_amount: inst,
    prized_instalment_amount: null,
    payout_amount: payout,
  }));
}

// GET /chits
router.get('/', async (req, res) => {
  const rows = await db.many(
    `SELECT f.*, x.current_month,
       (SELECT COUNT(*) FROM chit_members m WHERE m.chit_id = f.id) AS member_count,
       s.month_date AS current_month_date, s.planned_draw_date, s.instalment_amount, s.payout_amount,
       st.paid_count, st.collected, st.due_total,
       d.winner_member_id, wp.name AS winner_name, d.paid_out_on
     FROM chit_funds f
     CROSS JOIN LATERAL (SELECT chit_current_month(f.id, $2::date) AS current_month) x
     LEFT JOIN chit_schedule s ON s.chit_id = f.id AND s.month_no = x.current_month
     LEFT JOIN LATERAL (
       SELECT COUNT(*) FILTER (WHERE ms.status = 'paid') AS paid_count,
              COALESCE(SUM(ms.paid_amount), 0) AS collected,
              COALESCE(SUM(ms.due_amount), 0) AS due_total
       FROM chit_month_status(f.id, x.current_month) ms
     ) st ON true
     LEFT JOIN chit_draws d ON d.chit_id = f.id AND d.month_no = x.current_month
     LEFT JOIN chit_members wm ON wm.id = d.winner_member_id
     LEFT JOIN people wp ON wp.id = wm.person_id
     WHERE f.user_id = $1
     ORDER BY (f.status = 'running') DESC, f.start_month DESC`,
    [req.userId, today()]
  );
  res.json(rows.map((r) => ({
    ...r,
    draw_date: r.current_month_date ? (r.planned_draw_date || dayOf(r.current_month_date, r.draw_day)) : null,
    collect_deadline: r.current_month_date ? (r.planned_draw_date || dayOf(r.current_month_date, r.draw_day)) : null,
  })));
});

// POST /chits  — create the plan, members and month-by-month schedule
router.post('/', async (req, res) => {
  const b = req.body;
  const name = v.text(b.name, 'name', { max: 100 });
  const total = v.amount(b.total_value, 'total_value');
  const duration = v.int(b.duration_months, 'duration_months', { min: 1, max: 120 });
  const startMonth = v.month(b.start_month, 'start_month');
  const type = v.oneOf(b.instalment_type || 'fixed', 'instalment_type', ['fixed', 'variable']);
  const fromDay = v.int(b.collect_from_day ?? 1, 'collect_from_day', { min: 1, max: 28 });
  const toDay = v.int(b.collect_to_day ?? 4, 'collect_to_day', { min: 1, max: 28 });
  const drawDay = v.int(b.draw_day ?? 5, 'draw_day', { min: 1, max: 28 });
  if (!(fromDay <= toDay && toDay < drawDay)) throw bad('Collection days must end before the draw day');
  const members = Array.isArray(b.members) ? b.members : [];
  if (members.length < 2) throw bad('Add at least 2 members');
  const schedule = buildSchedule(b, total, duration, startMonth);

  const id = await db.tx(async (c) => {
    const r = await c.query(
      `INSERT INTO chit_funds (user_id, name, total_value, duration_months, start_month, instalment_type,
         collect_from_day, collect_to_day, draw_day, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [req.userId, name, total, duration, startMonth, type, fromDay, toDay, drawDay, v.text(b.notes, 'notes', { optional: true })]
    );
    const chitId = r.rows[0].id;
    let seat = 1;
    for (const m of members) {
      const personId = await resolvePerson(c, req.userId, typeof m === 'string' ? { person_name: m } : m);
      await c.query('INSERT INTO chit_members (chit_id, person_id, seat_no) VALUES ($1,$2,$3)', [chitId, personId, seat++]);
    }
    for (const s of schedule) {
      await c.query(
        `INSERT INTO chit_schedule (chit_id, month_no, month_date, instalment_amount, prized_instalment_amount, payout_amount)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [chitId, s.month_no, s.month_date, s.instalment_amount, s.prized_instalment_amount, s.payout_amount]
      );
    }
    return chitId;
  });
  res.status(201).json(await getChit(req.userId, id));
});

// GET /chits/:id — plan, members (with what they owe), schedule with winners
router.get('/:id', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const [members, schedule] = await Promise.all([
    db.many(
      `SELECT m.id, m.seat_no, m.person_id, p.name AS person_name, p.phone,
              d.month_no AS won_month, d.payout_amount AS won_amount,
              COALESCE((SELECT SUM(amount) FROM chit_collections c WHERE c.member_id = m.id), 0) AS total_paid
       FROM chit_members m JOIN people p ON p.id = m.person_id
       LEFT JOIN chit_draws d ON d.winner_member_id = m.id
       WHERE m.chit_id = $1 ORDER BY m.seat_no`,
      [chit.id]
    ),
    db.many(
      `SELECT s.*, d.winner_member_id, wp.name AS winner_name, d.draw_date, d.paid_out_on,
              COALESCE((SELECT SUM(amount) FROM chit_collections c WHERE c.chit_id = s.chit_id AND c.month_no = s.month_no), 0) AS collected
       FROM chit_schedule s
       LEFT JOIN chit_draws d ON d.chit_id = s.chit_id AND d.month_no = s.month_no
       LEFT JOIN chit_members wm ON wm.id = d.winner_member_id
       LEFT JOIN people wp ON wp.id = wm.person_id
       WHERE s.chit_id = $1 ORDER BY s.month_no`,
      [chit.id]
    ),
  ]);
  // Each member's due for every month (normal or prized amount), for the plan view
  const wonBy = Object.fromEntries(members.map((m) => [m.id, m.won_month]));
  const memberDues = members.map((m) => ({
    member_id: m.id,
    dues: schedule.map((s) => (wonBy[m.id] && wonBy[m.id] < s.month_no
      ? (s.prized_instalment_amount ?? s.instalment_amount)
      : s.instalment_amount)),
  }));
  res.json({
    ...chit,
    members,
    schedule: schedule.map((s) => ({ ...s, draw_date_planned: drawDateOf(s, chit) })),
    member_dues: memberDues,
  });
});

router.patch('/:id', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const b = req.body;
  const name = b.name !== undefined ? v.text(b.name, 'name', { max: 100 }) : chit.name;
  const notes = b.notes !== undefined ? v.text(b.notes, 'notes', { optional: true }) : chit.notes;
  const status = b.status !== undefined ? v.oneOf(b.status, 'status', ['running', 'completed']) : chit.status;
  const fromDay = b.collect_from_day !== undefined ? v.int(b.collect_from_day, 'collect_from_day', { min: 1, max: 28 }) : chit.collect_from_day;
  const toDay = b.collect_to_day !== undefined ? v.int(b.collect_to_day, 'collect_to_day', { min: 1, max: 28 }) : chit.collect_to_day;
  const drawDay = b.draw_day !== undefined ? v.int(b.draw_day, 'draw_day', { min: 1, max: 28 }) : chit.draw_day;
  if (!(fromDay <= toDay && toDay < drawDay)) throw bad('Collection days must end before the draw day');
  await db.query(
    `UPDATE chit_funds SET name=$2, notes=$3, status=$4, collect_from_day=$5, collect_to_day=$6, draw_day=$7 WHERE id=$1`,
    [chit.id, name, notes, status, fromDay, toDay, drawDay]
  );
  res.json(await getChit(req.userId, chit.id));
});

router.delete('/:id', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  await db.query('DELETE FROM chit_funds WHERE id = $1', [chit.id]);
  res.json({ ok: true });
});

// PUT /chits/:id/schedule  — edit the plan (amounts per month)
router.put('/:id/schedule', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const rows = buildSchedule({ schedule: req.body.schedule }, chit.total_value, chit.duration_months, chit.start_month);
  await db.tx(async (c) => {
    for (const s of rows) {
      await c.query(
        `UPDATE chit_schedule SET instalment_amount=$3, prized_instalment_amount=$4, payout_amount=$5
         WHERE chit_id=$1 AND month_no=$2`,
        [chit.id, s.month_no, s.instalment_amount, s.prized_instalment_amount, s.payout_amount]
      );
    }
  });
  res.json({ ok: true });
});

router.post('/:id/members', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const row = await db.tx(async (c) => {
    const personId = await resolvePerson(c, req.userId, req.body);
    const r = await c.query(
      `INSERT INTO chit_members (chit_id, person_id, seat_no)
       VALUES ($1, $2, (SELECT COALESCE(MAX(seat_no), 0) + 1 FROM chit_members WHERE chit_id = $1)) RETURNING *`,
      [chit.id, personId]
    );
    return r.rows[0];
  });
  res.status(201).json(row);
});

router.delete('/:id/members/:mid', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const used = await db.one(
    `SELECT (SELECT COUNT(*) FROM chit_collections WHERE member_id = $1) + (SELECT COUNT(*) FROM chit_draws WHERE winner_member_id = $1) AS n`,
    [req.params.mid]
  );
  if (used.n > 0) throw bad('This member already has payments or a draw recorded and cannot be removed');
  const r = await db.query('DELETE FROM chit_members WHERE id = $1 AND chit_id = $2', [req.params.mid, chit.id]);
  if (!r.rowCount) throw notFound('Member');
  res.json({ ok: true });
});

// GET /chits/:id/months/:m — collection sheet for one month
router.get('/:id/months/:m', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const m = monthNo(chit, req.params.m);
  const [sched, members, draw, collections] = await Promise.all([
    db.one('SELECT * FROM chit_schedule WHERE chit_id = $1 AND month_no = $2', [chit.id, m]),
    db.many('SELECT * FROM chit_month_status($1, $2)', [chit.id, m]),
    db.one(
      `SELECT d.*, p.name AS winner_name FROM chit_draws d
       JOIN chit_members cm ON cm.id = d.winner_member_id JOIN people p ON p.id = cm.person_id
       WHERE d.chit_id = $1 AND d.month_no = $2`,
      [chit.id, m]
    ),
    db.many(
      `SELECT c.*, p.name AS person_name FROM chit_collections c
       JOIN chit_members cm ON cm.id = c.member_id JOIN people p ON p.id = cm.person_id
       WHERE c.chit_id = $1 AND c.month_no = $2 ORDER BY c.paid_on DESC, c.id DESC`,
      [chit.id, m]
    ),
  ]);
  res.json({
    chit: { id: chit.id, name: chit.name, duration_months: chit.duration_months, current_month: chit.current_month },
    month_no: m,
    schedule: sched,
    collect_from: dayOf(sched.month_date, chit.collect_from_day),
    collect_deadline: drawDateOf(sched, chit), // late only after the draw date
    draw_date: drawDateOf(sched, chit),
    members,
    totals: {
      due: members.reduce((s, x) => s + x.due_amount, 0),
      collected: members.reduce((s, x) => s + x.paid_amount, 0),
      paid_count: members.filter((x) => x.status === 'paid').length,
      eligible_count: members.filter((x) => x.eligible && !x.won_month).length,
    },
    draw,
    collections,
  });
});

// POST /chits/:id/collections — record a member's instalment
router.post('/:id/collections', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const b = req.body;
  const m = monthNo(chit, b.month_no ?? chit.current_month);
  const memberId = v.int(b.member_id, 'member_id', { min: 1 });
  const status = await db.one('SELECT * FROM chit_month_status($1, $2) WHERE member_id = $3', [chit.id, m, memberId]);
  if (!status) throw notFound('Member');
  const remaining = Math.round((status.due_amount - status.paid_amount) * 100) / 100;
  const amount = b.amount !== undefined && b.amount !== '' ? v.amount(b.amount) : remaining;
  if (amount <= 0) throw bad(`${status.person_name} has already paid for month ${m}`);
  const row = await db.one(
    `INSERT INTO chit_collections (chit_id, member_id, month_no, amount, paid_on, mode, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [chit.id, memberId, m, amount, v.date(b.paid_on, 'paid_on', { optional: true }) || today(), v.mode(b.mode),
      v.text(b.note, 'note', { optional: true })]
  );
  res.status(201).json(row);
});

router.delete('/:id/collections/:cid', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const r = await db.query('DELETE FROM chit_collections WHERE id = $1 AND chit_id = $2', [req.params.cid, chit.id]);
  if (!r.rowCount) throw notFound('Collection');
  res.json({ ok: true });
});

// Members who have not won any month yet (the winner of month m itself also counts, for edits)
async function openMembers(chitId, m) {
  return db.many(
    `SELECT member_id, person_name, seat_no, status FROM chit_month_status($1, $2)
     WHERE won_month IS NULL OR won_month = $2 ORDER BY seat_no`,
    [chitId, m]
  );
}

// The user picks who goes into the draw. Only those members are used, paid or not.
function selectedMembers(open, raw) {
  if (!Array.isArray(raw) || !raw.length) throw bad('Select at least one member for the draw');
  const ids = new Set(raw.map((x) => Number(x)));
  const chosen = open.filter((o) => ids.has(o.member_id));
  if (chosen.length !== ids.size) throw bad('Some selected members have already won or are not in this chit');
  return chosen;
}

// POST /chits/:id/months/:m/draw/pick — random pick from the members the user selected (not saved; call again to redraw)
router.post('/:id/months/:m/draw/pick', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const m = monthNo(chit, req.params.m);
  const done = await db.one('SELECT id FROM chit_draws WHERE chit_id = $1 AND month_no = $2', [chit.id, m]);
  if (done) throw bad(`The draw for month ${m} is already recorded`);
  const chosen = selectedMembers(await openMembers(chit.id, m), req.body.member_ids);
  const winner = chosen[crypto.randomInt(chosen.length)];
  res.json({ winner, eligible: chosen });
});

// POST /chits/:id/months/:m/draw — confirm the winner and record the payout
router.post('/:id/months/:m/draw', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const m = monthNo(chit, req.params.m);
  const winnerId = v.int(req.body.winner_member_id, 'winner_member_id', { min: 1 });
  const open = await openMembers(chit.id, m);
  if (!open.some((e) => e.member_id === winnerId)) throw bad('This member has already won or is not in this chit');
  const sched = await db.one('SELECT * FROM chit_schedule WHERE chit_id = $1 AND month_no = $2', [chit.id, m]);
  try {
    const row = await db.one(
      `INSERT INTO chit_draws (chit_id, month_no, winner_member_id, draw_date, payout_amount, paid_out_on, mode)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [chit.id, m, winnerId, v.date(req.body.draw_date, 'draw_date', { optional: true }) || drawDateOf(sched, chit),
        v.amount(req.body.payout_amount ?? sched.payout_amount, 'payout_amount'),
        v.date(req.body.paid_out_on, 'paid_out_on', { optional: true }),
        req.body.paid_out_on ? v.mode(req.body.mode) : null]
    );
    if (m === chit.duration_months) await db.query(`UPDATE chit_funds SET status = 'completed' WHERE id = $1`, [chit.id]);
    res.status(201).json(row);
  } catch (err) {
    if (err.code === '23505') throw bad(`The draw for month ${m} is already recorded`);
    throw err;
  }
});

// PATCH /chits/:id/months/:m/draw — change who gets the payout, the amount, or mark payout as handed over.
// Only the fields sent are changed.
router.patch('/:id/months/:m/draw', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const m = monthNo(chit, req.params.m);
  const d = await db.one('SELECT * FROM chit_draws WHERE chit_id = $1 AND month_no = $2', [chit.id, m]);
  if (!d) throw notFound('Draw');
  const b = req.body;
  let winnerId = d.winner_member_id;
  if (b.winner_member_id !== undefined) {
    winnerId = v.int(b.winner_member_id, 'winner_member_id', { min: 1 });
    const open = await openMembers(chit.id, m);
    if (!open.some((e) => e.member_id === winnerId)) throw bad('This member has already won another month or is not in this chit');
  }
  let paidOn = d.paid_out_on;
  let mode = d.mode;
  if (b.paid_out_on !== undefined) {
    paidOn = b.paid_out_on ? v.date(b.paid_out_on, 'paid_out_on') : null;
    mode = paidOn ? v.mode(b.mode ?? d.mode) : null;
  }
  const amount = b.payout_amount !== undefined && b.payout_amount !== ''
    ? v.amount(b.payout_amount, 'payout_amount') : d.payout_amount;
  try {
    const row = await db.one(
      `UPDATE chit_draws SET winner_member_id = $2, paid_out_on = $3, mode = $4, payout_amount = $5
       WHERE id = $1 RETURNING *`,
      [d.id, winnerId, paidOn, mode, amount]
    );
    res.json(row);
  } catch (err) {
    if (err.code === '23505') throw bad('This member has already won another month');
    throw err;
  }
});

// PUT /chits/:id/months/:m/draw-date — change the draw date of one month (also moves the late cut-off)
router.put('/:id/months/:m/draw-date', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const m = monthNo(chit, req.params.m);
  const date = v.date(req.body.draw_date, 'draw_date');
  await db.tx(async (c) => {
    await c.query('UPDATE chit_schedule SET planned_draw_date = $3 WHERE chit_id = $1 AND month_no = $2', [chit.id, m, date]);
    await c.query('UPDATE chit_draws SET draw_date = $3 WHERE chit_id = $1 AND month_no = $2', [chit.id, m, date]);
  });
  res.json({ ok: true, draw_date: date });
});

// DELETE /chits/:id/months/:m/draw — undo a draw (only before payout)
router.delete('/:id/months/:m/draw', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const m = monthNo(chit, req.params.m);
  const d = await db.one('SELECT * FROM chit_draws WHERE chit_id = $1 AND month_no = $2', [chit.id, m]);
  if (!d) throw notFound('Draw');
  if (d.paid_out_on) throw bad('Payout is already given; this draw cannot be undone');
  await db.query('DELETE FROM chit_draws WHERE id = $1', [d.id]);
  await db.query(`UPDATE chit_funds SET status = 'running' WHERE id = $1`, [chit.id]);
  res.json({ ok: true });
});

module.exports = router;
module.exports.getChit = getChit;
