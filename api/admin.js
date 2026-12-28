// /api/admin  (Authorization: Bearer <ADMIN_PASSWORD>): the private dashboard at /admin.html.
//   GET                                                   -> the numbers, bookings and the add-on list for amendments
//   POST { action: 'mark' | 'undo', ref, status }         -> contacted / lost / vendor n (payments use the ledger below)
//   POST { action: 'reset-counts', confirm: 'RESET', by } -> clear test scans, link opens, visits and store-gift counts
//   POST { action: 'digest' }                              -> send the to-do list to Telegram now
//   POST { action: 'payment', ref, kind, cents, by, note } -> record a deposit or payment received
//   POST { action: 'reverse', ref, paymentId, reason, by } -> reverse a payment recorded by mistake (never deleted)
//   POST { action: 'revise', ref, plan, by, note }         -> draft a revision (admin only; priced on the server)
//   POST { action: 'revision', ref, n, step, vendor, reason, by } -> send (emails R-n) / accept / vendor / apply / withdraw / discard
//   POST { action: 'change-handled', ref, changeId, by }   -> a customer's change request has been dealt with
//   POST { action: 'reward', ref (the friend's booking), step: 'sent' | 'redeemed', by } -> referral reward voucher
//   POST { action: 'delete', ref, confirm (= ref), by }     -> remove a booking for good (test bookings): lib/stats.js deleteBooking
//   POST { action: 'adjust', ref, plan, note, by, preview } -> a change already agreed (e.g. on the day): updates the bill, makes an
//                                                            invoice and posts it to Telegram. preview only works it out
//   POST { action: 'invoice' | 'invoice-pdf' | 'invoice-send', ref, n, by } -> make one / the PDF / email it to the customer
//   POST { action: 'costs', ref, costs, by }               -> what this party cost us (manpower, other)
//   POST { action: 'bank', ref, paymentId, cents, note, undo, by } -> seen in the bank account (the accountant's tick)
//   POST { action: 'settings', settings, keys, reason, by } -> costs and targets for the scorecard (lib/scorecard.js); targets
//                                                            are fixed while the pilot runs, so a change then needs a reason
// ADMIN_PASSWORD is a Vercel environment variable (12+ characters); without it the dashboard stays locked.
// ACCOUNTANT_PASSWORD (optional, 12+ characters, different): opens only the Payments page. It can tick payments as seen in
// the bank, nothing else: no phone numbers, emails, addresses, invoice PDFs, costs or profit.
// Wrong passwords are counted per address in the database (10 per 15 minutes), so guessing is slow on every instance.
import crypto from 'node:crypto';
import { clientIp, limiter, fail, HttpError, readJson, assertSameOrigin } from '../lib/http.js';
import { readStats, markStatus, tooManyFailures, validStatus, saveSettings, deleteBooking, resetCounts, createTeamCode, deleteTeamCode, setTeamCodeUntil } from '../lib/stats.js';
import { addPayment, reversePayment, createRevision, stepRevision, handleChange, getFull, paidCents, bankTick, saveCosts, adjustBooking, createInvoice, markInvoiceSent, cleanBy, BookingError } from '../lib/bookings.js';
import { validateRequest } from '../lib/validate.js';
import { CLICKER_SIZES, ADDON_LIST, EXP_NAME, activityName } from '../lib/pricing.js';
import { quotePdf } from '../lib/quote-pdf.js';
import { sendMail, mailConfigured } from '../lib/mail.js';
import { revisedQuotationEmail, invoiceEmail } from '../lib/emails.js';
import { run, json, P } from '../lib/stats.js';
import { hasExtraSet } from '../lib/costs.js';
import { sendTelegram, sendTelegramDocument } from '../lib/telegram.js';
import { sendDigest } from './digest.js';
import { stepReward, listRewards } from '../lib/rewards.js';
import { isTeamCode } from '../lib/referral.js';
import { statusLink } from '../lib/status-link.js';

const rateLimited = limiter(240, 10 * 60 * 1000); // per instance, on top of the shared lockout; ticking off a month of payments is many small requests
const REF = /^SP-\d{6}-[0-9A-F]{4}$/;
const same = (a, b) => { const h = (s) => crypto.createHash('sha256').update(String(s)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const dollars = (c) => '$' + (c / 100).toFixed(2);

/** Emails the revised quotation R-n and posts a copy to Telegram; only then is the revision marked as sent. */
async function sendRevision(ref, n, by) {
  by = cleanBy(by); if (!by) throw new BookingError('Please add your name, for the record.');
  const f = await getFull(ref), rev = f.revisions.find((r) => r.n === n);
  if (!rev || rev.status !== 'draft') throw new BookingError('Only a draft revision can be sent.', 409);
  if (!f.contact) throw new BookingError('This booking’s contact details have expired.', 409);
  if (!mailConfigured()) throw new BookingError('Email isn’t set up, so the revised quotation can’t be sent.', 503);
  const site = (process.env.SITE_URL || 'https://confetticlub.vercel.app').replace(/\/$/, '');
  const paid = paidCents(f.payments), c = f.contact, discount = f.booking.discountCents || 0;
  const pdf = quotePdf({ ref, issued: new Date(), plan: rev.plan, contact: c, price: rev.price, bookingFor: c.bookingFor, discountCents: discount, friendSquishy: !!f.booking.friendSquishy, extraSet: hasExtraSet(f.booking), teamCode: isTeamCode(f.booking.code), partyGift: !!f.booking.partyGift, partyItem: f.booking.partyItem || '', gift: f.booking.gift || '', giftBy: f.booking.giftBy || '',
    detailed: !!(c.corporate && c.corporate.detailed), experienceName: activityName(rev.plan), revision: n, paidCents: paid, prevTotalCents: rev.prevTotalCents,
    contactEmail: process.env.MAIL_REPLY_TO || process.env.SMTP_USER || '', site });
  const filename = `Confetti-Club-Quotation-Q-${ref}-R${n}.pdf`;
  if (c.email) await sendMail({ to: c.email, ...revisedQuotationEmail({ ref, n, plan: rev.plan, contact: c, totalCents: rev.totalCents - discount, prevTotalCents: rev.prevTotalCents, paidCents: paid, diff: rev.diff, pdf, filename }) });
  const token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID, apiBase = process.env.TELEGRAM_API_BASE || undefined;
  if (token && chatId) {
    try {
      await sendTelegram({ token, chatId, apiBase, text: `✏️ <b>Revised quotation R${n} sent</b> · <code>${ref}</code> by ${esc(by)}\n${rev.diff.map((d) => '• ' + esc(d)).join('\n')}\nTotal ${dollars(rev.prevTotalCents)} → <b>${dollars(rev.totalCents)}</b>${paid ? `, deposit received ${dollars(paid)}` : ''}\n⏳ Pending customer acceptance${rev.vendors.length ? ' and ' + rev.vendors.map((v) => esc(v.name)).join(', ') : ''}. The booking stays as it is until you apply R${n} on the dashboard.` });
      await sendTelegramDocument({ token, chatId, apiBase, data: pdf, filename, caption: `${ref} · revised quotation R${n}, emailed to the customer` });
    } catch (e) { console.error('[admin] telegram copy of revision failed', e.message); }
  }
  return stepRevision(ref, { n, step: 'send', by });
}

/** The PDF of a stored invoice. The bill is the snapshot from when it was made; the address comes from the contact details. */
async function invoicePdf(ref, n) {
  const f = await getFull(ref), v = f.invoices.find((x) => x.n === n), c = f.contact;
  if (!v) throw new BookingError('That invoice wasn’t found.', 404);
  if (!c) throw new BookingError('This booking’s contact details have expired, so the invoice can’t be made again. The copy in Telegram still works.', 409);
  const payTo = (json((await run([['GET', P + 'settings']]))[0]) || {}).payTo || '', b = f.booking;
  const pdf = quotePdf({ ref, issued: new Date(v.at), plan: v.plan, contact: c, price: v.price, bookingFor: c.bookingFor, discountCents: v.discountCents, friendSquishy: !!b.friendSquishy, teamCode: isTeamCode(b.code), partyGift: !!b.partyGift, partyItem: b.partyItem || '', gift: b.gift || '',
    detailed: !!(c.corporate && c.corporate.detailed), experienceName: activityName(v.plan), paidCents: v.paidCents, invoice: { no: v.no, payTo }, contactEmail: process.env.MAIL_REPLY_TO || process.env.SMTP_USER || '', site: (process.env.SITE_URL || 'https://confetticlub.vercel.app').replace(/\/$/, '') });
  return { pdf, v, c, payTo, filename: `Confetti-Club-Invoice-${v.no}.pdf` };
}

/** A copy of a new invoice in our own Telegram, ready to forward. The bill is already saved, so a failure is only logged. */
async function invoiceToTelegram(ref, n, by, diff) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID; if (!token || !chatId) return false;
  try {
    const { pdf, v, c, filename } = await invoicePdf(ref, n), owing = v.dueCents - v.paidCents;
    await sendTelegramDocument({ token, chatId, apiBase: process.env.TELEGRAM_API_BASE || undefined, data: pdf, filename,
      caption: [`🧾 New invoice ${v.no} · ${c.companyName || c.parentName.split(/\s+/)[0]}, by ${by}`, ...(diff || []).map((d) => '• ' + d), `Total ${dollars(v.dueCents)}, received ${dollars(v.paidCents)}, ${owing < 0 ? 'paid over ' + dollars(-owing) : 'balance ' + dollars(owing)}`, 'Not sent to the customer yet: forward this file, or email it from the dashboard.'].join('\n') });
    return true;
  } catch (e) { console.error('[admin] telegram copy of invoice failed', e.message); return false; }
}

/** What the accountant sees: amounts, payments and invoices per booking. No contact details, venue, costs or profit. */
const forAccountant = (st) => ({ connected: st.connected, today: st.today, bookings: (st.bookings || []).filter((b) => b.payments.length).map((b) => ({ ref: b.ref, first: b.first, companyName: b.companyName, date: b.date, state: b.state,
  dueCents: b.dueCents, paidCents: b.paidCents, balanceCents: b.balanceCents, payments: b.payments, invoices: b.invoices })) });

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  try {
    if (req.method !== 'GET' && req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); throw new HttpError(405, 'Method not allowed.'); }
    const pass = process.env.ADMIN_PASSWORD || '';
    if (pass.length < 12) throw new HttpError(503, 'The dashboard is locked: set ADMIN_PASSWORD (12 characters or more) in Vercel.');
    const ip = clientIp(req);
    if (rateLimited(ip) || await tooManyFailures(ip, false)) throw new HttpError(429, 'Too many tries. Please wait 15 minutes.');
    const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const accPass = process.env.ACCOUNTANT_PASSWORD || '';
    const owner = !!given && same(given, pass), accountant = !owner && !!given && accPass.length >= 12 && same(given, accPass);
    if (!owner && !accountant) {
      await tooManyFailures(ip, true);
      console.warn('[admin] wrong password'); // no address or password logged
      throw new HttpError(401, 'That password isn’t right.');
    }
    if (req.method === 'GET' && accountant) return res.status(200).json({ ok: true, role: 'accountant', ...forAccountant(await readStats()) });
    if (req.method === 'GET') { const st = await readStats(); if (st.bookings) st.bookings = st.bookings.map((x) => ({ ...x, afterUrl: statusLink('', x.ref, 'after') })); return res.status(200).json({ ok: true, ...st, rewards: st.connected ? await listRewards() : [], addonList: ADDON_LIST, clickerSizes: CLICKER_SIZES, experiences: EXP_NAME }); }

    assertSameOrigin(req);
    const b = await readJson(req, 16 * 1024);
    if (accountant && b.action !== 'bank') throw new HttpError(403, 'The accountant’s password can only see payments and tick them off.');
    if (b.action === 'digest') { const r = await sendDigest(); if (!r.sent) throw new HttpError(503, r.reason); return res.status(200).json({ ok: true, count: r.count }); }
    if (b.action === 'settings') {
      const by = cleanBy(b.by); if (!by) throw new HttpError(400, 'Please add your name, for the record.');
      const r = await saveSettings(b.settings || {}, by, b.reason, b.keys); if (r.error) throw new HttpError(r.status, r.error);
      return res.status(200).json({ ok: true, settings: r.settings });
    }
    if (b.action === 'reset-counts') {
      const by = cleanBy(b.by); if (!by) throw new HttpError(400, 'Please add your name, for the record.');
      if (b.confirm !== 'RESET') throw new HttpError(400, 'Type RESET to confirm.');
      const r = await resetCounts(by); if (r.error) throw new HttpError(r.status, r.error);
      return res.status(200).json({ ok: true, removedEvents: r.removedEvents });
    }
    if (b.action === 'make-code') {
      const by = cleanBy(b.by); if (!by) throw new HttpError(400, 'Please add your name, for the record.');
      const r = await createTeamCode(b.name, by, b.until); if (r.error) throw new HttpError(r.status, r.error);
      return res.status(200).json({ ok: true, code: r.code });
    }
    if (b.action === 'code-until') {
      const by = cleanBy(b.by); if (!by) throw new HttpError(400, 'Please add your name, for the record.');
      const r = await setTeamCodeUntil(String(b.code || '').slice(0, 16), b.until, by); if (r.error) throw new HttpError(r.status, r.error);
      return res.status(200).json({ ok: true, until: r.until });
    }
    if (b.action === 'delete-code') {
      if (!cleanBy(b.by)) throw new HttpError(400, 'Please add your name, for the record.');
      const r = await deleteTeamCode(String(b.code || '').slice(0, 16)); if (r.error) throw new HttpError(r.status, r.error);
      return res.status(200).json({ ok: true, deleted: r.deleted });
    }
    const ref = String(b.ref || '');
    if (!REF.test(ref)) throw new HttpError(400, 'Please refresh and try again.');
    try {
      switch (b.action) {
        case 'mark': case 'undo': {
          if (!validStatus(b.status)) throw new HttpError(400, 'Please refresh and try again.');
          const r = await markStatus(ref, b.status, b.action === 'undo', cleanBy(b.by));
          if (!r) throw new HttpError(404, 'That request isn’t in the dashboard.');
          if (r.refused) throw new HttpError(409, r.refused);
          return res.status(200).json({ ok: true, life: r.life });
        }
        case 'payment': return res.status(200).json({ ok: true, ...(await addPayment(ref, { kind: b.kind, cents: b.cents, by: b.by, note: b.note, method: b.method, paidOn: b.paidOn })) });
        case 'reverse': return res.status(200).json({ ok: true, ...(await reversePayment(ref, { paymentId: String(b.paymentId || ''), reason: b.reason, by: b.by })) });
        case 'bank': return res.status(200).json({ ok: true, payment: await bankTick(ref, { paymentId: String(b.paymentId || ''), cents: b.cents, note: b.note, undo: b.undo === true, by: b.by, role: accountant ? 'accountant' : 'team' }) });
        case 'costs': return res.status(200).json({ ok: true, costs: await saveCosts(ref, { costs: b.costs, by: b.by }) });
        case 'adjust': {
          const r = await adjustBooking(ref, { planIn: b.plan || {}, by: b.by, note: b.note, preview: b.preview === true }, validateRequest);
          if (b.preview === true) return res.status(200).json({ ok: true, preview: r });
          return res.status(200).json({ ok: true, invoice: { n: r.invoice.n, no: r.invoice.no }, telegram: await invoiceToTelegram(ref, r.invoice.n, cleanBy(b.by), r.diff) });
        }
        case 'invoice': { const v = await createInvoice(ref, { by: b.by, note: b.note }); return res.status(200).json({ ok: true, invoice: { n: v.n, no: v.no }, telegram: await invoiceToTelegram(ref, v.n, cleanBy(b.by)) }); }
        case 'invoice-pdf': { const { pdf, filename } = await invoicePdf(ref, Number(b.n)); return res.status(200).json({ ok: true, filename, pdf: pdf.toString('base64') }); }
        case 'invoice-send': {
          const by = cleanBy(b.by); if (!by) throw new HttpError(400, 'Please add your name, for the record.');
          if (!mailConfigured()) throw new HttpError(503, 'Email isn’t set up, so the invoice can’t be sent.');
          const { pdf, v, c, payTo, filename } = await invoicePdf(ref, Number(b.n)), to = c.billingEmail || c.email;
          if (!to) throw new HttpError(409, 'This customer didn’t give an email. Forward the invoice from Telegram, or download it and send it on WhatsApp.');
          await sendMail({ to, ...invoiceEmail({ ref, no: v.no, plan: v.plan, contact: c, dueCents: v.dueCents, paidCents: v.paidCents, payTo, pdf, filename }) });
          await markInvoiceSent(ref, v.n, by, c.billingEmail ? 'billing contact' : 'customer');
          return res.status(200).json({ ok: true });
        }
        case 'revise': return res.status(200).json({ ok: true, revision: await createRevision(ref, { planIn: b.plan || {}, by: b.by, note: b.note }, validateRequest) });
        case 'revision': {
          const n = Number(b.n);
          if (b.step === 'send') return res.status(200).json({ ok: true, revision: await sendRevision(ref, n, b.by) });
          if (b.step === 'agree') {
            const { invoice, ...revision } = await stepRevision(ref, { n, step: 'agree', by: b.by });
            return res.status(200).json({ ok: true, revision, invoice: { n: invoice.n, no: invoice.no }, telegram: await invoiceToTelegram(ref, invoice.n, cleanBy(b.by), revision.diff) });
          }
          return res.status(200).json({ ok: true, revision: await stepRevision(ref, { n, step: b.step, vendor: b.vendor, reason: b.reason, by: b.by }) });
        }
        case 'reward': {
          const by = cleanBy(b.by); if (!by) throw new HttpError(400, 'Please add your name, for the record.');
          const r = await stepReward(ref, b.step, by); if (r.error) throw new HttpError(r.status, r.error);
          return res.status(200).json({ ok: true, reward: r.reward });
        }
        case 'delete': {
          const by = cleanBy(b.by); if (!by) throw new HttpError(400, 'Please add your name, for the record.');
          if (String(b.confirm || '').trim().toUpperCase() !== ref) throw new HttpError(400, 'Type the booking reference to confirm.');
          const r = await deleteBooking(ref, by);
          if (!r) throw new HttpError(404, 'That booking isn’t in the dashboard.');
          console.log('[admin] booking deleted'); // no reference or name logged
          return res.status(200).json({ ok: true, deleted: ref });
        }
        case 'change-handled': return res.status(200).json({ ok: true, change: await handleChange(ref, { changeId: String(b.changeId || ''), by: b.by }) });
        default: throw new HttpError(400, 'Please refresh and try again.');
      }
    } catch (e) {
      if (e instanceof BookingError) throw new HttpError(e.status, e.message);
      if (e && e.name === 'RequestError') throw new HttpError(400, e.message, e.field);
      throw e;
    }
  } catch (e) { return fail(res, e, 'admin'); }
}
