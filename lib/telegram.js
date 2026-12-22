// Builds the owner notification and sends it with the Telegram Bot API.
import { formatPhone } from './phone.js';
import { CATEGORY_TITLES, money, spendOf, extraSetName } from './pricing.js';
import { readReferralCode, samePerson, isTeamCode, REFERRAL_OFFER, CAPSULE_OFFER } from './referral.js';
import { OCCASIONS } from './validate.js';
import { GIFTS, OUTLETS, giftArm, giftDepositBy, partyGiftUntil, PARTY_GIFT_NAMES, FRIEND_GIFT_NAMES } from './gift.js';

// Where a request came from (the ?src= in the link). Unknown sources are shown as they are.
const SOURCES = { capsule: 'Capsule QR sticker', instagram: 'Instagram link', facebook: 'Facebook link', tiktok: 'TikTok link', whatsapp: 'WhatsApp link',
  google: 'Google', telegram: 'Telegram link', xhs: 'Xiaohongshu link', flyer: 'Flyer QR', outlet: 'Store poster QR', event: 'Launch-party QR (/gift)' };

/** Where this customer came from, always shown: the retail QR (and which outlet), the capsule QR, a friend's link, another link, or none. */
export function cameFrom(rf, used) {
  const parts = [];
  if (used) parts.push(used.valid ? `Friend’s referral link (code ${used.code})` : `A referral code we don’t recognise (${used.code})`);
  if (rf.source) parts.push((SOURCES[rf.source] || `Link marked “${rf.source}”`) + (rf.source === 'outlet' ? (rf.outlet ? ` – ${OUTLETS[rf.outlet]}` : ' (outlet not known)') : ''));
  return parts.length ? parts.join(' · first came via ') : 'No link or QR (came to the site directly)';
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function clock(t) {
  const [h, m] = t.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}
function longDate(d) {
  return new Date(d + 'T00:00:00+08:00').toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Singapore' });
}
function duration(start, end) {
  const toM = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  const d = toM(end) - toM(start), h = Math.floor(d / 60), r = d % 60;
  return (h ? `${h}h` : '') + (r ? ` ${r}m` : '');
}

export function whatsappLink(phone, text) {
  return `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
}

export function buildMessage({ ref, plan, contact, price, clientTotalCents, referral, shareCode, site, corporate, match }) {
  const L = [];
  L.push(`🎉 <b>New Confetti Club request</b> · <code>${ref}</code>`);
  L.push('');
  const rf = referral || {}, used = rf.code ? readReferralCode(rf.code) : null;
  L.push(`📣 <b>Came from: ${esc(cameFrom(rf, used))}</b>`);
  L.push('');
  L.push(`👤 <b>${esc(contact.parentName)}</b>`);
  if (contact.companyName) L.push(`🏢 <b>${esc(contact.companyName)}</b>${contact.companyUen ? ` · UEN ${esc(contact.companyUen)}` : ''}${contact.billingEmail ? `\n    Invoice to ${esc(contact.billingEmail)}` : ''}`);
  L.push(`📱 ${formatPhone(contact.phone)}`);
  L.push(contact.email ? `✉️ ${esc(contact.email)}${contact.emailVerified ? ' ✅ verified' : ''}` : '✉️ <b>No email given</b>: send them the quotation on WhatsApp (PDF below).');
  L.push('');
  L.push(`📅 <b>${longDate(plan.date)}</b>, ${clock(plan.start)}–${clock(plan.end)} (${duration(plan.start, plan.end).trim()})`);
  const addr = [contact.address, contact.postalCode ? `Singapore ${contact.postalCode}` : ''].filter(Boolean).join(', ');
  if (!contact.venueName && !addr) L.push('📍 <b>No venue yet</b>: they may need help finding one.');
  else if (contact.venueName) L.push(`📍 <b>${esc(contact.venueName)}</b>${addr ? `\n    ${esc(addr)}` : ''}`);
  else L.push(`📍 <b>${esc(addr)}</b>`);
  L.push(`👥 ${plan.participants} participants${plan.participants < price.billableParticipants ? ` (charged as ${price.billableParticipants})` : ''} · <b>bring ${price.billableParticipants + 1} sets</b> (1 free: ${extraSetName(plan)})`);
  if (rf.expiredCode) L.push(`⌛ They used the gift link you made${match && match.madeFor ? ' for ' + esc(match.madeFor) : ''} (code ${esc(rf.expiredCode)}), but it ended on ${rf.expiredOn}, so no gift was added.`);
  if (rf.deletedCode) L.push(`🗑 They used a link you deleted (code ${esc(rf.deletedCode)}), so no gift was added.`);
  if (used && used.valid && isTeamCode(used.code)) L.push(`🎁 <b>A link you made${match && match.madeFor ? ' for ' + esc(match.madeFor) : ''}</b> (code ${esc(used.code)} ✅): 1 free ${FRIEND_GIFT_NAMES[rf.partyItem] || FRIEND_GIFT_NAMES.jelly}. Not with other offers.`);
  else if (used && used.valid) L.push(`🎁 <b>Referred by a friend</b> (code ${esc(used.code)} ✅): ${REFERRAL_OFFER} if they’re new. Not with other offers. Bring one ${FRIEND_GIFT_NAMES[rf.partyItem] || FRIEND_GIFT_NAMES.jelly}.${samePerson(used, contact.parentName) ? '\n    ⚠️ The code has the same first name as this customer: check it isn’t their own.' : ''}`);
  else if (used) L.push(`⚠️ Referral code “${esc(used.code)}” isn’t one of ours (typo?). Check with the customer before giving the offer.`);
  if (rf.source === 'capsule' && !(used && used.valid)) L.push(`🎁 <b>Capsule QR offer</b>: ${CAPSULE_OFFER} if they’re new. Not with other offers.${rf.sticker ? `\n    Saw a squishy “Made by: ${esc(rf.sticker)}”` : ''}`);
  if (rf.source === 'event') {
    const until = partyGiftUntil(rf.firstAt), day = until ? longDate(new Date(until + 8 * 3600e3).toISOString().slice(0, 10)) : '';
    const item = PARTY_GIFT_NAMES[rf.partyItem] || PARTY_GIFT_NAMES.jelly;
    L.push(`🎁 <b>Launch-party gift</b>: 1 free ${item} if they’re new${rf.partyItem ? ' (they chose this one)' : ''}.${used && used.valid ? ' The friend’s code is used instead (one offer per booking).' : rf.partyExpired ? '\n    ⌛ They first opened the link more than 2 months ago, so the gift has ended (not on the PDF).' : ` Bring one ${item}.${day ? `\n    Link valid until ${day}.` : ''}`}`);
  }
  const arm = giftArm(rf);
  if (arm) L.push(`🎁 <b>Store QR gift ${arm}</b>${rf.outlet ? ` (${OUTLETS[rf.outlet]})` : ''}: ${GIFTS[arm].name}${arm === 'B' ? ` (worth ${money(GIFTS.B.worthCents)})` : ''} if they’re new.${used && used.valid ? ' The friend’s code is used instead (one offer per booking).' : rf.giftExpired ? '\n    ⌛ Scanned more than 14 days ago, so the gift has ended (not on the PDF).' : `${arm === 'B' ? ' Bring one jelly squishy for the birthday child.' : ''}\n    🔒 Locked in by this request: deposit by ${longDate(giftDepositBy())} to keep it.`}`);
  const seen = match || {};
  if (seen.selfReferral) L.push('⛔ <b>That’s their own referral code</b>: same email or WhatsApp as the family who shared it. No free squishy (it isn’t on the PDF).');
  if (seen.previous && seen.previous.length) L.push(`🔁 <b>Returning customer</b>: booked ${seen.previous.slice(0, 3).map((p) => `<code>${p.ref}</code> (${p.date})`).join(', ')}${seen.previous.length > 3 ? ` and ${seen.previous.length - 3} more` : ''}. Same ${seen.by}. ${seen.teamGift ? 'None of those went ahead, so the gift from your link still counts.' : 'Not a first party, so no first-party offer.'}`);
  else if (rf.returning) L.push('🔁 Says they’ve booked with us before');
  L.push('');
  L.push('🧪 <b>DIY activity</b>');
  for (const l of price.squishy) L.push(`• ${esc(l.label)}: ${money(l.cents)}`);
  L.push(`<b>DIY activity total: ${money(spendOf(price))}</b>${spendOf(price) > price.squishyCents ? ' (with our own add-ons below)' : ''}`);
  if (contact.companyName) {
    const co = corporate || {};
    L.push('');
    L.push('🏢 <b>CORPORATE BOOKING: yes</b>');
    if (co.occasion || co.yearly) L.push(`🎯 Occasion: <b>${OCCASIONS[co.occasion] || 'not given'}</b>${co.yearly ? ' · held every year 🔁' : ''}`);
    L.push(`🧾 Quotation: ${co.detailed ? 'detailed breakdown' : 'corporate-friendly package'}`);
    if (contact.poRef) L.push(`🔖 PO reference: <b>${esc(contact.poRef)}</b>`);
    if (contact.billingContact) L.push(`👤 Billing contact: ${esc(contact.billingContact)}`);
    if (contact.billingNotes) L.push(`🗒 Billing notes: ${esc(contact.billingNotes)}`);
    L.push(co.procurement ? '📑 <b>⚠️ VENDOR REGISTRATION / PROCUREMENT SUPPORT REQUESTED</b>: contact them about their company’s supplier requirements. Don’t send bank details or company documents until you’ve checked who’s asking.' : '📑 Vendor registration: not requested');
  }
  if (price.addons.length) {
    L.push('');
    L.push('➕ <b>Add-ons</b>');
    for (const a of price.addons) {
      const qtyTxt = a.quantity > 1 ? ` ×${a.quantity}` : '';
      const priceTxt = a.cents == null ? 'on quote' : money(a.cents) + (a.demo ? ' (demo price)' : '');
      L.push(`• [${esc(CATEGORY_TITLES[a.category] || a.category)}] ${esc(a.name)}${qtyTxt}, ${esc(a.vendor)}: ${priceTxt}`);
      const c = plan.custom && plan.custom[a.id];
      if (c) {
        if (c.colours && c.colours.length) L.push(`    🎨 Colours: ${esc(c.colours.join(', '))}`);
        if (c.text) L.push(`    ✍️ Vinyl text: “${esc(c.text)}”`);
        if (c.notes) L.push(`    💡 Inspiration: ${esc(c.notes)}`);
        if (c.images) L.push(`    🖼 ${c.images} moodboard image${c.images > 1 ? 's' : ''} below`);
      }
    }
  } else {
    L.push('');
    L.push('➕ No add-ons');
  }
  L.push('');
  L.push(`💰 <b>Estimated total: ${money(price.totalCents)}</b>${price.onQuote.length ? ` + ${price.onQuote.length} item(s) on quote` : ''}`);
  if (clientTotalCents != null && clientTotalCents !== price.totalCents) L.push(`⚠️ Page showed ${money(clientTotalCents)}; the server price above is the one to quote.`);
  if (contact.notes) { L.push(''); L.push(`📝 ${esc(contact.notes)}`); }
  if (shareCode) { L.push(''); L.push(`🔗 <b>Their referral link</b> to send after the party (friends get ${REFERRAL_OFFER}):
${esc(site)}/?ref=${shareCode}`); }
  let text = L.join('\n');
  if (text.length > 3900) text = text.slice(0, 3880) + '\n… (truncated)';
  return text;
}

/**
 * The WhatsApp message to send after the party (owner's wording, 21 Dec 2026), with the family's referral link.
 * child: the birthday child's first name, typed by the team on the after-party page; it still reads well without one.
 * *stars* are WhatsApp bold.
 */
export function afterPartyMessage({ ref, contact, shareCode, site, activity, child = '' }) {
  const first = contact.parentName.split(/\s+/)[0], made = activity === 'clicker' ? 'clickers' : activity === 'both' ? 'squishies and clickers' : 'squishies';
  const gift = '*FREE Jelly Squishy (worth $18) OR a FREE Clicker for';
  return `Hii ${first}! 🥰 Thank you for celebrating ${child ? child + '’s special day ' : ''}with Confetti Club! We hope everyone had lots of fun making their own ${made}!

*💕 A little something after the party*
${activity === 'clicker' ? '' : `🫧 *Squishy Care Guide:* Here’s how to keep your squishies in tip-top condition!
${site}/#care

`}💗 *How did everyone enjoy the experience?* We’d love to hear your feedback! It takes just 15 seconds:
${site}/feedback.html${ref ? '?ref=' + ref : ''}

🎁 *Share the fun, get rewarded!*

Know another parent planning a birthday party? Simply forward the message below to them!

They’ll receive a ${gift} the birthday child* when they book their first hosted party through your personal referral link.

And as a little thank-you, *you’ll get a FREE squishy too*, once their booking is confirmed and fully paid! Redeemable at any TOM & STEFANIE store. 💕

*You can send them this:*

Hii! We recently had Confetti Club at ${child ? child + '’s birthday' : 'our'} party and the kids had so much fun! 🥰 They offer interactive DIY Squishy and Custom Clicker activities for children’s parties.

If you’re planning a birthday celebration, do check them out! You can get a ${gift} your birthday child* when you book through my referral link!

${site}/?ref=${shareCode}

Hope you have as much fun as we did! 🎉

Thank you again for choosing Confetti Club. We hope to be part of many more celebrations with you! 💗`;
}

export function customerGreeting({ ref, plan, contact }) {
  const first = contact.parentName.split(/\s+/)[0];
  return `Hi ${first}! This is Confetti Club 🎉 Thanks for your request ${ref} for ${longDate(plan.date)}${contact.venueName ? ' at ' + contact.venueName : ''}. We're checking our team's availability and will confirm shortly.`;
}

/** Sends a file (e.g. the PDF quotation) with a caption, so the chat keeps a copy of exactly what the customer received. */
export async function sendTelegramDocument({ token, chatId, data, filename, mime = 'application/pdf', caption, apiBase = 'https://api.telegram.org', timeoutMs = 15000 }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const fd = new FormData();
    fd.append('chat_id', String(chatId));
    fd.append('caption', caption.slice(0, 1000));
    fd.append('document', new Blob([data], { type: mime }), filename);
    const r = await fetch(`${apiBase}/bot${token}/sendDocument`, { method: 'POST', body: fd, signal: ctrl.signal });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(`Telegram responded ${r.status}: ${j.description || 'unknown error'}`);
    return j;
  } finally {
    clearTimeout(timer);
  }
}

/** Sends one moodboard image (base64 JPEG/PNG) as a photo with a caption. */
export async function sendTelegramPhoto({ token, chatId, b64, mime, caption, apiBase = 'https://api.telegram.org', timeoutMs = 15000 }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const fd = new FormData();
    fd.append('chat_id', String(chatId));
    fd.append('caption', caption.slice(0, 1000));
    fd.append('photo', new Blob([Buffer.from(b64, 'base64')], { type: mime }), mime === 'image/png' ? 'moodboard.png' : 'moodboard.jpg');
    const r = await fetch(`${apiBase}/bot${token}/sendPhoto`, { method: 'POST', body: fd, signal: ctrl.signal });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(`Telegram responded ${r.status}: ${j.description || 'unknown error'}`);
    return j;
  } finally {
    clearTimeout(timer);
  }
}

export async function sendTelegram({ token, chatId, text, buttonUrl, afterUrl, statusUrls, keyboard, apiBase = 'https://api.telegram.org', timeoutMs = 8000 }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(`${apiBase}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
        ...(buttonUrl ? { reply_markup: { inline_keyboard: [
          // In the order things happen: reply, each vendor, deposit, balance, then after the party
          [{ text: '💬 WhatsApp the customer', url: buttonUrl }],
          ...(statusUrls ? [[{ text: '✅ Contacted', url: statusUrls.contacted }], ...(statusUrls.vendors || []).map((v) => [{ text: `🤝 ${v.name} confirmed`.slice(0, 60), url: v.url }]), [{ text: '💵 Deposit paid', url: statusUrls.confirmed }, { text: '💰 Paid in full', url: statusUrls.paid }]] : []),
          ...(afterUrl ? [[{ text: '🎁 After the party: thank-you message', url: afterUrl }]] : []),
        ] } } : {}),
      }),
      signal: ctrl.signal,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(`Telegram responded ${r.status}: ${j.description || 'unknown error'}`);
    return j;
  } finally {
    clearTimeout(timer);
  }
}
