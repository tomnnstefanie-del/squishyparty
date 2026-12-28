// Booking administration: payments (a ledger with reversals), revisions (admin-only amendments), customer change
// requests and a history of who did what and when. Data lives next to lib/stats.js in the same Redis database:
//   cc:book (hash)       the confirmed booking: plan, unit prices (rates), lines and total of the current version
//   cc:contact:<ref>     contact details for revised quotations (expires after 400 days)
//   cc:pay:<ref>         payments: [{ id, kind: deposit|payment|reversal, cents, at, by, note, reverses, method, paidOn,
//                        bank: { cents, at, by, role, note } once someone has seen it in the bank account }]
//   cc:inv:<ref>         invoices, each a snapshot: [{ n, no, at, by, plan, price, dueCents, paidCents, reason, sentAt }]
//   cc:rev:<ref>         revisions: [{ n, status: draft|sent|applied|withdrawn, plan, price, ... }]
//   cc:chg:<ref>         customer change requests: [{ id, at, text, status: open|handled }]
//   cc:hist:<ref>        history, newest first: { at, by, what }
// Rules: a revision never touches the confirmed booking until the customer has accepted it and every affected vendor
// has re-confirmed; payments are never deleted, only reversed with a reason; refunds and cancellations stay manual.
// The one shortcut is adjustBooking: a change already agreed with a customer who has paid a deposit (more clickers on the
// day, extra time) goes straight onto the bill, with a new invoice. Before the day it can't touch partner vendors' items.
import crypto from 'node:crypto';
import { run, json, P, bump, log, vendorsOf, IN_HOUSE, statsConfigured } from './stats.js';
import { priceRequest, ratesOf, EXP_NAME, activityName, money, addonInfo, minSpendError, spendOf, MIN_SPEND } from './pricing.js';
import { dueOf, cleanCosts, staffCostOf } from './costs.js';
import { checkReward } from './rewards.js';

const now = () => new Date().toISOString();
const id = () => crypto.randomBytes(4).toString('hex');
export const cleanBy = (s) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);

export class BookingError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

/** Everything about one booking, for the admin API. */
export async function getFull(ref) {
  if (!statsConfigured()) throw new BookingError('The database isn’t connected.', 503);
  const [b, l, c, pay, rev, chg, hist, inv] = await run([['HGET', P + 'book', ref], ['HGET', P + 'life', ref], ['GET', P + 'contact:' + ref],
    ['GET', P + 'pay:' + ref], ['GET', P + 'rev:' + ref], ['GET', P + 'chg:' + ref], ['LRANGE', P + 'hist:' + ref, 0, 99], ['GET', P + 'inv:' + ref]]);
  const booking = json(b); if (!booking) throw new BookingError('That booking isn’t in the dashboard.', 404);
  return { booking, life: json(l) || {}, contact: json(c), payments: json(pay) || [], revisions: json(rev) || [], changes: json(chg) || [], invoices: json(inv) || [], history: (hist || []).map(json).filter(Boolean) };
}

export const paidCents = (payments) => payments.reduce((a, p) => a + p.cents, 0);
const reversedIds = (payments) => new Set(payments.filter((p) => p.kind === 'reversal').map((p) => p.reverses));
export const openRevision = (revisions) => revisions.find((r) => r.status === 'draft' || r.status === 'sent') || null;

/** Keeps the stage ticks (deposit paid, paid in full) in line with the ledger and the confirmed total. */
function syncLife(life, booking, payments) {
  const net = paidCents(payments), t = now();
  if (net > 0) { life.confirmed = life.confirmed || t; if (!life.contacted) life.contacted = t; } else { delete life.confirmed; delete life.paid; }
  if (net > 0 && net >= dueOf(booking)) life.paid = life.paid || t; else delete life.paid;
  return life;
}

async function save(ref, parts, by, what, event) {
  const cmds = [];
  if (parts.booking) cmds.push(['HSET', P + 'book', ref, JSON.stringify(parts.booking)]);
  if (parts.life) cmds.push(['HSET', P + 'life', ref, JSON.stringify(parts.life)]);
  if (parts.payments) cmds.push(['SET', P + 'pay:' + ref, JSON.stringify(parts.payments)]);
  if (parts.revisions) cmds.push(['SET', P + 'rev:' + ref, JSON.stringify(parts.revisions)]);
  if (parts.invoices) cmds.push(['SET', P + 'inv:' + ref, JSON.stringify(parts.invoices)]);
  if (parts.changes) cmds.push(['SET', P + 'chg:' + ref, JSON.stringify(parts.changes)]);
  cmds.push(['LPUSH', P + 'hist:' + ref, JSON.stringify({ at: now(), by: by || '—', what })], ['LTRIM', P + 'hist:' + ref, 0, 299]);
  if (event) cmds.push(...log({ ...event, ref }));
  await run(cmds);
}

// ---------------------------------------------------------------- payments
/** kind: 'deposit' (secures the date) or 'payment' (any later amount, e.g. the balance). */
export const METHODS = { paynow: 'PayNow', bank: 'Bank transfer', cash: 'Cash', card: 'Card', other: 'Other' };
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); // Singapore date
export async function addPayment(ref, { kind, cents, by, note, method, paidOn }) {
  by = cleanBy(by); if (!by) throw new BookingError('Please add your name, for the record.');
  if (!['deposit', 'payment'].includes(kind)) throw new BookingError('Choose deposit or payment.');
  if (!Number.isInteger(cents) || cents <= 0 || cents > 10_000_000) throw new BookingError('Enter the amount received, e.g. 150.00.');
  const f = await getFull(ref), { booking, life, payments } = f;
  if (life.lost) throw new BookingError('This booking is marked “Didn’t book”. Undo that first.', 409);
  const waiting = (booking.vendors || []).filter((v) => !(life.vendors || {})[v.name]).map((v) => v.name);
  if (kind === 'deposit' && waiting.length) throw new BookingError(`${waiting.join(' and ')} ${waiting.length > 1 ? 'haven’t' : 'hasn’t'} confirmed yet. Confirm every vendor before the deposit.`, 409);
  if (kind === 'payment' && paidCents(payments) <= 0) throw new BookingError('Record the deposit first.', 409);
  // The same amount twice within 5 minutes is nearly always a double tap (it understates the balance)
  const undone = reversedIds(payments), twin = payments.find((p) => p.kind === kind && p.cents === cents && !undone.has(p.id) && Date.now() - Date.parse(p.at) < 5 * 60e3);
  if (twin) throw new BookingError(`A ${kind} of ${money(cents)} was already recorded by ${twin.by} a moment ago. If this really is a second one, record it again in 5 minutes.`, 409);
  if (paidOn && (!/^\d{4}-\d\d-\d\d$/.test(String(paidOn)) || Number.isNaN(Date.parse(paidOn)) || paidOn > today())) throw new BookingError('Check the date it was paid: it can’t be in the future.');
  const entry = { id: id(), kind, cents, at: now(), by, note: String(note || '').slice(0, 200), ...(METHODS[method] ? { method } : {}), ...(paidOn ? { paidOn } : {}) };
  payments.push(entry);
  syncLife(life, booking, payments);
  await save(ref, { payments, life }, by, `${kind === 'deposit' ? 'Deposit' : 'Payment'} received: ${money(cents)}${entry.note ? ` (${entry.note})` : ''}`, { type: kind === 'deposit' ? 'confirmed' : (life.paid ? 'paid' : 'payment') });
  await run(bump(kind === 'deposit' ? 'confirmed' : 'payment'));
  await checkReward(booking, life); // a friend's booking paid in full: the family who referred them is owed a reward
  return { entry, paidCents: paidCents(payments), balanceCents: dueOf(booking) - paidCents(payments), life };
}

/** Someone (usually the accountant) has seen this payment in the bank account, for `cents`. undo takes the tick off. Both are logged. */
export async function bankTick(ref, { paymentId, cents, note, undo, by, role }) {
  by = cleanBy(by); if (!by) throw new BookingError('Please add your name, for the record.');
  const { payments } = await getFull(ref), p = payments.find((x) => x.id === paymentId && x.kind !== 'reversal');
  if (!p) throw new BookingError('That payment wasn’t found.', 404);
  if (undo) {
    if (!p.bank) throw new BookingError('That payment isn’t ticked.', 409);
    const was = p.bank; delete p.bank;
    await save(ref, { payments }, by, `Took the bank tick off ${money(p.cents)} (was ticked by ${was.by})`);
    return p;
  }
  if (reversedIds(payments).has(p.id)) throw new BookingError('That payment was reversed, so there’s nothing to tick.', 409);
  if (p.bank) throw new BookingError(`Already ticked by ${p.bank.by}.`, 409);
  if (cents == null) cents = p.cents;
  if (!Number.isInteger(cents) || cents < 0 || cents > 10_000_000) throw new BookingError('Enter the amount that reached the bank, e.g. 150.00.');
  note = String(note || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
  p.bank = { cents, at: now(), by, role: role === 'accountant' ? 'accountant' : 'team', ...(note ? { note } : {}) };
  await save(ref, { payments }, by, `Seen in the bank: ${money(cents)}${cents === p.cents ? '' : `, recorded as ${money(p.cents)}`}${note ? ` (${note})` : ''}`);
  return p;
}

/** What this party cost us: people and hours, other costs, and the real kit or partner cost if it's not the usual one. */
export async function saveCosts(ref, { costs, by }) {
  by = cleanBy(by); if (!by) throw new BookingError('Please add your name, for the record.');
  const { booking } = await getFull(ref), r = cleanCosts(costs); if (r.error) throw new BookingError(r.error);
  booking.costs = { ...r.costs, at: now(), by };
  const other = r.costs.other.reduce((a, o) => a + o.cents, 0);
  await save(ref, { booking }, by, `Costs saved: manpower ${money(staffCostOf(r.costs.staff))} (${r.costs.staff.length} people), other ${money(other)}`);
  return booking.costs;
}

/** A payment recorded by mistake is reversed (never deleted), with a reason. */
export async function reversePayment(ref, { paymentId, reason, by }) {
  by = cleanBy(by); if (!by) throw new BookingError('Please add your name, for the record.');
  reason = String(reason || '').trim().slice(0, 200); if (reason.length < 3) throw new BookingError('Please give a reason for the reversal.');
  const f = await getFull(ref), { booking, life, payments } = f;
  const orig = payments.find((p) => p.id === paymentId && p.kind !== 'reversal');
  if (!orig) throw new BookingError('That payment wasn’t found.', 404);
  if (reversedIds(payments).has(orig.id)) throw new BookingError('That payment is already reversed.', 409);
  payments.push({ id: id(), kind: 'reversal', reverses: orig.id, cents: -orig.cents, at: now(), by, note: reason });
  syncLife(life, booking, payments);
  await save(ref, { payments, life }, by, `Reversed ${orig.kind} of ${money(orig.cents)} from ${orig.at.slice(0, 10)}: ${reason}`, { type: 'undo', what: 'payment reversed' });
  await checkReward(booking, life); // an unsent reward is voided if the booking is no longer paid in full
  return { paidCents: paidCents(payments), life };
}

// ---------------------------------------------------------------- revisions
function describe(plan) {
  return { participants: plan.participants, date: plan.date, time: `${plan.start}–${plan.end}`, experience: activityName(plan), wax: plan.wax ? 'yes' : 'no', clicker: plan.clicker ? `${plan.clicker} keys` : 'none' };
}
const addonMap = (price) => Object.fromEntries(price.addons.map((a) => [a.id, { ...a }]));

/** What changed between two versions, in plain words, and which vendors must re-confirm or be told to cancel. */
export function compare(oldPlan, oldPrice, newPlan, newPrice) {
  const o = describe(oldPlan), n = describe(newPlan), lines = [];
  const label = { participants: 'Participants', date: 'Date', time: 'Time', experience: 'Squishy DIY', wax: 'Wax Cracking', clicker: 'Clicker size' };
  for (const k of Object.keys(label)) if (String(o[k]) !== String(n[k])) lines.push(`${label[k]}: ${o[k]} → ${n[k]}`);
  const oa = addonMap(oldPrice), na = addonMap(newPrice);
  // The older single extra charge is now one of the agreed lines: the same words are the same line
  const was = oa['extra-charge'], same = was && 'x:' + was.name; if (was && !na['extra-charge'] && na[same]) { oa[same] = was; delete oa['extra-charge']; }
  for (const k of Object.keys(oa)) if (!na[k]) lines.push(`Removed: ${oa[k].name} (${oa[k].vendor})`);
  for (const k of Object.keys(na)) if (!oa[k]) lines.push(`Added: ${na[k].name} (${na[k].vendor})`);
  for (const k of Object.keys(na)) if (oa[k] && oa[k].quantity !== na[k].quantity) lines.push(`${na[k].name}: ${oa[k].quantity} → ${na[k].quantity}`);
  for (const k of Object.keys(na)) if (oa[k] && k === 'extra-charge' && (oa[k].cents !== na[k].cents || oa[k].name !== na[k].name)) lines.push(`Extra charge: ${oa[k].name} ${money(oa[k].cents)} → ${na[k].name} ${money(na[k].cents)}`);
  for (const k of Object.keys(na)) if (k.startsWith('x:') && oa[k] && oa[k].quantity === na[k].quantity && oa[k].cents !== na[k].cents) lines.push(`${na[k].name}: ${money(oa[k].cents)} → ${money(na[k].cents)}`);
  const ot = oldPrice.topUpCents || 0, nt = newPrice.topUpCents || 0;
  if (ot !== nt) lines.push(`Minimum spend top-up: ${ot ? money(ot) : 'none'} → ${nt ? money(nt) : 'none'}`);
  const whenChanged = o.date !== n.date || o.time !== n.time;
  const vendors = new Map();
  const touched = (a) => a.vendor !== IN_HOUSE;
  for (const k of Object.keys(na)) if (touched(na[k]) && (whenChanged || !oa[k] || oa[k].quantity !== na[k].quantity)) vendors.set(na[k].vendor, 'confirm');
  for (const k of Object.keys(oa)) if (touched(oa[k]) && !na[k] && !vendors.has(oa[k].vendor)) {
    const stillUsed = Object.values(na).some((a) => a.vendor === oa[k].vendor);
    vendors.set(oa[k].vendor, stillUsed ? 'confirm' : 'cancel');
  }
  return { lines, vendors: [...vendors].map(([name, action]) => ({ name, action })) };
}

/**
 * A draft revision from the dashboard. planIn: { participants, date, start, end, experience, wax, addons[] }.
 * validate: lib/validate.js's validateRequest, passed in so this file stays free of request parsing.
 */
export async function createRevision(ref, { planIn, by, note }, validate) {
  by = cleanBy(by); if (!by) throw new BookingError('Please add your name, for the record.');
  const f = await getFull(ref), { booking, revisions } = f;
  const { plan, price, diff } = draft(f, planIn, validate);
  const rev = { n: nextVersion(booking, revisions),
    status: 'draft', createdAt: now(), createdBy: by, note: String(note || '').slice(0, 300), plan, price, totalCents: price.totalCents,
    prevTotalCents: booking.totalCents, diff: diff.lines, vendors: diff.vendors.map((x) => ({ ...x, done: null })), accepted: null };
  revisions.push(rev);
  await save(ref, { revisions }, by, `Drafted revision R${rev.n}: ${diff.lines.join('; ')} (total ${money(booking.totalCents)} → ${money(price.totalCents)})`, { type: 'revision', what: `R${rev.n} drafted` });
  return rev;
}
// R2, R3…: one higher than the confirmed version and every revision so far (withdrawn ones keep their number)
const nextVersion = (booking, revisions) => Math.max((booking.version || 1) + 1, ...revisions.map((r) => r.n + 1));

/** Extra lines agreed with the customer: [{ label, qty, cents (each; below zero is money off) }]. */
export const AGREED = 'Agreed price adjustment';
function cleanExtras(list) {
  const out = [];
  for (const x of (Array.isArray(list) ? list : []).slice(0, 15)) {
    const label = String((x && x.label) || '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 60), qty = x && x.qty == null ? 1 : Number(x && x.qty);
    if (label.length < 3) throw new BookingError('Say what each extra line is for, e.g. “9-key clicker, added on the day”.');
    if (!Number.isInteger(qty) || qty < 1 || qty > 200) throw new BookingError(`Check the number for “${label}”.`);
    if (!Number.isInteger(x.cents) || x.cents === 0 || Math.abs(x.cents) > 1_000_000) throw new BookingError(`Enter a price for “${label}”, e.g. 21.00.`);
    if (out.some((o) => o.label === label)) throw new BookingError(`“${label}” is there twice. Use one line with the total number.`);
    out.push({ label, qty, cents: x.cents });
  }
  return out;
}

/** Works out a changed booking: the plan, its price (items already quoted keep their price) and what's different. */
function draft(f, planIn, validate) {
  const { booking, life, contact, revisions } = f;
  if (life.lost) throw new BookingError('This booking is marked “Didn’t book”.', 409);
  if (!booking.plan || !booking.lines) throw new BookingError('This booking was sent before changes were possible here.', 409);
  if (openRevision(revisions)) throw new BookingError(`Revision R${openRevision(revisions).n} is still open. Send, apply or withdraw it first.`, 409);
  if (!contact) throw new BookingError('This booking’s contact details have expired, so a revised quotation can’t be sent.', 409);
  const c = contact;
  const v = validate({ v: 1, plan: { activity: (booking.plan && booking.plan.activity) || undefined, clicker: (booking.plan && booking.plan.clicker) || 0, ...planIn, custom: {} }, consent: true, website: '', bookingFor: c.bookingFor,
    contact: { parentName: c.parentName, phone: '+' + c.phone, phoneCountry: c.phoneCountry || 'SG', email: c.email, venueName: c.venueName, address: c.address, postalCode: c.postalCode,
      companyName: c.companyName, companyUen: c.companyUen, billingEmail: c.billingEmail, billingContact: c.billingContact, poRef: c.poRef, billingNotes: c.billingNotes, notes: '' } }, { revisionOf: booking });
  const plan = { participants: v.plan.participants, activity: v.plan.activity, experience: v.plan.experience, wax: !!v.plan.wax, clicker: v.plan.clicker || 0, addons: v.plan.addons, date: v.plan.date, start: v.plan.start, end: v.plan.end };
  // One-off charge we've agreed with the customer, e.g. "Extra 30 minutes" $50. Never accepted from the public form.
  const x = planIn.extra;
  if (x && (x.cents || String(x.label || '').trim())) {
    const label = String(x.label || '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 60);
    if (label.length < 3) throw new BookingError('Say what the extra charge is for, e.g. “Extra 30 minutes”.');
    if (!Number.isInteger(x.cents) || x.cents <= 0 || x.cents > 1_000_000) throw new BookingError('Enter the extra charge amount, e.g. 50.00.');
    plan.extra = { label, cents: x.cents };
  }
  plan.extras = planIn.extras !== undefined ? cleanExtras(planIn.extras) : booking.plan.extras || []; if (!plan.extras.length) delete plan.extras;
  // Unit prices already quoted are kept; another clicker size is another product, at today's price
  const rates = booking.rates ? { ...booking.rates, clicker: plan.clicker === booking.plan.clicker ? booking.rates.clicker : null } : undefined;
  // The $500 minimum spend: a revision that falls below it is topped up. Bookings made before the rule (already under it) aren't.
  if (!(booking.lines && spendOf(booking.lines) < MIN_SPEND) && minSpendError(plan, rates)) plan.topUp = true;
  let price = priceRequest(plan, rates);
  // “Make the total exactly …”: the difference becomes its own line, so the bill still adds up
  if (planIn.finalCents != null) {
    if (!Number.isInteger(planIn.finalCents) || planIn.finalCents < 0 || planIn.finalCents > 10_000_000) throw new BookingError('Enter the final total, e.g. 1500.00.');
    plan.extras = (plan.extras || []).filter((e) => e.label !== AGREED); price = priceRequest(plan, rates);
    const gap = planIn.finalCents + (booking.discountCents || 0) - price.totalCents;
    if (gap) plan.extras.push({ label: AGREED, qty: 1, cents: gap }); if (!plan.extras.length) delete plan.extras;
    price = priceRequest(plan, rates);
  }
  if (price.totalCents < (booking.discountCents || 0)) throw new BookingError('The total can’t go below $0.');
  const diff = compare(booking.plan, booking.lines, plan, price);
  if (!diff.lines.length) throw new BookingError('Nothing has changed from the confirmed booking.');
  return { plan, price, diff };
}

/** Replaces the confirmed booking with this version. done(vendor name) = when that vendor (re-)confirmed, if they did. */
function applyVersion(f, n, p, price, done) {
  const { booking, life } = f, keepRates = booking.rates || ratesOf(booking.plan), newRates = ratesOf(p);
  Object.assign(booking, {
    version: n, plan: p, lines: price, totalCents: price.totalCents, participants: p.participants, date: p.date, start: p.start, end: p.end,
    experience: activityName(p), wax: p.wax, addons: price.addons.length, vendors: vendorsOf(price),
    onQuote: price.onQuote.map((a) => a.name), inHouse: price.addons.filter((a) => a.vendor === IN_HOUSE).map((a) => a.name),
    // unit prices: keep the ones already quoted, add today's for new items
    rates: { ...newRates, ...keepRates, clicker: p.clicker === booking.plan.clicker && keepRates.clicker != null ? keepRates.clicker : newRates.clicker, exp: { ...newRates.exp, ...keepRates.exp }, addons: { ...newRates.addons, ...keepRates.addons } },
  });
  const lv = {}, before = life.vendors || {};
  for (const vd of booking.vendors) { const at = done(vd.name) || before[vd.name]; if (at) lv[vd.name] = at; }
  life.vendors = lv;
  syncLife(life, booking, f.payments);
}

const snapshot = (f, by, reason) => {
  const { booking, invoices, payments } = f, n = invoices.length ? invoices.at(-1).n + 1 : 1;
  return { n, no: `INV-${booking.ref.replace(/^SP-/, '')}-${n}`, at: now(), by, reason: String(reason || '').slice(0, 300), version: booking.version || 1, plan: booking.plan, price: booking.lines,
    discountCents: booking.discountCents || 0, dueCents: dueOf(booking), paidCents: paidCents(payments) };
};

/**
 * A change already agreed with the customer, e.g. 3 more clickers on the day: the bill is updated at once and a new
 * invoice is made. preview: only works it out, nothing is saved. Needs a deposit; before the day, changes that touch a
 * partner vendor's items go through a revision instead, so the vendor is asked again.
 */
export async function adjustBooking(ref, { planIn, by, note, preview }, validate) {
  by = cleanBy(by); if (!by && !preview) throw new BookingError('Please add your name, for the record.');
  const f = await getFull(ref), { booking, life, revisions, payments } = f;
  if (!life.confirmed) throw new BookingError('Record the deposit first, or send a revised quotation instead.', 409);
  const { plan, price, diff } = draft(f, planIn, validate), dueCents = price.totalCents - (booking.discountCents || 0);
  if (diff.vendors.length && booking.date > today()) throw new BookingError(`This changes something for ${diff.vendors.map((v) => v.name).join(' and ')}, so please send a revised quotation and ask them again.`, 409);
  if (preview) return { diff: diff.lines, dueCents, prevDueCents: dueOf(booking), balanceCents: dueCents - paidCents(payments), unpriced: price.onQuote.map((a) => a.name) };
  const t = now(), prev = booking.totalCents, n = nextVersion(booking, revisions);
  revisions.push({ n, kind: 'agreed', status: 'applied', createdAt: t, createdBy: by, note: String(note || '').slice(0, 300), plan, price, totalCents: price.totalCents, prevTotalCents: prev,
    diff: diff.lines, vendors: diff.vendors.map((x) => ({ ...x, done: { at: t, by } })), accepted: { at: t, by }, appliedAt: t, appliedBy: by });
  applyVersion(f, n, plan, price, (name) => (diff.vendors.some((v) => v.name === name) ? t : null));
  const invoice = snapshot(f, by, note || diff.lines.join('; ')); f.invoices.push(invoice);
  await save(ref, { booking, life, revisions, invoices: f.invoices }, by, `Bill updated (agreed with the customer): ${diff.lines.join('; ')} (total ${money(prev)} → ${money(price.totalCents)}). Invoice ${invoice.no} made`, { type: 'revision', what: 'bill updated' });
  await checkReward(booking, life);
  return { invoice, diff: diff.lines, prevDueCents: prev - (booking.discountCents || 0) };
}

/** An invoice of the bill as it stands now, e.g. after a payment. */
export async function createInvoice(ref, { by, note }) {
  by = cleanBy(by); if (!by) throw new BookingError('Please add your name, for the record.');
  const f = await getFull(ref);
  if (f.life.lost) throw new BookingError('This booking is marked “Didn’t book”.', 409);
  if (!f.booking.plan || !f.booking.lines) throw new BookingError('This booking was sent before invoices were possible here.', 409);
  const invoice = snapshot(f, by, note); f.invoices.push(invoice);
  await save(ref, { invoices: f.invoices }, by, `Invoice ${invoice.no} made: total ${money(invoice.dueCents)}, received ${money(invoice.paidCents)}`);
  return invoice;
}
export async function markInvoiceSent(ref, n, by, to) {
  const { invoices } = await getFull(ref), v = invoices.find((x) => x.n === n); if (!v) throw new BookingError('That invoice wasn’t found.', 404);
  v.sentAt = now(); v.sentBy = by; await save(ref, { invoices }, by, `Emailed invoice ${v.no} to the ${to}`); return v;
}

/**
 * Moves an open revision along: send (after review), accept (customer said yes), vendor (a vendor re-confirmed or was
 * told), apply (replaces the confirmed booking), withdraw (with a reason), discard (a draft that was never sent).
 * agree: the customer said yes, so accept + apply + make the new invoice in one go. A draft they already agreed to
 * (on WhatsApp, say) needn't be emailed first, but like adjustBooking it needs a deposit. Vendors still come first.
 */
export async function stepRevision(ref, { n, step, vendor, reason, by }) {
  by = cleanBy(by); if (!by) throw new BookingError('Please add your name, for the record.');
  const f = await getFull(ref), { booking, life, revisions } = f;
  const rev = revisions.find((r) => r.n === n); if (!rev) throw new BookingError('That revision wasn’t found.', 404);
  const open = rev.status === 'draft' || rev.status === 'sent';
  if (!open) throw new BookingError(`Revision R${n} is already ${rev.status}.`, 409);
  let what;
  if (step === 'discard') {
    if (rev.status !== 'draft') throw new BookingError('Only a draft can be discarded; withdraw a sent revision instead.', 409);
    revisions.splice(revisions.indexOf(rev), 1); what = `Discarded draft R${n}`;
  } else if (step === 'send') {
    if (rev.status !== 'draft') throw new BookingError('This revision was already sent.', 409);
    rev.status = 'sent'; rev.sentAt = now(); rev.sentBy = by; what = `Sent revised quotation R${n} (${money(rev.totalCents)}), pending customer acceptance`;
  } else if (step === 'accept') {
    if (rev.status !== 'sent') throw new BookingError('Send the revised quotation first.', 409);
    rev.accepted = { at: now(), by }; what = `Customer accepted R${n}`;
  } else if (step === 'agree') {
    if (rev.status === 'draft' && !life.confirmed) throw new BookingError('Record the first payment before this, or email the quotation for them to accept.', 409);
    if (rev.status === 'draft' && booking.date <= today()) for (const v of rev.vendors) v.done = v.done || { at: now(), by }; // on the day or after, as in adjustBooking
    const waiting = rev.vendors.filter((x) => !x.done).map((x) => x.name);
    if (waiting.length) throw new BookingError(rev.status === 'draft' ? `This changes something for ${waiting.join(' and ')}, so email the quotation and ask them again first.` : `Waiting for ${waiting.join(' and ')}.`, 409);
    const t = now(), prevTotal = booking.totalCents; rev.accepted = rev.accepted || { at: t, by };
    applyVersion(f, n, rev.plan, rev.price, (name) => { const r = rev.vendors.find((x) => x.name === name); return r && r.done ? r.done.at : null; });
    Object.assign(rev, { status: 'applied', appliedAt: t, appliedBy: by });
    const invoice = snapshot(f, by, rev.note || rev.diff.join('; ')); f.invoices.push(invoice);
    await save(ref, { booking, life, revisions, invoices: f.invoices }, by, `Customer agreed to R${n}: the bill is now ${money(rev.price.totalCents)} (was ${money(prevTotal)}). Invoice ${invoice.no} made`, { type: 'revision', what: `R${n} applied` });
    await checkReward(booking, life);
    return { ...rev, invoice };
  } else if (step === 'vendor') {
    const v = rev.vendors.find((x) => x.name === vendor); if (!v) throw new BookingError('That vendor isn’t part of this revision.', 404);
    if (rev.status !== 'sent') throw new BookingError('Send the revised quotation first.', 409);
    v.done = { at: now(), by }; what = `${v.name} ${v.action === 'cancel' ? 'told about the cancellation' : 're-confirmed'} for R${n}`;
  } else if (step === 'withdraw') {
    reason = String(reason || '').trim().slice(0, 200); if (reason.length < 3) throw new BookingError('Please give a reason, e.g. “customer kept the original booking”.');
    rev.status = 'withdrawn'; rev.withdrawn = { at: now(), by, reason }; what = `Withdrew R${n}: ${reason}`;
  } else if (step === 'apply') {
    if (rev.status !== 'sent' || !rev.accepted) throw new BookingError('The customer hasn’t accepted this revision yet.', 409);
    const waiting = rev.vendors.filter((x) => !x.done).map((x) => x.name);
    if (waiting.length) throw new BookingError(`Waiting for ${waiting.join(' and ')}.`, 409);
    // Replace the confirmed booking with this version
    const price = rev.price, prevTotal = booking.totalCents;
    applyVersion(f, n, rev.plan, price, (name) => { const r = rev.vendors.find((x) => x.name === name); return r && r.done ? r.done.at : null; });
    rev.status = 'applied'; rev.appliedAt = now(); rev.appliedBy = by;
    what = `Applied R${n}: the confirmed booking is now ${money(price.totalCents)} (was ${money(prevTotal)})`;
    await save(ref, { booking, life, revisions }, by, what, { type: 'revision', what: `R${n} applied` });
    await checkReward(booking, life);
    return rev;
  } else throw new BookingError('Unknown step.');
  await save(ref, { revisions }, by, what, { type: 'revision', what: `R${n} ${step}` });
  return rev;
}

// ---------------------------------------------------------------- customer change requests
export async function addChangeRequest(ref, text) {
  const f = await getFull(ref);
  const entry = { id: id(), at: now(), text: String(text).slice(0, 1000), status: 'open' };
  f.changes.push(entry);
  await save(ref, { changes: f.changes }, 'Customer', 'Customer asked for a change', { type: 'change' });
  return { entry, booking: f.booking };
}

export async function handleChange(ref, { changeId, by }) {
  by = cleanBy(by); if (!by) throw new BookingError('Please add your name, for the record.');
  const f = await getFull(ref), c = f.changes.find((x) => x.id === changeId);
  if (!c) throw new BookingError('That change request wasn’t found.', 404);
  c.status = 'handled'; c.handled = { at: now(), by };
  await save(ref, { changes: f.changes }, by, 'Marked the customer’s change request as handled');
  return c;
}

/** For the dashboard list: amounts, open revision and change requests per booking, in one database round trip. */
export async function extrasFor(refs) {
  if (!refs.length) return {};
  const res = await run(refs.flatMap((r) => [['GET', P + 'pay:' + r], ['GET', P + 'rev:' + r], ['GET', P + 'chg:' + r], ['LRANGE', P + 'hist:' + r, 0, 49]]));
  const out = {};
  refs.forEach((r, i) => {
    const payments = json(res[i * 4]) || [], revisions = json(res[i * 4 + 1]) || [], changes = json(res[i * 4 + 2]) || [];
    const rev = reversedIds(payments);
    out[r] = { payments: payments.map((p) => ({ ...p, reversed: rev.has(p.id) })), paidCents: paidCents(payments), revisions, changes, history: (res[i * 4 + 3] || []).map(json).filter(Boolean) };
  });
  return out;
}

export { addonInfo };
