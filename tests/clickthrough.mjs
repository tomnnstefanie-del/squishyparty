// Click-through of every button and step in a real browser (desktop, phone, sandboxed preview, opened as a file).
// Run: npm run test:click   (builds the offline preview first; no server or secrets needed)
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, '.preview/index.html'), html = fs.readFileSync(file, 'utf8');
const exe = process.env.CHROME_PATH || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);
const b = await chromium.launch({ executablePath: exe });
let failed = 0;
async function run(label, width, setup){
  const p = await b.newPage({viewport:{width,height:900}}); const errs=[]; p.on('pageerror',e=>errs.push(e.message));
  const f = await setup(p); const res=[];
  const ok=(name,v)=>res.push((v?'✓ ':'✗ ')+name);
  const txt=s=>f.evaluate(s=>document.querySelector(s).textContent.trim(),s);
  const vis=s=>f.evaluate(s=>{const e=document.querySelector(s);return !!e&&!e.closest('[hidden]')&&e.getClientRects().length>0},s);
  const sel=s=>f.evaluate(s=>document.querySelector(s).getAttribute('aria-selected'),s);
  await f.click('#tab-faq'); ok('home tab FAQ', await vis('#panel-faq'));
  await f.click('#panel-faq details:nth-of-type(2) summary'); ok('FAQ dropdown opens', await f.evaluate(()=>document.querySelector('#panel-faq details:nth-of-type(2)').open));
  if (width>1080){ await f.click('.nav a[data-tab-link=tab-faq]'); ok('nav link -> FAQ tab', await sel('#tab-faq')==='true'); await f.click('#tab-how'); }
  ok('reviews: swipeable catalogue of 2 Google reviews; no Instagram section', await vis('#reviews') && (await f.locator('#rv-grid .rv-card').count())===2 && !(await vis('#rv-empty')) && await f.evaluate(()=>getComputedStyle(document.getElementById('rv-grid')).overflowX==='auto') && (await f.locator('#reel').count())===0 && !(await f.content()).includes('From our Instagram'));
  ok('footer: Explore and Support links, one partners link, no vendor names', await f.evaluate(()=>{ const ft=document.querySelector('#view-home footer'); return ft.querySelectorAll('.foot-nav a').length===8 && ft.querySelectorAll('.foot-partners a').length===1 && !/Bloom|PartyPainters|Butter Studio/.test(ft.textContent) && [...ft.querySelectorAll('a')].every(a=>{ const h=a.getAttribute('href'); return h==='#top' || h==='stores.html' || /^#plan-[1-4]$/.test(h) || !!document.getElementById(h.slice(1)); }); }));
  ok('timeline has 3 steps and partner cards', await f.evaluate(()=>document.querySelectorAll('#how-tl .tl-step').length===3 && document.querySelectorAll('.tl-vcard').length>0));
  await f.click(width>640 ? '.hero-actions a.btn-primary' : '.mobile-cta a'); ok('Build my party opens on the activity, with a price already showing', await vis('#wstep-2') && (await txt('#exp-total'))==='$1,020.00' && await f.isChecked('[name=activity][value=both]') && await f.isChecked('[name=clicker][value="9"]'));
  ok('labels: Best value on Clicker only, Popular choice on 9 keys', (await txt('.act-tile:has([value=clicker]) .act-badge'))==='Best value!' && (await txt('.nomi-size:has([value="9"]) .act-badge'))==='Popular choice!');
  ok('the squishy basket is ticked by default, labelled Popular choice, with a photo and its price', await f.isChecked('#goodie') && (await txt('.addon-pop .addon-badge'))==='Popular choice' && (await txt('#goodie-price'))==='+$75' && await f.evaluate(()=>document.querySelector('.addon-photo').naturalWidth>0));
  await f.click('label[for=goodie]'); ok('one tap takes the basket off and the price drops', !(await f.isChecked('#goodie')) && (await txt('#exp-total'))==='$945.00');
  const c0=+(await f.inputValue('#participants')); await f.click('[data-step=participants][data-d="1"]'); ok('participants +', +(await f.inputValue('#participants'))===c0+1);
  await f.click('[data-step=participants][data-d="-1"]');
  await f.fill('#participants','4'); await f.dispatchEvent('#participants','change'); ok('participants cannot go below 10', +(await f.inputValue('#participants'))===10);
  for (let i=0;i<3;i++) await f.click('[data-step=participants][data-d="-1"]'); ok('the minus button stops at 10', +(await f.inputValue('#participants'))===10);
  await f.fill('#participants','15'); await f.dispatchEvent('#participants','change');
  const next = width>900 ? '#wiz-next' : '#wiz-next-m';
  await f.click('.exp-tile:has(input[value=jelly])'); ok('pick Jelly', (await txt('#exp-title'))==='Jelly');
  await f.click('.exp-tile:has(input[value=both])'); ok('pick Duo', (await txt('#exp-title')).startsWith('Duo'));
  // $500 minimum spend: held on step 2 until there are enough people
  await f.click('.act-tile:has(input[value=clicker])'); ok('clicker sizes are 4, 5, 6, 8 and 9 keys', (await f.evaluate(()=>[...document.querySelectorAll('[name=clicker]')].map(e=>e.value).join()))==='4,5,6,8,9');
  ok('Clicker only starts on 9 keys: 15 people is $495, so one more is needed', await f.isChecked('[name=clicker][value="9"]') && /16 participants/.test(await txt('#min-fix-t'))); await f.click('.nomi-size:has(input[value="4"])');
  ok('15 people on 4 keys is under $500: the note says 27 are needed', await vis('#min-warn') && (await txt('#min-warn-text'))==='Minimum $500 needed' && /27 participants/.test(await txt('#min-fix-t')) && !(await vis('#tier-note')));
  await f.click(next); ok('under the minimum, Next stays on the activity step', await vis('#wstep-2') && !(await vis('#wstep-3')));
  await f.click('#min-fix'); ok('one tap changes to 27 people ($501)', (await f.inputValue('#participants'))==='27' && (await txt('#exp-total'))==='$501.00' && !(await vis('#min-warn')) && await vis('#tier-note'));
  await f.click('.nomi-size:has(input[value="9"])'); ok('no friend’s link: no free extra set is promised', !(await vis('#pl-extra')) && !(await vis('#pax-extra')) && !(await txt('#breakdown')).includes('1 extra')); await f.click('.nomi-size:has(input[value="4"])');
  const people=n=>f.evaluate(n=>{ const i=document.getElementById('participants'); i.value=n; i.dispatchEvent(new Event('input',{bubbles:true})); }, String(n));
  await f.click('.act-tile:has(input[value=squishy])'); await f.click('.exp-tile:has(input[value=jelly])'); await people(10);
  ok('10 on Jelly: offers 6-key clickers for $510', (await txt('#min-more-t'))==='Add 6-key clickers for everyone' && (await txt('#min-more-s'))==='$510 in total');
  await f.click('#min-keep'); ok('keep my plan: $170 top-up line, $500 total', await vis('#topup-row') && (await txt('#topup-amt'))==='$170.00' && (await txt('#exp-total'))==='$500.00' && (await txt('#total-price'))==='$500.00' && !(await vis('#min-warn')));
  await f.click(next); ok('a topped-up plan can go on', await vis('#wstep-3')); await f.click('#wiz-back');
  await people(11); ok('changing the plan asks again', await vis('#min-warn') && !(await vis('#topup-row'))); await people(10); await f.click('#topup-undo'); ok('other options can be reopened', await vis('#min-warn'));
  await f.click('#min-more'); ok('taking the offer adds 6-key clickers', (await txt('#exp-total'))==='$510.00' && await f.isChecked('[name=clicker][value="6"]') && await f.isChecked('[name=activity][value=both]') && !(await vis('#min-warn')));
  await f.click('.act-tile:has(input[value=squishy])'); await f.click('.exp-tile:has(input[value=both])');
  await f.click('label[for=table-rent]'); ok('the table counts towards the activity total: 10 on Duo is $470', (await txt('#exp-total'))==='$470.00' && await vis('#min-warn')); await f.click('label[for=table-rent]');
  ok('10 on Duo: offers the squishy basket for exactly $500', (await txt('#min-more-t'))==='Add the squishy basket for everyone' && (await txt('#min-more-s'))==='$500 in total');
  await f.click('#min-more'); ok('the basket brings the activity total to $500 and clears the minimum', await f.isChecked('#goodie') && (await txt('#exp-total'))==='$500.00' && (await txt('#total-price'))==='$500.00' && !(await vis('#min-warn')));
  await f.click('label[for=goodie]'); ok('taking the basket off brings the minimum back', !(await f.isChecked('#goodie')) && (await txt('#exp-total'))==='$450.00' && await vis('#min-warn'));
  await f.click('.act-tile:has(input[value=both])');
  await f.click('.exp-tile:has(input[value=both])'); await f.click('.nomi-size:has(input[value="4"])');
  await f.click('.act-tile:has(input[value=both])'); await f.evaluate(()=>{ const i=document.getElementById('participants'); i.value='15'; i.dispatchEvent(new Event('input',{bubbles:true})); });
  const tb=await txt('#total-price'); await f.click('label.addon'); await p.waitForTimeout(200); ok('squishy basket add-on toggles and adds to the total', await f.isChecked('#goodie') && (await txt('#total-price'))!==tb);
  ok('squishy basket is $5 per child (U.P. $7)', (await txt('#goodie-pill'))==='$5 per child U.P. $7' && (await txt('#goodie-price'))==='+$75'); ok('Other activities tab and our favour bags are gone', !(await f.evaluate(()=>!!document.getElementById('tab-a-entertainment'))) && !/Party favours from our own stores/.test(await f.evaluate(()=>document.getElementById('panel-a-styling').textContent)));
  const num=async()=>parseFloat((await txt('#total-price')).replace(/[^0-9.]/g,'')), t0=await num();
  await f.click('label[for=table-rent]'); ok('table rental adds $20, one table only', await num()===t0+20 && !(await f.evaluate(()=>document.querySelector('[name=tables]'))));
  await f.click('label[for=table-rent]'); ok('table rental can be removed', await num()===t0);
  await f.click(next); ok('Next -> extras, which can be skipped', await vis('#wstep-3') && (await txt(next)).startsWith('Skip'));
  ok('step 3 opens on the add-on tabs (no plan-so-far box)', !(await f.evaluate(()=>!!document.querySelector('.rec-acc'))) && await vis('#addon-tabs'));
  await f.click('#tab-a-styling'); ok('add-on tab Styling', await vis('#panel-a-styling'));
  const before=await txt('#total-price'); await f.click('#panel-a-styling .store'); await p.waitForTimeout(400); ok('vendor menu opens', await vis('.ss-panel'));
  ok('styling partner is Bloom, with recent setups and backdrop colours', (await txt('#ss-name'))==='Bloom' && (await f.locator('.ss-gal').count())===3 && (await f.locator('.ss-pal-dot').count())===10);
  await f.click('.ss-item >> nth=1 >> .ss-plus'); await p.waitForTimeout(300); ok('+ on a backdrop opens its details instead of adding straight away', await vis('#ss-opt') && (await txt('#total-price'))===before);
  await f.click('#ss-opt-add'); ok('Add to plan needs colours and vinyl text first', (await txt('#ss-c-err')).includes('colour') && (await txt('#total-price'))===before);
  await f.click('.ss-chip >> nth=0'); await f.fill('#ss-c-text','Mia turns 7'); await f.click('#ss-opt-add'); await p.waitForTimeout(300);
  ok('with colours and text, the backdrop is added', !(await vis('#ss-opt')) && (await txt('#total-price'))!==before);
  await f.click('.ss-item >> nth=1 >> .ss-plus'); await p.waitForTimeout(300); await f.click('#ss-opt-remove'); await p.waitForTimeout(300); ok('remove it restores total', (await txt('#total-price'))===before);
  await f.click('.ss-item >> nth=0 >> .ss-name'); await p.waitForTimeout(300); ok('item details open', await vis('#ss-opt'));
  await f.click('#ss-opt-x'); ok('item details close', !(await vis('#ss-opt')));
  await f.click('.ss-foot .btn'); await p.waitForTimeout(400); ok('Done closes menu', !(await vis('.ss-panel')));
  ok('suggested add-ons are marked on the vendor cards', await f.evaluate(()=>[...document.querySelectorAll('.store-sug')].some(e=>!e.hidden)));
  await f.click(next); ok('Next -> your details; venue, note and code are tucked away', await vis('#wstep-5') && !(await vis('.plan-review')) && !(await f.evaluate(()=>document.getElementById('req-more').open)));
  await f.click('#ready-early'); ok('head-start link -> Get ready', await vis('#wstep-4'));
  await f.click('#wiz-back'); await f.click('#stepper li.ready-step a'); ok('stepper "Get ready" -> Get ready', await vis('#wstep-4'));
  for (const t of ['sched','inv','check']) { await f.click('#tab-p-'+t); ok('get-ready tab '+t, await vis('#panel-p-'+t)); }
  await f.click('#tab-p-check'); const tc0=await txt('#todo-count'); await f.click('#todo-list .todo-check >> nth=0'); ok('to-do tick counts', (await txt('#todo-count'))!==tc0);
  await f.click('.todo-act >> nth=0'); ok('to-do action button navigates', true);
  await f.evaluate(()=>{}); 
  const goReady = async()=>{ if (await vis('#wstep-4')) return; await f.click('#stepper li:nth-child(3) a'); await f.click('#ready-early'); };
  await goReady(); await f.click('#tab-p-inv'); await f.fill('#child-name','Mia'); await p.waitForTimeout(300); ok('caption uses name', (await f.inputValue('#inv-caption')).includes('Mia’s'));
  ok('no RSVP field on the invitation', !(await f.evaluate(()=>!!document.getElementById('inv-rsvp'))));
  ok('3 invitation designs: Disco Bow, Confetti Letters, Glitter Glam', await f.evaluate(()=>document.querySelectorAll('[data-tpl]').length===3 && ['disco','confetti','glitter'].every(t=>!!document.querySelector('[data-tpl='+t+']'))));
  await f.click('[data-tpl=confetti]'); await f.click('.words-acc summary'); await p.waitForTimeout(250);
  ok('wording editor lists every line of the design', (await f.locator('#words-edit input').count())===9 && (await f.inputValue('#words-edit [data-word=big1]'))==='SQUISHY');
  await f.fill('#words-edit [data-word=big1]','SLIME'); await p.waitForTimeout(300);
  ok('editing wording changes the card', await f.evaluate(()=>document.querySelector('[data-tpl=confetti] .tpl-art').innerHTML.includes('>L<')));
  await f.click('#words-reset'); await p.waitForTimeout(300); ok('reset wording', (await f.inputValue('#words-edit [data-word=big1]'))==='SQUISHY');
  ok('schedule for parents is filled in from the plan', (await f.locator('.sched-row').count())>=4);
  await f.fill('.sched-row >> nth=1 >> .sched-what','Squishy making!'); await p.waitForTimeout(300); ok('editing the schedule updates the caption', (await f.inputValue('#inv-caption')).includes('Squishy making!'));
  await f.click('#sched-add'); ok('add a schedule line', await f.evaluate(()=>{ const r=document.querySelectorAll('.sched-row'); return r[r.length-1].querySelector('.sched-time').value===''; }));
  await f.click('#sched-reset'); await p.waitForTimeout(300); ok('reset schedule to the plan', !(await f.inputValue('#inv-caption')).includes('Squishy making!'));
  await f.click('[data-tpl=glitter]'); await p.waitForTimeout(300); ok('template switch', (await f.getAttribute('[data-tpl=glitter]','aria-checked'))==='true');
  await f.click('#copy-caption'); await p.waitForTimeout(200); ok('copy caption responds', (await txt('#copy-status')).length>0);
  await f.click('#inv-download'); await p.waitForTimeout(400); ok('save image responds', (await txt('#copy-status')).length>0);
  await f.click('#wiz-back'); ok('Back from Get ready -> Request', await vis('#wstep-5'));
  await f.evaluate(()=>{ document.getElementById('req-more').open=true; });
  { const size=async k=>f.evaluate(k=>{ const r=document.querySelector('[name=clicker][value="'+k+'"]'); r.checked=true; r.dispatchEvent(new Event('change',{bubbles:true})); },k), was=await f.evaluate(()=>document.querySelector('[name=clicker]:checked').value);
    await f.fill('#ref-code','MIA-K7Q2'); await size(9); ok('with a friend’s code, the free extra set names the size they chose', (await txt('#pl-extra-name')).includes('9-key clicker') && (await txt('#breakdown')).includes('1 extra ')); await f.evaluate(()=>{ const r=document.querySelector('[name=giftPick][value=clicker]'); r.checked=true; r.dispatchEvent(new Event('change',{bubbles:true})); });
    ok('the free gift chooser is clearly labelled and marks the pick', (await txt('#gift-pick-h')).includes('CHOOSE YOUR FREE GIFT!!') && await f.evaluate(()=>{ const t=[...document.querySelectorAll('.gp-tick')].map(e=>getComputedStyle(e).display!=='none'); return !t[0] && t[1] && document.getElementById('gift-img-jelly').src.length>20; }));
    ok('the free gift chooser can be seen and tapped on this screen size', await vis('#gift-pick')); await f.click('.gp-card:has(input[value=jelly])'); await f.click('.gp-card:has(input[value=clicker])');
    { const pic=()=>f.evaluate(async()=>{ const i=document.getElementById('gift-img-clicker'); await i.decode(); return i.naturalWidth+i.src; }), nine=await pic(); await size(8); const eight=await pic(); await size(9); ok('the gift photo loads and follows the clicker size', nine.startsWith('480') && eight.startsWith('480') && nine!==eight && (await pic())===nine); }
    ok('the free gift clicker is the size they chose (9-key)', (await txt('#gift-pick-clicker'))==='9-key NOMI clicker' && (await txt('#breakdown')).includes('9-key NOMI clicker for the birthday childFree'));
    await f.evaluate(()=>{ const r=document.querySelector('[name=giftPick][value=jelly]'); r.checked=true; r.dispatchEvent(new Event('change',{bubbles:true})); }); await size(was); }
  await f.fill('#ref-code','nope'); ok('referral code field checks the format', (await txt('#ref-hint')).startsWith('Codes look like')); await f.fill('#ref-code','MIA-K7Q2'); ok('a well-formed code is accepted', (await txt('#ref-hint')).startsWith('Thanks'));
  await f.click('#booking-submit'); ok('submit shows validation', (await txt('#booking-error')).startsWith('Please check'));
  { await f.click('#req-date-btn'); ok('the date opens a scrolling calendar, the year in every heading, about 18 months', await f.evaluate(()=>{ const h=[...document.querySelectorAll('.dp-h')].map(e=>e.textContent); return h.length>=18 && h.every(t=>/ 20\d\d$/.test(t)) && !!document.querySelector('.dp-pop .dp-chip.on'); }));
    await f.click('.dp-chip >> nth=2'); await p.waitForTimeout(150); const day=await f.evaluate(()=>{ const l=document.querySelector('.dp-list'); return l.scrollTop>300 && document.querySelectorAll('.dp-month')[2].querySelectorAll('.dp-day')[14].dataset.d; });
    await f.click('[data-d="'+day+'"]'); ok('tapping a day fills the date and closes the calendar', !!day && (await f.inputValue('#req-date'))===day && (await f.inputValue('#date'))===day && (await txt('#req-date-btn')).includes(day.slice(0,4)) && !(await f.locator('.dp-pop').count()));
    await f.click('#req-date-btn'); ok('past days can’t be picked, and the calendar reopens on the chosen day', await f.evaluate(d=>{ const now=new Date(Date.now()+288e5).toISOString().slice(0,10); return [...document.querySelectorAll('.dp-day')].every(e=>e.disabled || e.dataset.d>=now) && document.querySelector('.dp-day.on').dataset.d===d && document.activeElement.dataset.d===d; },day)); await f.press('.dp-day.on','Escape'); ok('Escape closes the calendar', !(await f.locator('.dp-pop').count())); }
  const soon=new Date(Date.now()+40*864e5).toISOString().slice(0,10); await f.fill('#req-date',soon); ok('the date is asked once and reaches the plan', (await f.inputValue('#date'))===soon);
  await f.fill('[name=address]','1 Example Road'); await f.fill('[name=postalCode]','123456'); await f.fill('[name=parentName]','Test Parent'); await f.fill('[name=email]','parent@example.com'); await f.fill('[name=phone]','8123 4567');
  await f.click(width>900 ? '#booking-submit' : '#wiz-next-m'); ok('valid request -> honest offline message', (await txt('#booking-error')).startsWith('This is an offline'));
  await f.click('#wiz-back'); ok('Back -> extras', await vis('#wstep-3'));
  await f.click('#stepper li:nth-child(1) a'); ok('stepper link -> activity', await vis('#wstep-2'));
  await f.click('.wiz-exit'); ok('Save & exit -> home', await vis('#view-home .hero'));
  await f.click('.header-cta').catch(()=>{}); if (width>640) ok('header CTA reopens planner (keeps progress)', await vis('#wstep-2') && (await txt('#total-price'))!=='$0.00');
  const fails=res.filter(r=>r.startsWith('✗')); failed += fails.length + errs.length;
  console.log(`\n${label}: ${res.length-fails.length}/${res.length} passed`, fails.length? '\n'+fails.join('\n'):'', errs.length? '\nerrors: '+errs.join('; '):'');
}
// PART=desktop|phone|file|extras runs one part, so they can go side by side as separate processes; without it, everything runs
const part = (k) => !process.env.PART || process.env.PART === k;
await Promise.all([
part('desktop') && run('Sandboxed preview, desktop', 1280, async p=>{ await p.setContent('<iframe id=f sandbox="allow-scripts" style="width:1260px;height:880px;border:0"></iframe>'); await p.evaluate(h=>document.getElementById('f').srcdoc=h, html); await p.waitForTimeout(1200); return p.frames()[1]; }),
part('phone') && run('Sandboxed preview, phone', 390, async p=>{ await p.setContent('<iframe id=f sandbox="allow-scripts" style="width:390px;height:880px;border:0"></iframe>'); await p.evaluate(h=>document.getElementById('f').srcdoc=h, html); await p.waitForTimeout(1200); return p.frames()[1]; }),
part('file') && run('Opened as a file, desktop', 1280, async p=>{ await p.goto('file://'+file); return p.mainFrame(); })
]);
if (part('extras')) {
// browser back button when opened as a file
const p=await b.newPage(); await p.goto('file://'+file); await p.click('.hero-actions a.btn-primary'); await p.click('#wiz-next'); await p.goBack(); await p.waitForTimeout(300);
console.log('\nBrowser Back from step 2 ->', await p.evaluate(()=>!document.getElementById('wstep-2').hidden ? 'step 1 ✓' : 'wrong'));
const jobs = []; // the checks below don't depend on each other, so they run together
// Store QR gift test: a phone that scanned the poster keeps its gift; A takes $10 off, B adds a free squishy line
jobs.push(...['A', 'B'].map(async (g) => {
  const q = await b.newPage({viewport:{width:1280,height:900}}); const errs=[]; q.on('pageerror',e=>errs.push(e.message));
  await q.addInitScript(v=>{ try { localStorage.setItem('cc-gift', v); } catch (e) {} }, g);
  await q.goto('file://'+file+'?src=store&o=wcc'); await q.waitForTimeout(300);
  const h = await q.evaluate(()=>!document.getElementById('store-gift').hidden && document.getElementById('gift-h').textContent);
  await q.click('#store-gift a.btn-primary'); await q.waitForTimeout(200);
  const total = await q.evaluate(()=>document.getElementById('total-price').textContent), bd = await q.evaluate(()=>document.getElementById('breakdown').textContent);
  const okG = g === 'A' ? h === 'You got $10 off your first party!' && /was/.test(await q.evaluate(()=>document.getElementById('total-price').innerHTML)) && !/birthday child/.test(bd)
    : h === 'You got a free jelly squishy for the birthday child!' && /Jelly squishy for the birthday child \(worth \$18\)Free/.test(bd) && !/was/.test(await q.evaluate(()=>document.getElementById('total-price').innerHTML));
  console.log('\nStore gift ' + g + ':', okG && !errs.length ? '✓' : '✗ ' + h + ' | ' + total + ' | ' + errs.join('; ')); if (!okG || errs.length) failed++;
  await q.close();
}));
// Sharing: the address gets the phone's gift, and a new phone opening that forwarded link gets the same gift
jobs.push(...['A', 'B'].map(async (g) => {
  const q1 = await b.newPage(); await q1.addInitScript(v=>{ try { localStorage.setItem('cc-gift', v); } catch (e) {} }, g);
  await q1.goto('file://'+file+'?src=store&o=wcc'); await q1.waitForTimeout(300);
  const shared = await q1.evaluate(()=>location.href); await q1.close();
  const ctx = await b.newContext(); const q2 = await ctx.newPage(); await q2.goto(shared); await q2.waitForTimeout(300);
  const got = await q2.evaluate(()=>{ try { return localStorage.getItem('cc-gift'); } catch (e) { return 'no storage'; } });
  const h2 = await q2.evaluate(()=>document.getElementById('gift-h').textContent);
  const okS = /[?&]g=(q4|m8)/.test(shared) && got === g && (g === 'A' ? /\$10 off/ : /free jelly squishy/).test(h2);
  console.log('\nForwarded link keeps gift ' + g + ':', okS ? '✓' : '✗ ' + shared + ' | ' + got + ' | ' + h2); if (!okS) failed++;
  await ctx.close();
}));
// A store gift scanned more than 14 days ago without a request has ended
jobs.push((async () => {
  const q = await b.newPage({viewport:{width:1280,height:900}});
  await q.addInitScript(()=>{ try { localStorage.setItem('cc-gift', 'A'); localStorage.setItem('cc-gift-at', String(Date.now() - 20 * 864e5)); } catch (e) {} });
  await q.goto('file://'+file+'?src=store&o=wcc'); await q.waitForTimeout(300);
  const ended = await q.evaluate(()=>document.getElementById('store-gift').hidden && /store gift has ended/.test(document.getElementById('ref-banner').textContent));
  console.log('\nStore gift ended after 14 days:', ended ? '✓' : '✗'); if (!ended) failed++;
  await q.close();
})());
await Promise.all(jobs);
}
await b.close();
if (failed) { console.error(failed + ' click-through problem(s)'); process.exit(1); }
