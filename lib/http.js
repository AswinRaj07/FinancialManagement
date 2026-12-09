class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const bad = (msg) => new HttpError(400, msg);
const notFound = (what = 'Record') => new HttpError(404, `${what} not found`);

const MODES = ['cash', 'upi', 'bank'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isDate(v) {
  if (typeof v !== 'string' || !DATE_RE.test(v)) return false;
  const d = new Date(v + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

// Validators: each returns the cleaned value or throws a 400
const v = {
  amount(val, field = 'amount', { optional = false, allowZero = false } = {}) {
    if (val === undefined || val === null || val === '') {
      if (optional) return null;
      throw bad(`${field} is required`);
    }
    const n = typeof val === 'string' ? Number(val.replace(/,/g, '')) : Number(val);
    if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) throw bad(`${field} must be a positive number`);
    return Math.round(n * 100) / 100;
  },
  rate(val, field = 'rate_percent', { optional = false } = {}) {
    if (val === undefined || val === null || val === '') {
      if (optional) return null;
      throw bad(`${field} is required`);
    }
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0 || n > 100) throw bad(`${field} must be between 0 and 100`);
    return n;
  },
  date(val, field = 'date', { optional = false } = {}) {
    if (val === undefined || val === null || val === '') {
      if (optional) return null;
      throw bad(`${field} is required (YYYY-MM-DD)`);
    }
    if (!isDate(val)) throw bad(`${field} must be a valid date (YYYY-MM-DD)`);
    return val;
  },
  // Accepts 'YYYY-MM' or 'YYYY-MM-DD'; returns first day of month
  month(val, field = 'month', { optional = false } = {}) {
    if (val === undefined || val === null || val === '') {
      if (optional) return null;
      throw bad(`${field} is required (YYYY-MM)`);
    }
    const s = String(val);
    const ym = s.length === 7 ? `${s}-01` : `${s.slice(0, 7)}-01`;
    if (!isDate(ym)) throw bad(`${field} must be a valid month (YYYY-MM)`);
    return ym;
  },
  int(val, field, { min = -Infinity, max = Infinity, optional = false } = {}) {
    if (val === undefined || val === null || val === '') {
      if (optional) return null;
      throw bad(`${field} is required`);
    }
    const n = Number(val);
    if (!Number.isInteger(n) || n < min || n > max) throw bad(`${field} must be a whole number between ${min} and ${max}`);
    return n;
  },
  text(val, field, { optional = false, max = 500 } = {}) {
    if (val === undefined || val === null || String(val).trim() === '') {
      if (optional) return null;
      throw bad(`${field} is required`);
    }
    const s = String(val).trim();
    if (s.length > max) throw bad(`${field} is too long`);
    return s;
  },
  mode(val) {
    if (val === undefined || val === null || val === '') return 'cash';
    if (!MODES.includes(val)) throw bad(`mode must be one of ${MODES.join(', ')}`);
    return val;
  },
  oneOf(val, field, options, { optional = false } = {}) {
    if (val === undefined || val === null || val === '') {
      if (optional) return null;
      throw bad(`${field} is required`);
    }
    if (!options.includes(val)) throw bad(`${field} must be one of ${options.join(', ')}`);
    return val;
  },
};

function today() {
  // Local date of the server as YYYY-MM-DD
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

module.exports = { HttpError, bad, notFound, v, isDate, today };
