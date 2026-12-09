const express = require('express');
const db = require('../db');
const { v, today } = require('../lib/http');
const { getAccount } = require('./interest');
const { getCredit } = require('./credits');
const { getChit } = require('./chits');
const pdf = require('../lib/pdf');

const router = express.Router();
const { inr, fmtDate, fmtMonth, statusColor } = pdf;
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const safe = (s) => String(s).replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '');

// GET /reports/interest/:id — statement for one interest account
router.get('/interest/:id', async (req, res) => {
  const acc = await getAccount(req.userId, req.params.id);
  const [months, payments, rates] = await Promise.all([
    db.many('SELECT * FROM interest_months($1, $2::date)', [acc.id, today()]),
    db.many('SELECT * FROM interest_payments WHERE account_id = $1 ORDER BY paid_on, id', [acc.id]),
    db.many('SELECT * FROM interest_rate_changes WHERE account_id = $1 ORDER BY changed_on', [acc.id]),
  ]);

  const doc = pdf.startDoc(res, `Interest-${safe(acc.person_name)}.pdf`);
  pdf.header(doc, `Interest account statement - ${acc.person_name}`,
    `${acc.person_phone ? acc.person_phone + '  |  ' : ''}Status: ${cap(acc.status)}${acc.closed_on ? ' (closed ' + fmtDate(acc.closed_on) + ')' : ''}`);
  pdf.facts(doc, [
    ['Principal given', inr(acc.principal)],
    ['Outstanding principal', inr(acc.outstanding)],
    ['Interest rate', `${acc.rate_percent}% per month`],
    ['Monthly interest', inr(acc.monthly_interest)],
    ['Start date', fmtDate(acc.start_date)],
    ['Interest due on', `Day ${acc.interest_day} of each month`],
    ['Total interest received', inr(acc.interest_received)],
    ['Pending interest', inr(acc.pending_amount)],
    ['Funded by', acc.funded_by_name ? `${acc.funded_by_name} @ ${acc.funded_rate_percent}%` : 'Own money'],
  ]);

  pdf.sectionTitle(doc, 'Month-wise interest');
  pdf.table(doc, [
    { label: 'Month', width: 0.2, render: (r) => fmtMonth(r.for_month) },
    { label: 'Due date', width: 0.2, render: (r) => fmtDate(r.due_date) },
    { label: 'Expected', width: 0.18, align: 'right', render: (r) => inr(r.expected) },
    { label: 'Received', width: 0.18, align: 'right', render: (r) => inr(r.paid) },
    { label: 'Status', width: 0.24, align: 'right', bold: true, render: (r) => cap(r.status), color: (r) => statusColor(r.status) },
  ], [...months].reverse());

  pdf.sectionTitle(doc, 'Payments received');
  pdf.table(doc, [
    { label: 'Date', width: 0.18, render: (r) => fmtDate(r.paid_on) },
    { label: 'Type', width: 0.16, render: (r) => (r.kind === 'interest' ? 'Interest' : 'Principal') },
    { label: 'For month', width: 0.16, render: (r) => (r.for_month ? fmtMonth(r.for_month) : '-') },
    { label: 'Mode', width: 0.12, render: (r) => r.mode.toUpperCase() },
    { label: 'Note', width: 0.22, key: 'note' },
    { label: 'Amount', width: 0.16, align: 'right', bold: true, render: (r) => inr(r.amount) },
  ], payments);

  if (rates.length) {
    pdf.sectionTitle(doc, 'Interest rate changes');
    pdf.table(doc, [
      { label: 'Changed on', width: 0.4, render: (r) => fmtDate(r.changed_on) },
      { label: 'Old rate', width: 0.3, align: 'right', render: (r) => `${r.old_rate}%` },
      { label: 'New rate', width: 0.3, align: 'right', render: (r) => `${r.new_rate}%` },
    ], rates);
  }
  pdf.finish(doc);
});

// GET /reports/credit/:id — statement for a credit given/taken
router.get('/credit/:id', async (req, res) => {
  const c = await getCredit(req.userId, req.params.id);
  const [payments, linked] = await Promise.all([
    db.many('SELECT * FROM credit_payments WHERE credit_id = $1 ORDER BY paid_on, id', [c.id]),
    db.many('SELECT person_name, outstanding, rate_percent FROM v_interest_accounts WHERE funded_by_credit_id = $1', [c.id]),
  ]);
  const given = c.direction === 'given';
  const doc = pdf.startDoc(res, `Credit-${safe(c.person_name)}.pdf`);
  pdf.header(doc, `${given ? 'Credit given to' : 'Credit taken from'} ${c.person_name}`, `Status: ${cap(c.status)}`);
  pdf.facts(doc, [
    ['Amount', inr(c.amount)],
    ['Outstanding', inr(c.outstanding)],
    ['Interest rate', c.rate_percent !== null ? `${c.rate_percent}% per month` : 'No interest'],
    ['Start date', fmtDate(c.start_date)],
    ['Due date', fmtDate(c.due_date)],
    ['Interest paid so far', inr(c.interest_paid)],
  ]);
  if (linked.length) {
    pdf.sectionTitle(doc, 'Re-lent to (pass-through)');
    pdf.table(doc, [
      { label: 'Lent to', width: 0.4, key: 'person_name' },
      { label: 'Amount', width: 0.2, align: 'right', render: (r) => inr(r.outstanding) },
      { label: 'Rate', width: 0.2, align: 'right', render: (r) => `${r.rate_percent}%` },
      { label: 'Your margin', width: 0.2, align: 'right', bold: true, render: (r) => `${(r.rate_percent - (c.rate_percent || 0)).toFixed(2)}%` },
    ], linked);
  }
  pdf.sectionTitle(doc, 'Payments');
  pdf.table(doc, [
    { label: 'Date', width: 0.2, render: (r) => fmtDate(r.paid_on) },
    { label: 'Type', width: 0.18, render: (r) => cap(r.kind) },
    { label: 'Mode', width: 0.14, render: (r) => r.mode.toUpperCase() },
    { label: 'Note', width: 0.28, key: 'note' },
    { label: 'Amount', width: 0.2, align: 'right', bold: true, render: (r) => inr(r.amount) },
  ], payments);
  pdf.finish(doc);
});

// GET /reports/chit/:id — full chit report: plan, draws and payment grid
router.get('/chit/:id', async (req, res) => {
  const chit = await getChit(req.userId, req.params.id);
  const [members, schedule, collections] = await Promise.all([
    db.many(
      `SELECT m.id, m.seat_no, p.name, d.month_no AS won_month
       FROM chit_members m JOIN people p ON p.id = m.person_id
       LEFT JOIN chit_draws d ON d.winner_member_id = m.id
       WHERE m.chit_id = $1 ORDER BY m.seat_no`, [chit.id]),
    db.many(
      `SELECT s.*, wp.name AS winner_name, d.draw_date, d.paid_out_on, d.payout_amount AS paid_payout
       FROM chit_schedule s
       LEFT JOIN chit_draws d ON d.chit_id = s.chit_id AND d.month_no = s.month_no
       LEFT JOIN chit_members wm ON wm.id = d.winner_member_id
       LEFT JOIN people wp ON wp.id = wm.person_id
       WHERE s.chit_id = $1 ORDER BY s.month_no`, [chit.id]),
    db.many('SELECT member_id, month_no, SUM(amount) AS paid FROM chit_collections WHERE chit_id = $1 GROUP BY 1, 2', [chit.id]),
  ]);
  const paid = {};
  collections.forEach((c) => { paid[`${c.member_id}:${c.month_no}`] = c.paid; });

  const doc = pdf.startDoc(res, `Chit-${safe(chit.name)}.pdf`, { landscape: true });
  pdf.header(doc, `Chit fund report - ${chit.name}`,
    `Collection ${chit.collect_from_day}-${chit.collect_to_day} of each month, draw on the ${chit.draw_day}th  |  Status: ${cap(chit.status)}`);
  pdf.facts(doc, [
    ['Chit value', inr(chit.total_value)],
    ['Members', chit.member_count],
    ['Duration', `${chit.duration_months} months`],
    ['Started', fmtMonth(chit.start_month)],
    ['Current month', `${chit.current_month} of ${chit.duration_months}`],
    ['Instalment type', chit.instalment_type === 'fixed' ? 'Fixed' : 'Variable'],
  ], 6);

  pdf.sectionTitle(doc, 'Plan and draws');
  pdf.table(doc, [
    { label: 'No', width: 0.05, key: 'month_no' },
    { label: 'Month', width: 0.12, render: (r) => fmtMonth(r.month_date) },
    { label: 'Instalment', width: 0.13, align: 'right', render: (r) => inr(r.instalment_amount) },
    { label: 'After winning', width: 0.13, align: 'right', render: (r) => inr(r.prized_instalment_amount ?? r.instalment_amount) },
    { label: 'Payout', width: 0.13, align: 'right', render: (r) => inr(r.paid_payout ?? r.payout_amount) },
    { label: 'Winner', width: 0.2, bold: true, render: (r) => r.winner_name || '-' },
    { label: 'Draw date', width: 0.12, render: (r) => fmtDate(r.draw_date) },
    { label: 'Paid out', width: 0.12, render: (r) => (r.paid_out_on ? fmtDate(r.paid_out_on) : (r.winner_name ? 'Pending' : '-')) },
  ], schedule);

  // Payment grid: members x months (up to 12 months per block)
  for (let start = 0; start < schedule.length; start += 12) {
    const block = schedule.slice(start, start + 12);
    pdf.sectionTitle(doc, `Payments by member${schedule.length > 12 ? ` (months ${start + 1}-${start + block.length})` : ''}`);
    const nameW = 0.16;
    const cellW = (1 - nameW) / block.length;
    pdf.table(doc, [
      { label: 'Member', width: nameW, bold: true, render: (m) => `${m.seat_no}. ${m.name}${m.won_month ? ' *' : ''}` },
      ...block.map((s) => ({
        label: fmtMonth(s.month_date).replace(' 20', " '"),
        width: cellW,
        align: 'right',
        render: (m) => {
          if (s.month_no > chit.current_month) return '';
          const p = paid[`${m.id}:${s.month_no}`] || 0;
          return p ? Math.round(p).toLocaleString('en-IN') : 'unpaid';
        },
        color: (m) => (s.month_no <= chit.current_month && !paid[`${m.id}:${s.month_no}`] ? pdf.ORANGE : '#0A0F1F'),
      })),
    ], members, { fontSize: 8 });
  }
  doc.font('Helvetica').fontSize(8).fillColor('#8A8A93').text('* has won a draw', 40);
  pdf.finish(doc);
});

// GET /reports/summary?from=YYYY-MM-DD&to=YYYY-MM-DD — everything in one report
router.get('/summary', async (req, res) => {
  const uid = req.userId;
  const to = v.date(req.query.to, 'to', { optional: true }) || today();
  const from = v.date(req.query.from, 'from', { optional: true }) || `${to.slice(0, 7)}-01`;

  const [accounts, credits, chits, interestIn, chitIn, payouts] = await Promise.all([
    db.many(
      `SELECT a.*, COALESCE(p.amt, 0) AS pending FROM v_interest_accounts a
       LEFT JOIN LATERAL (SELECT SUM(m.expected - m.paid) AS amt FROM interest_months(a.id, $2::date) m
                          WHERE m.paid < m.expected AND m.due_date < $2::date) p ON true
       WHERE a.user_id = $1 AND a.status = 'active' ORDER BY a.person_name`, [uid, today()]),
    db.many(`SELECT * FROM v_credits WHERE user_id = $1 AND status = 'open' ORDER BY direction, person_name`, [uid]),
    db.many(`SELECT f.*, chit_current_month(f.id, $2::date) AS cm FROM chit_funds f WHERE f.user_id = $1 AND f.status = 'running'`, [uid, today()]),
    db.one(
      `SELECT COALESCE(SUM(ip.amount), 0) AS total FROM interest_payments ip JOIN interest_accounts a ON a.id = ip.account_id
       WHERE a.user_id = $1 AND ip.kind = 'interest' AND ip.paid_on BETWEEN $2 AND $3`, [uid, from, to]),
    db.one(
      `SELECT COALESCE(SUM(c.amount), 0) AS total FROM chit_collections c JOIN chit_funds f ON f.id = c.chit_id
       WHERE f.user_id = $1 AND c.paid_on BETWEEN $2 AND $3`, [uid, from, to]),
    db.one(
      `SELECT COALESCE(SUM(d.payout_amount), 0) AS total FROM chit_draws d JOIN chit_funds f ON f.id = d.chit_id
       WHERE f.user_id = $1 AND d.paid_out_on BETWEEN $2 AND $3`, [uid, from, to]),
  ]);

  const doc = pdf.startDoc(res, `Hisaab-summary-${from}-to-${to}.pdf`);
  pdf.header(doc, 'Money summary', `Period: ${fmtDate(from)} to ${fmtDate(to)}`);
  const given = credits.filter((c) => c.direction === 'given');
  const taken = credits.filter((c) => c.direction === 'taken');
  pdf.facts(doc, [
    ['Lent on interest', inr(accounts.reduce((s, a) => s + a.outstanding, 0))],
    ['Interest received (period)', inr(interestIn.total)],
    ['Interest pending', inr(accounts.reduce((s, a) => s + a.pending, 0))],
    ['Credit given (open)', inr(given.reduce((s, c) => s + c.outstanding, 0))],
    ['Credit taken (open)', inr(taken.reduce((s, c) => s + c.outstanding, 0))],
    ['Chit collected / paid out', `${inr(chitIn.total)} / ${inr(payouts.total)}`],
  ]);

  pdf.sectionTitle(doc, 'Interest accounts');
  pdf.table(doc, [
    { label: 'Name', width: 0.26, bold: true, key: 'person_name' },
    { label: 'Outstanding', width: 0.18, align: 'right', render: (r) => inr(r.outstanding) },
    { label: 'Rate', width: 0.1, align: 'right', render: (r) => `${r.rate_percent}%` },
    { label: 'Monthly', width: 0.16, align: 'right', render: (r) => inr(r.monthly_interest) },
    { label: 'Pending', width: 0.16, align: 'right', render: (r) => inr(r.pending), color: (r) => (r.pending > 0 ? pdf.ORANGE : '#0A0F1F') },
    { label: 'Due day', width: 0.14, align: 'right', key: 'interest_day' },
  ], accounts);

  pdf.sectionTitle(doc, 'Credits (open)');
  pdf.table(doc, [
    { label: 'Type', width: 0.12, render: (r) => (r.direction === 'given' ? 'Given' : 'Taken') },
    { label: 'Name', width: 0.26, bold: true, key: 'person_name' },
    { label: 'Outstanding', width: 0.18, align: 'right', render: (r) => inr(r.outstanding) },
    { label: 'Rate', width: 0.12, align: 'right', render: (r) => (r.rate_percent !== null ? `${r.rate_percent}%` : '-') },
    { label: 'Due date', width: 0.16, render: (r) => fmtDate(r.due_date) },
    { label: 'Since', width: 0.16, render: (r) => fmtDate(r.start_date) },
  ], credits);

  pdf.sectionTitle(doc, 'Running chit funds');
  pdf.table(doc, [
    { label: 'Chit', width: 0.4, bold: true, key: 'name' },
    { label: 'Value', width: 0.2, align: 'right', render: (r) => inr(r.total_value) },
    { label: 'Month', width: 0.2, align: 'right', render: (r) => `${r.cm} of ${r.duration_months}` },
    { label: 'Started', width: 0.2, align: 'right', render: (r) => fmtMonth(r.start_month) },
  ], chits);
  pdf.finish(doc);
});

module.exports = router;
