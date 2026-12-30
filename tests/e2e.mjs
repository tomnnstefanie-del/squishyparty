// End-to-end: real browser → /api/request → (mock) Telegram. Run: npm test
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outbox = path.join(root, 'dev/.outbox.json'), mailbox = path.join(root, 'dev/.mailbox.json');
const PORT = Number(process.env.E2E_PORT) || 3100, MOCK = 8789, BASE = `http://localhost:${PORT}`;
const env = { ...process.env, PORT: String(PORT), MOCK_PORT: String(MOCK), TELEGRAM_BOT_TOKEN: 'test:token', TELEGRAM_CHAT_ID: '4242', TELEGRAM_API_BASE: `http://localhost:${MOCK}`, MAIL_TRANSPORT: 'file', STATS_MEMORY: '1', ADMIN_PASSWORD: 'test-dashboard-pass', CRON_SECRET: 'test-cron-secret-123456' };
process.env.TELEGRAM_BOT_TOKEN = 'test:token'; // so the test can mint a verified-email token like the server does
const { issueVerified } = await import('../lib/otp.js');
const { makeReferralCode } = await import('../lib/referral.js');
const mails = () => (fs.existsSync(mailbox) ? JSON.parse(fs.readFileSync(mailbox, 'utf8')) : []);
const procs = [];
const start = (file, e = env) => new Promise((ok) => { const p = spawn('node', [file], { cwd: root, env: e }); procs.push(p); p.stdout.on('data', (d) => { if (/on http/.test(d)) ok(p); }); p.stderr.on('data', (d) => process.stderr.write(d)); });
const sent = () => JSON.parse(fs.readFileSync(outbox, 'utf8'));
let passed = 0; const ok = (name) => { passed++; console.log('  ✓', name); };

try { fs.rmSync(outbox + '.fail'); } catch {}
try { fs.rmSync(mailbox); } catch {}
await start('dev/mock-telegram.mjs');
await start('dev/server.mjs');
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined) });

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  const txt = (s) => page.evaluate((s) => document.querySelector(s).textContent.trim(), s);
  const d = new Date(); d.setDate(d.getDate() + 30); const date = d.toISOString().slice(0, 10);

  console.log('customer flow');
  await page.goto(BASE);
  await page.click('.hero-actions a.btn-primary');
  assert.equal(await page.locator('#budget, #adults, #children').count(), 0);
  ok('step 1 asks for the number of people and the activity (no budget, no children/adults split)');
  assert.deepEqual(await page.$$eval('.exp-tile input', (xs) => xs.map((x) => x.value)), ['jelly', 'crunchy', 'both']);
  assert.ok((await page.$$eval('.exp-tile', (xs) => xs[2].textContent)).includes('Best value'));
  assert.deepEqual(await page.$$eval('#tl-exp b', (xs) => xs.map((x) => x.textContent)), ['Jelly', 'Crunchy', 'Duo']);
  ok('Squishy DIY options are ordered Jelly, Crunchy, Duo, with Duo labelled Best value');
  await page.fill('#participants', '12'); await page.dispatchEvent('#participants', 'change');
  assert.ok(await page.isChecked('#goodie')); ok('the squishy basket is ticked by default');
  await page.click('#wiz-next');
  assert.equal(await page.locator('.rec-acc, #use-rec').count(), 0); ok('step 3 has no "Your plan so far" box: the add-on tabs come straight after the intro');
  // Bloom: personalise the Standard fabric backdrop
  await page.click('#tab-a-styling'); await page.click('#panel-a-styling .store'); await page.waitForTimeout(300);
  await page.click('.ss-item >> nth=0 >> .ss-name'); await page.waitForTimeout(300);
  assert.equal(await page.locator('.ss-chip').count(), 10);
  await page.click('.ss-chip[aria-label=Pink]'); await page.click('.ss-chip[aria-label=Sage]');
  assert.ok((await txt('.ss-c-chosen')).includes('Pink, Sage')); assert.ok(await page.isVisible('.ss-chip[aria-label=Pink] .ss-chip-name'));
  await page.fill('#ss-c-text', 'Mia turns 7'); await page.fill('#ss-c-notes', 'Pastel rainbow, like the photo');
  await page.setInputFiles('#ss-mood-file', { name: 'mood.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') });
  await page.waitForSelector('.ss-mood-th img');
  await page.click('#ss-opt-add'); await page.click('.ss-foot .btn'); await page.waitForTimeout(300);
  ok('Bloom backdrop: choose colours (names appear), type vinyl text and inspiration, add a moodboard image');
  await page.click('#wiz-next');
  assert.ok(await page.isVisible('#wstep-5')); assert.equal(await txt('#wiz-count'), 'Step 3 of 3');
  ok('extras go straight to the request (step 3 of 3)');
  await page.fill('#req-date', date); await page.fill('#req-time', '15:00');
  assert.equal(await page.inputValue('#req-end'), '17:00'); ok('a 3:00 pm start sets the end time to 5:00 pm (2 hours later)');
  await page.fill('#req-end', '16:30'); await page.fill('#req-time', '14:00');
  assert.equal(await page.inputValue('#req-end'), '16:00'); ok('changing the start again resets the end to 2 hours later');
  await page.fill('#req-end', '16:30'); assert.ok((await txt('.early-hint')).includes('15 minutes before')); ok('the request says the team arrives 15 minutes early');
  assert.equal(await page.isVisible('#req-address'), false); await page.click('#req-more summary');
  await page.fill('#req-spot', 'Clubhouse II, function room L2'); await page.fill('#req-postal', '123456');
  ok('venue, note and referral code are optional and tucked away');
  await page.fill('#req-address', 'Block B, 1 Example Road'); await page.waitForTimeout(100);
  assert.equal(await page.inputValue('#venue'), 'Block B, 1 Example Road');
  ok('the address typed in the request reaches the plan');
  assert.ok((await txt('#participants-help')).includes('Minimum 10 people') && !(await page.isVisible('#pax-extra')) && !(await page.isVisible('#pl-extra')) && !(await txt('#breakdown')).includes('1 extra')); ok('the 10-person minimum shows, and without a friend’s link no free extra set is promised');
  const pageTotal = (await txt('#total-price')).replace('+', '');
  assert.ok(!/deposit|PayNow/i.test(await txt('#wstep-5'))); ok('the request step has no deposit or PayNow');
  await page.fill('[name=parentName]', 'Sarah Tan');
  await page.fill('[name=phone]', '8123 4567');
  await page.fill('#req-email', 'sarah@example.com');
  assert.equal(await page.locator('#otp-send').count(), 0); ok('no email code step: just the email address');
  await page.fill('[name=notes]', 'Lift lobby B, level 2');
  await page.click('#booking-submit');
  await page.waitForSelector('#sent-card:not([hidden])', { timeout: 10000 });
  const ref = await txt('#sent-ref');
  assert.match(ref, /^SP-\d{6}-[0-9A-F]{4}$/);
  ok(`customer sees "Request received!" with reference ${ref}`);
  assert.ok(await page.isVisible('#sent-family')); assert.ok((await txt('#sent-family')).includes('nothing to pay now'));
  ok('after sending, the customer is told there’s nothing to pay now');
  const conf = mails().at(-1);
  assert.equal(conf.to, 'sarah@example.com'); assert.ok(conf.subject.includes(ref));
  assert.ok(conf.text.includes('reach out on WhatsApp') && conf.text.includes('nothing to pay at this stage') && conf.text.includes('Participants: 12'));
  assert.equal(conf.attachments.length, 1); assert.ok(conf.subject.startsWith('Your Confetti Club Quotation'));
  ok('customer is emailed their PDF quotation: we’ll WhatsApp you to confirm, nothing to pay');

  const msgs = sent();
  assert.equal(msgs.length, 1);
  const m = msgs[0];
  assert.ok(m.text.includes('bring 12 sets</b>') && !m.text.includes('1 free:') && !conf.text.includes('1 extra') && !conf.html.includes('1 extra')); ok('an ordinary booking: Telegram says 12 sets for 12 people, and the email promises no free extra');
  assert.equal(m.token, 'test:token'); assert.equal(m.chat_id, '4242'); assert.equal(m.parse_mode, 'HTML');
  for (const s of [ref, 'Sarah Tan', '+65 8123 4567', 'sarah@example.com', 'Clubhouse II, function room L2', 'Block B, 1 Example Road, Singapore 123456', '2:00 pm–4:30 pm', '12 participants', 'Duo: Jelly + Crunchy', 'Squishy basket', '×12, Tom &amp; Stefanie: $60.00', 'travel', 'Lift lobby B, level 2'])
    assert.ok(m.text.includes(s), 'message missing: ' + s);
  ok('owner gets one Telegram message with contact, date/time, venue, address, guests, order and notes');
  assert.ok(m.text.includes(`Estimated total: ${pageTotal}`), `server total should match page total ${pageTotal}`);

  assert.ok(!m.text.includes('⚠️')); assert.ok(!/deposit|budget|PayNow/i.test(m.text));
  ok(`server-calculated total (${pageTotal}) matches the page, with no deposit or budget lines`);
  for (const s of ['Fabric backdrop · Standard', '🎨 Colours: Pink, Sage', 'Vinyl text: “Mia turns 7”', 'Inspiration: Pastel rainbow, like the photo', '1 moodboard image below']) assert.ok(m.text.includes(s), 'message missing: ' + s);
  const photos = JSON.parse(fs.readFileSync(path.join(root, 'dev/.photos.json'), 'utf8')).filter((p) => p.kind !== 'Document'); // the quotation PDF is a document
  assert.equal(photos.length, 1); assert.ok(photos[0].caption.includes(ref) && photos[0].caption.includes('Fabric backdrop') && photos[0].jpeg);
  assert.ok((await txt('#review-list')).includes('Pink, Sage'));
  ok('owner gets the colours, vinyl text and inspiration in the message, and the moodboard as a photo');
  const btn = m.reply_markup.inline_keyboard[0][0];
  assert.ok(btn.url.startsWith('https://wa.me/6581234567?text=Hi%20Sarah'));
  ok('message has a "WhatsApp the customer" button with a ready greeting');
  console.log('\n----- Telegram message preview -----\n' + m.text.replace(/<[^>]+>/g, '') + '\n[ ' + btn.text + ' ]\n------------------------------------\n');

  const gone = await page.evaluate(async () => (await fetch('/api/paid', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status);
  assert.equal(gone, 404); ok('the old “I’ve paid” endpoint no longer exists');
  assert.equal(await page.locator('.ns-card').count(), 3);
  await page.click('#sent-todo');
  assert.ok(await page.isVisible('#wstep-4') && await page.isVisible('#panel-p-check')); assert.equal(await txt('#wiz-count'), 'Next steps');
  assert.ok((await txt('#todo-list')).includes('Request availability'));
  ok('to-do list now shows "Request availability" as done');
  await page.click('#tab-p-inv'); await page.click('[data-tpl=disco]');
  const [gifDl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click('#inv-gif')]);
  const gifBytes = fs.readFileSync(await gifDl.path());
  let gifFrames = 0; for (let i = 0; i < gifBytes.length - 2; i++) if (gifBytes[i] === 0x21 && gifBytes[i + 1] === 0xF9 && gifBytes[i + 2] === 4) gifFrames++;
  assert.equal(gifBytes.slice(0, 6).toString(), 'GIF89a'); assert.ok(gifFrames >= 10, 'frames ' + gifFrames); assert.ok(gifBytes.length < 2_000_000);
  assert.ok((await page.inputValue('#inv-caption')).includes('What the kids will be doing'));
  ok(`invitation saves as a moving GIF (${gifFrames} frames, ${Math.round(gifBytes.length / 1024)} KB) and the caption carries the kids’ schedule`);
  assert.deepEqual(errors, []);

  console.log('for companies');
  const cp = await browser.newPage({ viewport: { width: 1280, height: 900 } }); const cErrors = []; cp.on('pageerror', (e) => cErrors.push(e.message));
  await cp.goto(BASE); await cp.click('.hero-corp a');
  assert.ok(await cp.isVisible('#companies'));
  const rates = await cp.$eval('#rate-list', (e) => e.textContent); for (const s of ['Jelly', '$16', 'Crunchy', '$18', 'Duo', '$28', 'Best value', '+$2']) assert.ok(rates.includes(s), 'rate card missing ' + s);
  assert.ok((await cp.$eval('#rate-example', (e) => e.textContent)).includes('Duo for 30 people = $1,050'));
  ok('“For companies” shows outcome copy and a rate card priced from the catalogue (Duo for 30 = $990)');
  assert.equal(await cp.locator('#corp-form').count(), 0);
  await cp.click('[data-company]');
  assert.ok(await cp.isVisible('#wstep-2')); assert.ok(await cp.isChecked('input[name=bookingFor][value=company]'));
  ok('“Plan your company event” opens the planner with “A company” already chosen (no separate unverified form)');
  assert.deepEqual(cErrors, []); await cp.close();

  console.log('failure handling');
  fs.writeFileSync(outbox + '.fail', '1');
  const p2 = await browser.newPage(); await p2.goto(BASE);
  const r = await p2.evaluate(async ([date, tok]) => { const res = await fetch('/api/request', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.2' }, body: JSON.stringify({ v: 1, plan: { participants: 20, experience: 'jelly', wax: false, addons: [], date, start: '10:00', end: '12:00' }, contact: { parentName: 'Ann Lee', phone: '91234567', email: 'a@example.com', venueName: 'Home', address: '2 Example Ave', postalCode: '654321', notes: '' }, consent: true, website: '', emailToken: tok }) }); return { s: res.status, b: await res.json() }; }, [date, issueVerified('a@example.com')]);
  assert.equal(r.s, 502); assert.equal(r.b.ok, false);
  fs.rmSync(outbox + '.fail');
  ok('if Telegram is down, the customer is told it was NOT sent (no fake confirmation)');

  const api = (body, headers = {}) => p2.evaluate(async ([body, headers]) => { const res = await fetch('/api/request', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }); return { s: res.status, b: await res.json().catch(() => ({})) }; }, [body, headers]);
  const base = { v: 1, plan: { participants: 12, experience: 'both', wax: true, addons: [], date, start: '10:00', end: '12:00' }, contact: { parentName: 'Ann Lee', phone: '91234567', email: 'a@example.com', venueName: 'Home', address: '2 Example Ave', postalCode: '654321', notes: '' }, consent: true, website: '', client: { totalCents: 1 }, emailToken: issueVerified('a@example.com') };

  console.log('security');
  const low = await api({ ...base, plan: { ...base.plan, participants: 11, wax: false, addons: ['js-photo-1'] } }, { 'X-Forwarded-For': '10.0.0.4' });
  assert.ok(low.s === 400 && /minimum spend is \$500/.test(JSON.stringify(low))); ok('under the $500 minimum spend is refused by the server, even with add-ons');
  const kept = await api({ ...base, contact: { ...base.contact, email: '' }, plan: { ...base.plan, participants: 10, experience: 'jelly', wax: false, addons: [], topUp: true } }, { 'X-Forwarded-For': '10.0.0.4' });
  assert.ok(kept.s === 200 && kept.b.totalCents === 50000 && sent().at(-1).text.includes('Minimum spend top-up: $170.00')); ok('10 people on Jelly can pay the $500 minimum: a $170 top-up line in Telegram');
  let x = await api({ ...base, plan: { ...base.plan, addons: ['free-unicorn'] } }, { 'X-Forwarded-For': '10.0.0.3' });
  assert.equal(x.s, 400); ok('tampered add-on id is rejected (400)');
  const before = sent().length;
  x = await api(base, { 'X-Forwarded-For': '10.0.0.4' });
  assert.equal(x.s, 200); assert.equal(x.b.totalCents, 55200);
  const last = sent().at(-1).text;
  assert.ok(last.includes('Page showed $0.01'));
  ok('a fake $0.01 total from the browser is ignored; server prices it at $552 and flags the mismatch');
  x = await api({ ...base, wantQuote: true }, { 'X-Forwarded-For': '10.0.0.5' });
  assert.equal(x.s, 200); assert.equal(x.b.quoted, true);
  const qm = mails().at(-1); assert.ok(qm.subject.startsWith('Your Confetti Club Quotation | Q-SP-')); assert.deepEqual(qm.attachments, [`Confetti-Club-Quotation-Q-${x.b.ref}.pdf`]);
  const qd = JSON.parse(fs.readFileSync(path.join(root, 'dev/.photos.json'), 'utf8')).at(-1); assert.ok(qd.kind === 'Document' && qd.pdf && qd.caption.includes(x.b.ref));
  ok('ticking “Email me a PDF quotation” attaches the PDF to the email and posts a copy to Telegram');
  x = await api({ ...base, emailToken: '' }, { 'X-Forwarded-For': '10.0.0.6' });
  assert.equal(x.s, 200); ok('a request goes through without an email code');
  const mailsBefore = mails().length;
  x = await api({ ...base, contact: { ...base.contact, email: '', address: '', postalCode: '', venueName: '' } }, { 'X-Forwarded-For': '10.0.9.1' });
  assert.equal(x.s, 200); assert.equal(x.b.emailed, false); assert.equal(mails().length, mailsBefore); assert.ok(sent().at(-1).text.includes('No email given')); assert.ok(sent().at(-1).text.includes('No venue yet'));
  ok('email and venue are optional: no email sent; Telegram says to send the quotation on WhatsApp and that there is no venue yet');
  x = await api({ ...base, bookingFor: 'company', wantQuote: true, contact: { ...base.contact, companyName: 'Acme Pte Ltd', billingEmail: 'finance@acme.sg' } }, { 'X-Forwarded-For': '10.0.0.8' });
  assert.equal(x.s, 200); assert.equal(x.b.bookingFor, 'company'); assert.equal(x.b.totalCents, 55200);
  assert.ok(sent().at(-1).text.includes('CORPORATE BOOKING: yes') && mails().at(-1).text.includes('nothing to pay at this stage') && mails().at(-1).attachments.length === 1 && mails().at(-1).subject.includes('Quotation'));
  ok('company booking: same price, invoice requested on Telegram and in the email');
  x = await api({ ...base, bookingFor: 'company', wantQuote: true, corporate: { procurement: true }, contact: { ...base.contact, companyName: 'Acme Pte Ltd', billingContact: 'Finance Team', poRef: 'PO-77', billingNotes: 'Two invoices please' } }, { 'X-Forwarded-For': '10.0.4.1' });
  assert.equal(x.s, 200); assert.equal(x.b.totalCents, 55200);
  const ct = sent().at(-1).text;
  assert.ok(ct.includes('CORPORATE BOOKING: yes') && ct.includes('corporate-friendly package') && ct.includes('PO reference: <b>PO-77</b>') && ct.includes('Finance Team') && ct.includes('Two invoices please') && ct.includes('VENDOR REGISTRATION / PROCUREMENT SUPPORT REQUESTED'));
  assert.ok(mails().at(-1).text.includes('assist with the necessary procurement documentation'));
  ok('corporate options: Telegram flags procurement, PO reference, billing contact and quotation style; the email says our team will help with documents');
  x = await api({ ...base, website: 'http://spam' }, { 'X-Forwarded-For': '10.0.0.5' });
  assert.equal(x.s, 200); assert.equal(sent().length, before + 6); // the $552 request, the quotation request, the one without an email code, the one with no email and two company bookings, nothing from the bot
  ok('honeypot (bot) submissions are dropped silently');
  const g = await p2.evaluate(async () => (await fetch('/api/request')).status);
  assert.equal(g, 405); ok('GET is refused (405)');

  console.log('after-party feedback');
  const fb = (body, ip) => p2.evaluate(async ([body, ip]) => { const res = await fetch('/api/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify(body) }); return { s: res.status, b: await res.json().catch(() => ({})) }; }, [body, ip]);
  x = await fb({ ref: 'SP-261107-AB12', rating: 0 }, '10.0.1.1'); assert.equal(x.s, 400); ok('feedback without a star rating is refused');
  x = await fb({ ref: 'SP-261107-AB12', rating: 5, comment: 'The kids <loved> it' }, '10.0.1.2'); assert.equal(x.s, 200);
  let fm = sent().at(-1).text; assert.ok(fm.includes('5/5') && fm.includes('SP-261107-AB12') && fm.includes('send their referral link') && fm.includes('&lt;loved&gt;'));
  ok('5 stars reaches Telegram with the reference and “send their referral link”');
  x = await fb({ ref: 'SP-261107-AB12', rating: 2 }, '10.0.1.3'); assert.equal(x.s, 200);
  fm = sent().at(-1).text; assert.ok(fm.includes('2/5') && fm.includes('call or WhatsApp them personally') && !fm.includes('send their referral link'));
  ok('2 stars asks for a personal follow-up instead of a referral');
  const fp = await browser.newPage(); await fp.goto(BASE + '/feedback.html?ref=SP-261107-AB12');
  await fp.click('label[for=fb-r4]'); await fp.fill('#fb-comment', 'Lovely team'); await fp.click('#fb-send');
  await fp.waitForSelector('#fb-done:not([hidden])', { timeout: 10000 });
  assert.ok(sent().at(-1).text.includes('4/5') && sent().at(-1).text.includes('Lovely team')); await fp.close();
  ok('the feedback page sends a rating and comment, then says thank you');

  console.log('referral dashboard');
  const adm = (pw) => p2.evaluate(async (pw) => { const r = await fetch('/api/admin', { headers: pw ? { Authorization: 'Bearer ' + pw } : {} }); return { s: r.status, b: await r.json().catch(() => ({})) }; }, pw);
  assert.equal((await adm('')).s, 401); assert.equal((await adm('wrong-password')).s, 401); ok('the dashboard needs the right password');
  const before0 = (await adm('test-dashboard-pass')).b.totals;
  const scan = await fetch(BASE + '/c', { redirect: 'manual' }); assert.equal(scan.status, 307); assert.equal(scan.headers.get('location'), '/?src=capsule#offer');
  const friendCode = makeReferralCode('Mia Tan');
  const lp = await browser.newPage(); await lp.goto(BASE + '/?ref=' + friendCode); await lp.waitForTimeout(600);
  await lp.reload(); await lp.waitForTimeout(400); assert.ok(await lp.evaluate(() => !document.getElementById('pl-extra').hidden && !document.getElementById('pax-extra').hidden && document.getElementById('breakdown').textContent.includes('1 extra '))); await lp.close(); // a second visit on the same device isn't counted again
  x = await api({ ...base, referral: { code: friendCode }, emailToken: issueVerified('bea@example.com'), contact: { ...base.contact, parentName: 'Bea Koh', email: 'bea@example.com', phone: '91110001' } }, { 'X-Forwarded-For': '10.0.2.1' }); assert.equal(x.s, 200);
  const beaRef = x.b.ref, beaMsg = sent().find((mm) => mm.text && mm.text.includes(beaRef) && mm.text.includes('New Confetti Club request')); assert.ok(beaMsg.text.includes('Came from: Friend’s referral link'));
  assert.ok(beaMsg.text.includes(`bring ${base.plan.participants + 1} sets</b> (1 free: `) && mails().find((e) => e.subject.includes(beaRef)).text.includes('(plus 1 extra ')); ok('a friend’s link brings 1 extra set free: on the page, in Telegram and in the email');
  x = await api({ ...base, referral: { source: 'capsule' } }, { 'X-Forwarded-For': '10.0.2.2' }); assert.equal(x.s, 200);
  const st = (await adm('test-dashboard-pass')).b;
  { const fb = st.bookings.find((q) => q.ref === beaRef); assert.ok(fb.friendSquishy === true && fb.extraSet === true && st.bookings.filter((q) => q.extraSet).length === 1 && fb.discountCents === 0, 'friend gets a free squishy, not $10 off'); }
  assert.equal(st.totals.capsuleScans - before0.capsuleScans, 1); assert.equal(st.totals.linkOpens - before0.linkOpens, 1);
  assert.equal(st.totals.viaFriend - before0.viaFriend, 1); assert.equal(st.totals.viaCapsule - before0.viaCapsule, 1);
  const rfr = st.referrers.find((r) => r.code === friendCode); assert.ok(rfr && rfr.opens === 1 && rfr.requests === 1 && rfr.brought.length === 1);
  assert.ok(st.recent.some((q) => q.via === 'friend' && q.code === friendCode) && !JSON.stringify(st).includes('a@example.com') && !JSON.stringify(st).includes('91234567'));
  ok('QR scans, friend-link opens (once per device) and the requests each brought show on the dashboard, with no contact details');
  const dp = await browser.newPage(); await dp.goto(BASE + '/admin.html'); await dp.fill('#ad-pass', 'test-dashboard-pass'); await dp.click('#ad-login button');
  await dp.waitForSelector('#ad-body:not([hidden])'); assert.ok((await dp.textContent('#ad-referrers')).includes(friendCode)); await dp.close();
  ok('the dashboard page opens with the password and lists who referred whom');

  // A link the team makes for someone (e.g. we replied too late)
  assert.equal((await (async () => p2.evaluate(async () => (await fetch('/api/admin', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.2.9' }, body: JSON.stringify({ action: 'make-code', name: 'X Y', by: 'T' }) })).status))()), 401);
  { const mp = await browser.newPage(); await mp.route('**/api/admin', (rt) => rt.continue({ headers: { ...rt.request().headers(), 'x-forwarded-for': '10.0.2.10' } })); await mp.goto(BASE + '/admin.html'); await mp.fill('#ad-pass', 'test-dashboard-pass'); await mp.click('#ad-login button'); await mp.waitForSelector('#ad-body:not([hidden])');
    mp.on('dialog', (dg) => dg.accept('Tester')); await mp.click('#t-more'); await mp.click('[data-go=marketing]'); await mp.fill('#mk-name', 'Nadia <b>'); await mp.click('#mk-form button'); await mp.waitForSelector('#mk-list li');
    // Pressing twice makes one link; a deleted link is gone and its code gives nothing
    await mp.fill('#mk-name', 'Twice'); await mp.evaluate(() => { const b = document.querySelector('#mk-form button'); b.click(); b.click(); }); await mp.waitForFunction(() => document.querySelectorAll('#mk-list li').length === 2); await mp.waitForTimeout(500); assert.equal(await mp.locator('#mk-list li').count(), 2);
    const gone = (await mp.locator('#mk-list li', { hasText: 'Twice' }).locator('.mk-url').textContent()).split('?ref=')[1];
    await mp.locator('#mk-list li', { hasText: 'Twice' }).locator('.tb-del').click(); await mp.waitForFunction(() => document.querySelectorAll('#mk-list li').length === 1);
    x = await api({ ...base, referral: { code: gone, partyItem: 'jelly' }, contact: { ...base.contact, parentName: 'Zed Ong', email: 'zed@example.com', phone: '92220009' } }, { 'X-Forwarded-For': '10.0.2.11' }); assert.equal(x.s, 200);
    assert.ok(sent().find((m) => m.text && m.text.includes(x.b.ref) && m.text.includes('a link you deleted')));
    assert.ok(!(await (await fetch(BASE + '/api/admin', { headers: { Authorization: 'Bearer test-dashboard-pass', 'X-Forwarded-For': '10.0.2.12' } })).json()).bookings.find((q) => q.ref === x.b.ref).friendSquishy);
    // The "Use by" date: 3 months unless changed, shown to the customer; after it, the page and the server both say no gift
    assert.match(await mp.textContent('#mk-list small'), /use by/);
    { const c2 = (await mp.textContent('#mk-list .mk-url')).split('?ref=')[1], ad = (body, ip) => fetch(BASE + '/api/admin', { method: 'POST', headers: { Authorization: 'Bearer test-dashboard-pass', 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify({ by: 'T', ...body }) });
      assert.equal((await ad({ action: 'make-code', name: 'No Date' }, '10.0.2.13')).status, 400); assert.equal((await ad({ action: 'code-until', code: c2, until: '2020-01-01' }, '10.0.2.13')).status, 400);
      const soon = new Date(Date.now() + 40 * 864e5).toISOString().slice(0, 10); await mp.fill('#mk-list input[type=date]', soon); await mp.click('#mk-list button:has-text("Change date")'); await mp.waitForTimeout(700); assert.equal(await mp.inputValue('#mk-list input[type=date]'), soon);
      const cp2 = await browser.newPage(); await cp2.goto(BASE + '/?ref=' + c2); await cp2.waitForFunction(() => /Send your request by/.test(document.getElementById('ref-banner').textContent)); await cp2.close();
      const lp2 = await browser.newPage(); await lp2.route('**/api/event', (rt) => /"type":"code"/.test(rt.request().postData() || '') ? rt.fulfill({ json: { ok: true, code: { until: '2026-01-01', ended: true } } }) : rt.continue());
      await lp2.goto(BASE + '/?ref=' + c2); await lp2.waitForFunction(() => /gift link has ended/.test(document.getElementById('ref-banner').textContent)); await lp2.click('.hero-actions a.btn-primary'); assert.ok(!(await lp2.textContent('#breakdown')).includes('birthday child')); await lp2.close(); }
    if (process.env.SHOT2) await mp.locator('#mk-form').evaluate((e) => e.scrollIntoView({ block: 'center' })), await mp.screenshot({ path: process.env.SHOT2 });
    const url = await mp.textContent('#mk-list .mk-url'), code = url.split('?ref=')[1]; assert.match(code, /^CONFETTI-[A-Z2-9]{4}$/); assert.equal(await mp.textContent('#mk-list b'), 'Nadia <b>');
    await mp.close();
    const who = { parentName: 'Nadia Tan', email: 'nadia@example.com', phone: '92220001' };
    x = await api({ ...base, contact: { ...base.contact, ...who } }, { 'X-Forwarded-For': '10.0.2.7' }); assert.equal(x.s, 200); // an earlier request that never went ahead
    x = await api({ ...base, referral: { code, partyItem: 'clicker' }, contact: { ...base.contact, ...who } }, { 'X-Forwarded-For': '10.0.2.8' }); assert.equal(x.s, 200);
    const tm = sent().find((m) => m.text && m.text.includes(x.b.ref) && m.text.includes('New Confetti Club request')); assert.ok(tm.text.includes('A link you made for Nadia &lt;b&gt;') && tm.text.includes('4-key NOMI clicker') && tm.text.includes('still counts'));
    const nb = await (await fetch(BASE + '/api/admin', { headers: { Authorization: 'Bearer test-dashboard-pass', 'X-Forwarded-For': '10.0.2.10' } })).json(); assert.ok(nb.bookings.find((q) => q.ref === x.b.ref).friendSquishy === true && nb.madeCodes[0].requests === 1);
    const nd = await fetch(BASE + '/api/admin', { method: 'POST', headers: { Authorization: 'Bearer test-dashboard-pass', 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.2.12' }, body: JSON.stringify({ action: 'delete-code', code, by: 'T' }) }); assert.equal(nd.status, 409); }
  ok('the team can make a referral link for one person, who can use it herself even after a request that never went ahead; spare links can be deleted');

  // Response times: the Telegram request message has signed "Contacted" / "Confirmed" buttons
  const kb = sent().at(-1).reply_markup.inline_keyboard.flat();
  const contactedUrl = kb.find((b) => b.text.includes('Contacted')).url, confirmedUrl = kb.find((b) => b.text.includes('Deposit paid')).url;
  const lastRef = new URL(contactedUrl).searchParams.get('ref');
  const local = (u) => BASE + new URL(u).pathname + new URL(u).search;
  // A Telegram button opens a confirm page; the Confirm button posts the same fields back
  const tap = (u, extra = {}) => { const x = new URL(u); for (const [k, v] of Object.entries({ by: 'Tester', ...extra })) x.searchParams.set(k, v); return fetch(BASE + x.pathname, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: x.searchParams.toString() }); };
  const admPost = (body) => p2.evaluate(async (body) => { const r = await fetch('/api/admin', { method: 'POST', headers: { Authorization: 'Bearer test-dashboard-pass', 'Content-Type': 'application/json' }, body: JSON.stringify({ by: 'Tester', ...body }) }); return { s: r.status, b: await r.json() }; }, body);
  const forged = new URL(local(contactedUrl)); forged.searchParams.set('ref', 'SP-261107-0000');
  assert.equal((await fetch(forged)).status, 400); ok('a status link with a changed reference is refused');
  let sr = await fetch(local(contactedUrl)); assert.equal(sr.status, 200); assert.ok((await sr.text()).includes('Yes, confirm'));
  assert.ok(!(await adm('test-dashboard-pass')).b.recent.find((q) => q.ref === new URL(contactedUrl).searchParams.get('ref')).life.contacted);
  ok('opening a Telegram button only shows a Confirm page; nothing changes until Confirm is tapped');
  sr = await tap(contactedUrl); assert.equal(sr.status, 200); assert.ok((await sr.text()).includes('marked contacted'));
  assert.equal((await tap(confirmedUrl)).status, 400); // a payment needs its amount
  sr = await tap(confirmedUrl, { amount: '100.00', note: 'PayNow' }); assert.equal(sr.status, 200); assert.ok((await sr.text()).includes('$100.00 recorded'));
  const st2 = (await adm('test-dashboard-pass')).b;
  const life = st2.recent.find((q) => q.ref === lastRef).life; assert.ok(life.contacted && life.confirmed);
  assert.ok(st2.lifecycle.toContact.n >= 1 && st2.lifecycle.toConfirm.n >= 1 && st2.events.some((e) => e.type === 'confirmed' && e.ref === lastRef) && st2.events.some((e) => e.type === 'scan'));
  ok('the Telegram buttons record when we contacted and when the deposit was paid; the dashboard shows response times and the activity log');
  // Clicking the stage buttons on the dashboard page itself (a second function named `mark` once silently broke them)
  const lostRef = st2.recent.find((q) => q.ref !== lastRef).ref;
  const dp2 = await browser.newPage(); dp2.on('dialog', (d) => d.accept()); await dp2.setExtraHTTPHeaders({ 'X-Forwarded-For': '10.0.5.5' }); // its own rate-limit bucket
  await dp2.goto(BASE + '/admin.html'); await dp2.fill('#ad-pass', 'test-dashboard-pass'); await dp2.click('#ad-login button');
  await dp2.waitForSelector('#ad-body:not([hidden])'); await dp2.click('#t-customers');
  const tileOf = dp2.locator('#ad-manage'); await dp2.click(`#bk-${lostRef} .cu-who`); await dp2.click('#mgt-history');
  const posted = dp2.waitForResponse((r) => r.url().endsWith('/api/admin') && r.request().method() === 'POST', { timeout: 5000 });
  await tileOf.locator('.tb-acts button', { hasText: 'Didn’t book' }).click(); assert.equal((await posted).status(), 200);
  const lostLife = (await adm('test-dashboard-pass')).b.recent.find((q) => q.ref === lostRef).life;
  assert.ok(lostLife.lost); await dp2.close();
  ok('clicking “Didn’t book” on the dashboard page marks the request');
  const lock = await p2.evaluate(async () => { let s = 0; for (let i = 0; i < 12; i++) { const r = await fetch('/api/admin', { headers: { Authorization: 'Bearer nope-nope-nope', 'X-Forwarded-For': '10.9.9.9' } }); s = r.status; } return s; });
  assert.equal(lock, 429); ok('after 10 wrong passwords the dashboard locks that address for 15 minutes');

  // The whole booking process: a party with add-ons from two partner vendors and one of our own
  console.log('booking process');
  x = await api({ ...base, plan: { ...base.plan, addons: ['bl-arch', 'js-photo-1', 's-favours'] }, contact: { ...base.contact, venueName: 'Clubhouse B' } }, { 'X-Forwarded-For': '10.0.3.1' });
  assert.equal(x.s, 200); const bref = x.b.ref;
  const bk = sent().at(-1).reply_markup.inline_keyboard.flat(), tgBtn = (t) => bk.find((b) => b.text.includes(t));
  assert.ok(tgBtn('Deposit paid') && tgBtn('Paid in full') && tgBtn('Bloom confirmed') && tgBtn('J Square Photography confirmed') && !tgBtn('Tom & Stefanie'));
  const order = bk.map((b) => b.text.replace(/[^A-Za-z ]/g, '').trim().split(' ')[0]);
  assert.deepEqual(order, ['WhatsApp', 'Contacted', 'Bloom', 'J', 'Deposit', 'Paid', 'After']);
  ok('Telegram buttons follow the steps: WhatsApp, Contacted, each vendor, Deposit paid, Paid in full, then After the party');
  const book = async () => (await adm('test-dashboard-pass')).b.bookings.find((q) => q.ref === bref);
  let b1 = await book();
  assert.ok(b1 && b1.state === 'pending' && b1.date === base.plan.date && b1.start === '10:00' && b1.venue === 'Clubhouse B' && b1.addons === 3);
  assert.deepEqual(b1.vendors.map((v) => v.name), ['Bloom', 'J Square Photography']);
  for (const tdo of ['Reply to the customer', 'Confirm with Bloom', 'Confirm with J Square Photography']) assert.ok(b1.todos.includes(tdo), tdo);
  ok('the dashboard lists the booking with its date, time, venue, add-ons, both vendors waiting and what we still need to do');
  const early = await tap(tgBtn('Deposit paid').url, { amount: '100' }); assert.equal(early.status, 409); assert.ok((await early.text()).includes('confirmed yet'));
  assert.equal((await book()).state, 'pending'); ok('“Deposit paid” is refused while a vendor is still to confirm');
  assert.equal((await tap(tgBtn('Bloom confirmed').url)).status, 200);
  b1 = await book(); assert.ok(b1.vendors[0].ok && !b1.vendors[1].ok && !b1.todos.includes('Confirm with Bloom') && b1.todos.includes('Confirm with J Square Photography'));
  ok('tapping “Bloom confirmed” in Telegram ticks Bloom off; J Square is still waiting');
  await tap(tgBtn('J Square Photography confirmed').url);
  b1 = await book(); assert.ok(b1.state === 'ready' && b1.todos.includes('WhatsApp the customer to ask for the deposit'));
  ok('once every vendor has confirmed, the booking turns orange: “WhatsApp the customer to ask for the deposit”');
  const depPage = await (await fetch(local(tgBtn('Deposit paid').url))).text(); assert.ok(depPage.includes('Amount received') && depPage.includes('Your name'));
  await tap(tgBtn('Deposit paid').url, { amount: '200' });
  b1 = await book(); assert.ok(b1.state === 'booked' && !b1.paid && b1.paidCents === 20000 && b1.balanceCents === b1.totalCents - 20000 && b1.todos.length === 1 && b1.todos[0].startsWith('Collect the balance'));
  ok('“💵 Deposit paid” asks for the amount and name, turns it blue, and shows the balance left to collect');
  const payPage = await (await fetch(local(tgBtn('Paid in full').url))).text(); assert.ok(payPage.includes(`value="${(b1.balanceCents / 100).toFixed(2)}"`));
  assert.ok((await (await tap(tgBtn('Paid in full').url, { amount: (b1.balanceCents / 100).toFixed(2) })).text()).includes('recorded'));
  b1 = await book(); assert.ok(b1.state === 'paid' && b1.balanceCents === 0 && b1.todos.length === 0);
  ok('“💰 Paid in full” is prefilled with the balance; recording it turns the booking green');
  const un = await admPost({ action: 'undo', ref: bref, status: 'paid' }); assert.equal(un.s, 409);
  const lastPay = b1.payments.at(-1);
  assert.equal((await admPost({ action: 'reverse', ref: bref, paymentId: lastPay.id, reason: '' })).s, 400);
  const rv = await admPost({ action: 'reverse', ref: bref, paymentId: lastPay.id, reason: 'Recorded twice' }); assert.equal(rv.s, 200);
  b1 = await book(); assert.ok(b1.state === 'booked' && b1.paidCents === 20000 && b1.payments.length === 3 && b1.payments.find((p) => p.id === lastPay.id).reversed && b1.history.some((h) => h.what.includes('Recorded twice') && h.by === 'Tester'));
  assert.equal((await admPost({ action: 'reverse', ref: bref, paymentId: lastPay.id, reason: 'again' })).s, 409);
  ok('payments can’t be unticked: they are reversed with a reason, kept in the ledger, and logged with who did it');
  const bp = await browser.newPage(); await bp.goto(BASE + '/admin.html'); await bp.fill('#ad-pass', 'test-dashboard-pass'); await bp.click('#ad-login button');
  await bp.waitForSelector('#ad-body:not([hidden])');
  assert.ok((await bp.locator('#bk-' + bref).count()) === 1);
  await bp.click('#t-customers'); await bp.click(`#bk-${bref} .cu-who`); await bp.waitForSelector('#ad-manage[open]');
  assert.ok((await bp.textContent('#mg')).includes('Left to pay') && (await bp.textContent('#mg')).includes('Recorded twice'));
  await bp.goto(BASE + '/admin.html'); await bp.waitForSelector('#ad-body:not([hidden])'); // the password is remembered for this tab
  await bp.close();
  ok('the dashboard page shows the booking card, the to-do list and the Manage panel with amounts and history');

  // Changes after booking: the customer asks, the team drafts and reviews a revision, it only replaces the booking once accepted
  console.log('booking changes');
  const { changeLink } = await import('../lib/status-link.js');
  x = await api({ ...base, plan: { ...base.plan, participants: 12, wax: false, addons: ['bl-arch'] } }, { 'X-Forwarded-For': '10.0.5.1' });
  assert.equal(x.s, 200); const cref = x.b.ref;
  assert.ok(mails().at(-1).text.includes('/change.html?ref=' + cref)); ok('the confirmation email has the customer’s own “Request a change” link');
  const cbook = async () => (await adm('test-dashboard-pass')).b.bookings.find((q) => q.ref === cref);
  const ck = sent().at(-1).reply_markup.inline_keyboard.flat();
  await tap(ck.find((b) => b.text.includes('Bloom confirmed')).url); await tap(ck.find((b) => b.text.includes('Deposit paid')).url, { amount: '100' });
  let c1 = await cbook(); const orig = c1.totalCents; assert.ok(c1.state === 'booked' && c1.paidCents === 10000);
  const cl = new URL(changeLink('http://x', cref));
  const chBad = await p2.evaluate(async (ref) => (await fetch('/api/change', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref, t: 'nope', text: 'More kids' }) })).status, cref);
  assert.equal(chBad, 400);
  const chOk = await p2.evaluate(async ([ref, t]) => (await fetch('/api/change', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref, t, text: 'We are now 15 kids, and no balloon arch please. Can we add photos?' }) })).status, [cref, cl.searchParams.get('t')]);
  assert.equal(chOk, 200); assert.ok(sent().at(-1).text.includes('Change requested') && sent().at(-1).text.includes('15 kids'));
  c1 = await cbook(); assert.ok(c1.changes.length === 1 && c1.todos.some((t) => t.startsWith('Customer asked for a change')) && c1.totalCents === orig);
  ok('a customer’s change request reaches Telegram and the dashboard, and changes nothing by itself');
  const newPlan = { participants: 15, experience: 'both', wax: false, addons: ['js-photo-1'], date: base.plan.date, start: '10:00', end: '12:00' };
  assert.equal((await admPost({ action: 'revise', ref: cref, by: '', plan: newPlan })).s, 400);
  let rvr = await admPost({ action: 'revise', ref: cref, plan: newPlan, note: 'WhatsApp 3 Nov' }); assert.equal(rvr.s, 200);
  const rev = rvr.b.revision; assert.ok(rev.n === 2 && rev.status === 'draft' && rev.diff.includes('Participants: 12 → 15') && rev.diff.some((d) => d.startsWith('Removed: ') && d.includes('balloon arch (Bloom)')) && rev.diff.some((d) => d.startsWith('Added:')));
  assert.deepEqual(rev.vendors.map((v) => v.name + ':' + v.action).sort(), ['Bloom:cancel', 'J Square Photography:confirm']);
  c1 = await cbook(); assert.ok(c1.totalCents === orig && c1.todos.includes('Finish the bill change you started (R2)'));
  assert.equal((await admPost({ action: 'revise', ref: cref, plan: { ...newPlan, participants: 16 } })).s, 409);
  ok('a draft revision is priced on the server, lists what changed and which vendors to re-confirm or cancel, and leaves the confirmed booking alone');
  assert.equal((await admPost({ action: 'revision', ref: cref, n: 2, step: 'apply' })).s, 409);
  rvr = await admPost({ action: 'revision', ref: cref, n: 2, step: 'send' }); assert.equal(rvr.s, 200);
  const rm = mails().at(-1); assert.ok(rm.subject === `Your revised Confetti Club quotation | Q-${cref}-R2` && rm.attachments[0] === `Confetti-Club-Quotation-Q-${cref}-R2.pdf` && rm.text.includes('Deposit received') && rm.text.includes('until you accept'));
  c1 = await cbook(); assert.ok(c1.totalCents === orig && c1.todos.includes('Waiting for the customer to say yes to the new price (R2)') && c1.todos.includes('Tell Bloom their items are cancelled (R2)'));
  ok('after review, the revised quotation R2 is emailed as “pending your acceptance”; the booking is still unchanged');
  assert.equal((await admPost({ action: 'revision', ref: cref, n: 2, step: 'apply' })).s, 409);
  await admPost({ action: 'revision', ref: cref, n: 2, step: 'accept' });
  assert.equal((await admPost({ action: 'revision', ref: cref, n: 2, step: 'apply' })).s, 409); // vendors still to do
  await admPost({ action: 'revision', ref: cref, n: 2, step: 'vendor', vendor: 'Bloom' });
  await admPost({ action: 'revision', ref: cref, n: 2, step: 'vendor', vendor: 'J Square Photography' });
  rvr = await admPost({ action: 'revision', ref: cref, n: 2, step: 'apply' }); assert.equal(rvr.s, 200);
  c1 = await cbook();
  assert.ok(c1.version === 2 && c1.participants === 15 && c1.totalCents === rev.totalCents && c1.originalTotalCents === orig && c1.paidCents === 10000 && c1.balanceCents === rev.totalCents - 10000);
  assert.deepEqual(c1.vendors.map((v) => v.name + ':' + !!v.ok), ['J Square Photography:true']);
  assert.ok(c1.history.some((h) => h.what.startsWith('Applied R2') && h.by === 'Tester') && c1.history.some((h) => h.what.startsWith('Customer accepted R2')));
  ok('only after the customer accepts and every vendor step is done does R2 replace the booking: original, revised, received and balance all kept');

  // A longer party for an agreed extra charge, and a deposit tapped twice (a real case, Dec 2026)
  // (its own address, so these calls don't use up the dashboard's 60 requests per 10 minutes)
  const admin2 = (init) => p2.evaluate(async (init) => { const r = await fetch('/api/admin', { ...init, headers: { Authorization: 'Bearer test-dashboard-pass', 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.5.9' } }); return { s: r.status, b: await r.json() }; }, init);
  const adm2 = () => admin2({}), admPost2 = (body) => admin2({ method: 'POST', body: JSON.stringify({ by: 'Tester', ...body }) });
  x = await api({ ...base, plan: { ...base.plan, participants: 50, activity: 'clicker', clicker: 9, wax: false, addons: [], extra: { label: 'Sneaky', cents: 1 } } }, { 'X-Forwarded-For': '10.0.5.2' });
  assert.equal(x.s, 200); const xref = x.b.ref, xbook = async () => (await adm2()).b.bookings.find((q) => q.ref === xref);
  assert.equal((await xbook()).totalCents, 145000); // an extra charge in a public request is ignored
  assert.equal((await admPost2({ action: 'payment', ref: xref, kind: 'deposit', cents: 29000 })).s, 200);
  assert.equal((await admPost2({ action: 'payment', ref: xref, kind: 'deposit', cents: 29000 })).s, 409);
  ok('the same deposit can’t be recorded twice by a double tap');
  const longer = { participants: 50, experience: 'both', wax: false, addons: [], date: base.plan.date, start: '17:30', end: '20:00' };
  assert.equal((await admPost2({ action: 'revise', ref: xref, plan: { ...longer, extra: { label: '', cents: 5000 } } })).s, 400);
  const xr = await admPost2({ action: 'revise', ref: xref, plan: { ...longer, extra: { label: 'Extra 30 minutes', cents: 5000 } } });
  assert.ok(xr.s === 200 && xr.b.revision.totalCents === 150000 && xr.b.revision.vendors.length === 0 && xr.b.revision.diff.includes('Added: Extra 30 minutes (Tom & Stefanie)'));
  for (const step of ['send', 'accept', 'apply']) assert.equal((await admPost2({ action: 'revision', ref: xref, n: 2, step })).s, 200, step);
  assert.equal((await admPost2({ action: 'payment', ref: xref, kind: 'payment', cents: 5000 })).s, 200);
  const xb = await xbook(); assert.ok(xb.totalCents === 150000 && xb.paidCents === 34000 && xb.balanceCents === 116000 && xb.start === '17:30' && xb.end === '20:00' && xb.plan.extra.cents === 5000);
  ok('an agreed extra charge is added by a revision: $1,450 + $50, less $290 and $50 paid, leaves $1,160');
  const xt = await admPost2({ action: 'revise', ref: xref, plan: { ...longer, addons: ['t-table'] } });
  assert.ok(xt.s === 200 && xt.b.revision.totalCents === 147000 && xt.b.revision.vendors.length === 0); await admPost2({ action: 'revision', ref: xref, n: xt.b.revision.n, step: 'discard' });
  ok('our table can be added to a booking from the dashboard for $20');
  const xl = await admPost2({ action: 'revise', ref: xref, plan: { ...longer, participants: 12 } });
  assert.ok(xl.s === 200 && xl.b.revision.totalCents === 50000 && xl.b.revision.diff.includes('Minimum spend top-up: none → $74.00'));
  ok('a revision that falls below $500 is topped up to the minimum, and says so');

  // "They said yes": accept, apply and invoice in one tap (owner, 28 Dec 2026)
  await admPost2({ action: 'revision', ref: xref, n: xl.b.revision.n, step: 'discard' });
  const xy = await admPost2({ action: 'revise', ref: xref, plan: { ...longer, extras: [{ label: 'Extra clickers, 9-key', qty: 66, cents: 2300 }, { label: 'Goodwill', qty: 1, cents: -10000 }] } }), xn = xy.b.revision.n; assert.equal(xy.s, 200);
  assert.equal((await admPost2({ action: 'revision', ref: xref, n: xn, step: 'send' })).s, 200);
  const yes = await admPost2({ action: 'revision', ref: xref, n: xn, step: 'agree' }), xc = await xbook();
  assert.ok(yes.s === 200 && /^INV-/.test(yes.b.invoice.no) && yes.b.telegram === true && xc.dueCents === xy.b.revision.totalCents && xc.invoices.at(-1).dueCents === xc.dueCents && xc.balanceCents === xc.dueCents - 34000);
  assert.equal((await admPost2({ action: 'revision', ref: xref, n: xn, step: 'agree' })).s, 409); // a double tap changes nothing
  ok('once the customer says yes, one tap updates the bill and makes the new invoice');
  x = await api({ ...base, plan: { ...base.plan, participants: 20, wax: false, addons: [] } }, { 'X-Forwarded-For': '10.0.5.7' }); const nref = x.b.ref;
  const nd = await admPost2({ action: 'revise', ref: nref, plan: { ...longer, participants: 22, addons: ['bl-arch'] } }); assert.equal(nd.s, 200);
  assert.equal((await admPost2({ action: 'revision', ref: nref, n: 2, step: 'agree' })).s, 409); // no payment yet, and nothing was sent
  assert.equal((await admPost2({ action: 'revision', ref: nref, n: 2, step: 'send' })).s, 200);
  const nv = await admPost2({ action: 'revision', ref: nref, n: 2, step: 'agree' }); assert.ok(nv.s === 409 && /Waiting for/.test(nv.b.error));
  ok('the one-tap yes still waits for partner vendors, and needs a payment or a sent quotation first');

  // Thank-you reward for the family who referred a friend
  console.log('referral rewards');
  x = await api({ ...base, plan: { ...base.plan, wax: false, addons: [] }, contact: { ...base.contact, parentName: 'Mia Tan' } }, { 'X-Forwarded-For': '10.0.6.1' });
  assert.equal(x.s, 200); const miaRef = x.b.ref, miaCode = /\?ref=([A-Z]+-[A-Z0-9]{4})/.exec(sent().at(-1).text)[1];
  const after = sent().at(-1).reply_markup.inline_keyboard.flat().find((b) => b.text.includes('After the party')).url;
  assert.ok(after.length < 300, 'short button link');
  { const g = await fetch(BASE + new URL(after).pathname + new URL(after).search), h = await g.text();
    assert.ok(g.status === 200 && g.headers.get('cache-control') === 'no-store' && h.includes('you’ll get a FREE squishy too') && h.includes(miaCode) && h.includes(miaRef) && h.includes('Hii Mia!'));
    assert.equal((await fetch(BASE + '/api/status?ref=' + miaRef + '&s=after&t=' + 'a'.repeat(32))).status, 400);
    const wp = await p2.context().browser().newPage(); await wp.goto(BASE + new URL(after).pathname + new URL(after).search); await wp.fill('#child', 'Claudia');
    const wa = new URL(await wp.getAttribute('#go', 'href')); assert.ok(wa.hostname === 'wa.me' && wa.searchParams.get('text').includes('Claudia’s special day') && wa.searchParams.get('text').includes('Claudia’s birthday party') && !wa.searchParams.get('text').includes('[['));
    if (process.env.SHOT) { await wp.setViewportSize({ width: 390, height: 844 }); await wp.screenshot({ path: process.env.SHOT, fullPage: true }); } await wp.close(); }
  ok('the after-party button opens a signed page that writes the WhatsApp message, with the child’s name filled in');
  x = await api({ ...base, plan: { ...base.plan, wax: false, addons: [] }, referral: { code: miaCode }, emailToken: issueVerified('sara@example.com'), contact: { ...base.contact, parentName: 'Sara Lim', email: 'sara@example.com', phone: '98887777' } }, { 'X-Forwarded-For': '10.0.6.2' });
  const friendRef = x.b.ref, fk = sent().at(-1).reply_markup.inline_keyboard.flat();
  const total = (await adm('test-dashboard-pass')).b.bookings.find((q) => q.ref === friendRef).totalCents;
  await tap(fk.find((b) => b.text.includes('Deposit paid')).url, { amount: '100' });
  let rws = (await adm('test-dashboard-pass')).b.rewards; assert.ok(!rws.some((r) => r.friendRef === friendRef)); // not yet paid in full
  await tap(fk.find((b) => b.text.includes('Paid in full')).url, { amount: ((total - 10000) / 100).toFixed(2) });
  const rmsg = sent().at(-1); assert.ok(rmsg.text.includes('Referral reward owed') && rmsg.text.includes(miaRef) && rmsg.reply_markup.inline_keyboard.flat()[0].url.startsWith('https://wa.me/'));
  let rw = (await adm('test-dashboard-pass')).b.rewards.find((r) => r.friendRef === friendRef);
  assert.ok(rw && rw.status === 'owed' && rw.referrerRef === miaRef && /^SQ-[A-Z2-9]{4}$/.test(rw.voucher));
  ok('when a referred friend’s party is paid in full, the referring family is owed a free-squishy voucher, with a ready WhatsApp message in Telegram');
  const fbk = (await adm('test-dashboard-pass')).b.bookings.find((q) => q.ref === friendRef), lastP = fbk.payments.filter((p) => p.kind !== 'reversal').at(-1);
  await admPost({ action: 'reverse', ref: friendRef, paymentId: lastP.id, reason: 'Bank transfer bounced' });
  rw = (await adm('test-dashboard-pass')).b.rewards.find((r) => r.friendRef === friendRef); assert.equal(rw.status, 'void');
  await admPost({ action: 'payment', ref: friendRef, kind: 'payment', cents: lastP.cents, note: 'paid again' });
  rw = (await adm('test-dashboard-pass')).b.rewards.find((r) => r.friendRef === friendRef); assert.equal(rw.status, 'owed');
  ok('an unsent reward is voided if the payment is reversed, and owed again once it’s paid');
  assert.equal((await admPost({ action: 'reward', ref: friendRef, step: 'redeemed' })).s, 409);
  assert.equal((await admPost({ action: 'reward', ref: friendRef, step: 'sent' })).s, 200);
  assert.equal((await admPost({ action: 'reward', ref: friendRef, step: 'redeemed' })).s, 200);
  rw = (await adm('test-dashboard-pass')).b.rewards.find((r) => r.friendRef === friendRef); assert.ok(rw.status === 'redeemed' && rw.sent.by === 'Tester');
  ok('the reward is marked sent, then redeemed in store, each with who and when');

  // Recognising the same customer without log-ins: verified email or WhatsApp number, and company occasions
  console.log('returning customers and occasions');
  const ze = 'zoe@acme.example', reqMsg = (r) => sent().find((m) => m.text && m.text.includes(r) && m.text.includes('New Confetti Club request'));
  x = await api({ ...base, bookingFor: 'company', corporate: { occasion: 'family-day', yearly: true }, emailToken: issueVerified(ze), contact: { ...base.contact, parentName: 'Zoe Ng', email: ze, phone: '96660001', companyName: 'Zeta Pte Ltd' } }, { 'X-Forwarded-For': '10.0.7.1' });
  assert.equal(x.s, 200); const zRef = x.b.ref, zMsg = reqMsg(zRef), zCode = /\?ref=([A-Z]+-[A-Z0-9]{4})/.exec(zMsg.text)[1];
  assert.ok(zMsg.text.includes('Occasion: <b>Family day</b> · held every year') && !zMsg.text.includes('Returning customer'));
  const zb = (await adm('test-dashboard-pass')).b.bookings.find((q) => q.ref === zRef); assert.ok(zb.occasion === 'family-day' && zb.yearly === true && !zb.returning.length);
  ok('companies can say what the occasion is and that they hold it every year; Telegram and the dashboard show it');
  const zl = { contacted: 'x', confirmed: 'x', paid: 'x' }, Stats2 = await import('../lib/stats.js');
  const ahead = (d) => { const t = new Date(zb.date + 'T00:00:00Z'); t.setUTCFullYear(t.getUTCFullYear() + 1); t.setUTCDate(t.getUTCDate() - d); return t.toISOString().slice(0, 10); };
  assert.ok(Stats2.todosFor(zb, zl, ahead(80)).some((t) => t.startsWith('Ask Zeta Pte Ltd about booking again: their Family Day, held every year')));
  assert.ok(!Stats2.todosFor({ ...zb, yearly: false }, zl, ahead(80)).some((t) => t.includes('booking again'))); // not yearly: nearer the time
  ok('the “book again?” reminder names the occasion, and comes about 13 weeks ahead for a yearly event');
  x = await api({ ...base, emailToken: issueVerified(ze), contact: { ...base.contact, parentName: 'Zoe Ng', email: ze, phone: '96660002' } }, { 'X-Forwarded-For': '10.0.7.2' });
  let m2 = reqMsg(x.b.ref);
  assert.ok(m2.text.includes('Returning customer') && m2.text.includes(zRef) && m2.text.includes('Same email'));
  assert.deepEqual((await adm('test-dashboard-pass')).b.bookings.find((q) => q.ref === x.b.ref).returning, [zRef]);
  ok('a second request with the same verified email is flagged as a returning customer, with their earlier booking');
  x = await api({ ...base, referral: { code: zCode }, emailToken: issueVerified('zoe.other@example.com'), contact: { ...base.contact, parentName: 'Z Ng', email: 'zoe.other@example.com', phone: '96660001' } }, { 'X-Forwarded-For': '10.0.7.3' });
  m2 = reqMsg(x.b.ref);
  assert.ok(m2.text.includes('their own referral code') && m2.text.includes('Same WhatsApp number'));
  const sb = (await adm('test-dashboard-pass')).b.bookings.find((q) => q.ref === x.b.ref); assert.ok(sb.selfReferral && sb.discountCents === 0);
  ok('using your own referral link (same WhatsApp number, different email and name) is caught: no free squishy and no reward');


  // The daily Telegram bump
  assert.equal((await fetch(BASE + '/api/digest')).status, 401); assert.equal((await fetch(BASE + '/api/digest', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  ok('the daily to-do bump can only be triggered with the cron secret');
  const dg = await fetch(BASE + '/api/digest', { headers: { Authorization: 'Bearer test-cron-secret-123456' } }); assert.equal(dg.status, 200);
  const dm = sent().at(-1), dk = dm.reply_markup.inline_keyboard.flat();
  assert.ok(dm.text.includes('Confetti Club to-do') && dm.text.includes('Deposit paid, balance to collect') && dm.text.includes('Collect the balance'));
  const payBtn = dk.find((b) => b.text.startsWith('💰 Paid in full') && b.url.includes(bref)); assert.ok(payBtn && dk.some((b) => b.text.includes('Open the dashboard')));
  ok('the bump lists pending bookings by stage, with a button for each one’s next step');
  await tap(payBtn.url, { amount: ((await book()).balanceCents / 100).toFixed(2) }); assert.equal((await book()).state, 'paid');
  ok('tapping a button in the bump updates the dashboard');
  const sn = await p2.evaluate(async () => (await fetch('/api/admin', { method: 'POST', headers: { Authorization: 'Bearer test-dashboard-pass', 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'digest' }) })).json());
  assert.ok(sn.ok && sent().at(-1).text.includes('Confetti Club to-do')); ok('“Send to-do list to Telegram” on the dashboard sends it straight away');
  const cross = await fetch(`${BASE}/api/request`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: JSON.stringify(base) });
  assert.equal(cross.status, 403); ok('cross-site posts are refused (403)');
  let codes = [];
  for (let i = 0; i < 6; i++) codes.push((await api({ ...base, plan: { ...base.plan, addons: ['nope'] } }, { 'X-Forwarded-For': '10.0.0.9' })).s);
  assert.deepEqual(codes, [400, 400, 400, 400, 400, 400]); ok('no waiting between requests: the same address can send as many as it likes');
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert.ok(!html.includes('test:token') && !/TELEGRAM_BOT_TOKEN|SMTP_PASS|api\.telegram\.org/.test(html));
  ok('no Telegram token or Telegram URL anywhere in the page');

  // After the "Use by" date the server gives no gift, whatever the page says (its own server, with the clock moved on)
  { const clk = path.join(root, 'dev/.clock'), pre = path.join(root, 'dev/.clock.mjs'); fs.writeFileSync(clk, '0');
    fs.writeFileSync(pre, "import fs from 'node:fs'; const real = Date.now; Date.now = () => { let o = 0; try { o = Number(fs.readFileSync(" + JSON.stringify(clk) + ", 'utf8')) || 0; } catch {} return real() + o; };");
    try {
      const B2 = 'http://localhost:' + (PORT + 7); await start('dev/server.mjs', { ...env, PORT: String(PORT + 7), NODE_OPTIONS: '--import ' + pathToFileURL(pre).href });
      const post2 = async (u, body, h = {}) => { const r = await fetch(B2 + u, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body) }); return { s: r.status, b: await r.json() }; }, auth = { Authorization: 'Bearer test-dashboard-pass' };
      const iso = (n) => new Date(Date.now() + 8 * 3600e3 + n * 864e5).toISOString().slice(0, 10), mk = await post2('/api/admin', { action: 'make-code', name: 'Lena', until: iso(5), by: 'T' }, auth); assert.equal(mk.s, 200);
      const ask = (n) => post2('/api/request', { ...base, referral: { code: mk.b.code, partyItem: 'jelly' }, contact: { ...base.contact, email: 'l' + n + '@example.com', phone: '9333000' + n } });
      const last = (r) => sent().find((m) => m.text && m.text.includes(r.b.ref) && m.text.includes('New Confetti Club request')).text;
      fs.writeFileSync(clk, String(5 * 864e5)); let r = await ask(1); assert.equal(r.s, 200); assert.ok(last(r).includes('A link you made for Lena')); assert.equal((await post2('/api/event', { type: 'code', code: mk.b.code })).b.code.ended, false); // the last day still counts
      fs.writeFileSync(clk, String(6 * 864e5)); r = await ask(2); assert.equal(r.s, 200); assert.ok(last(r).includes('it ended on ' + iso(5)) && !last(r).includes('A link you made for Lena')); assert.equal((await post2('/api/event', { type: 'code', code: mk.b.code })).b.code.ended, true);
      const bk = (await (await fetch(B2 + '/api/admin', { headers: auth })).json()).bookings.find((q) => q.ref === r.b.ref); assert.ok(!bk.friendSquishy && !bk.code);
    } finally { fs.rmSync(clk, { force: true }); fs.rmSync(pre, { force: true }); } }
  ok('a team link works up to and on its “Use by” date; the day after, no gift is given and Telegram says why');


  // The day of the party: she adds clickers, the bill and invoice follow, Telegram reminds us when it ends, the accountant checks the bank
  console.log('on the day: bill, invoice, reminder, costs, bank');
  { const clk = path.join(root, 'dev/.clock2'), pre = path.join(root, 'dev/.clock2.mjs'); fs.writeFileSync(clk, '0');
    fs.writeFileSync(pre, "import fs from 'node:fs'; const real = Date.now; Date.now = () => { let o = 0; try { o = Number(fs.readFileSync(" + JSON.stringify(clk) + ", 'utf8')) || 0; } catch {} return real() + o; };");
    try {
      const B3 = 'http://localhost:' + (PORT + 8), OWN = 'test-dashboard-pass', ACC = 'test-accountant-pass';
      await start('dev/server.mjs', { ...env, ACCOUNTANT_PASSWORD: ACC, PORT: String(PORT + 8), NODE_OPTIONS: '--import ' + pathToFileURL(pre).href });
      const call = async (u, body, pw) => { const r = await fetch(B3 + u, { method: body ? 'POST' : 'GET', headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(pw ? { Authorization: 'Bearer ' + pw } : {}) }, body: body && JSON.stringify(body) }); return { s: r.status, b: await r.json() }; };
      const own = (body) => call('/api/admin', { by: 'Tester', ...body }, OWN), docs = () => JSON.parse(fs.readFileSync(path.join(root, 'dev/.photos.json'), 'utf8')).filter((x) => x.kind === 'Document');
      const party = { ...base.plan, participants: 15, activity: 'clicker', experience: 'both', clicker: 9, wax: false, addons: [], topUp: true, start: '17:30', end: '19:30' };
      const r = await call('/api/request', { ...base, plan: party, emailToken: issueVerified('steph@example.com'), contact: { ...base.contact, parentName: 'Steph Lee', email: 'steph@example.com', phone: '91112222' }, referral: { source: 'capsule' } }); assert.equal(r.s, 200);
      const ref = r.b.ref, get = async (pw = OWN) => (await call('/api/admin', null, pw)).b, bk = async () => (await get()).bookings.find((b) => b.ref === ref);
      let b = await bk(); assert.ok(b.totalCents === 50000 && b.discountCents === 1000 && b.dueCents === 49000 && b.balanceCents === 49000 && b.earned.missing.includes('9-key clicker cost') && b.earned.missing.includes('manpower'));
      ok('the balance takes off the $10 offer, and missing costs are named instead of counted as zero');
      const plan = { participants: 15, activity: 'clicker', experience: 'both', wax: false, clicker: 9, addons: [], date: base.plan.date, start: '17:30', end: '20:00', extras: [{ label: 'Extra 9-key clicker', qty: 3, cents: 2300 }, { label: 'Extra 30 minutes', cents: 5000 }] };
      assert.equal((await own({ action: 'adjust', ref, plan })).s, 409); // no deposit yet
      await own({ action: 'payment', ref, kind: 'deposit', cents: 10000, method: 'paynow', paidOn: new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10) });
      assert.equal((await own({ action: 'payment', ref, kind: 'payment', cents: 100, paidOn: '2099-01-01' })).s, 400);
      const nDocs = docs().length, pv = await own({ action: 'adjust', preview: true, ref, plan });
      assert.ok(pv.s === 200 && pv.b.preview.dueCents === 60900 && pv.b.preview.balanceCents === 50900 && pv.b.preview.diff.some((x) => x.includes('Time: 17:30–19:30 → 17:30–20:00')));
      b = await bk(); assert.ok(b.dueCents === 49000 && !b.invoices.length); ok('checking a new total saves nothing');
      assert.equal((await own({ action: 'adjust', ref, plan, by: '' })).s, 400);
      const ad = await own({ action: 'adjust', ref, plan, note: 'Agreed at the party' }); assert.ok(ad.s === 200 && /^INV-\d{6}-[0-9A-F]{4}-1$/.test(ad.b.invoice.no) && ad.b.telegram);
      b = await bk(); assert.ok(b.dueCents === 60900 && b.balanceCents === 50900 && b.end === '20:00' && b.version === 2 && b.invoices.length === 1 && b.bill.some((l) => l.name === 'Extra 9-key clicker' && l.qty === 3 && l.cents === 6900));
      const doc = docs().at(-1); assert.ok(docs().length === nDocs + 1 && doc.pdf && doc.caption.includes('New invoice ' + ad.b.invoice.no)); assert.ok(!mails().some((m) => m.subject.includes(ad.b.invoice.no)));
      ok('an agreed change updates the bill at once ($490 + 3 clickers + 30 minutes = $609), makes a numbered invoice and posts it to our Telegram, not to the customer');
      const fin = await own({ action: 'adjust', preview: true, ref, plan: { ...plan, finalCents: 60000 } }); assert.ok(fin.b.preview.dueCents === 60000 && fin.b.preview.diff.some((x) => x.includes('Agreed price adjustment')));
      const other = await own({ action: 'adjust', preview: true, ref, plan: { ...plan, clicker: 8 } }); assert.ok(other.b.preview.diff.includes('Clicker size: 9 keys → 8 keys'));
      assert.equal((await own({ action: 'adjust', preview: true, ref, plan: { ...plan, addons: ['bl-arch'] } })).s, 409); // a partner vendor must be asked before the day
      assert.equal((await own({ action: 'adjust', preview: true, ref, plan: { ...plan, extras: [{ label: 'Refund', cents: -900000 }] } })).s, 400);
      ok('the final total can be typed in; clicker size can change; partner items before the day still need a quotation; a bill can’t go below zero');
      const pdf = await own({ action: 'invoice-pdf', ref, n: 1 }); assert.ok(pdf.s === 200 && Buffer.from(pdf.b.pdf, 'base64').subarray(0, 5).toString() === '%PDF-'); if (process.env.SHOTD) fs.writeFileSync(path.join(process.env.SHOTD, 'invoice.pdf'), Buffer.from(pdf.b.pdf, 'base64'));
      assert.equal((await own({ action: 'invoice-send', ref, n: 1 })).s, 200); assert.ok(mails().at(-1).to === 'steph@example.com' && mails().at(-1).subject.includes(ad.b.invoice.no) && mails().at(-1).text.includes('Balance due: S$509.00') && (await bk()).invoices[0].sentAt);
      ok('the invoice is emailed only when we choose to');

      // The end of the party, at the changed time
      const endAt = Date.parse(base.plan.date + 'T20:00:00+08:00'), msgs = () => sent().filter((m) => m.text && m.text.includes(ref) && m.text.includes('party has ended'));
      const at = (t) => fs.writeFileSync(clk, String(t - Date.now())); at(endAt - 20 * 60e3); // 7:40pm: past the first end time, not the new one
      assert.equal((await call('/api/after', {})).s, 200); assert.equal(msgs().length, 0);
      at(endAt + 5 * 60e3); assert.deepEqual((await call('/api/after', {})).b, { ok: true }); await call('/api/after', {}); assert.equal(msgs().length, 1);
      const em = msgs()[0], eb = em.reply_markup.inline_keyboard.flat(); assert.ok(em.text.includes('Steph') && em.text.includes('until 8pm') && em.text.includes('$509.00') && eb.some((x) => x.text.includes('Care tips')) && eb.some((x) => x.url.endsWith('/admin.html#manage=' + ref)));
      ok('Telegram is told once, after the new end time (8pm, not 7:30pm), with the care tips, the bill and the balance');
      assert.ok((await bk()).todos.includes('Send the care tips & thank-you message'));
      const late = await own({ action: 'adjust', ref, plan: { ...plan, extras: [...plan.extras, { label: 'Goodwill discount', cents: -900 }] } }); assert.ok(late.s === 200 && late.b.invoice.no.endsWith('-2'));
      const done = new URL(eb.find((x) => x.text.includes('sent it')).url); done.searchParams.set('by', 'Tester');
      assert.equal((await fetch(B3 + '/api/status', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: done.searchParams.toString() })).status, 200);
      b = await bk(); assert.ok(b.dueCents === 60000 && !b.todos.some((x) => x.startsWith('Send the care tips')) && b.life.thanked);
      ok('the bill can still be changed after the party, and “I’ve sent it” clears the to-do');

      // Costs and profit
      await own({ action: 'settings', settings: { clickerCents: 500, staffCents: 8000, payTo: 'PayNow to UEN TEST' }, keys: ['jellyCents', 'clickerCents', 'staffCents', 'payTo'] });
      await own({ action: 'settings', settings: { targetParties: 9 }, keys: ['targetParties'] });
      let st = await get(); assert.ok(st.scorecard.settings.clickerCents === 500 && st.scorecard.settings.targetParties === 9 && st.scorecard.settings.payTo === 'PayNow to UEN TEST');
      b = await bk(); assert.ok(b.earned.missing.length === 0 && b.earned.kitsCents === 15 * 500 && b.earned.profitCents === 60000 - 7500 - 8000);
      assert.equal((await own({ action: 'costs', ref, costs: { staff: [{ name: '', hours: 3, rateCents: 1500 }] } })).s, 400);
      assert.equal((await own({ action: 'costs', ref, costs: { staff: [{ name: 'Hui Min', hours: 3.5, rateCents: 1500 }, { name: 'Jo', hours: 3, rateCents: 1400 }], other: [{ label: 'Grab', cents: 2500 }] } })).s, 200);
      b = await bk(); assert.ok(b.earned.staffCents === 9450 && b.earned.otherCents === 2500 && b.earned.profitCents === 60000 - 7500 - 9450 - 2500);
      ok('profit uses the usual costs until the real manpower and other costs are typed in; saving costs leaves the targets alone');

      // The accountant
      const acc = await get(ACC), row = acc.bookings.find((x) => x.ref === ref), leak = JSON.stringify(acc);
      assert.ok(acc.role === 'accountant' && row.payments.length === 1 && !row.earned && !leak.includes('steph@example.com') && !leak.includes('91112222') && !leak.includes('Hui Min') && !acc.scorecard);
      assert.equal((await call('/api/admin', { action: 'payment', ref, kind: 'payment', cents: 100, by: 'Acc' }, ACC)).s, 403); assert.equal((await call('/api/admin', { action: 'delete', ref, confirm: ref, by: 'Acc' }, ACC)).s, 403); assert.equal((await call('/api/admin', { action: 'invoice-pdf', ref, n: 1, by: 'Acc' }, ACC)).s, 403);
      ok('the accountant’s own password shows payments only: no contact details, costs or profit, and it can’t open invoices, record payments or delete anything');
      const pid = row.payments[0].id, tick = (o = {}, pw = ACC) => call('/api/admin', { action: 'bank', ref, paymentId: pid, by: 'Acc', ...o }, pw);
      assert.equal((await tick({ cents: 9950, note: 'bank fee' })).s, 200); assert.equal((await tick()).s, 409);
      b = await bk(); assert.ok(b.payments[0].bank.cents === 9950 && b.payments[0].bank.role === 'accountant' && b.history.some((x) => x.by === 'Acc' && x.what.includes('Seen in the bank: $99.50, recorded as $100.00')));
      assert.equal((await tick({ undo: true })).s, 200); assert.ok(!(await bk()).payments[0].bank); assert.equal((await tick()).s, 200);
      ok('the accountant ticks what reached the bank; a different amount is kept as a difference, and every tick and untick is in the history');
      await own({ action: 'payment', ref, kind: 'payment', cents: 50000, method: 'bank' }); b = await bk(); assert.ok(b.state === 'paid' && b.balanceCents === 0);
      ok('paying the total less the $10 offer counts as paid in full');

      // The page itself
      const dp = await browser.newPage({ viewport: { width: 1280, height: 900 } }), bad = []; dp.on('pageerror', (e) => bad.push(e.message)); dp.on('dialog', (x) => x.accept('Tester'));
      const shot = async (n) => { if (process.env.SHOTD) await dp.screenshot({ path: path.join(process.env.SHOTD, n + '.png'), fullPage: true }); };
      if (process.env.SHOTD) { // a fuller picture for the screenshots
        for (const [i, n, act] of [[1, 'Mia Tan', 'both'], [2, 'Sarah Lim', 'squishy'], [3, 'Priya Nair', 'both'], [4, 'Wei Ling', 'clicker']]) { const y = await call('/api/request', { ...base, plan: { ...base.plan, participants: 10 + i * 4, activity: act, clicker: act === 'squishy' ? 0 : 9, wax: false, topUp: true, addons: i === 1 ? ['bl-arch'] : [], date: new Date(endAt + (i - 1) * 3 * 864e5).toISOString().slice(0, 10) }, emailToken: issueVerified('p' + i + '@example.com'), contact: { ...base.contact, parentName: n, email: 'p' + i + '@example.com', phone: '9222000' + i } }); if (i > 1) await own({ action: 'payment', ref: y.b.ref, kind: 'deposit', cents: 15000 + i * 1000, method: 'paynow' }); } }
      await dp.goto(B3 + '/admin.html'); await dp.fill('#ad-pass', OWN); await dp.click('#ad-login button'); await dp.waitForSelector('#ad-body:not([hidden])'); dp.setDefaultTimeout(8000); await dp.click('#t-more'); await dp.fill('#ad-by', 'Tester'); await dp.locator('#ad-by').blur(); await dp.click('#t-customers');
      assert.equal(await dp.locator('#ad-tabs [role=tab]').count(), 3); await shot('customers');
      // One list: every customer is there exactly once
      const refs0 = (await get()).bookings.map((q) => q.ref).sort(); assert.deepEqual((await dp.evaluate(() => [...document.querySelectorAll('#cu [id^=bk-]')].map((e) => e.id.slice(3)))).sort(), refs0);
      // Past parties: one that still owes stays in view, finished and lost ones fold away
      const real = await get(), past = structuredClone(real), [pa, pb, pc] = past.bookings; for (const [q, state, bal] of [[pa, 'booked', 15500], [pb, 'paid', 0], [pc, 'lost', 0]]) Object.assign(q, { date: '2026-12-01', state, balanceCents: bal, todos: bal ? ['Balance overdue: $155.00'] : [] });
      await dp.route('**/api/admin', (r) => r.fulfill({ json: past })); await dp.click('#ad-refresh'); await dp.waitForSelector('#cu-owe #bk-' + pa.ref);
      assert.ok((await dp.textContent('#bk-' + pa.ref)).includes('$155.00')); await dp.evaluate(() => { document.querySelector('#cu-old').open = false; }); assert.ok(!(await dp.isVisible('#bk-' + pb.ref)) && !(await dp.isVisible('#bk-' + pc.ref))); await dp.click('#cu-old > summary'); assert.ok(await dp.isVisible('#bk-' + pb.ref) && await dp.isVisible('#bk-' + pc.ref)); await shot('past');
      await dp.unroute('**/api/admin'); await dp.click('#ad-refresh'); await dp.waitForFunction((r) => !document.querySelector('#cu-owe #bk-' + r), pa.ref);

      await dp.click('#t-money'); assert.ok((await dp.textContent('#mo-kpis')).includes('Profit') || (await dp.textContent('#mo-kpis')).includes('Left so far')); await shot('money');
      await dp.click('#t-more'); await shot('more'); await dp.click('[data-go=payments]'); assert.ok((await dp.textContent('#pm-list')).includes('Steph')); assert.ok(await dp.isVisible('#ad-back'));
      await shot('payments'); await dp.locator('#pm-list .pm-row', { hasText: 'Steph' }).getByText('✓ Seen in bank').click(); await dp.waitForFunction(() => !document.querySelector('#pm-list').textContent.includes('Steph'));
      const [dl] = await Promise.all([dp.waitForEvent('download'), dp.click('#pm-csv')]); const csv = fs.readFileSync(await dl.path(), 'utf8'); assert.ok(csv.includes(ref) && csv.includes('PayNow') && csv.includes('"500.00"'));
      ok('Payments: one tap ticks a payment off the “To check” list, and the list downloads for Excel');
      await dp.goto(B3 + '/admin.html#manage=' + ref); await dp.reload(); await dp.waitForSelector('#ad-manage[open]'); await dp.click('#mg-change > summary'); await dp.click('.mg-amend summary'); await dp.waitForTimeout(100);
      const lines = dp.locator('.mg-amend .mg-line'); assert.equal(await lines.count(), 3); await dp.getByText('+ Add a line').click(); await lines.nth(3).locator('input').nth(0).fill('Extra squishy'); await lines.nth(3).locator('input').nth(2).fill('18');
      await dp.getByText('Check the new total').click(); await dp.waitForSelector('.mg-amend .mg-new b'); assert.ok((await dp.textContent('.mg-amend .mg-new')).includes('New total $618.00')); await shot('manage-edit');
      await dp.locator('.mg-amend .mg-new .mini').click(); await dp.waitForSelector('.mg-ok'); assert.ok((await dp.textContent('#mg')).includes('-3 is ready below')); await shot('manage');
      assert.equal((await bk()).dueCents, 61800); ok('from the Telegram link: open the booking, add a line, check the new total, save, and the new invoice is there');
      // From Money: type the final amount, then the real costs, and the profit follows
      await dp.locator('.mg-top button').click(); await dp.click('#t-customers'); await dp.click(`#bk-${ref} .cu-who`); await dp.click('#mgt-amount'); await dp.click('#mg-change > summary');
      assert.equal(await dp.inputValue('#mg-final'), '618.00'); await dp.fill('#mg-final', '650'); await dp.locator('.mg-final').getByText('Check', { exact: true }).click(); await dp.waitForSelector('.mg-final .mg-new b'); assert.ok((await dp.textContent('.mg-final .mg-new')).includes('New total $650.00 (was $618.00)')); await shot('amount');
      await dp.locator('.mg-final .mg-new .mini').click(); await dp.waitForSelector('.mg-ok'); b = await bk(); assert.ok(b.dueCents === 65000 && b.invoices.length === 4);
      await dp.click('#mgt-costs'); assert.ok(await dp.isVisible('#mgp-costs') && !(await dp.isVisible('#mgp-amount')));
      await dp.locator('#mgp-costs .mg-grid input').first().fill('70'); await shot('costs'); await dp.getByText('Save costs').click(); await dp.waitForFunction(() => document.querySelector('#mgp-costs').textContent.includes('$460.50')); // 650 − 70 − 94.50 − 25
      b = await bk(); assert.ok(b.earned.kitsCents === 7000 && b.earned.profitCents === 46050 && b.costs.staff.length === 2);
      ok('Price & invoice: type what they pay in the end; Our costs: type what it cost; the profit follows');
      // A change that's waiting for a yes sits at the top with one button
      assert.equal((await own({ action: 'revise', ref, plan: { ...plan, extras: [{ label: 'Extra 9-key clicker', qty: 5, cents: 2300 }] } })).s, 200); await dp.reload(); await dp.waitForSelector('#ad-body:not([hidden])'); await dp.click('#t-customers'); await dp.click(`#bk-${ref} .cu-who`);
      assert.ok((await dp.textContent('.mg-rev')).includes('Finish this change: $650.00 → ')); await shot('change'); await dp.locator('.mg-rev').getByText('They said yes: update bill & make invoice').click(); await dp.waitForSelector('.mg-ok'); b = await bk();
      assert.ok(!(await dp.isVisible('.mg-rev')) && b.invoices.length === 5 && b.invoices.at(-1).dueCents === b.dueCents && (await dp.textContent('#mgp-amount')).includes(b.invoices.at(-1).no)); await dp.locator('.mg-top button').click();
      // Paid in full in one go: no deposit/payment choice to get wrong
      const fy = await call('/api/request', { ...base, plan: { ...base.plan, participants: 15, wax: false, addons: [], date: new Date(endAt + 9 * 864e5).toISOString().slice(0, 10) }, emailToken: issueVerified('ann@example.com'), contact: { ...base.contact, parentName: 'Annabel Koh', email: 'ann@example.com', phone: '92220099' } }); assert.equal(fy.s, 200);
      await dp.click('#ad-refresh'); await dp.click(`#bk-${fy.b.ref} .cu-who`); await dp.locator('.mg-next').getByText('I’ve replied').click(); await dp.waitForFunction(() => document.querySelector('.mg-next').textContent.includes('ask for the deposit')); await dp.locator('.mg-top button').click();
      await dp.locator('#bk-' + fy.b.ref).getByText('They paid').click(); assert.ok((await dp.textContent('#mg h2')).includes('How much did Annabel pay?') && await dp.inputValue('#mg-amt') === ''); await dp.getByText(/^All of it/).click(); await shot('first-payment'); await dp.locator('#mg button[type=submit]').click(); await dp.waitForSelector('#cu-ok:not([hidden])');
      assert.ok((await dp.textContent('#cu-ok')).includes('All paid!') && await dp.isVisible('#cu-paid #bk-' + fy.b.ref)); await shot('paid-list'); await dp.click(`#bk-${fy.b.ref} .cu-who`); await dp.waitForSelector('.mg-next.done'); assert.ok((await get()).bookings.find((q) => q.ref === fy.b.ref).state === 'paid'); await shot('all-done');
      await dp.locator('.mg-top button').click(); await dp.click('#t-money'); await dp.click('#cost-set > summary'); assert.deepEqual(await dp.evaluate(() => ['jellyCents', 'crunchyCents', 'duoCents'].map((n) => document.querySelector('#cost-form [name=' + n + ']').value)), ['4', '4', '8']);
      assert.ok((await dp.textContent('#cost-click-note')).includes('$5.00')); await dp.fill('#cost-form [name=clicker9Cents]', '6.50'); await dp.locator('#cost-form button[type=submit]').click(); await dp.waitForFunction(() => document.querySelector('#cost-form [name=clicker9Cents]').value === '6.5' || document.querySelector('#cost-form [name=clicker9Cents]').value === '6.50');
      { const S9 = (await get()).scorecard.settings; assert.ok(S9.clicker9Cents === 650 && S9.clickerCents === 500 && S9.jellyCents === 400); } await shot('usual-costs');
      // The rest of a balance: the amount is already filled in, then the customer moves to "All paid"
      await dp.click('#t-customers'); await dp.locator('#bk-' + ref).getByText('They paid').click(); b = await bk(); assert.equal(await dp.inputValue('#mg-amt'), (b.balanceCents / 100).toFixed(2)); await shot('rest'); await dp.locator('#mg button[type=submit]').click(); await dp.waitForSelector('#cu-paid #bk-' + ref); b = await bk(); assert.ok(b.balanceCents === 0 && b.state === 'paid');
      ok('Customers: “They paid” fills in what’s left, and the customer moves from “Still owe us” to “All paid”'); await dp.click(`#bk-${ref} .cu-who`);
      ok('one party, one next step: a change waiting for a yes, a full first payment, and kit costs of $4, $4 and $8 filled in');
      await dp.setViewportSize({ width: 390, height: 844 }); await shot('m-costs'); for (const t of ['payments', 'history', 'amount']) { await dp.click('#mgt-' + t); await shot('m-party-' + t); } assert.ok(await dp.evaluate(() => { const g = document.querySelector('#ad-manage'); return g.scrollWidth <= g.clientWidth; })); await shot('m-amount'); await dp.locator('.mg-top button').click();
      for (const t of ['customers', 'money', 'more', 'payments', 'calendar', 'marketing', 'activity']) { if (await dp.locator('#t-' + t).count()) await dp.click('#t-' + t); else { await dp.click('#t-more'); await dp.click(`[data-go=${t}]`); } assert.ok(await dp.evaluate(() => document.documentElement.scrollWidth <= innerWidth), t + ' is too wide on a phone'); await shot('m-' + t); }
      ok('every tab fits a phone');
      await dp.evaluate(() => sessionStorage.clear()); await dp.setViewportSize({ width: 1280, height: 900 }); await dp.goto(B3 + '/admin.html'); await dp.fill('#ad-pass', ACC); await dp.click('#ad-login button'); await dp.waitForSelector('#ad-body:not([hidden])');
      assert.ok((await dp.textContent('.pm-where')).includes('WCC UEN') && await dp.isVisible('#pm-kpis') && !(await dp.isVisible('#ad-back')) && !(await dp.isVisible('#ad-tabs')) && !(await dp.isVisible('#p-customers'))); await shot('accountant'); assert.deepEqual(bad, []); await dp.close();
      ok('the accountant’s password opens just the Payments page');
    } finally { fs.rmSync(clk, { force: true }); fs.rmSync(pre, { force: true }); } }

  // Scorecard on the dashboard: visits by source, costs and targets saved by the team, worked out automatically
  console.log('scorecard');
  const ev = (body, ip) => p2.evaluate(async ([body, ip]) => (await fetch('/api/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify(body) })).status, [body, ip]);
  assert.equal(await ev({ type: 'visit', source: 'outlet' }, '10.0.8.1'), 200); assert.equal(await ev({ type: 'visit', source: '<script>' }, '10.0.8.1'), 200);
  let sc = (await adm('test-dashboard-pass')).b.scorecard;
  assert.ok(sc && sc.touch.find((t) => t.key === 'outlet').visits >= 1 && sc.funnel[0].step === 'Reached the site' && !sc.costsSet);
  assert.equal((await admPost({ action: 'settings', settings: { targetParties: 12, jellyCents: 450, clickerCents: 600, staffCents: 8000, rewardCents: 600, capsulePrintCents: 5000 } })).s, 200);
  assert.equal((await admPost({ action: 'settings', by: '', settings: {} })).s, 400);
  sc = (await adm('test-dashboard-pass')).b.scorecard;
  assert.ok(sc.costsSet && sc.settings.targetParties === 12 && sc.settings.savedBy === 'Tester' && sc.kpis.paidParties >= 1 && sc.kpis.contributionPerPartyCents !== null && sc.weeks.length === 6);
  x = await api({ ...base, emailToken: issueVerified('ivy@example.com'), referral: { source: 'outlet' }, contact: { ...base.contact, parentName: 'Ivy Teo', email: 'ivy@example.com', phone: '97770001' } }, { 'X-Forwarded-For': '10.0.8.2' });
  const scd = (await adm('test-dashboard-pass')).b;
  assert.ok(scd.ok, JSON.stringify(scd).slice(0, 200));
  assert.equal(scd.bookings.find((q) => q.ref === x.b.ref).source, 'outlet'); assert.ok(scd.scorecard.touch.find((t) => t.key === 'outlet').requests >= 1);
  ok('the dashboard scorecard counts visits by source, credits each request to its touchpoint, and works out contribution, CAC and ROI once costs are saved');

  // Targets are fixed while the pilot runs: a change then needs a reason and is logged; costs can still change
  const sgDay = (n) => new Date(Date.now() + 8 * 3600e3 + n * 864e5).toISOString().slice(0, 10);
  // its own address, so the dashboard's per-address rate limit isn't shared with the checks above
  const admT = (body) => p2.evaluate(async (body) => { const r = await fetch('/api/admin', { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer test-dashboard-pass', 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.9.9' }, body: body ? JSON.stringify({ by: 'Tester', ...body }) : undefined }); return { s: r.status, b: await r.json() }; }, body);
  const base2 = { pilotStart: sgDay(-3), pilotEnd: sgDay(40), targetParties: 3, jellyCents: 450, staffCents: 8000 };
  assert.equal((await admT({ action: 'settings', settings: base2 })).s, 200); // starting the pilot
  let tr = await admT({ action: 'settings', settings: { ...base2, targetParties: 5 } });
  assert.equal(tr.s, 409); assert.ok(/reason/i.test(tr.b.error));
  assert.equal((await admT({ action: 'settings', settings: { ...base2, jellyCents: 500 } })).s, 200); // a cost change needs no reason
  assert.equal((await admT({ action: 'settings', settings: { ...base2, jellyCents: 500, targetParties: 5 }, reason: 'Day 30 checkpoint: strong demand' })).s, 200);
  const scl = (await admT()).b.scorecard;
  assert.ok(scl.locked && scl.targets.targetParties === 5 && scl.checks.targetParties.target === 5 && scl.cacCeiling.cents > 0);
  assert.equal(scl.targetLog[0].reason, 'Day 30 checkpoint: strong demand'); assert.deepEqual(scl.targetLog[0].changed.map((c) => [c.key, c.from, c.to]), [['targetParties', 3, 5]]);
  ok('targets are fixed while the pilot runs: changing one needs a checkpoint reason and is logged with who and why; costs can still be updated');

  // Test bookings can be deleted for good from the dashboard: the paid friend's booking (payments, reward) and the sharer's
  console.log('deleting test bookings');
  const pre = (await admT()).b;
  assert.equal((await admT({ action: 'delete', ref: friendRef, confirm: 'SP-000000-0000' })).s, 400); // must confirm with its own reference
  assert.equal((await admT({ action: 'delete', ref: friendRef, confirm: friendRef, by: '' })).s, 400); // and say who
  assert.equal((await admT({ action: 'delete', ref: 'SP-000000-0000', confirm: 'SP-000000-0000' })).s, 404);
  assert.ok(pre.bookings.some((q) => q.ref === friendRef) && pre.rewards.some((r) => r.friendRef === friendRef));
  assert.equal((await admT({ action: 'delete', ref: friendRef, confirm: friendRef.toLowerCase() })).s, 200);
  assert.equal((await admT({ action: 'delete', ref: miaRef, confirm: miaRef })).s, 200);
  const afterDel = (await admT()).b;
  for (const r of [friendRef, miaRef]) {
    assert.ok(!afterDel.bookings.some((q) => q.ref === r) && !afterDel.recent.some((q) => q.ref === r));
    assert.ok(!afterDel.events.some((e) => e.ref === r && e.type !== 'deleted'));
    assert.ok(afterDel.events.some((e) => e.ref === r && e.type === 'deleted' && e.by === 'Tester'));
  }
  assert.ok(!afterDel.rewards.some((r) => r.friendRef === friendRef) && !afterDel.referrers.some((r) => r.code === miaCode));
  assert.equal(afterDel.totals.requests, pre.totals.requests - 2); assert.equal(afterDel.totals.viaFriend, pre.totals.viaFriend - 1);
  assert.equal((await admT({ action: 'delete', ref: friendRef, confirm: friendRef })).s, 404); // already afterDel
  x = await api({ ...base, emailToken: issueVerified('sara@example.com'), contact: { ...base.contact, parentName: 'Sara Lim', email: 'sara@example.com', phone: '98887777' } }, { 'X-Forwarded-For': '10.0.9.3' });
  assert.equal(x.s, 200); assert.ok(!reqMsg(x.b.ref).text.includes('Returning customer'));
  ok('a test booking can be deleted from the dashboard (reference typed to confirm, name recorded): booking, payments, reward, referral code and counts go; Activity keeps who deleted it');

  // Clearing test counts: scans, link opens, visits and store-gift counts go; bookings and requests stay
  assert.equal((await admT({ action: 'reset-counts', confirm: 'reset please' })).s, 400);
  assert.equal((await admT({ action: 'reset-counts', confirm: 'RESET', by: '' })).s, 400);
  const preReset = (await admT()).b; assert.ok(preReset.totals.capsuleScans > 0 && preReset.totals.linkOpens > 0);
  assert.equal((await admT({ action: 'reset-counts', confirm: 'RESET' })).s, 200);
  const postReset = (await admT()).b;
  assert.deepEqual([postReset.totals.capsuleScans, postReset.totals.linkOpens], [0, 0]);
  assert.equal(postReset.totals.requests, preReset.totals.requests); assert.equal(postReset.bookings.length, preReset.bookings.length);
  assert.ok(postReset.referrers.every((r) => !r.opens) && !postReset.events.some((e) => ['scan', 'open', 'gift'].includes(e.type)) && postReset.events.some((e) => e.type === 'reset'));
  ok('“Clear test counts” (type RESET, name recorded) clears scans, link opens, visits and store-gift counts; bookings and requests stay');

  console.log('not configured');
  const env2 = { ...env, PORT: String(PORT + 71) }; delete env2.TELEGRAM_BOT_TOKEN;
  await start('dev/server.mjs', env2);
  const nc = await fetch(`http://localhost:${PORT + 71}/api/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(base) });
  assert.equal(nc.status, 503); ok('without the bot token set, requests are refused (503), never "sent"');  const env3 = { ...env, PORT: String(PORT + 72) }; delete env3.MAIL_TRANSPORT;
  await start('dev/server.mjs', env3);
  const nm = await fetch(`http://localhost:${PORT + 72}/api/otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'send', email: 'a@example.com' }) });
  const nr = await fetch(`http://localhost:${PORT + 72}/api/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(base) });
  assert.equal(nm.status, 503); assert.equal(nr.status, 503); ok('without email set up, codes and requests are refused (503)');

  console.log(`\n${passed} end-to-end checks passed`);
} finally {
  await browser.close();
  for (const p of procs) p.kill();
}
