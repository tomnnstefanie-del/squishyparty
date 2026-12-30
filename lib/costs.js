// What one party earns: sales minus kits, staff, partners, other costs, gifts and rewards. One place for the sums, used
// by the dashboard's Money tab and the scorecard (lib/scorecard.js), so the two can never disagree. Integer cents.
//   settings  the usual costs (cc:settings): jellyCents / crunchyCents / duoCents per person's kit (KIT_DEFAULTS until
//             changed), clicker4Cents … clicker9Cents per clicker of that size (clickerCents, the old single cost for
//             every size, is used for a size until its own is typed in), staffCents per party, partnerCostPct, bonusCostCents
//   b.costs   what this party really cost, typed on the dashboard: { staff: [{ name, hours, rateCents }],
//             other: [{ label, cents }], kitsCents, partnerCents }. These replace the usual costs.
// A cost nobody has entered is listed in `missing`, never silently counted as zero.
import { IN_HOUSE } from './stats.js';
import { BONUS_COST_CENTS } from './gift.js';

// The free extra set is only for friends' links and links we made (owner, 28 Dec 2026), stored as `extraSet` on the booking.
// Bookings from 23 Dec 2026 until then don't have the field: all of them were promised the extra set.
export const hasExtraSet = (b) => (b.extraSet != null ? !!b.extraSet : String(b.at || '') >= '2026-12-23');
/** What one person's squishy kit costs us (owner, 28 Dec 2026). Duo = one Jelly and one Crunchy. Editable on the dashboard. */
export const KIT_DEFAULTS = { jellyCents: 400, crunchyCents: 400, duoCents: 800 };
const KIT = { jelly: ['Jelly', 'jellyCents'], crunchy: ['Crunchy', 'crunchyCents'], both: ['Duo', 'duoCents'] };
/** What one NOMI clicker costs us: each size has its own cost (owner, 30 Dec 2026). null = not entered. */
export const CLICKER_COST_SIZES = [4, 5, 6, 8, 9];
export const clickerCostOf = (size, S) => S[`clicker${size}Cents`] ?? S.clickerCents ?? null;
const sum = (xs, f) => (xs || []).reduce((a, x) => a + (f(x) || 0), 0);
export const staffCostOf = (rows) => sum(rows, (r) => Math.round(r.hours * r.rateCents));
/** What the customer pays: the booking total less the $10 off, if they have one. */
export const dueOf = (b) => (b.totalCents || 0) - (b.discountCents || 0);

export function partyCosts(b, settings = {}, rewardCents = 0) {
  const S = settings, c = b.costs || {}, plan = b.plan || {}, missing = [];
  const sets = (b.participants || 0) + (hasExtraSet(b) ? 1 : 0);
  const kind = plan.activity || (plan.clicker ? 'both' : 'squishy');
  const [kitName, kitKey] = KIT[plan.experience] || KIT.jelly, kitCents = S[kitKey] != null ? S[kitKey] : KIT_DEFAULTS[kitKey];
  const squishies = kind === 'clicker' ? 0 : sets, clickers = kind === 'squishy' ? 0 : sets, kitLines = [];
  let kits = c.kitsCents;
  if (kits == null) {
    if (squishies) kitLines.push({ name: kitName, n: squishies, cents: kitCents });
    const each = clickerCostOf(plan.clicker, S), name = `${plan.clicker ? plan.clicker + '-key ' : ''}clicker`;
    if (clickers && each == null) missing.push(name + ' cost');
    else if (clickers) kitLines.push({ name, n: clickers, cents: each });
    kits = sum(kitLines, (k) => k.n * k.cents);
  }
  const rows = c.staff || [];
  if (!rows.length && S.staffCents == null) missing.push('manpower');
  const staff = rows.length ? staffCostOf(rows) : S.staffCents || 0;
  const partnerSales = sum(((b.lines || {}).addons || []).filter((a) => a.vendor !== IN_HOUSE), (a) => a.cents);
  const partner = c.partnerCents != null ? c.partnerCents : Math.round(partnerSales * (S.partnerCostPct != null ? S.partnerCostPct : 100) / 100);
  const other = sum(c.other, (o) => o.cents);
  const bonus = S.bonusCostCents != null ? S.bonusCostCents : BONUS_COST_CENTS;
  const giftClicker = b.partyItem === 'clicker' ? clickerCostOf(plan.clicker || 4, S) : null; // the size they booked; 4-key with squishies only
  const gift = b.gift === 'B' || b.friendSquishy || b.partyGift ? (giftClicker ?? bonus) : 0;
  const costs = kits + staff + partner + other + gift + rewardCents, sales = dueOf(b);
  return { salesCents: sales, kitsCents: kits, kitLines, staffCents: staff, staffActual: rows.length > 0, partnerCents: partner, otherCents: other, giftCents: gift, rewardCents,
    costsCents: costs, profitCents: sales - costs, marginPct: sales > 0 ? Math.round(((sales - costs) / sales) * 100) : null, missing };
}

const text = (s, n) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const okCents = (c, max = 10_000_000) => Number.isInteger(c) && c >= 0 && c <= max;
/** Tidies the costs typed for one party. Returns { costs } or { error }. */
export function cleanCosts(input) {
  const i = input || {}, out = { staff: [], other: [] };
  for (const r of (Array.isArray(i.staff) ? i.staff : []).slice(0, 20)) {
    const name = text(r && r.name, 40), hours = Math.round(Number(r && r.hours) * 100) / 100;
    if (!name) return { error: 'Add a name for each person, e.g. Hui Min.' };
    if (!(hours > 0 && hours <= 24)) return { error: `Check the hours for ${name}, e.g. 3.5.` };
    if (!okCents(r.rateCents, 100_000)) return { error: `Check the hourly pay for ${name}, e.g. 15.00.` };
    out.staff.push({ name, hours, rateCents: r.rateCents });
  }
  for (const o of (Array.isArray(i.other) ? i.other : []).slice(0, 20)) {
    const label = text(o && o.label, 60);
    if (!label) return { error: 'Say what each other cost was for, e.g. Grab.' };
    if (!okCents(o.cents)) return { error: `Check the amount for ${label}, e.g. 25.00.` };
    out.other.push({ label, cents: o.cents });
  }
  for (const k of ['kitsCents', 'partnerCents']) if (i[k] != null) { if (!okCents(i[k])) return { error: 'Check the kit and partner costs.' }; out[k] = i[k]; }
  return { costs: out };
}
