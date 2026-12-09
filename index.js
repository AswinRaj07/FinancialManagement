require('dotenv').config();

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.startsWith('change-me')) {
  console.error('Set JWT_SECRET in server/.env before starting (see .env.example).');
  process.exit(1);
}

const express = require('express');
const cors = require('cors');
const { router: authRouter, requireAuth } = require('./auth');
const { HttpError } = require('./lib/http');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
// Express 5 leaves req.body undefined when there is no JSON body
app.use((req, _res, next) => { if (!req.body) req.body = {}; next(); });

app.get('/health', (_req, res) => res.json({ ok: true }));
app.use('/auth', authRouter);

// Everything below needs a logged-in user
app.use('/dashboard', requireAuth, require('./routes/dashboard'));
app.use('/people', requireAuth, require('./routes/people'));
app.use('/interest', requireAuth, require('./routes/interest'));
app.use('/credits', requireAuth, require('./routes/credits'));
app.use('/chits', requireAuth, require('./routes/chits'));
app.use('/reports', requireAuth, require('./routes/reports'));

app.use((_req, _res, next) => next(new HttpError(404, 'Not found')));

// Express 5 forwards errors thrown in async handlers here
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  // Postgres constraint errors -> friendly 400
  if (err.code === '23514' || err.code === '23502' || err.code === '22P02' || err.code === '23503') {
    return res.status(400).json({ error: 'Some values are not valid. Please check and try again.' });
  }
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server' });
});

const port = Number(process.env.PORT) || 4000;
app.listen(port, '0.0.0.0', () => console.log(`Hisaab API running on port ${port}`));
