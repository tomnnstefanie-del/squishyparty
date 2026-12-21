// Strict validation for incoming party requests. Anything unexpected is rejected with a parent-friendly message.
import { checkPhone } from './phone.js';
import { EXPERIENCES, ACTIVITIES, CLICKER_SIZES, isKnownAddon, addonCustom, minSpendError } from './pricing.js';
import { cleanGift, cleanOutlet, giftExpired, partyGiftExpired } from './gift.js';

// Moodboard images arrive as small JPEG/PNG data URLs (shrunk in the browser). Limits keep requests well under 4 MB.
const IMG = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+=*)$/;
const MAX_IMG_CHARS = 460_000, MAX_IMGS_ITEM = 3, MAX_IMGS_TOTAL = 6;
function validateCustom(raw, addons) {
  if (raw == null) return { custom: {}, images: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RequestError('Please refresh the page and try again.', 'custom');
  const custom = {}, images = [];
  for (const id of Object.keys(raw)) {
    const allow = addonCustom(id), c = raw[id] || {};
    if (!addons.includes(id) || !allow) throw new RequestError('Please refresh the page and try again.', 'custom');
    const out = {};
    if (allow.colours && Array.isArray(c.colours)) out.colours = [...new Set(c.colours.slice(0, 10).map((x) => clean(x, 20)).filter(Boolean))];
    if (allow.text) out.text = clean(c.text, 60);
    if (allow.notes) out.notes = clean(c.notes, 600);
    if (allow.images && Array.isArray(c.images)) {
      if (c.images.length > MAX_IMGS_ITEM) throw new RequestError('Please add up to 3 moodboard images per item.', 'custom');
      c.images.forEach((u) => {
        const m = typeof u === 'string' && u.length <= MAX_IMG_CHARS && IMG.exec(u);
        if (!m) throw new RequestError('One of your moodboard images couldn’t be read. Please remove it and try again.', 'custom');
        images.push({ addon: id, mime: 'image/' + m[1], b64: m[2] });
      });
      out.images = c.images.length;
    }
    if ((out.colours && out.colours.length) || out.text || out.notes || out.images) custom[id] = out;
  }
  if (images.length > MAX_IMGS_TOTAL) throw new RequestError('Please add up to 6 moodboard images in total.', 'custom');
  return { custom, images };
}

const clean = (v, max) => String(v ?? '')
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '') // control characters (keep \n and \t)
  .trim()
  .slice(0, max);

const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL = /^[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]{2,}$/;
const POSTAL = /^\d{6}$/;
const mins = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

function todaySG() {
  // YYYY-MM-DD in Singapore time
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

export class RequestError extends Error {
  constructor(message, field) { super(message); this.name = 'RequestError'; this.field = field; }
}

/** Company occasions offered in the Request step. */
export const OCCASIONS = { 'family-day': 'Family day', 'team-bonding': 'Team bonding', 'year-end': 'D&D / year-end party', anniversary: 'Company anniversary', festive: 'Festive celebration', other: 'Something else' };

/** revisionOf: the booking being revised (dashboard only). It may keep a clicker size we no longer sell; lib/bookings.js checks its minimum spend. */
export function validateRequest(body, { revisionOf } = {}) {
  if (!body || typeof body !== 'object' || body.v !== 1) throw new RequestError('Please refresh the page and try again.');
  const p = body.plan || {}, c = body.contact || {};

  if (!isInt(p.participants, 1, 60)) throw new RequestError('Please check the number of participants (1–60).', 'participants');
  if (!EXPERIENCES.includes(p.experience)) throw new RequestError('Please choose Jelly, Crunchy or Duo.', 'experience');
  if (typeof p.wax !== 'boolean') throw new RequestError('Please refresh the page and try again.', 'wax');
  // The DIY activity: Squishy only, Clicker only or Squishy + Clicker (older pages send no activity: worked out from clicker)
  const activity = p.activity == null ? (p.clicker ? 'both' : 'squishy') : p.activity;
  if (!ACTIVITIES.includes(activity)) throw new RequestError('Please choose Squishy, Clicker or Squishy + Clicker.', 'activity');
  const clicker = activity === 'squishy' ? 0 : p.clicker;
  if (activity !== 'squishy' && !CLICKER_SIZES.includes(clicker) && !(clicker && revisionOf?.plan?.clicker === clicker)) throw new RequestError('Please choose a NOMI clicker size again.', 'clicker');
  if (!Array.isArray(p.addons) || p.addons.length > 25) throw new RequestError('Please check your add-ons.', 'addons');
  const addons = [...new Set(p.addons.map(String))];
  if (!addons.every(isKnownAddon)) throw new RequestError('One of your add-ons is no longer available. Please refresh the page.', 'addons');

  // Table rental is priced per table (1 to 10)
  const tables = addons.includes('t-table') ? (p.tables == null ? 1 : p.tables) : 0;
  if (addons.includes('t-table') && !isInt(tables, 1, 10)) throw new RequestError('Please choose 1 to 10 tables.', 'tables');
  if (typeof p.date !== 'string' || !DATE.test(p.date) || Number.isNaN(Date.parse(p.date + 'T00:00:00Z'))) throw new RequestError('Please choose a party date.', 'date');
  const today = todaySG();
  if (p.date < today) throw new RequestError('Please choose a date in the future.', 'date');
  const max = new Date(); max.setUTCMonth(max.getUTCMonth() + 18);
  if (p.date > max.toISOString().slice(0, 10)) throw new RequestError('We take requests up to 18 months ahead.', 'date');
  if (!TIME.test(p.start || '') || !TIME.test(p.end || '') || mins(p.end) <= mins(p.start)) throw new RequestError('Please check the party start and end times.', 'time');
  const tooLow = revisionOf ? null : minSpendError({ participants: p.participants, activity, experience: p.experience, wax: p.wax, clicker, addons: [], topUp: p.topUp === true });
  if (tooLow) throw new RequestError(tooLow, 'participants');

  const contact = {
    parentName: clean(c.parentName, 100),
    phone: clean(c.phone, 24),
    phoneCountry: clean(c.phoneCountry, 2).toUpperCase() || 'SG',
    email: clean(c.email, 254),
    venueName: clean(c.venueName, 120),
    address: clean(c.address, 300),
    postalCode: clean(c.postalCode, 6),
    notes: clean(c.notes, 1000),
  };
  if (contact.parentName.length < 2) throw new RequestError('Please add your name.', 'parentName');
  const ph = checkPhone(contact.phoneCountry, contact.phone);
  if (!ph.ok) throw new RequestError(ph.error, 'phone');
  contact.phone = ph.e164; // international digits, e.g. 6581234567
  if (contact.email && !EMAIL.test(contact.email)) throw new RequestError('Please check your email address.', 'email'); // optional (owner, 3 Dec 2026)
  // Venue is optional (owner, 3 Dec 2026): we can help them find one. If they give a postal code it must be a real one.
  if (contact.address && contact.address.length < 5) throw new RequestError('Please check the venue address, or leave it empty.', 'address');
  if (contact.postalCode && !POSTAL.test(contact.postalCode)) throw new RequestError('Please enter a 6-digit Singapore postal code, or leave it empty.', 'postalCode');
  if (body.consent !== true) throw new RequestError('Please tick the box so we can contact you.', 'consent');

  // Company bookings: same prices, invoiced to the company after we confirm.
  const bookingFor = body.bookingFor === 'company' ? 'company' : 'family';
  if (bookingFor === 'company') {
    contact.companyName = clean(c.companyName, 120);
    contact.companyUen = clean(c.companyUen, 20).toUpperCase();
    contact.billingEmail = clean(c.billingEmail, 254);
    contact.billingContact = clean(c.billingContact, 100);
    contact.poRef = clean(c.poRef, 40);
    contact.billingNotes = clean(c.billingNotes, 500);
    if (contact.companyName.length < 2) throw new RequestError('Please add the company name for the invoice.', 'companyName');
    if (contact.companyUen && !/^[0-9A-Z]{8,10}$/.test(contact.companyUen)) throw new RequestError('Please check the UEN, e.g. 201912345K.', 'companyUen');
    if (contact.billingEmail && !EMAIL.test(contact.billingEmail)) throw new RequestError('Please check the billing email.', 'billingEmail');
  }

  // How they found us: a friend's referral code, the capsule QR or another link, and whether they've booked before.
  const r = body.referral || {};
  const referral = { code: clean(r.code, 16).toUpperCase(), source: /^[a-z0-9-]{1,24}$/.test(String(r.source || '')) ? r.source : '', returning: r.returning === true, sticker: clean(r.sticker, 40),
    gift: cleanGift(r.gift), outlet: cleanOutlet(r.outlet) }; // store QR gift A/B test (lib/gift.js)
  if (referral.gift) referral.giftExpired = giftExpired(Number(r.giftAt)); // scanned more than 14 days ago: no gift, still counted in its arm
  if (referral.source === 'event') { // launch-party QR: 2 months from the first time this phone opened the link
    const fa = Number(r.firstAt); referral.firstAt = Number.isInteger(fa) && fa > 1.7e12 && fa <= Date.now() + 864e5 ? fa : 0;
    referral.partyExpired = partyGiftExpired(referral.firstAt);
    // The gift follows the activity: Squishy only gets a Jelly squishy, Clicker only a 3-key clicker, both lets them choose
    const opts = activity === 'clicker' ? ['clicker'] : activity === 'both' ? ['jelly', 'clicker'] : ['jelly'];
    referral.partyItem = opts.includes(r.partyItem) ? r.partyItem : opts[0];
  }

  const { custom, images } = validateCustom(p.custom, addons);
  return {
    plan: { ...(p.topUp === true ? { topUp: true } : {}), ...(tables ? { tables } : {}), participants: p.participants, activity, experience: p.experience, wax: activity === 'clicker' ? false : p.wax, clicker, addons, date: p.date, start: p.start, end: p.end, custom },
    images,
    contact, bookingFor, referral,
    wantQuote: body.wantQuote === true, // email an itemised PDF quotation with the confirmation
    // Companies: one package line on the quotation (default) or the itemised breakdown, and whether they need
    // vendor registration / procurement documents (our team follows up; nothing is sent automatically)
    corporate: bookingFor === 'company' ? { detailed: body.corporate?.detailed === true, procurement: body.corporate?.procurement === true,
      // what the event is, and whether they hold it every year (for the "book again?" reminder)
      occasion: OCCASIONS[body.corporate?.occasion] ? body.corporate.occasion : '', yearly: body.corporate?.yearly === true } : null,
    honeypot: clean(body.website, 200),
    clientTotalCents: Number.isInteger(body.client?.totalCents) ? body.client.totalCents : null,
    emailToken: typeof body.emailToken === 'string' ? body.emailToken.slice(0, 200) : '',
  };
}
