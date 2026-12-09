const PDFDocument = require('pdfkit');

// Brand colours (dark navy + light orange, matching the app)
const NAVY = '#111A33';
const ORANGE = '#F5934A';
const RED = '#D64545';
const INK = '#0A0F1F';
const MUTED = '#717A90';
const LINE = '#E5E8F0';
const SOFT = '#FFF1E6';

// Indian grouping: 1,00,000.00. Built-in PDF fonts have no rupee glyph, so "Rs." is used.
function inr(n, { decimals = true } = {}) {
  if (n === null || n === undefined || n === '') return '-';
  const num = Number(n);
  const neg = num < 0;
  const [int, dec] = Math.abs(num).toFixed(2).split('.');
  const last3 = int.slice(-3);
  const rest = int.slice(0, -3);
  const grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + last3 : last3;
  return `${neg ? '-' : ''}Rs.${grouped}${decimals && dec !== '00' ? '.' + dec : ''}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(d) {
  if (!d) return '-';
  const [y, m, day] = String(d).slice(0, 10).split('-');
  return `${day} ${MONTHS[Number(m) - 1]} ${y}`;
}
function fmtMonth(d) {
  if (!d) return '-';
  const [y, m] = String(d).slice(0, 10).split('-');
  return `${MONTHS[Number(m) - 1]} ${y}`;
}

// Start a PDF streamed to the response
function startDoc(res, filename, { landscape = false } = {}) {
  const doc = new PDFDocument({ size: 'A4', layout: landscape ? 'landscape' : 'portrait', margin: 40, bufferPages: true });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  doc.pipe(res);
  return doc;
}

function header(doc, title, subtitle) {
  const w = doc.page.width;
  doc.save().rect(0, 0, w, 78).fill(NAVY).restore();
  doc.save().rect(0, 78, w, 4).fill(ORANGE).restore();
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(20).text('Hisaab', 40, 22);
  doc.font('Helvetica').fontSize(10).text(`Generated ${fmtDate(new Date().toISOString())}`, 40, 28, { width: w - 80, align: 'right' });
  doc.font('Helvetica-Bold').fontSize(11).text(title, 40, 50, { width: w - 80 });
  doc.y = 96;
  if (subtitle) {
    doc.fillColor(MUTED).font('Helvetica').fontSize(10).text(subtitle, 40, doc.y);
    doc.moveDown(0.6);
  }
  doc.fillColor(INK);
}

function sectionTitle(doc, text) {
  ensureSpace(doc, 50);
  doc.moveDown(0.6);
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(13).text(text, 40);
  doc.moveDown(0.3);
}

// Grid of label/value pairs
function facts(doc, pairs, cols = 3) {
  const left = 40;
  const width = doc.page.width - 80;
  const colW = width / cols;
  ensureSpace(doc, 60);
  const top = doc.y;
  doc.save().roundedRect(left, top, width, Math.ceil(pairs.length / cols) * 40 + 12, 8).fill(SOFT).restore();
  pairs.forEach(([label, value], i) => {
    const x = left + 12 + (i % cols) * colW;
    const y = top + 10 + Math.floor(i / cols) * 40;
    doc.fillColor(MUTED).font('Helvetica').fontSize(8).text(String(label).toUpperCase(), x, y, { width: colW - 16 });
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(11).text(String(value ?? '-'), x, y + 12, { width: colW - 16 });
  });
  doc.y = top + Math.ceil(pairs.length / cols) * 40 + 20;
  doc.x = left;
}

function ensureSpace(doc, needed) {
  if (doc.y + needed > doc.page.height - 50) doc.addPage();
}

// columns: [{ label, width (fraction), align, key or render(row) }]
function table(doc, columns, rows, { empty = 'Nothing recorded yet', fontSize = 9 } = {}) {
  const left = 40;
  const width = doc.page.width - 80;
  const widths = columns.map((c) => c.width * width);
  const rowH = fontSize + 10;

  const drawHead = () => {
    ensureSpace(doc, rowH * 2);
    const y = doc.y;
    doc.save().rect(left, y, width, rowH + 2).fill('#ECEFF6').restore();
    let x = left;
    doc.font('Helvetica-Bold').fontSize(fontSize - 0.5).fillColor(MUTED);
    columns.forEach((c, i) => {
      doc.text(c.label.toUpperCase(), x + 6, y + 6, { width: widths[i] - 12, align: c.align || 'left', height: fontSize + 2, ellipsis: true });
      x += widths[i];
    });
    doc.y = y + rowH + 2;
  };

  drawHead();
  if (!rows.length) {
    doc.font('Helvetica').fontSize(fontSize).fillColor(MUTED).text(empty, left + 6, doc.y + 6);
    doc.moveDown(1);
    doc.fillColor(INK);
    return;
  }
  rows.forEach((row, ri) => {
    if (doc.y + rowH > doc.page.height - 50) {
      doc.addPage();
      drawHead();
    }
    const y = doc.y;
    if (ri % 2 === 1) doc.save().rect(left, y, width, rowH).fill('#F7F8FB').restore();
    let x = left;
    columns.forEach((c, i) => {
      const val = c.render ? c.render(row) : row[c.key];
      const color = c.color ? c.color(row) : INK;
      doc.font(c.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(fontSize).fillColor(color)
        .text(val === null || val === undefined ? '-' : String(val), x + 6, y + 5, {
          // One line high: longer text is cut with "..." instead of spilling into the next column
          width: widths[i] - 12, align: c.align || 'left', height: fontSize + 3, ellipsis: true,
        });
      x += widths[i];
    });
    doc.save().moveTo(left, y + rowH).lineTo(left + width, y + rowH).lineWidth(0.5).strokeColor(LINE).stroke().restore();
    doc.y = y + rowH;
  });
  doc.x = left;
  doc.fillColor(INK);
  doc.moveDown(0.5);
}

function finish(doc) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(8).fillColor(MUTED)
      .text(`Page ${i + 1} of ${range.count}`, 40, doc.page.height - 28, { width: doc.page.width - 80, align: 'right' });
    doc.page.margins.bottom = bottom;
  }
  doc.end();
}

const statusColor = (s) => ({ paid: '#15936B', settled: '#15936B', partial: '#B7791F', due: '#B7791F', overdue: RED, pending: MUTED }[s] || INK);

module.exports = { startDoc, header, sectionTitle, facts, table, finish, inr, fmtDate, fmtMonth, statusColor, ORANGE, NAVY };
