// OPTIONAL demo data. Login: 9999999999 / PIN 1234. Skip this for real use.
// Starts the API on a spare port and fills it through the normal endpoints.
require('dotenv').config();
const { spawn } = require('child_process');
const path = require('path');

const PORT = 4999;
const BASE = `http://127.0.0.1:${PORT}`;
let token = null;

async function call(method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${url}: ${data.error || res.status}`);
  return data;
}

const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const monthsAgo = (n, day = 1) => { const d = new Date(); return iso(new Date(d.getFullYear(), d.getMonth() - n, day)); };

async function waitForServer() {
  for (let i = 0; i < 50; i += 1) {
    try { await fetch(`${BASE}/health`); return; } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  throw new Error('Server did not start');
}

async function seed() {
  try {
    const r = await call('POST', '/auth/register', { name: 'Ravi Shankar', phone: '9999999999', pin: '1234' });
    token = r.token;
  } catch {
    const r = await call('POST', '/auth/login', { phone: '9999999999', pin: '1234' });
    token = r.token;
    console.log('Demo user already exists, adding more demo data to it.');
  }

  // Interest accounts
  const suresh = await call('POST', '/interest', { person_name: 'Suresh Kumar', principal: 100000, rate_percent: 2, start_date: monthsAgo(5, 10), interest_day: 10 });
  const lakshmi = await call('POST', '/interest', { person_name: 'Lakshmi Narayanan', principal: 250000, rate_percent: 1.5, start_date: monthsAgo(6, 12), interest_day: 12 });
  await call('POST', '/interest', { person_name: 'Murugan K', principal: 50000, rate_percent: 3, start_date: monthsAgo(4, 5), interest_day: 5 });
  for (let m = 4; m >= 1; m -= 1) {
    await call('POST', `/interest/${suresh.id}/payments`, { kind: 'interest', amount: 2000, paid_on: monthsAgo(m, 10), mode: 'upi' });
    await call('POST', `/interest/${lakshmi.id}/payments`, { kind: 'interest', amount: 3750, paid_on: monthsAgo(m, 12), mode: 'cash' });
  }

  // Credits, including borrowed money re-lent at a higher rate (pass-through)
  await call('POST', '/credits', { direction: 'given', person_name: 'Deepa Ramesh', amount: 20000, rate_percent: 1.5, start_date: monthsAgo(1, 3) });
  await call('POST', '/credits', { direction: 'given', person_name: 'Karthik S', amount: 35000, start_date: monthsAgo(3, 12), due_date: monthsAgo(1, 28) });
  await call('POST', '/credits', {
    direction: 'taken', person_name: 'Anand Traders', amount: 75000, rate_percent: 1, start_date: monthsAgo(3, 15),
    relend: { person_name: 'Priya Menon', rate_percent: 2 },
  });

  // A running chit fund with past collections and draws
  const members = ['Ravi Shankar', 'Arun Kumar', 'Meena Raghavan', 'Kavitha S', 'Ganesh M', 'Divya Krishnan'];
  const chit = await call('POST', '/chits', {
    name: 'Family Chit', total_value: 60000, duration_months: 6, start_month: monthsAgo(2),
    commission_percent: 5, members,
  });
  const detail = await call('GET', `/chits/${chit.id}`);
  for (let month = 1; month <= 2; month += 1) {
    for (const mem of detail.members) {
      await call('POST', `/chits/${chit.id}/collections`, { month_no: month, member_id: mem.id, paid_on: monthsAgo(3 - month, 2), mode: 'cash' });
    }
    const winner = detail.members[month];
    await call('POST', `/chits/${chit.id}/months/${month}/draw`, { winner_member_id: winner.id, paid_out_on: monthsAgo(3 - month, 5), mode: 'bank' });
  }
  console.log('Demo data added. Log in with 9999999999 / PIN 1234');
}

(async () => {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'ignore', 'inherit'],
  });
  try {
    await waitForServer();
    await seed();
  } catch (err) {
    console.error('Seed failed:', err.message);
    process.exitCode = 1;
  } finally {
    server.kill();
  }
})();
