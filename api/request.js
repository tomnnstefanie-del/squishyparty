// POST /api/request  (Vercel serverless function, Node runtime)
// Validates a party request, checks the email was verified, re-prices it on the server, sends the full order to the
// owner's Telegram and emails the customer a confirmation. Nothing is paid online: we confirm and send a quotation.
// Secrets stay here and only come from environment variables.
import crypto from 'node:crypto';
import { validateRequest } from '../lib/validate.js';
import { priceRequest, ratesOf } from '../lib/pricing.js';
import { CATALOGUE } from '../lib/catalogue.js';
import { makeReferralCode, readReferralCode, samePerson, isTeamCode } from '../lib/referral.js';
import { buildMessage, customerGreeting, sendTelegram, sendTelegramPhoto, sendTelegramDocument, whatsappLink } from '../lib/telegram.js';
import { quotePdf, referralDiscount, storeGiftFor, friendSquishyFor, partyGiftFor } from '../lib/quote-pdf.js';
import { partyGiftUntil, giftItemName } from '../lib/gift.js';
import { activityName } from '../lib/pricing.js';
import { giftArm, giftDepositBy } from '../lib/gift.js';
import { addonName } from '../lib/pricing.js';
import { postOnly, readJson, assertSameOrigin, fail, HttpError } from '../lib/http.js';
import { mailConfigured, sendMail } from '../lib/mail.js';
import { confirmationEmail } from '../lib/emails.js';
import { recordRequest, statsConfigured, vendorsOf, matchCustomer } from '../lib/stats.js';
import { statusLink, changeLink } from '../lib/status-link.js';

// No per-address limit on requests (owner, 3 Dec 2026): every request is sent, however many. The hidden bot field still drops bots.
const EXP_NAMES = Object.fromEntries(Object.entries(CATALOGUE.EXP).map(([k, e]) => [k, e.name]));

function makeRef(date) {
  return 'SP-' + date.slice(2).replace(/-/g, '') + '-' + crypto.randomBytes(2).toString('hex').toUpperCase();
}

export default async function handler(req, res) {
  if (!postOnly(req, res)) return;
  try {
    assertSameOrigin(req);

    const token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID;
    if (!token || !chatId) {
      console.error('[request] TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are not set');
      throw new HttpError(503, 'Requests are not switched on yet.');
    }
    if (!mailConfigured()) {
      console.error('[request] email is not set up (SMTP_USER / SMTP_PASS), so emails can’t be verified');
      throw new HttpError(503, 'Requests are not switched on yet.');
    }

    const data = validateRequest(await readJson(req, 3 * 1024 * 1024)); // room for a few moodboard images
    const price = priceRequest(data.plan);
    const ref = makeRef(data.plan.date);

    // Bots that fill the hidden field get a normal-looking reply, but nothing is sent.
    if (data.honeypot) { console.warn('[request] honeypot triggered', ref); return res.status(200).json({ ok: true, ref }); }

    // No email code any more (owner, 3 Dec 2026): the email is where we send the quotation. Rate limits and the hidden bot field stay.
    const contact = { ...data.contact, emailVerified: false };

    const site = (process.env.SITE_URL || 'https://confetticlub.vercel.app').replace(/\/$/, '');
    const shareCode = makeReferralCode(contact.parentName);
    // Same email or WhatsApp as an earlier booking, or as the family whose code they used? (no accounts needed)
    let usedCode = data.referral.code ? readReferralCode(data.referral.code) : null;
    const match = await matchCustomer(contact, usedCode && usedCode.valid ? usedCode.code : '');
    // A link the team made and then deleted: the code is still signed, but it no longer gives anything
    if (match && usedCode && usedCode.valid && isTeamCode(usedCode.code) && !match.madeFor) { data.referral.deletedCode = usedCode.code; data.referral.code = ''; usedCode = null; }
    if (usedCode && match && match.codeEnded) { data.referral.expiredCode = usedCode.code; data.referral.expiredOn = match.codeEnded; data.referral.code = ''; usedCode = null; }
    if (match && match.previous.length && !match.teamGift) data.referral.returning = true; // a returning customer isn't on their first party
    const own = (u, n) => !!(match && match.selfReferral) || samePerson(u, n);
    const friendSquishy = friendSquishyFor(data.referral, readReferralCode, own, contact.parentName); // friend's referral gift
    const extraSet = friendSquishy; // 1 extra set free, only through a friend's link or a link we made (owner, 28 Dec 2026)
    const text = buildMessage({ ref, plan: data.plan, contact, price, clientTotalCents: data.clientTotalCents, referral: data.referral, shareCode, site, corporate: data.corporate, match, extraSet });
    const buttonUrl = whatsappLink(contact.phone, customerGreeting({ ref, plan: data.plan, contact }));
    try {
      // The after-party message is long, so the button opens a page of ours (api/status.js) that writes it, not a huge wa.me link
      const afterUrl = statsConfigured() ? statusLink(site, ref, 'after') : '';
      // With the dashboard connected, buttons record when we got back to them, confirmed, got paid, and each partner confirmed
      const statusUrls = statsConfigured() ? { contacted: statusLink(site, ref, 'contacted'), confirmed: statusLink(site, ref, 'confirmed'), paid: statusLink(site, ref, 'paid'),
        vendors: vendorsOf(price).slice(0, 10).map((v, i) => ({ name: v.name, url: statusLink(site, ref, 'v' + i) })) } : null;
      await sendTelegram({ token, chatId, text, buttonUrl, afterUrl, statusUrls, apiBase: process.env.TELEGRAM_API_BASE || undefined });
    } catch (e) {
      console.error('[request] telegram send failed', ref, e.message); // no personal data in logs
      throw new HttpError(502, 'We couldn’t send your request just now. Please try again in a minute.');
    }
    console.log('[request] sent', ref);

    // Dashboard numbers: how they found us, and this family's own code so their referrals can be traced back
    const via = usedCode ? (usedCode.valid ? 'friend' : 'unknown-code') : data.referral.source === 'capsule' ? 'capsule' : '';
    const discountCents = referralDiscount(data.referral, readReferralCode, own, contact.parentName);
    const gift = storeGiftFor(data.referral, readReferralCode, own, contact.parentName); // store QR gift actually given
    const partyGift = partyGiftFor(data.referral, readReferralCode, own, contact.parentName); // launch-party QR gift (/gift)
    const partyUntil = partyGift ? partyGiftUntil(data.referral.firstAt) : 0;
    const giftBy = gift ? giftDepositBy() : ''; // this request locks the gift in; the deposit is due within 30 days
    await recordRequest({ ref, plan: data.plan, price, contact, via, code: usedCode ? usedCode.code : '', shareCode, experienceName: activityName(data.plan), corporate: data.corporate,
      rates: ratesOf(data.plan), discountCents, friendSquishy, extraSet, bookingFor: data.bookingFor, match, source: data.referral.source,
      giftArm: giftArm(data.referral), gift, giftBy, outlet: data.referral.outlet, partyGift, partyItem: partyGift || friendSquishy ? data.referral.partyItem : '' });

    // Moodboard images follow the message. A failed photo doesn't undo the request, which has already reached you.
    for (let i = 0; i < data.images.length; i++) {
      const im = data.images[i];
      try { await sendTelegramPhoto({ token, chatId, b64: im.b64, mime: im.mime, caption: `${ref} · moodboard for ${addonName(im.addon)} (${i + 1}/${data.images.length})`, apiBase: process.env.TELEGRAM_API_BASE || undefined }); }
      catch (e) { console.error('[request] moodboard photo failed', ref, e.message); }
    }

    // PDF quotation for every request (a package price for families; companies choose package or breakdown), from the
    // same server pricing. A copy goes to Telegram
    // so you have exactly what the customer received, even if prices change later.
    let quote = null;
    {
      try {
        const pdf = quotePdf({ ref, issued: new Date(), plan: data.plan, contact, price, bookingFor: data.bookingFor, discountCents, friendSquishy, extraSet, teamCode: !!usedCode && isTeamCode(usedCode.code), gift, giftBy, partyGift, partyUntil, partyItem: data.referral.partyItem,
          detailed: !!data.corporate?.detailed, experienceName: activityName(data.plan),
          contactEmail: process.env.MAIL_REPLY_TO || process.env.SMTP_USER || '', site });
        quote = { pdf, filename: `Confetti-Club-Quotation-Q-${ref}.pdf`, totalCents: price.totalCents - discountCents, discountCents, freeSquishy: friendSquishy || gift === 'B' || partyGift, freeItem: partyGift || friendSquishy ? giftItemName(data.referral.partyItem, data.plan) : '' };
        await sendTelegramDocument({ token, chatId, data: pdf, filename: quote.filename, caption: `${ref} · PDF quotation emailed to the customer${discountCents ? ' (includes $10 off)' : ''}`, apiBase: process.env.TELEGRAM_API_BASE || undefined });
      } catch (e) { console.error('[request] quotation copy failed', ref, e.message); }
    }

    // The confirmation email is a courtesy: if it fails, the request has still reached you.
    // Email is optional: no email, no confirmation email (we send the quotation on WhatsApp from the Telegram copy).
    let emailed = !!contact.email;
    if (contact.email) try { await sendMail({ to: contact.email, ...confirmationEmail({ ref, plan: data.plan, contact, price, quote, corporate: data.corporate, changeUrl: statsConfigured() ? changeLink(site, ref) : '', extraSet }) }); }
    catch (e) { emailed = false; console.error('[request] confirmation email failed', ref, e.message); }

    return res.status(200).json({ ok: true, ref, emailed, quoted: !!(quote && emailed), bookingFor: data.bookingFor, totalCents: price.totalCents });
  } catch (e) { return fail(res, e, 'request'); }
}
