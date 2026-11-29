'use strict';
// PDF documents: payment receipts and certificates. Generated on request from database records (never stored), so a
// document always reflects the current state (e.g. a refund or a revocation).
const path = require('path');
// pdfkit is loaded as an ES module: its CommonJS build require()s fontkit, which is ESM-only, and some Node runtimes
// (Vercel's included) cannot require() ES modules. Loaded once, on the first PDF.
let pdfkit = null;
const loadPdfKit = () => (pdfkit ||= import('pdfkit').then(m => m.default));
const QRCode = require('qrcode');

const ROOT = path.join(__dirname, '..', '..', 'public');
// TTF copies of the site's web fonts (pdfkit cannot subset WOFF2); see assets/fonts/README.txt.
const FONT_DIR = path.join(__dirname, '..', '..', 'assets', 'fonts');
const FONTS = {
  sans: path.join(FONT_DIR, 'geist-latin.ttf'),
  mono: path.join(FONT_DIR, 'geist-mono-latin.ttf'),
  ethiopic: path.join(FONT_DIR, 'noto-sans-ethiopic.ttf'),
};
const LOGO = path.join(ROOT, 'img', 'brand', 'emblem-192.png');
const C = { ink: '#0b0d12', text: '#1d2230', muted: '#5b6475', line: '#dfe3ea', blue: '#3d5cff', blueSoft: '#eef1ff', ok: '#0f8a5f', bad: '#c03030', gold: '#b8913a' };

const ETHIOPIC = /[ሀ-፿ᎀ-᎟ⶀ-⷟]/;

async function newDoc(opts) {
  const PDFDocument = await loadPdfKit();
  const doc = new PDFDocument({ autoFirstPage: true, margin: 0, info: { Producer: 'Eagle Labs Academy', Creator: 'Eagle Labs Academy' }, ...opts });
  doc.registerFont('sans', FONTS.sans);
  doc.registerFont('mono', FONTS.mono);
  doc.registerFont('ethiopic', FONTS.ethiopic);
  return doc;
}
// Text in Amharic script needs the Ethiopic font.
const fontFor = (text, base = 'sans') => (ETHIOPIC.test(String(text || '')) ? 'ethiopic' : base);
// Mixed text ("ሰላም አበበ (Selam Abebe)") is written as runs, each in the font that has its glyphs.
const RUNS = /([ሀ-፿ᎀ-᎟ⶀ-⷟][ሀ-፿ᎀ-᎟ⶀ-⷟\s፡-፨]*)/;
function write(doc, text, x, y, { size = 10, color = C.text, font = 'sans', ...o } = {}) {
  const s = String(text ?? '');
  const runs = s.split(RUNS).filter(r => r !== '');
  doc.fontSize(size).fillColor(color);
  if (runs.length <= 1) { doc.font(fontFor(s, font)).text(s, x, y, { lineBreak: true, ...o }); return; }
  if (o.align === 'center' || o.align === 'right') {
    // Single line: measure each run in its own font, then place them side by side.
    const widths = runs.map(r => doc.font(fontFor(r, font)).widthOfString(r));
    const total = widths.reduce((a, b) => a + b, 0);
    const box = o.width || (doc.page.width - x);
    let cx = o.align === 'center' ? x + (box - total) / 2 : x + box - total;
    runs.forEach((r, i) => {
      doc.font(fontFor(r, font)).text(r, cx, y, { lineBreak: false, link: o.link });
      cx += widths[i];
    });
    return;
  }
  runs.forEach((r, i) => {
    doc.font(fontFor(r, font));
    const last = i === runs.length - 1;
    if (i === 0) doc.text(r, x, y, { lineBreak: true, ...o, continued: !last });
    else doc.text(r, { continued: !last });
  });
}
const toBuffer = doc => new Promise((resolve, reject) => {
  const chunks = [];
  doc.on('data', c => chunks.push(c));
  doc.on('end', () => resolve(Buffer.concat(chunks)));
  doc.on('error', reject);
  doc.end();
});
const fmtDate = d => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Addis_Ababa' }) : '');

// ---------------------------------------------------------------- receipt
// p: payment row (with receipt_number, course/cohort names), s: settings map, money: formatter
async function receiptPdf(p, s, money) {
  const doc = await newDoc({ size: 'A4' });
  const W = doc.page.width, M = 50;
  const academy = s['academy.name'];

  // header band
  doc.rect(0, 0, W, 120).fill(C.ink);
  doc.rect(0, 120, W, 4).fill(C.blue);
  doc.image(LOGO, M, 32, { width: 56 });
  write(doc, academy, M + 70, 40, { size: 18, color: '#ffffff' });
  write(doc, 'Build. Solve. Launch.', M + 70, 64, { size: 9, color: '#9aa5bd' });
  write(doc, 'PAYMENT RECEIPT', W - M - 200, 42, { size: 9, color: '#9aa5bd', width: 200, align: 'right', characterSpacing: 2 });
  write(doc, p.receipt_number, W - M - 200, 58, { size: 16, color: '#ffffff', width: 200, align: 'right', font: 'mono' });

  // meta
  let y = 150;
  const col = (label, value, x, w = 160) => {
    write(doc, label.toUpperCase(), x, y, { size: 7.5, color: C.muted, characterSpacing: 1, width: w });
    write(doc, value, x, y + 12, { size: 10.5, width: w });
  };
  col('Issued', fmtDate(p.receipt_issued_at), M);
  col('Payment verified', fmtDate(p.verified_at), M + 170);
  col('Status', p.status === 'refunded' ? 'Refunded' : Number(p.refunded_amount) > 0 ? 'Verified, partly refunded' : 'Verified', M + 340);

  y = 210;
  write(doc, 'RECEIVED FROM', M, y, { size: 7.5, color: C.muted, characterSpacing: 1 });
  write(doc, p.full_name, M, y + 12, { size: 13 });
  write(doc, p.email, M, y + 31, { size: 9.5, color: C.muted });

  // line items
  y = 280;
  doc.rect(M, y, W - 2 * M, 24).fill(C.blueSoft);
  write(doc, 'DESCRIPTION', M + 12, y + 8, { size: 7.5, color: C.blue, characterSpacing: 1 });
  write(doc, 'AMOUNT', W - M - 132, y + 8, { size: 7.5, color: C.blue, characterSpacing: 1, width: 120, align: 'right' });
  y += 36;
  write(doc, p.course_title_en, M + 12, y, { size: 11, width: 330 });
  const period = p.period_start ? `${fmtDate(p.period_start)} – ${fmtDate(p.period_end)}` : '';
  write(doc, [p.cohort_name, period].filter(Boolean).join(' · '), M + 12, y + 17, { size: 9, color: C.muted, width: 330 });
  write(doc, `${money(p.amount)} ${p.currency}`, W - M - 172, y, { size: 11, width: 160, align: 'right', font: 'mono' });
  y += 50;
  doc.moveTo(M, y).lineTo(W - M, y).lineWidth(0.7).strokeColor(C.line).stroke();
  y += 14;
  write(doc, 'Total received', M + 12, y, { size: 11 });
  write(doc, `${money(p.amount)} ${p.currency}`, W - M - 172, y - 2, { size: 15, width: 160, align: 'right', font: 'mono', color: C.ink });
  if (Number(p.refunded_amount) > 0) {
    y += 26;
    write(doc, 'Refunded', M + 12, y, { size: 10, color: C.bad });
    write(doc, `− ${money(p.refunded_amount)} ${p.currency}`, W - M - 172, y, { size: 10.5, width: 160, align: 'right', font: 'mono', color: C.bad });
  }

  // payment details
  y += 50;
  write(doc, 'PAYMENT DETAILS', M, y, { size: 7.5, color: C.muted, characterSpacing: 1 });
  y += 16;
  const rows = [['Method', p.method_name_en || p.method.replace('_', ' ')], ['Transaction reference', p.provider_reference || '—'], ['Receipt number', p.receipt_number]];
  for (const [k, v] of rows) {
    write(doc, k, M, y, { size: 9.5, color: C.muted, width: 160 });
    write(doc, v, M + 170, y, { size: 9.5, width: 330, font: k === 'Transaction reference' ? 'mono' : 'sans' });
    y += 18;
  }

  // footer
  const fy = doc.page.height - 130;
  doc.moveTo(M, fy).lineTo(W - M, fy).lineWidth(0.7).strokeColor(C.line).stroke();
  const legal = [s['academy.legal_name'], s['academy.tin'] ? `TIN ${s['academy.tin']}` : '', s['contact.address']].filter(Boolean).join(' · ');
  const contact = [s['contact.email'], s['contact.phone']].filter(Boolean).join(' · ');
  write(doc, legal || academy, M, fy + 12, { size: 8.5, color: C.muted, width: W - 2 * M });
  if (contact) write(doc, contact, M, fy + 26, { size: 8.5, color: C.muted, width: W - 2 * M });
  write(doc, 'This receipt was issued from a payment record verified by Eagle Labs Academy staff. It is not valid for payments that were not verified.',
    M, fy + 44, { size: 7.5, color: C.muted, width: W - 2 * M });
  if (s['payments.receipt_note']) write(doc, s['payments.receipt_note'], M, fy + 66, { size: 7.5, color: C.muted, width: W - 2 * M });
  return toBuffer(doc);
}

// ---------------------------------------------------------------- certificate
// c: certificate row, s: settings, verifyUrl: public verification address
async function certificatePdf(c, s, verifyUrl) {
  const doc = await newDoc({ size: 'A4', layout: 'landscape' });
  const W = doc.page.width, H = doc.page.height;

  // background and frame
  doc.rect(0, 0, W, H).fill('#fbfaf7');
  doc.rect(18, 18, W - 36, H - 36).lineWidth(1.4).strokeColor(C.ink).stroke();
  doc.rect(26, 26, W - 52, H - 52).lineWidth(0.6).strokeColor(C.gold).stroke();
  doc.rect(26, 26, 10, H - 52).fill(C.ink);
  doc.rect(36, 26, 3, H - 52).fill(C.blue);

  const cx = 70, cw = W - 140;
  doc.image(LOGO, W / 2 - 28, 52, { width: 56 });
  write(doc, (s['certificates.issuer_line'] || s['academy.name']).toUpperCase(), cx, 118, { size: 10, color: C.muted, width: cw, align: 'center', characterSpacing: 3 });
  write(doc, 'Certificate of Completion', cx, 146, { size: 34, color: C.ink, width: cw, align: 'center' });
  write(doc, 'This certifies that', cx, 204, { size: 11, color: C.muted, width: cw, align: 'center' });
  write(doc, c.student_name, cx, 226, { size: 30, color: C.blue, width: cw, align: 'center' });
  doc.moveTo(W / 2 - 170, 272).lineTo(W / 2 + 170, 272).lineWidth(0.6).strokeColor(C.gold).stroke();
  write(doc, 'has successfully completed the course', cx, 286, { size: 11, color: C.muted, width: cw, align: 'center' });
  write(doc, c.course_title, cx, 306, { size: 20, color: C.ink, width: cw, align: 'center' });
  write(doc, `Completed ${fmtDate(c.completed_on)}`, cx, 342, { size: 10.5, color: C.muted, width: cw, align: 'center' });

  // signature block
  const sy = H - 150;
  if (c.signatory_name) {
    doc.moveTo(110, sy).lineTo(330, sy).lineWidth(0.6).strokeColor(C.ink).stroke();
    write(doc, c.signatory_name, 110, sy + 8, { size: 11, width: 220 });
    if (c.signatory_title) write(doc, c.signatory_title, 110, sy + 24, { size: 9, color: C.muted, width: 220 });
  }
  write(doc, 'ISSUED', 360, sy - 6, { size: 7.5, color: C.muted, characterSpacing: 1.5 });
  write(doc, fmtDate(c.issued_at), 360, sy + 8, { size: 11 });
  write(doc, 'CERTIFICATE ID', 360, sy + 30, { size: 7.5, color: C.muted, characterSpacing: 1.5 });
  write(doc, c.serial, 360, sy + 43, { size: 10, font: 'mono' });

  // QR code linking to the public verification page (drawn as vectors)
  const qr = QRCode.create(verifyUrl, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size, size = 92, cell = size / n, qx = W - 70 - size, qy = sy - 30;
  doc.rect(qx - 6, qy - 6, size + 12, size + 12).fill('#ffffff');
  for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (qr.modules.get(r, k)) doc.rect(qx + k * cell, qy + r * cell, cell + 0.15, cell + 0.15).fill(C.ink);
  write(doc, 'Verify this certificate', qx - 120, qy + size + 10, { size: 7.5, color: C.muted, width: size + 120, align: 'right' });
  write(doc, verifyUrl, qx - 160, qy + size + 21, { size: 7, color: C.blue, width: size + 160, align: 'right', link: verifyUrl });

  if (c.revoked_at) {
    doc.save().rotate(-18, { origin: [W / 2, H / 2] });
    doc.font('sans').fontSize(90).fillColor(C.bad, 0.22).text('REVOKED', 0, H / 2 - 40, { width: W, align: 'center' });
    doc.restore();
  }
  return toBuffer(doc);
}

module.exports = { receiptPdf, certificatePdf, fmtDate };
