// Itemised PDF quotation, made on the server from the same pricing as the request (lib/pricing.js), so the PDF always
// matches what the customer saw. The same layout makes the invoice (q.invoice).
// A small hand-written PDF (A4, the built-in Helvetica fonts, the logo as a JPEG):
// no extra packages, nothing to download at run time. Text outside Western European characters prints as "?".
import { extraSetName } from './pricing.js';
import zlib from 'node:zlib';
import { formatPhone } from './phone.js';
import { LOGO } from './quote-logo.js';
import { GIFTS, giftApplied, partyGiftUntil, giftItemName } from './gift.js';

// Character widths (1/1000 em) for codes 32-126, from the standard Helvetica and Helvetica-Bold metrics.
const W = {
  R: [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584],
  B: [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584],
};
// Unicode -> WinAnsi for the few typographic characters we use; Latin-1 maps to itself.
const WIN = { '’': 0x92, '‘': 0x91, '“': 0x93, '”': 0x94, '–': 0x96, '—': 0x97, '•': 0x95, '€': 0x80, '…': 0x85 };
const ASCII = { '″': '"', '′': "'", '−': '-', ' ': ' ' };
const WIN_W = { 0x92: 222, 0x91: 222, 0x93: 333, 0x94: 333, 0x96: 556, 0x97: 1000, 0x95: 350, 0x80: 556, 0x85: 1000, 0xd7: 584 };

function codes(s) {
  return [...String(s)].map((ch) => {
    const c = ch.codePointAt(0);
    if (c >= 32 && c <= 126) return c;
    if (WIN[ch]) return WIN[ch];
    if (c >= 0xa0 && c <= 0xff) return c;
    if (ASCII[ch]) return ASCII[ch].charCodeAt(0);
    const base = ch.normalize('NFKD').charAt(0).codePointAt(0); // e.g. letters with accents outside Latin-1
    return base >= 32 && base <= 126 ? base : 63; // "?"
  });
}
const widthOf = (s, font, size) => codes(s).reduce((a, c) => a + (c >= 32 && c <= 126 ? W[font][c - 32] : WIN_W[c] || 556), 0) * size / 1000;
const pdfStr = (s) => '(' + codes(s).map((c) => (c === 40 || c === 41 || c === 92 ? '\\' + String.fromCharCode(c) : c < 128 ? String.fromCharCode(c) : '\\' + c.toString(8).padStart(3, '0'))).join('') + ')';

function wrapText(s, font, size, maxW) {
  const out = []; let line = '';
  for (const word of String(s).split(/\s+/).filter(Boolean)) {
    const t = line ? line + ' ' + word : word;
    if (widthOf(t, font, size) <= maxW || !line) line = t; else { out.push(line); line = word; }
  }
  if (line) out.push(line);
  return out.length ? out : [''];
}

const INK = [0.086, 0.094, 0.227], MUTED = [0.42, 0.435, 0.56], LINE = [0.88, 0.87, 0.85], PINK = [0.89, 0.18, 0.33], SOFT = [0.95, 0.94, 0.99], COBALT = [0.15, 0.2, 0.77];
const sgd = (cents) => (cents < 0 ? '-' : '') + 'S$' + (Math.abs(cents) / 100).toLocaleString('en-SG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function longDate(d) { return new Date(d + 'T00:00:00+08:00').toLocaleDateString('en-SG', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Singapore' }); }
function clock(t) { const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; }

/** The $10 off, if it applies: the capsule QR (or store gift A), a first party. A valid friend's code gives a free squishy instead. */
export function referralDiscount(referral, readReferralCode, samePerson, name) {
  const r = referral || {}; if (r.returning) return 0;
  const used = r.code ? readReferralCode(r.code) : null;
  if (used && used.valid && !samePerson(used, name)) return 0; // friend's referral: free jelly squishy (friendSquishyFor), not $10 off
  if (!used && r.source === 'capsule') return 1000;
  if (giftApplied(r, false) === 'A') return GIFTS.A.discountCents; // store QR gift A (a valid friend's code returned above)
  return 0;
}

/** A friend's referral: a free jelly squishy or clicker (referral.partyItem) for the birthday child. A valid code, not their own, and a first party. */
export function friendSquishyFor(referral, readReferralCode, samePerson, name) {
  const r = referral || {}; if (r.returning) return false;
  const used = r.code ? readReferralCode(r.code) : null;
  return !!(used && used.valid && !samePerson(used, name));
}

/** The launch-party QR (/gift): a free jelly squishy for a first party within 2 months of the first scan. A valid friend's
 *  code is used instead (one offer per booking, and it's the same squishy). */
export function partyGiftFor(referral, readReferralCode, samePerson, name) {
  const r = referral || {}; if (r.returning || r.source !== 'event' || r.partyExpired) return false;
  return !friendSquishyFor(r, readReferralCode, samePerson, name);
}

/** The store QR gift this booking gets ('A' $10 off, 'B' free jelly squishy, or ''), with the same rules as above. */
export function storeGiftFor(referral, readReferralCode, samePerson, name) {
  const r = referral || {}, used = r.code ? readReferralCode(r.code) : null;
  return giftApplied(r, !!(used && used.valid && !samePerson(used, name)));
}

/**
 * Builds the quotation PDF. Returns a Buffer.
 * q: { ref, issued (Date), plan, contact, price, bookingFor, discountCents, friendSquishy (friend's referral gift), extraSet (1 extra set free, never on an invoice), gift ('A'|'B'|'' store QR gift), giftBy (deposit-by date for the gift), contactEmail, site, detailed, experienceName,
 *      revision (2, 3… for a revised quotation), paidCents (received so far), prevTotalCents (the confirmed total) }
 *      invoice: { no, payTo } makes it an invoice of a confirmed booking instead of a quotation
 * detailed: itemise the Squishy DIY lines (companies can ask for this); otherwise one package line with the same total.
 */
export function quotePdf(q) {
  const A4 = [595.28, 841.89], M = 48, R = A4[0] - M;
  const pages = []; let ops = [], y = 0;
  const newPage = () => { ops = []; pages.push(ops); y = 0; };
  const Y = (top) => A4[1] - top; // we lay out from the top; PDF counts from the bottom
  const rgb = (c, stroke) => `${c.map((v) => v.toFixed(3)).join(' ')} ${stroke ? 'RG' : 'rg'}`;
  const text = (s, x, top, { font = 'R', size = 10, color = INK, align = 'left' } = {}) => {
    const w = widthOf(s, font, size), tx = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
    ops.push(`BT ${rgb(color)} /F${font} ${size} Tf ${tx.toFixed(2)} ${Y(top).toFixed(2)} Td ${pdfStr(s)} Tj ET`);
  };
  const hline = (top, color = LINE) => ops.push(`${rgb(color, true)} 0.8 w ${M} ${Y(top).toFixed(2)} m ${R} ${Y(top).toFixed(2)} l S`);
  const pill = (x, top, w, h, color) => { // rounded rectangle, filled
    const r = h / 2, b = Y(top + h), k = 0.5523 * r;
    ops.push(`${rgb(color)} ${x + r} ${b} m ${x + w - r} ${b} l ${x + w - r + k} ${b} ${x + w} ${b + r - k} ${x + w} ${b + r} c ${x + w} ${b + r + k} ${x + w - r + k} ${b + h} ${x + w - r} ${b + h} c ${x + r} ${b + h} l ${x + r - k} ${b + h} ${x} ${b + r + k} ${x} ${b + r} c ${x} ${b + r - k} ${x + r - k} ${b} ${x + r} ${b} c f`);
  };
  const ensure = (need) => { if (y + need > A4[1] - 56) { newPage(); y = M; } };

  const { plan, contact, price } = q;
  const company = q.bookingFor === 'company' && contact.companyName;
  const discount = q.discountCents || 0;
  const total = price.totalCents - discount;
  const inv = q.invoice || null, owing = total - (q.paidCents || 0);
  const quoteNo = inv ? inv.no : 'Q-' + q.ref + (q.revision ? '-R' + q.revision : ''); // revisions: Q-SP-…-R2
  const issued = (q.issued || new Date()).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Singapore' });

  newPage();
  // Header: logo and line, QUOTATION and its status
  const lh = 40, lw = lh * LOGO.w / LOGO.h;
  ops.push(`q ${lw.toFixed(2)} 0 0 ${lh} ${M} ${Y(40 + lh).toFixed(2)} cm /Logo Do Q`);
  text('Parties worth sharing.', M, 96, { size: 9, color: MUTED });
  text(inv ? 'INVOICE' : 'QUOTATION', R, 64, { font: 'B', size: 20, align: 'right' });
  const st = inv ? (owing > 0 ? 'Balance due ' + sgd(owing) : 'Paid in full') : q.revision ? 'Revised: pending your acceptance' : 'Pending availability', sw = widthOf(st, 'B', 8.5) + 18;
  pill(R - sw, 76, sw, 17, SOFT); text(st, R - sw / 2, 88, { font: 'B', size: 8.5, color: COBALT, align: 'center' });
  hline(114);

  // Prepared for / quote number
  const label = (s, x, top) => text(s.toUpperCase(), x, top, { font: 'B', size: 7, color: MUTED });
  const C2 = 330;
  label(inv ? 'Billed to' : 'Prepared for', M, 138); label(inv ? 'Invoice number' : 'Quote number', C2, 138);
  y = 156;
  const forLines = [];
  if (company) { forLines.push([contact.companyName, 'B', 12.5]); forLines.push(['Attn: ' + (contact.billingContact || contact.parentName), 'R', 9.5]); forLines.push(['Corporate Team Bonding' + (contact.companyUen ? ' · UEN ' + contact.companyUen : ''), 'R', 9.5]); }
  else { forLines.push([contact.parentName, 'B', 12.5]); forLines.push(['Birthday party', 'R', 9.5]); }
  forLines.push([contact.email, 'R', 9.5]);
  forLines.push([formatPhone(contact.phone) + ' (WhatsApp)', 'R', 9.5]);
  if (!inv && company && contact.billingEmail && contact.billingEmail !== contact.email) forLines.push(['Invoice to ' + contact.billingEmail, 'R', 9.5]);
  let fy = y;
  for (const [s, f, z] of forLines) { for (const l of wrapText(s, f, z, C2 - M - 16)) { text(l, M, fy, { font: f, size: z, color: f === 'B' ? INK : [0.25, 0.27, 0.4] }); fy += z + 4; } }
  text(quoteNo, C2, y, { font: 'B', size: 12.5 });
  text('Issued ' + issued, C2, y + 16.5, { size: 9.5, color: [0.25, 0.27, 0.4] });
  text((inv ? 'Booking reference ' : 'Request reference ') + q.ref, C2, y + 30, { size: 9.5, color: [0.25, 0.27, 0.4] });
  if (company && contact.poRef) text('PO reference ' + contact.poRef, C2, y + 43.5, { size: 9.5, color: [0.25, 0.27, 0.4] });
  y = Math.max(fy, y + (company && contact.poRef ? 54 : 40)) + 14;

  // Event details
  label('Event details', M, y); y += 18;
  const addr = [contact.address, contact.postalCode ? `Singapore ${contact.postalCode}` : ''].filter(Boolean).join(', ');
  const venue = [contact.venueName, addr].filter(Boolean).join(', ') || 'Venue to be confirmed';
  const rows = [
    ['Date', longDate(plan.date)],
    ['Time', `${clock(plan.start)} – ${clock(plan.end)}`],
    ['Participants', String(plan.participants) + (plan.participants < price.billableParticipants ? ` (minimum charge is ${price.billableParticipants})` : '')],
    ['Venue', venue],
  ];
  for (const [k, v] of rows) {
    const lines = wrapText(v, 'B', 10, 300);
    text(k, M, y, { size: 10, color: [0.25, 0.27, 0.4] });
    lines.forEach((l, i) => text(l, R, y + i * 14, { font: 'B', size: 10, align: 'right' }));
    y += 14 * lines.length + 6;
  }
  y += 6; hline(y); y += 24;

  // Items
  const head = () => { text('Description', M, y, { font: 'B', size: 8.5, color: MUTED }); text('Amount', R, y, { font: 'B', size: 8.5, color: MUTED, align: 'right' }); y += 8; hline(y); y += 18; };
  head();
  const item = (title, sub, amount, opts = {}) => {
    const tl = wrapText(title, 'R', 10, 340), sl = sub ? wrapText(sub, 'R', 8.5, 340) : [];
    ensure(tl.length * 13 + sl.length * 11 + 14);
    tl.forEach((l, i) => text(l, M, y + i * 13, { size: 10 }));
    text(amount, R, y, { size: 10, font: opts.bold ? 'B' : 'R', color: opts.color || INK, align: 'right' });
    let yy = y + tl.length * 13;
    sl.forEach((l, i) => text(l, M, yy - 1 + i * 11, { size: 8.5, color: MUTED }));
    yy += sl.length * 11;
    y = yy + 9;
  };
  // One package line with what's included (same total), or the itemised breakdown when a company asks for it
  const n = price.billableParticipants, people = `${plan.participants} participants` + (plan.participants < n ? ` (minimum charge is ${n})` : '');
  const topUp = price.topUpCents || 0;
  if (q.detailed) {
    text('Squishy DIY', M, y, { font: 'B', size: 10.5, color: COBALT }); y += 18;
    for (const l of price.squishy) item(l.label.replace(/ × \$/g, ' × S$').replace(/ x \$/g, ' x S$'), '', sgd(l.cents));
  } else if (company) {
    item('Corporate Team Bonding Workshop Package', `Interactive hands-on creative experience designed to encourage team engagement, creativity and shared participation, for ${people}. Inclusive of workshop materials, facilitation, activity customisation, setup and logistics.`, sgd(price.squishyCents - topUp));
  } else {
    const what = plan.activity === 'clicker' ? `NOMI clicker keychain-making (${plan.clicker}-key base)` : (q.experienceName || 'squishy').replace(/ \+ NOMI clickers$/, '') + ' squishy-making';
    item('Birthday Party Activity Package', `Hosted ${what} for ${people}${plan.activity === 'clicker' ? '' : `, with take-home capsules and rhinestone stickers${plan.clicker ? `, plus a ${plan.clicker}-key NOMI clicker keychain each` : ''}`}, guided by our team. Inclusive of all materials, on-site setup and logistics.`, sgd(price.squishyCents - topUp));
  }
  if (topUp && !q.detailed) item('Minimum spend top-up', 'Brings the activity to our S$500 minimum spend', sgd(topUp));
  if (q.extraSet && !inv) item(`1 extra ${extraSetName(plan)}, free`, `You pay for ${n}, we bring ${n + 1}`, 'Free', { color: PINK, bold: true });
  if (price.addons.length) {
    ensure(40); y += 4; text(price.addons.some((a) => a.category === 'extra') ? 'Add-ons and extras' : 'Add-ons', M, y, { font: 'B', size: 10.5, color: COBALT }); y += 18;
    for (const a of price.addons) {
      const sub = [a.category === 'extra' ? '' : a.vendor, a.quantity > 1 ? `${a.quantity} ×` + (a.category === 'extra' ? ' ' + sgd(a.cents / a.quantity) : '') : '', a.demo && !inv ? 'estimated price, confirmed in your final quote' : ''].filter(Boolean).join(' · ');
      item(a.name, sub, a.cents == null ? (inv ? 'Priced separately' : 'In final quote') : sgd(a.cents), { color: a.cents == null ? MUTED : INK });
    }
  }
  if (discount) item(q.gift === 'A' ? 'Store gift: $10 off your first party' : 'Capsule QR: $10 off your first party', 'For new customers, once per family', '-' + sgd(discount).replace('-', ''), { color: PINK, bold: true });
  if (q.friendSquishy) item((q.teamCode ? 'A gift from us: a free ' : 'Friend’s referral: a free ') + giftItemName(q.partyItem, plan) + ' for the birthday child', (q.partyItem === 'clicker' ? 'F' : 'Worth ' + sgd(GIFTS.B.worthCents) + ' · f') + 'irst party only, once we’ve checked the code', 'Free', { color: PINK, bold: true });
  if (q.partyGift) item('Launch party gift: 1 free ' + giftItemName(q.partyItem, plan), 'First party only' + (q.partyUntil ? ', link valid until ' + new Date(q.partyUntil).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Singapore' }) : ''), 'Free', { color: PINK, bold: true });
  if (q.gift === 'B') item('Store gift: ' + GIFTS.B.name.toLowerCase().replace(/^free/, 'a free'), 'Worth ' + sgd(GIFTS.B.worthCents) + ' · first party only', 'Free', { color: PINK, bold: true });

  // Total
  ensure(64); hline(y - 2); y += 26;
  text(inv ? 'Total' : 'Estimated total', M, y, { font: 'B', size: 13 });
  text(sgd(total) + (price.onQuote.length && !inv ? ' +' : ''), R, y + 2, { font: 'B', size: 20, align: 'right' });
  y += 22;
  // Revisions after a deposit: what's been paid and what's left
  if (q.paidCents) {
    text(inv ? 'Payments received, thank you' : 'Deposit received', M, y, { size: 10, color: [0.25, 0.27, 0.4] }); text('-' + sgd(q.paidCents), R, y, { size: 10, align: 'right' }); y += 16;
    text(inv ? (owing < 0 ? 'Paid over, to refund or credit' : 'Balance due') : 'Remaining balance', M, y, { font: 'B', size: 11 }); text(sgd(inv ? Math.abs(owing) : owing), R, y, { font: 'B', size: 11, align: 'right' }); y += 20;
  }
  const fine = [];
  if (q.revision) fine.push(`This revision replaces your booking only once you accept it${q.prevTotalCents != null ? `; until then your confirmed total stays ${sgd(q.prevTotalCents)}` : ''}.`);
  if (discount && !inv) fine.push(`Before the $10 off: ${sgd(price.totalCents)}.`);
  if (q.gift && q.giftBy && !inv) fine.push(`Your store gift is locked in: pay the deposit by ${longDate(q.giftBy)} to keep it. Your party can be any date.`);
  if (price.onQuote.length && !inv) fine.push(`Plus ${price.onQuote.map((a) => a.name).join(', ')}, priced in your final quote.`);
  if (price.addons.some((a) => a.demo) && !inv) fine.push('Partner prices marked as estimated are confirmed in your final quote.');
  if (!inv) fine.push('All prices in Singapore dollars.');
  if (fine.length) for (const l of wrapText(fine.join(' '), 'R', 8.5, R - M)) { text(l, M, y, { size: 8.5, color: MUTED }); y += 11; }

  // Notes
  ensure(inv ? 66 : 80); y += 12; hline(y); y += 24;
  text(!inv ? 'Important notes' : owing > 0 ? 'How to pay' : 'Thank you', M, y, { font: 'B', size: 11 }); y += 16;
  const notes = inv ? (owing > 0 ? (inv.payTo ? `${inv.payTo.replace(/\n+/g, ' · ')}. Please add ${inv.no} as the reference.` : `Please use the PayNow or bank details we send you on WhatsApp, with ${inv.no} as the reference.`) : 'Nothing more to pay. Thank you for celebrating with Confetti Club!')
    + ' This invoice replaces any earlier one for this booking.' : 'This quotation is not a confirmed booking or invoice. Your date, availability and final arrangements are subject to confirmation by Confetti Club. No payment is due on receiving this quotation. We’ll reach out on WhatsApp to confirm.';
  for (const l of wrapText(notes, 'R', 9, R - M)) { text(l, M, y, { size: 9, color: [0.25, 0.27, 0.4] }); y += 12.5; }

  // Footer on every page
  pages.forEach((p, i) => {
    ops = p;
    const clean = (s) => String(s || '').replace(/[^\x21-\x7e]/g, ''); // stray spaces or hidden characters in env values print as "?"
    const foot = ['Confetti Club', clean(q.contactEmail), clean(q.site).replace(/^https?:\/\//, '')].filter(Boolean).join('  ·  ');
    text(foot, M, A4[1] - 34, { size: 8, color: MUTED });
    text(`${quoteNo}  ·  Page ${i + 1} of ${pages.length}`, R, A4[1] - 34, { size: 8, color: MUTED, align: 'right' });
  });

  // Assemble the file
  const objs = [];
  const add = (body) => { objs.push(body); return objs.length; };
  const catalog = add(null), pagesId = add(null);
  const fR = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const fB = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const jpg = Buffer.from(LOGO.b64, 'base64');
  const logo = add({ dict: `<< /Type /XObject /Subtype /Image /Width ${LOGO.w} /Height ${LOGO.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>`, data: jpg });
  const kids = pages.map((p) => {
    const z = zlib.deflateSync(Buffer.from(p.join('\n'), 'latin1'));
    const content = add({ dict: `<< /Filter /FlateDecode /Length ${z.length} >>`, data: z });
    return add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${A4[0]} ${A4[1]}] /Resources << /Font << /FR ${fR} 0 R /FB ${fB} 0 R >> /XObject << /Logo ${logo} 0 R >> >> /Contents ${content} 0 R >>`);
  });
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${kids.map((k) => k + ' 0 R').join(' ')}] /Count ${kids.length} >>`;
  const info = add(`<< /Title ${pdfStr(`Confetti Club ${inv ? 'invoice' : 'quotation'} ` + quoteNo)} /Author (Confetti Club) /Producer (Confetti Club) >>`);

  const chunks = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let size = chunks[0].length; const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(size);
    const parts = typeof o === 'string' ? [Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, 'latin1')]
      : [Buffer.from(`${i + 1} 0 obj\n${o.dict}\nstream\n`, 'latin1'), o.data, Buffer.from('\nendstream\nendobj\n', 'latin1')];
    parts.forEach((b) => { chunks.push(b); size += b.length; });
  });
  const xref = ['xref', `0 ${objs.length + 1}`, '0000000000 65535 f ', ...offsets.map((o) => String(o).padStart(10, '0') + ' 00000 n ')].join('\n');
  chunks.push(Buffer.from(`${xref}\ntrailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${size}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(chunks);
}
