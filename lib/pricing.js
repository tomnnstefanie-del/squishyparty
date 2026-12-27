// Server-side pricing. Every request is re-priced here from the catalogue; totals sent by the browser are never trusted.
// A revision of a booking is priced with `lock` (the unit prices from the original quote, see ratesOf), so items already
// quoted keep their price and only new items use today's catalogue.
import { CATALOGUE as C } from './catalogue.js';

const BY_ID = Object.fromEntries(C.P.map((p) => [p.id, p]));

export function billable(participants, minPax = C.MIN_PAX) { return Math.max(participants, minPax); }

function qty(p, plan) {
  if (p.basis === 'child' || p.basis === 'pax') return Math.max(plan.participants, p.min || 0);
  return 1;
}

/** The unit prices a quote was made with, kept with the booking so a revision can keep them. */
export function ratesOf(plan) {
  return {
    MIN_PAX: C.MIN_PAX, CONTAINER: C.CONTAINER, WAX: C.WAX, WAX_DUO: C.WAX_DUO, LOGISTICS: C.LOGISTICS, LOGISTICS_BIG: C.LOGISTICS_BIG,
    exp: { [plan.experience]: C.EXP[plan.experience].pax },
    clicker: plan.clicker ? C.CLICKER[plan.clicker] : null,
    addons: Object.fromEntries(plan.addons.filter((id) => BY_ID[id]).map((id) => [id, BY_ID[id].price])),
  };
}

/** Our own add-ons, the squishy basket and the table: they count towards the activity total and the minimum spend (owner, 23 Dec 2026). */
export const OURS = ['t-goodie', 't-table'];
/** What counts towards the minimum spend in a stored or new price: activity, travel & set-up, top-up and our own add-ons. */
export const spendOf = (price) => price.squishyCents + (price.addons || []).filter((a) => OURS.includes(a.id)).reduce((s, a) => s + (a.cents || 0), 0);

export const TOP_UP = 'Minimum spend top-up';
const pick = (lock, key) => (lock && lock[key] != null ? lock[key] : C[key]);

export function waxCents(experience, n, lock) {
  return experience === 'both' ? pick(lock, 'WAX_DUO') * n : pick(lock, 'WAX') * n * C.EXP[experience].per; // Duo: per person, both squishies
}

/** plan: { participants, activity ('squishy'|'clicker'|'both'), experience, wax, clicker (0 or keys on the NOMI base), addons[] } (already validated). lock: optional rates from ratesOf(). */
export function priceRequest(plan, lock) {
  const e = C.EXP[plan.experience];
  const pax = lock && lock.exp && lock.exp[plan.experience] != null ? lock.exp[plan.experience] : e.pax;
  const n = billable(plan.participants, pick(lock, 'MIN_PAX'));
  // Travel & set-up: $150, or $300 for 50 or more participants (owner, 3 Dec 2026). Older locked quotes have no LOGISTICS_BIG, so today's applies.
  const big = plan.participants >= C.BIG_PAX;
  const container = pick(lock, 'CONTAINER'), logistics = big ? pick(lock, 'LOGISTICS_BIG') : pick(lock, 'LOGISTICS');
  const squishy = plan.activity === 'clicker' ? [] : [
    { label: `Squishy DIY: ${e.name}, ${n} × $${(pax / 100).toFixed(0)}`, cents: pax * n },
    { label: `Squishy capsules + rhinestone stickers, ${n} × $${(container / 100).toFixed(0)}`, cents: container * n },
  ];
  if (plan.clicker) {
    const unit = lock && lock.clicker != null ? lock.clicker : C.CLICKER[plan.clicker];
    squishy.push({ label: `NOMI clicker keychains: ${plan.clicker}-key base, ${n} × $${(unit / 100).toFixed(0)}`, cents: unit * n });
  }
  if (plan.wax && plan.activity !== 'clicker') {
    squishy.push({
      label: plan.experience === 'both'
        ? `Wax Cracking duo deal, ${n} × $${(pick(lock, 'WAX_DUO') / 100).toFixed(2)} (2 squishies each)`
        : `Wax Cracking, ${n * e.per} squishies × $${(pick(lock, 'WAX') / 100).toFixed(0)}`,
      cents: waxCents(plan.experience, n, lock),
    });
  }
  squishy.push({ label: `One-time travel & set-up (up to ${C.TEAM_HOURS} hours${big ? `, ${C.BIG_PAX}+ participants` : ''})`, cents: logistics });
  const addons = plan.addons.map((id) => {
    const p = BY_ID[id];
    const q = qty(p, plan);
    const unit = lock && lock.addons && id in lock.addons ? lock.addons[id] : p.price;
    return {
      id, category: p.cat, name: p.name, vendor: p.vendor, status: p.status, quantity: q,
      // null = priced in the quotation (e.g. cakes); never counted as zero
      cents: unit == null ? null : unit * q,
      demo: p.status === 'demo',
    };
  });
  // A plan under the minimum spend that the customer chose to keep (or a revision that fell below it) is topped up to it
  const base = squishy.reduce((a, l) => a + l.cents, 0), topUpCents = plan.topUp ? Math.max(0, C.MIN_SPEND - spendOf({ squishyCents: base, addons })) : 0;
  if (topUpCents) squishy.push({ label: TOP_UP, cents: topUpCents });
  const squishyCents = base + topUpCents;

  // An agreed one-off charge of ours, e.g. "Extra 30 minutes" (dashboard revisions only; not part of the minimum spend)
  if (plan.extra) addons.push({ id: 'extra-charge', category: 'extra', name: plan.extra.label, vendor: 'Tom & Stefanie', status: 'approved', quantity: 1, cents: plan.extra.cents, demo: false });
  // Lines agreed with the customer, e.g. 3 more clickers on the day, or money off (dashboard only, lib/bookings.js cleanExtras)
  for (const x of plan.extras || []) addons.push({ id: 'x:' + x.label, category: 'extra', name: x.label, vendor: 'Tom & Stefanie', status: 'approved', quantity: x.qty, cents: x.cents * x.qty, demo: false });
  const pricedAddons = addons.filter((a) => a.cents != null).reduce((a, l) => a + l.cents, 0);
  const onQuote = addons.filter((a) => a.cents == null);

  return {
    billableParticipants: n,
    squishy, squishyCents, topUpCents,
    addons, onQuote,
    totalCents: squishyCents + pricedAddons,
  };
}

/**
 * Minimum spend (owner, 21 Dec 2026): the DIY activity, travel & set-up and our own add-ons (OURS) must reach $500.
 * Partner add-ons don't count, and it's before any offer. plan.topUp = they agreed to pay the minimum instead. Returns null when it's met, otherwise what to tell the customer.
 */
export const MIN_SPEND = C.MIN_SPEND;
const ours = (plan) => (plan.addons || []).filter((id) => OURS.includes(id));
export function minPeople(plan, lock) {
  for (let n = C.MIN_PAX; n < 60; n++) if (spendOf(priceRequest({ ...plan, participants: n, addons: ours(plan), extra: null, topUp: false }, lock)) >= C.MIN_SPEND) return n;
  return 60;
}
export function minSpendError(plan, lock) {
  if (spendOf(priceRequest({ ...plan, addons: ours(plan) }, lock)) >= C.MIN_SPEND) return null;
  return `Our minimum spend is $${C.MIN_SPEND / 100}, including travel & set-up (partner add-ons don’t count). This choice needs at least ${minPeople(plan, lock)} participants, or you can pay the minimum. Please check step 1 (Activity).`;
}

export function isKnownAddon(id) { return Object.prototype.hasOwnProperty.call(BY_ID, id); }
/** Which personalisation an add-on accepts, e.g. { colours, text, notes, images }, or null. */
export function addonCustom(id) { return (BY_ID[id] && BY_ID[id].custom) || null; }
export function addonName(id) { return BY_ID[id] ? BY_ID[id].name : id; }
export function addonInfo(id) { const p = BY_ID[id]; return p ? { id, name: p.name, vendor: p.vendor, cat: p.cat, price: p.price } : null; }
export const ADDON_LIST = C.P.map((p) => ({ id: p.id, name: p.name, vendor: p.vendor, cat: p.cat, price: p.price }));
export const EXPERIENCES = Object.keys(C.EXP);
export const ACTIVITIES = ['squishy', 'clicker', 'both']; // Squishy only, NOMI clickers only, Squishy + Clicker
export const CLICKER_SIZES = Object.keys(C.CLICKER || {}).map(Number);
/** The booked activity in words, e.g. "Duo: Jelly + Crunchy + NOMI clickers". */
export function activityName(plan) {
  const e = C.EXP[plan.experience] || { name: plan.experience }, a = plan.activity || (plan.clicker ? 'both' : 'squishy');
  return a === 'clicker' ? 'NOMI clicker keychains' : a === 'both' ? `${e.name} + NOMI clickers` : e.name;
}
/** The free extra set for people who came through a friend's link or a link we made (owner, 28 Dec 2026), exactly as booked, e.g. "Duo squishy set + 9-key clicker". Same words as extraName in src/app.js. */
export function extraSetName(plan) {
  const a = plan.activity;
  return [a === 'clicker' ? '' : { jelly: 'Jelly squishy', crunchy: 'Crunchy squishy', both: 'Duo squishy set' }[plan.experience], plan.clicker ? plan.clicker + '-key clicker' : ''].filter(Boolean).join(' + ');
}
export const EXP_NAME = Object.fromEntries(Object.entries(C.EXP).map(([k, e]) => [k, e.name]));
export const CATEGORY_TITLES = Object.fromEntries(C.CATS.map((c) => [c.id, c.title]));
export const money = (cents) => '$' + (cents / 100).toLocaleString('en-SG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
