// Unit tests for server pricing, validation and the Telegram message.
import assert from 'node:assert/strict';
import { partyCosts, CLICKER_COST_SIZES } from '../lib/costs.js';
import { CLICKER_SIZES, extraSetName, priceRequest, ratesOf, minPeople, minSpendError } from '../lib/pricing.js';
import { SETTING_KEYS } from '../lib/scorecard.js';
import { giftItemName } from '../lib/gift.js';
import { validateRequest, RequestError } from '../lib/validate.js';
import { buildMessage, whatsappLink, customerGreeting, afterPartyMessage } from '../lib/telegram.js';
process.env.TELEGRAM_BOT_TOKEN = 'unit:token';
const otp = await import('../lib/otp.js');
const { confirmationEmail } = await import('../lib/emails.js');
const { quotePdf, referralDiscount, friendSquishyFor, partyGiftFor } = await import('../lib/quote-pdf.js');
const { validateFeedback } = await import('../lib/feedback.js');
const Ref = await import('../lib/referral.js');
const { statusLink, checkStatusToken } = await import('../lib/status-link.js');
const nodeFs = await import('node:fs');
const nodeZlib = await import('node:zlib');
const Stats = await import('../lib/stats.js');
const Score = await import('../lib/scorecard.js');

let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log('  ✓', name); };
const plan = (o = {}) => ({ participants: 10, experience: 'both', wax: false, addons: [], ...o });

console.log('pricing');
t('Duo, 10 participants = $300 + $150 travel = $450', () => assert.equal(priceRequest(plan()).totalCents, 45000));
t('Duo + wax duo deal for 10 = $485 ($3.50 per person for both squishies)', () => assert.equal(priceRequest(plan({ wax: true })).totalCents, 48500));
t('Jelly, 10 participants = $330; + wax $20 = $350', () => { assert.equal(priceRequest(plan({ experience: 'jelly' })).totalCents, 33000); assert.equal(priceRequest(plan({ experience: 'jelly', wax: true })).totalCents, 35000); });
t('Crunchy, 10 participants = $350', () => assert.equal(priceRequest(plan({ experience: 'crunchy' })).totalCents, 35000));
t('Minimum 10: 6 participants priced as 10', () => { const p = priceRequest(plan({ participants: 6 })); assert.equal(p.billableParticipants, 10); assert.equal(p.totalCents, 45000); });
t('No deposit is worked out (nothing is paid online)', () => { const p = priceRequest(plan()); assert.equal(p.depositCents, undefined); assert.equal(p.holdCents, undefined); });
t('Per-person add-on is charged per participant (favour bags, 10 × $6)', () => { const p = priceRequest(plan({ addons: ['s-favours'] })); assert.equal(p.addons[0].quantity, 10); assert.equal(p.addons[0].cents, 6000); });
t('Removed vendors are no longer accepted', () => { assert.throws(() => priceRequest(plan({ addons: ['f-bento'] }))); });
t('Cakes are on quote, never counted as $0', () => { const p = priceRequest(plan({ addons: ['bs-custom'] })); assert.equal(p.addons[0].cents, null); assert.equal(p.onQuote.length, 1); assert.equal(p.totalCents, 45000); });

console.log('search (SEO)');
{
  const fs = await import('node:fs'); const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  t('page is indexable, with title, description and canonical', () => { assert.ok(!/noindex/.test(html)); assert.match(html, /<title>[^<]*Singapore[^<]*<\/title>/); assert.match(html, /<meta name="description" content="[^"]{80,170}">/); assert.match(html, /<link rel="canonical" href="https:\/\/[^"]+\/">/); });
  t('structured data is valid JSON with the FAQ', () => { const j = JSON.parse(html.match(/application\/ld\+json">(.*?)<\/script>/)[1]); const faq = j['@graph'].find((x) => x['@type'] === 'FAQPage'); assert.ok(faq.mainEntity.length >= 5); });
  t('SEO/AEO: the six search questions are in the FAQ, the FAQ page, its structured data and llms.txt', () => {
    const read = (f) => fs.readFileSync(new URL('../public/' + f, import.meta.url), 'utf8');
    const faqPage = read('faq.html'), llms = read('llms.txt'), sitemap = read('sitemap.xml'), robots = read('robots.txt');
    const qs = ['Where can I find DIY workshops in Singapore?', 'What are some creative corporate team building activities in Singapore?', 'How much does a customised clicker workshop cost?',
      'Can I book a squishy-making workshop for a birthday party?', 'Does Confetti Club provide on-site corporate event workshops?', 'What activities can I organise for a company family day?'];
    const ldOf = (h) => JSON.parse(h.match(/application\/ld\+json">(.*?)<\/script>/)[1])['@graph'];
    const homeQs = ldOf(html).find((x) => x['@type'] === 'FAQPage').mainEntity.map((q) => q.name);
    const pageQs = ldOf(faqPage).find((x) => x['@type'] === 'FAQPage').mainEntity.map((q) => q.name);
    for (const q of qs) { assert.ok(html.includes(q) && faqPage.includes(q) && llms.includes(q), q); assert.ok(homeQs.includes(q) && pageQs.includes(q), 'structured data: ' + q); }
    assert.ok(!/noindex/.test(faqPage)); assert.match(faqPage, /<link rel="canonical" href="[^"]*\/faq\.html">/); assert.match(faqPage, /<h1>/);
    assert.match(sitemap, /\/faq\.html</); assert.match(robots, /User-agent: GPTBot\nAllow: \//); assert.match(robots, /User-agent: ClaudeBot\nAllow: \//); assert.match(robots, /Disallow: \/api\//);
    const svc = ldOf(html).filter((x) => x['@type'] === 'Service');
    assert.deepEqual(svc.map((x) => [x.offers.lowPrice, x.offers.highPrice]), [[16, 28], [13, 23]]);
  });
  t('robots.txt allows search engines and points at the sitemap', () => { const r = fs.readFileSync(new URL('../public/robots.txt', import.meta.url), 'utf8'); assert.match(r, /Allow: \//); assert.match(r, /Sitemap: /); const hs = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')).headers; assert.ok(!JSON.stringify(hs.find((h) => h.source === '/(.*)')).includes('noindex')); /* only private pages and APIs are noindex */ });
}

console.log('email codes');
t('a correct code verifies; a wrong code, other email or expired token does not', () => {
  const { code, token } = otp.issueCode('Sarah@Example.com');
  assert.ok(otp.checkCode('sarah@example.com', code, token));
  assert.ok(!otp.checkCode('sarah@example.com', code === '123456' ? '654321' : '123456', token));
  assert.ok(!otp.checkCode('other@example.com', code, token));
  assert.ok(!otp.checkCode('sarah@example.com', code, token, Date.now() + 11 * 60 * 1000));
});
t('verified token only works for the same email and expires', () => {
  const v = otp.issueVerified('a@b.co'); assert.ok(otp.checkVerified('A@B.co', v)); assert.ok(!otp.checkVerified('c@b.co', v));
  assert.ok(!otp.checkVerified('a@b.co', v, Date.now() + 3 * 3600 * 1000)); assert.ok(!otp.checkVerified('a@b.co', 'garbage'));
});

console.log('validation');
const good = () => ({ v: 1, plan: { ...plan({ participants: 20 }), date: '2099-01-01', start: '14:00', end: '16:00' }, contact: { parentName: 'Sarah Tan', phone: '8123 4567', email: 'sarah@example.com', venueName: 'Condo function room', address: '1 Example Road', postalCode: '123456', notes: '' }, consent: true, website: '' });
const dateOK = () => { const g = good(); const d = new Date(); d.setMonth(d.getMonth() + 2); g.plan.date = d.toISOString().slice(0, 10); return g; };
const bad = (mut, field) => { const g = dateOK(); mut(g); assert.throws(() => validateRequest(g), (e) => e instanceof RequestError && (!field || e.field === field)); };
t('accepts a good request and normalises the phone', () => assert.equal(validateRequest(dateOK()).contact.phone, '6581234567'));
t('accepts +65 prefix', () => { const g = dateOK(); g.contact.phone = '+65 9123 4567'; assert.equal(validateRequest(g).contact.phone, '6591234567'); });
t('accepts other countries by their length', () => { const g = dateOK(); g.contact.phoneCountry = 'US'; g.contact.phone = '(201) 555-0123'; assert.equal(validateRequest(g).contact.phone, '12015550123'); g.contact.phoneCountry = 'GB'; g.contact.phone = '07400 123456'; assert.equal(validateRequest(g).contact.phone, '447400123456'); });
t('rejects a number with the wrong length for its country', () => bad((g) => { g.contact.phoneCountry = 'US'; g.contact.phone = '201 555 012'; }, 'phone'));
t('rejects a non-Singapore mobile', () => bad((g) => { g.contact.phone = '1234 5678'; }, 'phone'));
t('rejects an unknown add-on id (tampering)', () => bad((g) => { g.plan.addons = ['free-unicorn']; }, 'addons'));
t('rejects an unknown experience', () => bad((g) => { g.plan.experience = 'gold'; }, 'experience'));
t('rejects end time before start', () => bad((g) => { g.plan.end = '13:00'; }, 'time'));
t('rejects a past date', () => bad((g) => { g.plan.date = '2020-01-01'; }, 'date'));
t('rejects a bad postal code', () => bad((g) => { g.contact.postalCode = '12345'; }, 'postalCode'));
t('requires consent', () => bad((g) => { g.consent = false; }, 'consent'));
t('ignores browser totals (never used for pricing)', () => { const g = dateOK(); g.client = { totalCents: 1 }; assert.equal(validateRequest(g).clientTotalCents, 1); });
t('rejects participants outside 1–60', () => { bad((g) => { g.plan.participants = 0; }, 'participants'); bad((g) => { g.plan.participants = 61; }, 'participants'); });
t('old children/adults/budget fields are not accepted or passed on', () => { const g = dateOK(); delete g.plan.participants; g.plan.children = 10; assert.throws(() => validateRequest(g), (e) => e.field === 'participants'); const ok = validateRequest({ ...dateOK(), plan: { ...dateOK().plan, budgetCents: 5 } }); assert.equal(ok.plan.budgetCents, undefined); });

console.log('telegram message');
const v = validateRequest({ ...dateOK(), plan: { ...dateOK().plan, wax: true, addons: ['bs-custom', 's-favours', 'pp-face-2'] }, contact: { ...dateOK().contact, notes: 'Lift <b>B</b>, level 2' } });
const price = priceRequest(v.plan);
const msg = buildMessage({ ref: 'SP-TEST-0001', plan: v.plan, contact: v.contact, price, clientTotalCents: 1 });
t('includes contact, date, venue, address, postal', () => { for (const s of ['Sarah Tan', '+65 8123 4567', 'sarah@example.com', 'Condo function room', '1 Example Road, Singapore 123456', '2:00 pm–4:00 pm']) assert.ok(msg.includes(s), s); });
t('lists participants, squishy lines and every add-on, with no deposit or budget', () => { assert.ok(!/deposit|budget|PayNow/i.test(msg)); for (const s of ['20 participants', 'Duo: Jelly + Crunchy', 'Wax Cracking duo deal', 'travel', 'Custom cake', 'Butter Studio', 'on quote', 'Party favour bags ×20', 'Face painting']) assert.ok(msg.includes(s), s); });
t('escapes HTML in customer text', () => assert.ok(msg.includes('Lift &lt;b&gt;B&lt;/b&gt;, level 2')));
t('flags when the page total differs from the server total', () => assert.ok(msg.includes('server price above is the one to quote')));
t('confirmation email: we’ll WhatsApp them to confirm availability, nothing to pay', () => {
  const e = confirmationEmail({ ref: 'SP-TEST-0001', plan: v.plan, contact: v.contact, price });
  for (const s of ['SP-TEST-0001', 'reach out on WhatsApp at +65 8123 4567', 'Participants: 20', 'nothing to pay at this stage', 'one quotation', '15 minutes before']) assert.ok(e.text.includes(s), s);
  assert.ok(!/verified by our team|The Confetti Club/.test(e.text + e.html));
  assert.ok(!/deposit|PayNow/i.test(e.text + e.html)); assert.equal(e.attachments.length, 0);
  assert.ok(!e.html.includes('<b>B</b>'));
});
t('company booking: needs a company name, checks UEN and billing email', () => {
  const g = dateOK(); g.bookingFor = 'company';
  assert.throws(() => validateRequest(g), (e) => e.field === 'companyName');
  g.contact.companyName = 'Acme Pte Ltd'; g.contact.companyUen = 'bad uen!'; assert.throws(() => validateRequest(g), (e) => e.field === 'companyUen');
  g.contact.companyUen = '201912345k'; g.contact.billingEmail = 'nope'; assert.throws(() => validateRequest(g), (e) => e.field === 'billingEmail');
  g.contact.billingEmail = 'finance@acme.sg'; const ok = validateRequest(g);
  assert.equal(ok.bookingFor, 'company'); assert.equal(ok.contact.companyUen, '201912345K');
});
t('company booking: Telegram asks for an invoice; email says nothing to pay now', () => {
  const g = dateOK(); g.bookingFor = 'company'; Object.assign(g.contact, { companyName: 'Acme Pte Ltd', billingEmail: 'finance@acme.sg' });
  const c = validateRequest(g), pr = priceRequest(c.plan);
  const m = buildMessage({ ref: 'SP-1', plan: c.plan, contact: c.contact, price: pr, clientTotalCents: null });
  assert.ok(m.includes('Acme Pte Ltd') && m.includes('Invoice to finance@acme.sg') && m.includes('CORPORATE BOOKING: yes')); assert.ok(!m.includes('holding deposit'));
  const e = confirmationEmail({ ref: 'SP-1', plan: c.plan, contact: c.contact, price: pr });
  assert.ok(e.text.includes('nothing to pay at this stage') && e.text.includes('finance@acme.sg')); assert.ok(!e.text.includes('holding deposit'));
  assert.equal(validateRequest(dateOK()).bookingFor, 'family');
});
t('PDF quotation is a valid PDF with every object where the index says', () => {
  const pdf = quotePdf({ ref: 'SP-1', issued: new Date('2026-10-27'), plan: v.plan, contact: v.contact, price, bookingFor: 'family', discountCents: 0, contactEmail: 'hi@example.com', site: 'https://example.com' });
  const s = pdf.toString('latin1');
  assert.ok(s.startsWith('%PDF-1.4') && s.trimEnd().endsWith('%%EOF'));
  const xref = Number(/startxref\n(\d+)/.exec(s)[1]); assert.ok(s.slice(xref).startsWith('xref'));
  const offs = [...s.slice(xref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => +m[1]);
  offs.forEach((o, i) => assert.ok(s.slice(o).startsWith(`${i + 1} 0 obj`), `object ${i + 1}`));
  assert.ok(s.includes('/DCTDecode') && s.includes('/Helvetica-Bold'));
});
t('quotation email attaches the PDF, with a quotation subject', () => {
  const e = confirmationEmail({ ref: 'SP-2', plan: v.plan, contact: v.contact, price, quote: { pdf: Buffer.from('%PDF-1.4'), filename: 'Confetti-Club-Quotation-Q-SP-2.pdf', totalCents: price.totalCents - 1000, discountCents: 1000 } });
  assert.equal(e.subject, 'Your Confetti Club Quotation | Q-SP-2');
  assert.equal(e.attachments.length, 1); assert.equal(e.attachments[0].contentType, 'application/pdf');
  for (const s of ['itemised PDF quotation is attached', 'not yet confirmed', 'Confetti Club', 'with your $10 off']) assert.ok((e.text + e.html).includes(s), s);
  const f = confirmationEmail({ ref: 'SP-3', plan: v.plan, contact: v.contact, price, quote: { pdf: Buffer.from('%PDF-1.4'), filename: 'q.pdf', totalCents: price.totalCents, discountCents: 0, freeSquishy: true } });
  assert.ok(f.html.includes('plus a free Jelly squishy for the birthday child') && !f.html.includes('$10 off'));
});
t('friend’s code: a free jelly squishy (no $10 off), not their own, first party only; the capsule QR is $10 off', () => {
  const { makeReferralCode, readReferralCode, samePerson } = Ref; const code = makeReferralCode('Mia Tan');
  assert.equal(referralDiscount({ code }, readReferralCode, samePerson, 'Sarah Lim'), 0);
  assert.equal(friendSquishyFor({ code }, readReferralCode, samePerson, 'Sarah Lim'), true);
  assert.equal(friendSquishyFor({ code }, readReferralCode, samePerson, 'Mia Lee'), false);
  assert.equal(friendSquishyFor({ code, returning: true }, readReferralCode, samePerson, 'Sarah Lim'), false);
  assert.equal(friendSquishyFor({ code: 'MIA-ZZZZ' }, readReferralCode, samePerson, 'Sarah Lim'), false);
  assert.equal(friendSquishyFor({ source: 'capsule' }, readReferralCode, samePerson, 'Sarah Lim'), false);
  const buf = quotePdf({ ref: 'SP-261107-AB12', issued: new Date('2026-11-07T10:00:00+08:00'), plan: v.plan, contact: v.contact, price, bookingFor: 'family', discountCents: 0, friendSquishy: true, site: 'https://example.sg' });
  const pdf = [...buf.toString('latin1').matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)].map((m) => { try { return nodeZlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { return ''; } }).join('');
  assert.ok(pdf.includes('a free Jelly squishy for the birthday child') && !pdf.includes('$10 off'));
  const g = dateOK(); g.referral = { code: 'MIA-K7Q2', partyItem: 'clicker' }; g.plan.activity = 'squishy'; g.plan.clicker = 0; assert.equal(validateRequest(g).referral.partyItem, 'clicker'); // their choice, whatever the activity
  g.plan.activity = 'both'; g.plan.clicker = 6; assert.equal(validateRequest(g).referral.partyItem, 'clicker');
  assert.equal(referralDiscount({ code }, readReferralCode, samePerson, 'Mia Lee'), 0); // same first name: the team checks
  assert.equal(referralDiscount({ code, returning: true }, readReferralCode, samePerson, 'Sarah Lim'), 0);
  assert.equal(referralDiscount({ code: 'MIA-ZZZZ' }, readReferralCode, samePerson, 'Sarah Lim'), 0);
  assert.equal(referralDiscount({ source: 'capsule' }, readReferralCode, samePerson, 'Sarah Lim'), 1000);
  assert.equal(referralDiscount({}, readReferralCode, samePerson, 'Sarah Lim'), 0);
});
t('after-party message has care tips, the feedback link with their reference, and their referral link', () => {
  const m = afterPartyMessage({ ref: 'SP-261107-AB12', contact: v.contact, shareCode: 'SARAH-AB23', site: 'https://example.sg' });
  for (const x of ['https://example.sg/#care', 'https://example.sg/feedback.html?ref=SP-261107-AB12', '?ref=SARAH-AB23', 'FREE Jelly Squishy (worth $18) OR a FREE Clicker', 'Hii Sarah!', 'celebrating with Confetti Club', 'at our party']) assert.ok(m.includes(x), x);
  assert.ok(!m.includes('$10') && !m.includes('**'));
  const n = afterPartyMessage({ ref: 'SP-1', contact: v.contact, shareCode: 'SARAH-AB23', site: 'https://example.sg', activity: 'clicker', child: 'Claudia' });
  assert.ok(n.includes('celebrating Claudia’s special day with') && n.includes('at Claudia’s birthday party') && n.includes('their own clickers') && !n.includes('#care'));
});
t('feedback: 1-5 stars only, unknown references dropped, photo must be a JPEG', () => {
  assert.throws(() => validateFeedback({ rating: 6 }), (e) => e.field === 'rating');
  assert.equal(validateFeedback({ rating: 5, ref: 'not-a-ref' }).ref, '');
  assert.throws(() => validateFeedback({ rating: 5, photo: 'data:text/html;base64,AAAA' }), (e) => e.field === 'photo');
  assert.equal(validateFeedback({ rating: 4, photo: 'data:image/jpeg;base64,AAAA' }).photo, 'AAAA');
});
t('status links are signed: changing the reference or status breaks them', () => {
  const u = new URL(statusLink('https://example.sg', 'SP-261107-AB12', 'contacted')), tok = u.searchParams.get('t');
  assert.ok(checkStatusToken('SP-261107-AB12', 'contacted', tok));
  assert.ok(!checkStatusToken('SP-261107-AB13', 'contacted', tok) && !checkStatusToken('SP-261107-AB12', 'confirmed', tok) && !checkStatusToken('SP-261107-AB12', 'contacted', ''));
});
t('security headers: HSTS, no plugins, no framing, private pages not indexed', () => {
  const v = JSON.parse(nodeFs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')), all = JSON.stringify(v.headers);
  for (const x of ['Strict-Transport-Security', "object-src 'none'", "frame-ancestors 'none'", 'X-Content-Type-Options', '/(admin|feedback|change).html']) assert.ok(all.includes(x), x);
});
t('the daily bump runs at 9am Singapore time', () => { const v = JSON.parse(nodeFs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')); assert.deepEqual(v.crons, [{ path: '/api/digest', schedule: '0 1 * * *' }]); });
t('quotation package line costs exactly the same as the itemised breakdown', () => {
  const zlib = nodeZlib, text = (buf) => { const s = buf.toString('latin1'); return [...s.matchAll(/stream\n([\s\S]*?)\nendstream/g)].map((m) => { try { return zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { return ''; } }).join(''); };
  const q = { ref: 'SP-1', issued: new Date('2026-10-27'), plan: v.plan, contact: { ...v.contact, companyName: 'Acme' }, price, discountCents: 0, contactEmail: 'x@example.com', site: 'https://e.sg' };
  const pkg = text(quotePdf({ ...q, bookingFor: 'company' })), det = text(quotePdf({ ...q, bookingFor: 'company', detailed: true })), fam = text(quotePdf({ ...q, bookingFor: 'family', contact: v.contact }));
  const total = 'S$' + (price.totalCents / 100).toLocaleString('en-SG', { minimumFractionDigits: 2 });
  assert.ok(pkg.includes('Corporate Team Bonding Workshop Package') && pkg.includes(total));
  assert.ok(det.includes('Squishy DIY') && !det.includes('Workshop Package') && det.includes(total));
  assert.ok(fam.includes('Birthday Party Activity Package') && fam.includes(total));
  // The free extra set: only on quotations for a friend's link or a link we made, never on an invoice (owner, 28 Dec 2026)
  const xq = (o) => text(quotePdf({ ...q, bookingFor: 'family', contact: v.contact, ...o })), invoice = { no: 'INV-SP-1-1', payTo: '' };
  assert.ok(!fam.includes('1 extra ') && xq({ extraSet: true }).includes('1 extra ') && !xq({ extraSet: true }).includes('every booking'));
  assert.ok(!xq({ invoice, paidCents: 0 }).includes('1 extra ') && !xq({ invoice, paidCents: 0, extraSet: true }).includes('1 extra '));
});
t('kits cost $4 for a Jelly, $4 for a Crunchy and $8 for a Duo until changed on the dashboard', () => {
  const kits = (experience, settings = {}, more = {}) => partyCosts({ participants: 10, extraSet: false, totalCents: 50000, plan: { activity: 'squishy', experience, clicker: 0 }, lines: { addons: [] }, ...more }, settings);
  assert.deepEqual(['jelly', 'crunchy', 'both'].map((e) => kits(e).kitsCents), [4000, 4000, 8000]);
  assert.deepEqual(kits('jelly').missing, ['manpower']); assert.equal(kits('both', { duoCents: 750 }).kitsCents, 7500);
  assert.equal(kits('jelly', {}, { extraSet: true }).kitsCents, 4400); assert.equal(kits('both', {}, { costs: { kitsCents: 9900 } }).kitsCents, 9900);
  const both = kits('both', { clickerCents: 500 }, { plan: { activity: 'both', experience: 'both', clicker: 9 } }); assert.equal(both.kitsCents, 13000);
  assert.ok(kits('both', {}, { plan: { activity: 'both', experience: 'both', clicker: 9 } }).missing.includes('9-key clicker cost'));
});
t('each NOMI clicker size has its own cost; a size without one uses the old single cost', () => {
  assert.deepEqual(CLICKER_COST_SIZES, CLICKER_SIZES); for (const n of CLICKER_SIZES) assert.ok(SETTING_KEYS[`clicker${n}Cents`]);
  const at = (clicker, S, more = {}) => partyCosts({ participants: 10, extraSet: false, totalCents: 50000, plan: { activity: 'clicker', clicker }, lines: { addons: [] }, ...more }, S);
  const S = { clicker4Cents: 300, clicker9Cents: 700, staffCents: 0 };
  assert.deepEqual([at(4, S).kitsCents, at(9, S).kitsCents], [3000, 7000]); assert.deepEqual(at(9, S).kitLines, [{ name: '9-key clicker', n: 10, cents: 700 }]);
  assert.deepEqual(at(6, S).missing, ['6-key clicker cost']); assert.equal(at(6, { ...S, clickerCents: 400 }).kitsCents, 4000);
  assert.equal(at(9, S, { friendSquishy: true, partyItem: 'clicker' }).giftCents, 700); // the gift is the size they booked
  assert.equal(partyCosts({ participants: 10, extraSet: false, totalCents: 50000, friendSquishy: true, partyItem: 'clicker', plan: { activity: 'squishy', experience: 'jelly' }, lines: { addons: [] } }, S).giftCents, 300);
});
t('a revision keeps the quoted unit prices for items already on the booking', () => {
  const p = { participants: 15, experience: 'both', wax: false, addons: [] }, rates = ratesOf(p);
  rates.exp.both = 2000; // as if the Duo was $20 when quoted
  assert.equal(priceRequest({ ...p, participants: 20 }, rates).squishy[0].cents, 2000 * 20);
  assert.equal(priceRequest({ ...p, participants: 20, experience: 'jelly' }, rates).squishy[0].cents, 1600 * 20); // a new choice uses today's price
});
t('scorecard: paid parties, revenue, contribution, CAC by touchpoint and ROI follow the slide formulas', () => {
  const at = (d) => d + 'T02:00:00.000Z', L = (squishy, addons) => ({ squishyCents: squishy, addons });
  const books = [
    // capsule family, 10 kids, $300 squishy + $100 partner cake, $10 off, paid in full
    { ref: 'A', at: at('2026-10-05'), date: '2026-10-10', participants: 10, totalCents: 40000, discountCents: 1000, via: 'capsule', source: 'capsule', lines: L(30000, [{ vendor: 'Butter Studio', cents: 10000 }]) },
    // friend of A's family, 10 kids, $300, $10 off, deposit only
    { ref: 'B', at: at('2026-10-12'), date: '2026-11-20', participants: 10, totalCents: 30000, discountCents: 1000, via: 'friend', code: 'ANN-AB12', lines: L(30000, []) },
    // returning company, direct, deposit
    { ref: 'C', at: at('2026-10-13'), date: '2026-11-25', participants: 20, totalCents: 60000, via: '', source: '', companyName: 'Acme', yearly: true, returning: ['OLD'], lines: L(60000, []) },
    // request that didn't book
    { ref: 'D', at: at('2026-10-14'), date: '2026-11-30', participants: 8, totalCents: 24000, via: '', source: 'instagram', lines: L(24000, []) },
  ];
  const life = { A: { confirmed: 'x', paid: 'x' }, B: { confirmed: 'x' }, C: { confirmed: 'x' }, D: { lost: 'x' } };
  const settings = Score.cleanSettings({ pilotStart: '2026-10-01', pilotEnd: '2026-10-21', targetParties: 4, jellyCents: 500, crunchyCents: 500, duoCents: 500, staffCents: 5000, partnerCostPct: 80, rewardCents: 600, capsulePrintCents: 2000, adSpendCents: 3000, junk: 'x', staffCentsx: 1 });
  assert.equal(settings.junk, undefined);
  const days = { '2026-10-05': { capsule_scan: 30, visit_direct: 10 }, '2026-10-12': { link_open: 4, visit_instagram: 6 } };
  const s = Score.buildScorecard({ books, life, codes: { 'ANN-AB12': { ref: 'A' } }, rewards: [{ friendRef: 'B', status: 'owed', at: at('2026-10-12') }], days, settings, today: '2026-10-28' });
  assert.deepEqual([s.window.from, s.window.to, s.window.days, s.weeks.length], ['2026-10-01', '2026-10-21', 21, 3]);
  assert.equal(s.kpis.paidParties, 3); assert.equal(s.kpis.newCustomers, 2); // C is a returning client
  assert.equal(s.kpis.avgRevenueCents, Math.round((40000 + 30000 + 60000) / 3));
  // A: 40000 − 10×500 − 5000 − 80% of 10000 − 1000 = 21000; B: 30000 − 5000 − 5000 − 1000 − 600 = 18400; C: 60000 − 10000 − 5000 = 45000
  assert.equal(s.money.contributionCents, 21000 + 18400 + 45000);
  const cap = s.touch.find((t) => t.key === 'capsule'), fr = s.touch.find((t) => t.key === 'friend'), so = s.touch.find((t) => t.key === 'organic');
  assert.deepEqual(s.touch.map((t) => t.key), ['outlet', 'capsule', 'organic', 'friend']); // always the four pilot touchpoints
  assert.deepEqual([cap.visits, cap.paid, cap.newCustomers, cap.costCents, cap.cacCents], [30, 1, 1, 2000 + 1000, 3000]);
  assert.deepEqual([fr.visits, fr.costCents, fr.cacCents], [4, 1000 + 600, 1600]);
  assert.deepEqual([so.visits, so.requests, so.paid, so.newCustomers, so.costCents, so.cacCents], [16, 2, 1, 0, 3000, null]); // search/social/direct: C (returning) paid, D didn't
  assert.deepEqual(s.kpis.bestCac, { touch: 'Friend’s WhatsApp referral link', cents: 1600 });
  // Gross profit (before marketing costs): A 22000 + B 20000 + C 45000 = 87000; programme = 2000+3000 + 2000 discounts + 600 reward = 7600
  assert.equal(s.money.programmeCents, 7600); assert.equal(s.kpis.roiPct, Math.round((87000 - 7600) / 7600 * 100));
  assert.equal(s.kpis.blendedCacCents, 3800); assert.equal(s.kpis.ltvCents, 29000); assert.equal(s.kpis.ltvCac, 7.6); // 29000 ÷ 3800
  assert.equal(s.kpis.kFactor, 0.5); // 1 friend's paid party ÷ 2 other paid parties
  assert.deepEqual(s.referral.dropoff.map((d) => d.n), [1, 4, 1, 1]); assert.equal(s.referral.dropoff[1].perFamily, 4); assert.equal(s.referral.dropoff[2].ratePct, 25);
  assert.deepEqual(s.funnel.map((f) => f.n), [50, 4, 3, 1, 1]); assert.equal(s.funnel[2].ratePct, 75);
  assert.deepEqual([s.referral.completed, s.referral.withFriend, s.referral.ratePct], [1, 1, 100]); // A's family brought B
  assert.deepEqual([s.company.bookings, s.company.yearlyPct, s.company.rebookPct], [1, 100, 100]);
  assert.deepEqual(s.weeks.map((w) => w.paid), [1, 2, 0]);
  // Without kit and staff costs, contribution and ROI aren't guessed
  const bare = Score.buildScorecard({ books, life, codes: {}, rewards: [], days: {}, settings: {}, today: '2026-10-28' });
  assert.ok(!bare.costsSet && bare.kpis.contributionPerPartyCents === null && bare.kpis.roiPct === null && bare.window.from === '2026-09-17');
});
t('scorecard targets: plan defaults until changed, markers on/close/off, and a CAC ceiling worked out from gross profit', () => {
  assert.deepEqual([Score.statusOf(2.5, 2, 'ge'), Score.statusOf(1.7, 2, 'ge'), Score.statusOf(1, 2, 'ge'), Score.statusOf(null, 2, 'ge')], ['ok', 'close', 'off', null]);
  assert.deepEqual([Score.statusOf(70, 80, 'le'), Score.statusOf(90, 80, 'le'), Score.statusOf(120, 80, 'le')], ['ok', 'close', 'off']);
  const T = Score.targetsOf({ targetParties: 5 });
  assert.equal(T.targetParties, 5); assert.equal(T.targetAvgRev, 400); assert.equal(T.targetLtvCac, 3); assert.equal(T.targetK, 0.2);
  assert.deepEqual(Score.cleanSettings({ targetK: '0.25', targetAvgRev: 'x', targetMarginPct: 150 }), { targetK: 0.25 }); // decimals allowed, bad values dropped
  const at = (d) => d + 'T02:00:00.000Z';
  const books = [{ ref: 'A', at: at('2026-10-05'), date: '2026-10-10', participants: 10, totalCents: 33000, via: '', source: 'outlet', lines: { squishyCents: 33000, addons: [] } }];
  const settings = { pilotStart: '2026-10-01', pilotEnd: '2026-11-11', jellyCents: 450, staffCents: 6000, outletPrintCents: 3000 };
  const s = Score.buildScorecard({ books, life: { A: { confirmed: 'x' } }, codes: {}, rewards: [], days: { '2026-10-05': { visit_outlet: 40 } }, settings, today: '2026-10-28' });
  // gross profit 33000 − 4500 − 6000 = 22500; CAC ceiling = 22500 ÷ 3 = 7500; actual CAC 3000 → on target
  assert.deepEqual(s.cacCeiling, { cents: 7500, fromActual: true, grossProfitCents: 22500 });
  assert.equal(s.checks.cac.status, 'ok'); assert.equal(s.touch.find((t) => t.key === 'outlet').cacStatus, 'ok');
  assert.equal(s.checks.targetAvgRev.status, 'close'); // $330 against $400 is within 20%
  assert.equal(s.checks.targetVisitReqPct.status, 'ok'); // 1 request from 40 visits = 3% ≥ 2%
  assert.equal(s.checks.targetParties.status, 'off'); // 1 of 3
  assert.equal(s.checks.targetK.status, 'off'); // no friend's party yet: K is 0
  assert.equal(s.checks.targetRedeemPct.status, null); // no vouchers sent yet: no verdict
  assert.ok(Score.pilotLocked(settings, '2026-10-28') && !Score.pilotLocked(settings, '2026-11-12') && !Score.pilotLocked({}, '2026-10-28'));
  // before any costs, the ceiling comes from the plan: $400 × 60% ÷ 3 = $80
  assert.deepEqual(Score.buildScorecard({ books: [], life: {}, codes: {}, rewards: [], days: {}, settings: {}, today: '2026-10-28' }).cacCeiling, { cents: 8000, fromActual: false, grossProfitCents: 24000 });
});
t('companies get a “book again?” reminder about 10 weeks before the anniversary of their event; families don’t', () => {
  const today = '2027-09-01', life = { contacted: 'x', confirmed: 'x', paid: 'x' };
  const co = { companyName: 'Acme', date: '2026-10-20', vendors: [] }, fam = { companyName: '', date: '2026-10-20', vendors: [] };
  assert.ok(Stats.todosFor(co, life, today).some((t) => t.startsWith('Ask Acme about booking again')));
  assert.ok(!Stats.todosFor(fam, life, today).some((t) => t.includes('booking again')));
  assert.ok(!Stats.todosFor({ ...co, date: '2026-12-31' }, life, today).some((t) => t.includes('booking again'))); // too early
  assert.ok(!Stats.todosFor(co, { ...life, rebook: 'x' }, today).some((t) => t.includes('booking again'))); // already asked
});
t('WhatsApp link goes to the customer with a greeting', () => { const u = whatsappLink(v.contact.phone, customerGreeting({ ref: 'SP-1', plan: v.plan, contact: v.contact })); assert.ok(u.startsWith('https://wa.me/6581234567?text=Hi%20Sarah')); });
t('fits in one Telegram message', () => assert.ok(msg.length < 4096));

console.log('personalisation (Bloom backdrops)');
const JPG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==';
const withCustom = (addons, custom) => { const g = dateOK(); g.plan.addons = addons; g.plan.custom = custom; return g; };
t('colours, vinyl text, notes and moodboard images are accepted for a backdrop in the plan', () => {
  const v2 = validateRequest(withCustom(['bl-fabric-std'], { 'bl-fabric-std': { colours: ['Pink', 'Sage', 'Pink'], text: 'Mia turns 7', notes: 'pastel <b>rainbow</b>', images: [JPG] } }));
  assert.deepEqual(v2.plan.custom['bl-fabric-std'], { colours: ['Pink', 'Sage'], text: 'Mia turns 7', notes: 'pastel <b>rainbow</b>', images: 1 });
  assert.equal(v2.images.length, 1); assert.equal(v2.images[0].mime, 'image/jpeg');
  const m2 = buildMessage({ ref: 'SP-1', plan: v2.plan, contact: v2.contact, price: priceRequest(v2.plan), clientTotalCents: null });
  for (const s of ['🎨 Colours: Pink, Sage', 'Vinyl text: “Mia turns 7”', 'Inspiration: pastel &lt;b&gt;rainbow&lt;/b&gt;', '1 moodboard image below']) assert.ok(m2.includes(s), s);
});
t('personalisation is refused for items not in the plan, or that don’t take it', () => {
  assert.throws(() => validateRequest(withCustom([], { 'bl-fabric-std': { text: 'x' } })), (e) => e.field === 'custom');
  assert.throws(() => validateRequest(withCustom(['s-favours'], { 's-favours': { text: 'x' } })), (e) => e.field === 'custom');
  const tw = validateRequest(withCustom(['bl-twin-15'], { 'bl-twin-15': { text: 'Happy 7th', notes: 'ignored', images: [JPG] } }));
  assert.deepEqual(tw.plan.custom['bl-twin-15'], { text: 'Happy 7th' }); assert.equal(tw.images.length, 0); // towers take colours and text only
});
t('moodboard images must be small JPEG/PNG, at most 3 per item', () => {
  assert.throws(() => validateRequest(withCustom(['bl-fabric-std'], { 'bl-fabric-std': { images: ['data:text/html;base64,PHNjcmlwdD4='] } })), (e) => e.field === 'custom');
  assert.throws(() => validateRequest(withCustom(['bl-fabric-std'], { 'bl-fabric-std': { images: [JPG, JPG, JPG, JPG] } })), (e) => e.field === 'custom');
  assert.throws(() => validateRequest(withCustom(['bl-fabric-std'], { 'bl-fabric-std': { images: ['data:image/jpeg;base64,' + 'A'.repeat(470000)] } })), (e) => e.field === 'custom');
});
console.log('referrals (friend gets a free jelly squishy, no database)');
{
  const { makeReferralCode, readReferralCode, samePerson } = await import('../lib/referral.js');
  const code = makeReferralCode('Mia Tan');
  t('codes look like MIA-K7Q2 and check out as ours', () => { assert.match(code, /^MIA-[A-Z2-9]{4}$/); assert.ok(readReferralCode(code.toLowerCase()).valid); });
  t('a made-up or mistyped code is flagged', () => { const bad = code.slice(0, -1) + (code.endsWith('A') ? 'B' : 'A'); assert.ok(!readReferralCode(bad).valid); assert.ok(!readReferralCode('HELLO').valid); });
  t('same first name as the code is flagged as a possible self-referral', () => { assert.ok(samePerson(readReferralCode(code), 'mia lim')); assert.ok(!samePerson(readReferralCode(code), 'Sarah')); });
  const g = dateOK(); g.referral = { code, source: 'capsule', returning: true }; const vr = validateRequest(g);
  const m = buildMessage({ ref: 'SP-1', plan: vr.plan, contact: vr.contact, price: priceRequest(vr.plan), clientTotalCents: null, referral: vr.referral, shareCode: 'SARAH-AB23', site: 'https://example.sg' });
  t('Telegram shows the referral, source, returning flag and their own link to share', () => { assert.match(m, /Referred by a friend/); assert.match(m, /Came from: Friend’s referral link \(code MIA-[A-Z2-9]{4}\) · first came via Capsule QR sticker/); assert.match(m, /booked with us before/); assert.match(m, /https:\/\/example\.sg\/\?ref=SARAH-AB23/); });
  t('capsule QR scans get the $10 offer in Telegram, with the "Made by" name', () => {
    const c = dateOK(); c.referral = { source: 'capsule', sticker: 'Mia' }; const vc = validateRequest(c);
    const mc = buildMessage({ ref: 'SP-2', plan: vc.plan, contact: vc.contact, price: priceRequest(vc.plan), clientTotalCents: null, referral: vc.referral, shareCode: 'X-AB23', site: 'https://example.sg' });
    assert.match(mc, /Capsule QR offer<\/b>: \$10 off their first hosted party/); assert.match(mc, /Made by: Mia/); assert.match(mc, /Came from: Capsule QR sticker</);
  });
  t('Telegram always says where they came from: store poster QR and outlet, another link, or none', () => {
    const msg = (referral) => { const c = dateOK(); c.referral = referral; const vc = validateRequest(c); return buildMessage({ ref: 'SP-3', plan: vc.plan, contact: vc.contact, price: priceRequest(vc.plan), clientTotalCents: null, referral: vc.referral, shareCode: 'X-AB23', site: 'https://example.sg' }); };
    assert.match(msg({ source: 'outlet', outlet: 'plq', gift: 'A', giftAt: Date.now() }), /📣 <b>Came from: Store poster QR – Paya Lebar Quarter<\/b>/);
    assert.match(msg({ source: 'instagram' }), /Came from: Instagram link</);
    assert.match(msg({}), /Came from: No link or QR \(came to the site directly\)/);
    assert.match(msg({ code: 'MIA-ZZZZ' }), /Came from: A referral code we don’t recognise \(MIA-ZZZZ\)/);
    assert.ok(msg({}).indexOf('Came from') < msg({}).indexOf('👤'));
  });
  const fs = await import('node:fs');
  t('the sticker short link /c is counted, then opens the capsule offer', () => { const r = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')).rewrites; assert.ok(r.some((x) => x.source === '/c' && x.destination === '/api/scan')); assert.ok(fs.readFileSync(new URL('../api/scan.js', import.meta.url), 'utf8').includes("'/?src=capsule#offer'")); });
  t('a bad source value is dropped', () => { const b = dateOK(); b.referral = { source: '<script>' }; assert.equal(validateRequest(b).referral.source, ''); });

  // Store QR gift A/B test (lib/gift.js)
  const { storeGiftFor } = await import('../lib/quote-pdf.js');
  const Gift = await import('../lib/gift.js');
  t('store QR gift: only A or B from a store source, known outlets only', () => {
    const b = dateOK(); b.referral = { source: 'outlet', gift: 'B', outlet: 'plq' }; const r = validateRequest(b).referral;
    assert.deepEqual([r.gift, r.outlet], ['B', 'plq']);
    const x = dateOK(); x.referral = { source: 'outlet', gift: 'C', outlet: 'xyz' }; const rx = validateRequest(x).referral;
    assert.deepEqual([rx.gift, rx.outlet], ['', '']);
  });
  t('store gift A is $10 off and B is a free squishy, first party only, and a friend’s code wins (one offer per booking)', () => {
    const { makeReferralCode, readReferralCode, samePerson } = Ref; const code = makeReferralCode('Mia Tan');
    const A = { source: 'outlet', gift: 'A' }, B = { source: 'outlet', gift: 'B' };
    assert.equal(referralDiscount(A, readReferralCode, samePerson, 'Sarah Lim'), 1000);
    assert.equal(storeGiftFor(A, readReferralCode, samePerson, 'Sarah Lim'), 'A');
    assert.equal(referralDiscount(B, readReferralCode, samePerson, 'Sarah Lim'), 0);
    assert.equal(storeGiftFor(B, readReferralCode, samePerson, 'Sarah Lim'), 'B');
    assert.equal(storeGiftFor({ ...B, returning: true }, readReferralCode, samePerson, 'Sarah Lim'), '');
    assert.equal(storeGiftFor({ ...B, code }, readReferralCode, samePerson, 'Sarah Lim'), ''); // the friend's free squishy instead
    assert.equal(referralDiscount({ ...B, code }, readReferralCode, samePerson, 'Sarah Lim'), 0);
    assert.equal(referralDiscount({ ...A, code }, readReferralCode, samePerson, 'Sarah Lim'), 0); // not $10 off on top
    assert.equal(friendSquishyFor({ ...A, code }, readReferralCode, samePerson, 'Sarah Lim'), true);
    assert.equal(storeGiftFor({ source: 'instagram', gift: 'A' }, readReferralCode, samePerson, 'Sarah Lim'), ''); // only from the store QR
  });
  t('travel & set-up is $150 under 50 participants and $300 from 50', () => {
    const pl = (n) => ({ participants: n, activity: 'clicker', experience: 'both', wax: false, clicker: 9, addons: [] });
    const lg = (n) => priceRequest(pl(n)).squishy.at(-1).cents;
    assert.equal(lg(49), 15000); assert.equal(lg(50), 30000); assert.equal(lg(60), 30000);
    assert.equal(priceRequest(pl(50)).squishyCents, 50 * 2300 + 30000); // $1,450
    assert.equal(priceRequest(pl(50), { LOGISTICS: 15000 }).squishy.at(-1).cents, 30000); // an older locked quote still gets the 50+ fee
  });
  t('NOMI clickers: clicker only, squishy + clicker, and the launch-party gift is their choice', () => {
    const cl = priceRequest({ participants: 15, activity: 'clicker', experience: 'both', wax: false, clicker: 5, addons: [] });
    assert.equal(cl.squishyCents, 15 * 1600 + 15000); // no squishy or capsule lines
    assert.ok(cl.squishy.every((l) => !/Squishy DIY|capsule/.test(l.label)));
    const both = priceRequest({ participants: 15, activity: 'both', experience: 'both', wax: false, clicker: 4, addons: [] });
    assert.equal(both.squishyCents, 15 * 2800 + 15 * 200 + 15 * 1300 + 15000); // Duo $28 + capsule + 4-key clicker + set-up = $795
    const g = (activity, partyItem, clicker = 4) => { const b = dateOK(); b.plan = { ...b.plan, participants: 30, activity, clicker }; b.referral = { source: 'event', firstAt: Date.now() - 864e5, partyItem }; return validateRequest(b); };
    assert.equal(g('squishy', 'clicker').referral.partyItem, 'clicker'); // their choice, whatever the activity
    assert.equal(g('clicker', 'jelly').referral.partyItem, 'jelly'); assert.equal(g('squishy', 'nope').referral.partyItem, 'jelly');
    assert.equal(g('both', 'clicker').referral.partyItem, 'clicker'); // both: their choice
    assert.equal(g('both', 'jelly').referral.partyItem, 'jelly');
    assert.equal(g('squishy', '').plan.clicker, 0);
    assert.throws(() => g('clicker', 'clicker', 7), RequestError); // not a base size we sell
    assert.throws(() => g('clicker', 'clicker', 3), RequestError); // 3-key is gone (owner, 21 Dec 2026)
    const old = dateOK(); old.plan = { ...old.plan, participants: 12, activity: 'clicker', clicker: 3 };
    assert.equal(validateRequest(old, { revisionOf: { plan: { clicker: 3 } } }).plan.clicker, 3); // but an older booking can still be revised
  });
  t('minimum spend is $500 with travel & set-up; our basket and table count, partner add-ons don’t', () => {
    const mk = (activity, experience, clicker, participants) => ({ participants, activity, experience, wax: false, clicker, addons: [] });
    const need = { 'squishy both 0': 12, 'squishy crunchy 0': 18, 'squishy jelly 0': 20, 'clicker both 4': 27, 'clicker both 5': 22, 'clicker both 6': 20, 'clicker both 8': 18, 'clicker both 9': 16 };
    for (const [k, n] of Object.entries(need)) {
      const [a, e, c] = k.split(' ');
      assert.equal(minPeople(mk(a, e, +c, 10)), n, k);
      assert.ok(minSpendError(mk(a, e, +c, n - 1)), k); assert.equal(minSpendError(mk(a, e, +c, n)), null, k);
    }
    const tb = dateOK(); tb.plan.addons = ['t-table']; assert.equal(priceRequest(validateRequest(tb).plan).addons[0].cents, 2000); // one table, $20
    const kept = priceRequest({ ...mk('squishy', 'jelly', 0, 10), topUp: true, addons: ['js-photo-1'] }); // the add-on is on top of the minimum
    assert.ok(kept.squishyCents === 50000 && kept.topUpCents === 17000 && kept.totalCents === 65000);
    assert.equal(priceRequest({ ...mk('squishy', 'both', 0, 12), topUp: true }).squishyCents, 51000); // never added when it's already met
    assert.deepEqual([mk('clicker', 'both', 9, 10), mk('both', 'both', 5, 10), mk('squishy', 'jelly', 0, 10)].map(extraSetName), ['9-key clicker', 'Duo squishy set + 5-key clicker', 'Jelly squishy']);
    const own = (n, addons, topUp = false) => ({ ...mk('squishy', 'both', 0, n), addons, topUp });
    assert.equal(minSpendError(own(10, ['t-goodie'])), null); // 10 on Duo ($450) + basket ($50) = $500
    assert.ok(minSpendError(own(10, ['t-table'])) && minSpendError(own(10, ['js-photo-1'])) && !minSpendError(own(11, ['t-table']))); // $470, partner extra, $500
    const tk = priceRequest(own(10, ['t-table'], true)); assert.ok(tk.topUpCents === 3000 && tk.totalCents === 50000);
    const v = dateOK(); v.plan = { ...v.plan, participants: 10, activity: 'squishy', experience: 'both', clicker: 0, addons: ['t-goodie'] }; assert.equal(priceRequest(validateRequest(v).plan).totalCents, 50000);
    const both = (e) => [4, 5, 6, 8, 9].map((c) => minPeople(mk('both', e, c, 10)));
    assert.deepEqual(both('both'), [10, 10, 10, 10, 10]); assert.deepEqual(both('jelly'), [12, 11, 10, 10, 10]); assert.deepEqual(both('crunchy'), [11, 10, 10, 10, 10]);
    // The FAQ says the same numbers
    const page = fs.readFileSync(new URL('../src/markup.html', import.meta.url), 'utf8');
    for (const s of ['Duo 12, Crunchy 18, Jelly 20.', '4 keys 27, 5 keys 22, 6 keys 20, 8 keys 18, 9 keys 16.', '10 with the Duo, and 10 to 12 with Jelly or Crunchy.']) assert.ok(page.includes(s), s);
    bad((g) => { g.plan.participants = 11; }, 'participants'); // Duo for 11 = $480
    bad((g) => { g.plan.participants = 11; g.plan.addons = ['bl-arch', 'js-photo-3']; }, 'participants');
    const ok12 = dateOK(); ok12.plan.participants = 12; assert.equal(priceRequest(validateRequest(ok12).plan).totalCents, 51000);
  });
  t('launch-party gift in the Telegram message', () => {
    const g = (activity, partyItem, clicker) => { const b = dateOK(); b.plan = { ...b.plan, participants: 30, activity, clicker }; b.referral = { source: 'event', firstAt: Date.now() - 864e5, partyItem }; return validateRequest(b); };
    const v = g('clicker', 'clicker', 4), m = buildMessage({ ref: 'SP-9', plan: v.plan, contact: v.contact, price: priceRequest(v.plan), clientTotalCents: null, referral: v.referral, shareCode: 'X-AB23', site: 'https://example.sg' });
    assert.deepEqual([[9, 'clicker'], [0, 'clicker'], [9, 'jelly'], [6, 'clicker']].map(([k, i]) => giftItemName(i, { clicker: k })), ['9-key NOMI clicker', '4-key NOMI clicker', 'Jelly squishy', '6-key NOMI clicker']);
    const n = g('clicker', 'clicker', 9); assert.match(buildMessage({ ref: 'SP-9', plan: n.plan, contact: n.contact, price: priceRequest(n.plan), clientTotalCents: null, referral: n.referral, shareCode: 'X-AB23', site: 'https://example.sg' }), /1 free 9-key NOMI clicker/);
    assert.match(m, /1 free 4-key NOMI clicker/); assert.match(m, /NOMI clicker keychains: 4-key base/);
  });
  t('launch-party QR (/gift): free jelly squishy for 2 months from the first scan, then ended', () => {
    const { readReferralCode, samePerson } = Ref;
    const fresh = dateOK(); fresh.referral = { source: 'event', firstAt: Date.now() - 30 * 864e5 }; const rf = validateRequest(fresh).referral;
    assert.equal(rf.partyExpired, false); assert.equal(partyGiftFor(rf, readReferralCode, samePerson, 'Sarah Lim'), true);
    assert.equal(referralDiscount(rf, readReferralCode, samePerson, 'Sarah Lim'), 0); // a squishy, not $10 off
    const old = dateOK(); old.referral = { source: 'event', firstAt: Date.now() - 70 * 864e5 }; const ro = validateRequest(old).referral;
    assert.equal(ro.partyExpired, true); assert.equal(partyGiftFor(ro, readReferralCode, samePerson, 'Sarah Lim'), false);
    assert.equal(partyGiftFor({ ...rf, returning: true }, readReferralCode, samePerson, 'Sarah Lim'), false); // first party only
    const code = Ref.makeReferralCode('Mia Tan');
    assert.equal(partyGiftFor({ ...rf, code }, readReferralCode, samePerson, 'Sarah Lim'), false); // the friend's code gives the squishy instead
    assert.equal(friendSquishyFor({ ...rf, code }, readReferralCode, samePerson, 'Sarah Lim'), true);
    const v = validateRequest(fresh), m = buildMessage({ ref: 'SP-7', plan: v.plan, contact: v.contact, price: priceRequest(v.plan), clientTotalCents: null, referral: rf, shareCode: 'X-AB23', site: 'https://example.sg' });
    assert.match(m, /Launch-party gift/); assert.match(m, /Link valid until/); assert.match(m, /Launch-party QR \(\/gift\)/);
    const mo = buildMessage({ ref: 'SP-8', plan: v.plan, contact: v.contact, price: priceRequest(v.plan), clientTotalCents: null, referral: ro, shareCode: 'X-AB23', site: 'https://example.sg' });
    assert.match(mo, /gift has ended/);
    const vj = JSON.parse(nodeFs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
    assert.deepEqual(vj.redirects.find((r) => r.source === '/gift'), { source: '/gift', destination: '/?src=event', permanent: false }); // temporary, so it stays editable
  });
  t('store gift time limits: 14 days from the scan to send a request, then 30 days to pay the deposit', () => {
    const { readReferralCode, samePerson } = Ref; const G = { source: 'outlet', gift: 'B' };
    const fresh = dateOK(); fresh.referral = { ...G, giftAt: Date.now() - 10 * 864e5 }; const rf = validateRequest(fresh).referral;
    assert.equal(rf.giftExpired, false); assert.equal(storeGiftFor(rf, readReferralCode, samePerson, 'Sarah Lim'), 'B');
    const old = dateOK(); old.referral = { ...G, giftAt: Date.now() - 20 * 864e5 }; const ro = validateRequest(old).referral;
    assert.equal(ro.giftExpired, true); assert.equal(ro.gift, 'B'); // still counted in arm B
    assert.equal(storeGiftFor(ro, readReferralCode, samePerson, 'Sarah Lim'), '');
    assert.equal(referralDiscount({ source: 'outlet', gift: 'A', giftExpired: true }, readReferralCode, samePerson, 'Sarah Lim'), 0);
    const mo = buildMessage({ ref: 'SP-5', plan: validateRequest(old).plan, contact: validateRequest(old).contact, price: priceRequest(validateRequest(old).plan), clientTotalCents: null, referral: ro, shareCode: 'X-AB23', site: 'https://example.sg' });
    assert.match(mo, /gift has ended/);
    const mf = buildMessage({ ref: 'SP-6', plan: validateRequest(fresh).plan, contact: validateRequest(fresh).contact, price: priceRequest(validateRequest(fresh).plan), clientTotalCents: null, referral: rf, shareCode: 'X-AB23', site: 'https://example.sg' });
    assert.match(mf, /Locked in by this request: deposit by/);
    const { giftDepositBy } = Gift; assert.equal(giftDepositBy('2026-11-12T04:00:00Z'), '2026-12-12');
    const life = {}, b = { gift: 'B', giftBy: '2026-12-12', vendors: [] };
    assert.ok(Stats.todosFor(b, life, '2026-12-01').includes('Store gift: deposit due by 2026-12-12 to keep it'));
    assert.ok(Stats.todosFor(b, life, '2026-12-13').includes('Store gift lapsed: no deposit by 2026-12-12'));
    assert.ok(!Stats.todosFor(b, { contacted: 'x', confirmed: 'x' }, '2026-12-01').some((x) => x.startsWith('Store gift'))); // deposit paid
  });
  t('Telegram shows the store gift and the outlet', () => {
    const b = dateOK(); b.referral = { source: 'outlet', gift: 'B', outlet: 'wcc' }; const vb = validateRequest(b);
    const mb = buildMessage({ ref: 'SP-3', plan: vb.plan, contact: vb.contact, price: priceRequest(vb.plan), clientTotalCents: null, referral: vb.referral, shareCode: 'X-AB23', site: 'https://example.sg' });
    assert.match(mb, /Store QR gift B<\/b> \(Woodlands Civic Centre\): Free jelly squishy for the birthday child \(worth \$18\.00\)/);
  });
  t('the quotation shows the free squishy for gift B', () => {
    const b = dateOK(); const vb = validateRequest(b); const price = priceRequest(vb.plan);
    const pdf = quotePdf({ ref: 'SP-4', plan: vb.plan, contact: vb.contact, price, bookingFor: 'family', discountCents: 0, gift: 'B', site: 'https://example.sg' });
    const txt = (pdf.toString('latin1').match(/stream\r?\n([\s\S]*?)endstream/g) || []).map((m) => { try { return nodeZlib.inflateSync(Buffer.from(m.replace(/^stream\r?\n/, '').replace(/\r?\nendstream$/, ''), 'latin1')).toString('latin1'); } catch (e) { return ''; } }).join('');
    assert.ok(txt.includes('jelly squishy for the birthday child'), 'gift line'); assert.ok(txt.includes('Free'));
  });
}

console.log('scorecard: store gift test');
t('A/B table: phones, requests, paid per 100 scans, gift cost ($10 vs $4 squishy) and profit per 100 scans', () => {
  const at = (d) => d + 'T02:00:00.000Z', L = (c) => ({ squishyCents: c, addons: [] });
  const books = [
    { ref: 'A1', at: at('2026-10-05'), date: '2026-10-20', participants: 10, totalCents: 33000, discountCents: 1000, source: 'outlet', giftArm: 'A', gift: 'A', outlet: 'wcc', lines: L(33000) },
    { ref: 'A2', at: at('2026-10-06'), date: '2026-10-21', participants: 10, totalCents: 33000, source: 'outlet', giftArm: 'A', gift: '', outlet: 'plq', lines: L(33000) },
    { ref: 'B1', at: at('2026-10-05'), date: '2026-10-22', participants: 10, totalCents: 33000, source: 'outlet', giftArm: 'B', gift: 'B', outlet: 'wcc', lines: L(33000) },
    { ref: 'B2', at: at('2026-10-07'), date: '2026-10-23', participants: 12, totalCents: 37000, source: 'outlet', giftArm: 'B', gift: 'B', outlet: 'epm', lines: L(37000) },
  ];
  const life = { A1: { confirmed: 'x' }, A2: { lost: 'x' }, B1: { confirmed: 'x' }, B2: { confirmed: 'x', paid: 'x' } };
  const days = { '2026-10-05': { gift_A: 20, gift_B: 20, outlet_wcc: 25, outlet_plq: 10, outlet_epm: 5 } };
  const s = Score.buildScorecard({ books, life, codes: {}, rewards: [], days, settings: { pilotStart: '2026-10-01', pilotEnd: '2026-10-21' }, today: '2026-10-28' });
  const [a, b] = s.ab.arms;
  assert.deepEqual([a.scans, a.requests, a.paid, a.requestPct, a.paidPer100, a.giftCostCents, a.eachCents], [20, 2, 1, 10, 5, 1000, 1000]);
  assert.deepEqual([b.scans, b.requests, b.paid, b.full, b.paidPer100, b.giftCostCents, b.eachCents], [20, 2, 2, 1, 10, 800, 400]);
  // without kit and staff costs: revenue after the gift. A 33000 − 1000 = 32000; B 70000 − 800 = 69200
  assert.equal(s.ab.profitIs, 'revenue'); assert.equal(a.profitCents, 32000); assert.equal(b.profitCents, 69200);
  assert.equal(a.profitPer100Cents, 160000); assert.equal(b.profitPer100Cents, 346000); assert.equal(s.ab.lead, 'B'); assert.equal(s.ab.enough, false);
  assert.deepEqual(s.ab.outlets.map((o) => [o.key, o.scans, o.requests, o.paid]), [['wcc', 25, 2, 2], ['plq', 10, 1, 0], ['epm', 5, 1, 1]]);
  // the owner's own squishy cost, and with party costs the squishy is taken off contribution
  const s2 = Score.buildScorecard({ books, life, codes: {}, rewards: [], days, settings: Score.cleanSettings({ pilotStart: '2026-10-01', pilotEnd: '2026-10-21', jellyCents: 500, crunchyCents: 500, duoCents: 500, staffCents: 5000, bonusCostCents: 600 }), today: '2026-10-28' });
  const b2 = s2.ab.arms[1];
  assert.equal(b2.giftCostCents, 1200); assert.equal(s2.ab.profitIs, 'contribution');
  assert.equal(b2.profitCents, (33000 - 5000 - 5000 - 600) + (37000 - 6000 - 5000 - 600)); // revenue − kits − staff − free squishy
  assert.equal(s2.money.bonusCents, 1200);
});
{
}

console.log(`\n${passed} unit tests passed`);
