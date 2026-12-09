const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('./db');
const { HttpError, bad, v } = require('./lib/http');

const SECRET = process.env.JWT_SECRET;
const EXPIRES = process.env.JWT_EXPIRES_IN || '30d';

function sign(user) {
  return jwt.sign({ sub: user.id, name: user.name }, SECRET, { expiresIn: EXPIRES });
}

function cleanPhone(phone) {
  const p = String(phone || '').replace(/[^\d]/g, '');
  if (p.length < 10 || p.length > 13) throw bad('Enter a valid phone number');
  return p;
}

function cleanPin(pin) {
  const p = String(pin || '');
  if (!/^\d{4,6}$/.test(p)) throw bad('PIN must be 4 to 6 digits');
  return p;
}

// Middleware: require a valid Bearer token
function requireAuth(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(new HttpError(401, 'Please log in'));
  try {
    const payload = jwt.verify(token, SECRET);
    req.userId = payload.sub;
    next();
  } catch {
    next(new HttpError(401, 'Session expired, please log in again'));
  }
}

const router = express.Router();

router.post('/register', async (req, res) => {
  const name = v.text(req.body.name, 'name', { max: 100 });
  const phone = cleanPhone(req.body.phone);
  const pin = cleanPin(req.body.pin);
  const exists = await db.one('SELECT id FROM users WHERE phone = $1', [phone]);
  if (exists) throw bad('This phone number is already registered. Please log in.');
  const hash = await bcrypt.hash(pin, 10);
  const user = await db.one(
    'INSERT INTO users (name, phone, pin_hash) VALUES ($1, $2, $3) RETURNING id, name, phone',
    [name, phone, hash]
  );
  res.status(201).json({ token: sign(user), user });
});

router.post('/login', async (req, res) => {
  const phone = cleanPhone(req.body.phone);
  const pin = String(req.body.pin || '');
  const user = await db.one('SELECT * FROM users WHERE phone = $1', [phone]);
  if (!user || !(await bcrypt.compare(pin, user.pin_hash))) {
    throw new HttpError(401, 'Wrong phone number or PIN');
  }
  res.json({ token: sign(user), user: { id: user.id, name: user.name, phone: user.phone } });
});

router.get('/me', requireAuth, async (req, res) => {
  const user = await db.one('SELECT id, name, phone FROM users WHERE id = $1', [req.userId]);
  if (!user) throw new HttpError(401, 'Please log in');
  res.json(user);
});

router.post('/change-pin', requireAuth, async (req, res) => {
  const user = await db.one('SELECT * FROM users WHERE id = $1', [req.userId]);
  if (!(await bcrypt.compare(String(req.body.old_pin || ''), user.pin_hash))) throw bad('Current PIN is wrong');
  const hash = await bcrypt.hash(cleanPin(req.body.new_pin), 10);
  await db.query('UPDATE users SET pin_hash = $1 WHERE id = $2', [hash, req.userId]);
  res.json({ ok: true });
});

module.exports = { router, requireAuth };
