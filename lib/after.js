// "The party has ended": one Telegram message per party soon after its end time (the time on the booking now, so a
// later finish agreed with the customer moves it too), with the after-party message, the bill and any balance.
// Vercel's daily cron is too rare for this, so sendEnded() is called from three places, and each party is only ever
// announced once: a small GitHub job every 20 minutes (POST /api/after), visits to the site (at most every 10 minutes)
// and the 9am to-do list. Nothing is sent to the customer.
import { run, json, hash, P, statsConfigured, partyEnded } from './stats.js';
import { paidCents } from './bookings.js';
import { dueOf } from './costs.js';
import { money } from './pricing.js';
import { statusLink } from './status-link.js';
import { sendTelegram } from './telegram.js';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clock = (t) => { const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''}${h < 12 ? 'am' : 'pm'}`; };
const RECENT = 2 * 864e5; // only parties from the last 2 days, so an old one is never announced late

/** The message for one party. */
export function endedMessage(b, balance, site) {
  const who = b.companyName ? `${b.companyName} (${b.first})` : b.first;
  const text = [`🎉 <b>${esc(who)}’s party has ended</b> · <code>${b.ref}</code>`, `${b.participants} people, until ${clock(b.end)}`, '',
    balance > 0 ? `💰 Balance to collect: <b>${money(balance)}</b>` : balance < 0 ? `↩️ Paid ${money(-balance)} too much: refund or credit it` : '✅ Paid in full', '',
    '1. Anything added on the day (more clickers, extra time)? Update the bill and a new invoice is made for you.',
    '2. Send the care tips, feedback link and their referral link.'].join('\n');
  const keyboard = [[{ text: '💌 Care tips & thank-you message', url: statusLink(site, b.ref, 'after') }], [{ text: '✅ I’ve sent it', url: statusLink(site, b.ref, 'thanked') }],
    [{ text: '🧾 Update the bill / invoice', url: `${site}/admin.html#manage=${b.ref}` }]];
  if (balance > 0) keyboard.push([{ text: '💰 Balance received', url: statusLink(site, b.ref, 'paid') }]);
  return { text, keyboard };
}

export async function sendEnded(now = Date.now()) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId || !statsConfigured()) return { sent: 0 };
  const site = (process.env.SITE_URL || 'https://confetticlub.vercel.app').replace(/\/$/, '');
  const [books, lives, done] = await run([['HGETALL', P + 'book'], ['HGETALL', P + 'life'], ['HGETALL', P + 'ended']]);
  const life = hash(lives), told = hash(done);
  const due = Object.values(hash(books)).map(json).filter((b) => {
    if (!b || told[b.ref] || !partyEnded(b, now) || now - Date.parse(`${b.date}T${b.end}:00+08:00`) > RECENT) return false;
    const l = json(life[b.ref]) || {}; return l.confirmed && !l.lost && !l.thanked;
  });
  let sent = 0;
  for (const b of due) {
    const [first, pay] = await run([['HSETNX', P + 'ended', b.ref, new Date(now).toISOString()], ['GET', P + 'pay:' + b.ref]]);
    if (Number(first) !== 1) continue; // another call got there first
    const payments = json(pay) || [], l = json(life[b.ref]) || {};
    const balance = !payments.length && l.paid ? 0 : dueOf(b) - paidCents(payments); // older bookings were ticked paid without amounts
    try { await sendTelegram({ token, chatId, apiBase: process.env.TELEGRAM_API_BASE || undefined, ...endedMessage(b, balance, site) }); sent++; }
    catch (e) { await run([['HDEL', P + 'ended', b.ref]]); console.error('[after]', e.message); } // tried again next time
  }
  return { sent };
}

/** From visits to the site: does the work at most once every 10 minutes. Never gets in the visitor's way. */
export async function sendEndedSometimes() {
  if (!statsConfigured()) return;
  try {
    const k = P + 'ended-tick:' + Math.floor(Date.now() / 6e5);
    const [n] = await run([['INCR', k], ['EXPIRE', k, 1200]]);
    if (Number(n) === 1) await sendEnded();
  } catch (e) { console.error('[after]', e.message); }
}
