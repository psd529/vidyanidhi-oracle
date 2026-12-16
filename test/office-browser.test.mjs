import { once } from 'node:events';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { adminMasterPage, collectionDeskPage, collectionPage, loginPage, logoBytes, officeDashboard, renderMemberDirectory, workspaceSecurityPolicy } from '../server.mjs';

test('collection form keeps its draft across expiry and requires allocation confirmation', {skip:!process.env.VIDYANIDHI_BROWSER_TEST}, async () => {
  const { chromium } = await import('playwright');
  const member={id:'1',assignment_id:'2',full_name:'পরীক্ষার সদস্য',member_number:'TEST-1',installment_due:'500',allocation_dues:'500,500',fund_due:true};
  const html = collectionPage(member)
    .replace('name="office-session" content=""','name="office-session" content="1:1800000"');
  const success=collectionPage(member,[],undefined,'রসিদ নম্বর ১।',false,'credit_officer','regular',{id:'1',amount:1250});
  const invalid=collectionPage(member,[],undefined,'',true,'credit_officer','regular',null,'abcd','সঠিক অঙ্ক লিখুন।');
  const dashboard=adminMasterPage('2026-12-13',{cash:2500,bank:12000,total:1250,active_members:5,members:6,
    members_collected:1,overdue:0,outstanding:2000,loan_pending:1,second_pending:0,member_changes:0,closing_pending:0,
    staff:2,managers:1,credit_officers:0,setup:{unnamed:1,unassigned:5,incomplete:3,opening_posted:false},
    officers:[],mobile:500,desktop:750,trend:[{day:'2026-12-13',total:1250}]},'1');
  const assets = new Map([
    ['/assets/app.css',['text/css',await readFile(new URL('../assets/app.css',import.meta.url))]],
    ['/assets/fonts/noto-sans-bengali-v33.woff2',['font/woff2',await readFile(new URL('../assets/fonts/noto-sans-bengali-v33.woff2',import.meta.url))]],
    ['/assets/vidyanidhi-seal.png',['image/png',logoBytes]],
  ]);
  let authenticated = false;
  let submissions = 0;
  const host = createServer((request,response) => {
    const path = new URL(request.url,'http://localhost').pathname;
    if (path === '/office/session') {
      return response.writeHead(authenticated?200:401,{'content-type':'application/json'}).end(JSON.stringify({remaining:1800000}));
    }
    const asset = assets.get(path);
    if (asset) return response.writeHead(200,{'content-type':asset[0]}).end(asset[1]);
    if (request.method === 'POST') {
      submissions++;
      return response.end('Saved');
    }
    response.writeHead(200,{
      'content-type':'text/html; charset=utf-8',
      'content-security-policy':workspaceSecurityPolicy(),
    }).end(path==='/success'?success:path==='/invalid'?invalid:path==='/dashboard'?dashboard:html);
  });
  const browser = await chromium.launch({executablePath:process.env.VIDYANIDHI_CHROME||undefined});
  host.listen(0,'127.0.0.1');
  await once(host,'listening');
  try {
    const output=process.env.VIDYANIDHI_SCREENSHOTS;
    if (output) await mkdir(output,{recursive:true});
    const page = await browser.newPage({viewport:{width:360,height:800},
      ...(output&&process.env.VIDYANIDHI_VIDEO?{recordVideo:{dir:output,size:{width:720,height:840}}}:{})});
    const consoleErrors = [];
    page.on('console',message => { if (message.type()==='error' && /Content Security Policy/i.test(message.text())) consoleErrors.push(message.text()); });
    const origin='http://127.0.0.1:'+host.address().port;
    await page.goto(origin);
    const amount = page.locator('#amount');
    await amount.fill('১২৫০');
    // D1 preview: two due installments of 500 both cut, 250 to savings.
    assert.match(await page.locator('#allocation-preview').textContent(), /১,০০০[\s\S]*২৫০/);
    const confirm = page.getByRole('checkbox',{name:'আমি সদস্যকে কিস্তি/সঞ্চয়ের ভাগটি জানিয়েছি'});
    await confirm.waitFor();
    if (output) {
      for (const width of [360,1366]) {
        await page.setViewportSize({width,height:820});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
        await page.screenshot({path:join(output,'collection-'+width+'.png')});
      }
      await page.setViewportSize({width:360,height:800});
    }
    await page.getByRole('button',{name:'আদায় সংরক্ষণ করুন'}).click();
    assert.equal(submissions,0);
    assert.equal(await confirm.evaluate(box=>box.validity.valueMissing),true);
    await confirm.check();
    await page.getByRole('button',{name:'আদায় সংরক্ষণ করুন'}).click();
    await page.getByRole('link',{name:'নতুন ট্যাবে লগইন করুন'}).waitFor();
    assert.equal(await amount.inputValue(),'১,২৫০');
    assert.equal(submissions,0);
    authenticated = true;
    await page.getByRole('button',{name:'আদায় সংরক্ষণ করুন'}).click();
    await page.getByText('Saved').waitFor();
    assert.equal(submissions,1);
    await page.goto(origin+'/success');
    assert.equal(await page.locator('.collection-success-icon').evaluate(node=>getComputedStyle(node).animationName),'receipt-pop');
    await page.goto(origin+'/invalid');
    assert.equal(await page.locator('#amount').getAttribute('aria-describedby'),'amount-error');
    assert.equal(await page.locator('#amount').evaluate(node=>getComputedStyle(node).animationName),'field-shake');
    await page.goto(origin+'/dashboard');
    const setup=page.locator('.insight-tasks');
    assert.equal(await setup.getByRole('link',{name:'সদস্য বরাদ্দ'}).getAttribute('href'),'/members/quick-assignment');
    assert.equal(await setup.getByRole('link',{name:'সদস্যের প্রোফাইল'}).getAttribute('href'),'/members?incomplete=1');
    assert.equal(await setup.getByText('৫ জন সদস্য বরাদ্দের অপেক্ষায়').isVisible(),true);
    assert.equal(await setup.evaluate(node=>node.scrollWidth<=node.clientWidth),true);
    assert.equal(await page.locator('.mobile-menu-panel').isVisible(),false);
    let cdp;
    if (process.env.VIDYANIDHI_MOTION_BENCHMARK) {
      await page.evaluate(async ()=>{
        await document.fonts.ready;
        await Promise.all(document.getAnimations().map(motion=>motion.finished));
      });
      cdp=await page.context().newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
      await page.evaluate(()=>{
        window.menuLongTasks=[];
        document.querySelector('.mobile-more > summary').addEventListener('pointerdown',()=>{
          const observer=new PerformanceObserver(entries=>{
            for (const entry of entries.getEntries()) window.menuLongTasks.push(entry.duration);
          });
          observer.observe({entryTypes:['longtask']});
        },{once:true});
        window.menuFinished=new Promise(resolve=>{
          document.querySelector('.mobile-menu-panel').addEventListener('animationend',()=>{
            requestAnimationFrame(()=>requestAnimationFrame(resolve));
          },{once:true});
        });
      });
    }
    await page.locator('.mobile-more > summary').click();
    if (cdp) {
      const tasks=await page.evaluate(async ()=>{
        await window.menuFinished;
        return window.menuLongTasks;
      });
      assert.deepEqual(tasks,[], 'Menu opening produced a 50ms+ main-thread task at 4× CPU slowdown');
      await cdp.send('Emulation.setCPUThrottlingRate',{rate:1});
      await cdp.detach();
    }
    assert.equal(await page.locator('.mobile-menu-panel').evaluate(node=>getComputedStyle(node).animationName),'sheet-in');
    assert.equal(await page.locator('.admin-kpis > div').nth(1).evaluate(node=>getComputedStyle(node).animationDelay),'0.02s');
    if (output) await page.screenshot({path:join(output,'admin-menu-360.png'),animations:'disabled'});
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await page.locator('.mobile-menu-panel').evaluate(node=>getComputedStyle(node).animationName),'none');
    await page.setViewportSize({width:1366,height:820});
    assert.equal(await page.locator('.desktop-navigation').isVisible(),true);
    if (output) await page.screenshot({path:join(output,'admin-dashboard-1366.png')});
    await page.emulateMedia({media:'print',reducedMotion:'no-preference'});
    assert.equal(await page.locator('.admin-kpis > div').first().evaluate(node=>getComputedStyle(node).animationName),'none');
    assert.deepEqual(consoleErrors,[]);
    await page.close();
  } finally { await browser.close(); await new Promise(resolve=>host.close(resolve)); }
});

test('count-up keeps KPI suffix, paisa and note; desk keypad and hold render and work', {skip:!process.env.VIDYANIDHI_BROWSER_TEST}, async () => {
  const { chromium } = await import('playwright');
  const session = html => html.replace('name="office-session" content=""','name="office-session" content="9:1800000"');
  // Manager KPI: ১২টি with note অবশিষ্ট ৳৫,০০০ must not merge into ১,২৫,০০০,
  // and ৳১,২৫০.৫৫ must keep its paisa after the count-up finishes.
  const manager = session(officeDashboard('manager','2026-12-15',{
    display_name:'পরীক্ষা ম্যানেজার',has_photo:false,active_members:154,collected_members:10,
    total:'1250.55',savings_total:'42000',active_loans:12,outstanding:'5000',
    cash:null,bank:null,pending:0,new_members:0,loans:0,arrears_count:0,
    unassigned:0,opening_posted:true,incomplete:0,officers:[],recent:[],
    weekly:[{day:'2026-12-14',amount:1000},{day:'2026-12-15',amount:1250.55}],
  },'9','',true));
  const desk = session(collectionDeskPage('2026-12-15', {
    display_name:'পরীক্ষা অফিসার', has_photo:false, mobile:0, total:'0', members:1,
    officers:[{id:'7',role:'credit_officer',display_name:'পরীক্ষা অফিসার',members:1}],
    rows:[{id:'11',assignment_id:'21',officer_id:'7',officer_role:'credit_officer',officer_name:'পরীক্ষা অফিসার',full_name:'পরীক্ষার সদস্য',member_number:'TEST-1',joined_on:null,has_photo:false,loan_cycles:1,due:{number:1,count:12,amount:'500',dues:'500,500'},receipt_id:null,entry_source:null,installment_total:'0',savings_total:'0',eligible:true,receipt_cycle:null}],
  }, {role:'credit_officer',canCollect:true,sharedPc:false}, '7', {
    today:'2026-12-15', officer:'', term:'', device:'mobile', notice:'',
  }));
  const assets = new Map([
    ['/assets/app.css',['text/css',await readFile(new URL('../assets/app.css',import.meta.url))]],
    ['/assets/fonts/noto-sans-bengali-v33.woff2',['font/woff2',await readFile(new URL('../assets/fonts/noto-sans-bengali-v33.woff2',import.meta.url))]],
    ['/assets/vidyanidhi-seal.png',['image/png',logoBytes]],
  ]);
  let submissions = 0;
  const host = createServer((request,response) => {
    const path = new URL(request.url,'http://localhost').pathname;
    if (path === '/office/session') {
      return response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({remaining:1800000}));
    }
    const asset = assets.get(path);
    if (asset) return response.writeHead(200,{'content-type':asset[0]}).end(asset[1]);
    if (request.method === 'POST') {
      submissions++;
      return response.end('Saved');
    }
    response.writeHead(200,{
      'content-type':'text/html; charset=utf-8',
      'content-security-policy':workspaceSecurityPolicy(),
    }).end(path==='/desk'?desk:manager);
  });
  const browser = await chromium.launch({executablePath:process.env.VIDYANIDHI_CHROME||undefined});
  host.listen(0,'127.0.0.1');
  await once(host,'listening');
  try {
    const page = await browser.newPage({viewport:{width:1366,height:820}});
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(String(error)));
    const origin='http://127.0.0.1:'+host.address().port;

    await page.goto(origin+'/manager');
    await page.waitForTimeout(1200); // count-up runs 900ms
    assert.deepEqual(
      await page.locator('.dashboard-kpis dd > span').allTextContents(),
      ['৳১,২৫০.৫৫','৳৪২,০০০','১২টি']);
    assert.equal(await page.locator('.dashboard-kpis dd > small').nth(2).textContent(),'অবশিষ্ট ৳৫,০০০');
    assert.equal(await page.locator('.tree-core strong').textContent(),'৳১,২৫০.৫৫');

    await page.setViewportSize({width:360,height:800}); // keypad/hold are mobile-only by CSS
    await page.goto(origin+'/desk');
    assert.equal(await page.locator('.bn-keypad').count(),1,'Bengali keypad must render on the desk');
    assert.equal(await page.locator('.hold-confirm').count(),1,'hold-to-confirm must render on the desk');
    const field = page.locator('[data-collection-total]');
    for (const key of ['৫','০','০']) {
      await page.locator('.bn-keypad button',{hasText:key}).first().click();
    }
    assert.equal(await field.inputValue(),'৫০০');
    // Allocation preview still splits: due ৫০০, so installment ৫০০, savings ০.
    assert.equal(await page.locator('[data-collection-part="installment"]').textContent(),'৳৫০০');
    assert.equal(await page.locator('[data-collection-part="savings"]').textContent(),'৳০');
    await page.getByRole('checkbox',{name:'আমি সদস্যকে কিস্তি/সঞ্চয়ের ভাগটি জানিয়েছি'}).check();
    await page.locator('.hold-confirm').dispatchEvent('pointerdown');
    await page.getByText('Saved').waitFor();
    assert.equal(submissions,1,'holding the button must submit the collection form');
    assert.deepEqual(pageErrors,[]);
    await page.close();
  } finally { await browser.close(); await new Promise(resolve=>host.close(resolve)); }
});

test('liquid tab pill follows wrapped rows with readable text', {skip:!process.env.VIDYANIDHI_BROWSER_TEST}, async () => {
  const { chromium } = await import('playwright');
  const session = html => html.replace('name="office-session" content=""','name="office-session" content="9:1800000"');
  const base = session(officeDashboard('manager','2026-12-15',{
    display_name:'পরীক্ষা ম্যানেজার',has_photo:false,active_members:10,collected_members:1,
    total:'0',savings_total:'0',active_loans:0,outstanding:'0',cash:null,bank:null,
    pending:0,new_members:0,loans:0,arrears_count:0,unassigned:0,opening_posted:true,
    incomplete:0,officers:[],recent:[],weekly:[{day:'2026-12-15',amount:0}],
  },'9','',true));
  // Many tabs at mobile width must wrap; the active tab sits on a later row.
  const tabs = ['সবাই','সক্রিয়/নিয়মিত','বকেয়া/খেলাপি','ঋণহীন','অসম্পূর্ণ','আরও একটি বিভাগ']
    .map((label,i)=>'<a href="#tab-'+i+'"'+(i===5?' aria-current="true"':'')+'>'+label+'</a>').join('');
  const html = base.replace('</main>','<nav class="directory-segments" aria-label="পরীক্ষা ট্যাব">'+tabs+'</nav></main>');
  assert.notEqual(html,base);
  const assets = new Map([
    ['/assets/app.css',['text/css',await readFile(new URL('../assets/app.css',import.meta.url))]],
    ['/assets/fonts/noto-sans-bengali-v33.woff2',['font/woff2',await readFile(new URL('../assets/fonts/noto-sans-bengali-v33.woff2',import.meta.url))]],
    ['/assets/vidyanidhi-seal.png',['image/png',logoBytes]],
  ]);
  const host = createServer((request,response) => {
    const path = new URL(request.url,'http://localhost').pathname;
    if (path === '/office/session') {
      return response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({remaining:1800000}));
    }
    const asset = assets.get(path);
    if (asset) return response.writeHead(200,{'content-type':asset[0]}).end(asset[1]);
    response.writeHead(200,{'content-type':'text/html; charset=utf-8',
      'content-security-policy':workspaceSecurityPolicy()}).end(html);
  });
  const browser = await chromium.launch({executablePath:process.env.VIDYANIDHI_CHROME||undefined});
  host.listen(0,'127.0.0.1');
  await once(host,'listening');
  try {
    const page = await browser.newPage({viewport:{width:360,height:800}});
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(String(error)));
    await page.goto('http://127.0.0.1:'+host.address().port+'/');
    await page.waitForTimeout(600); // pill transition is 380ms
    const geometry = await page.evaluate(() => {
      const nav = document.querySelector('.directory-segments.liquid-tabs');
      const pill = nav.querySelector('.liquid-pill');
      const active = nav.querySelector('[aria-current]');
      const first = nav.querySelector('a');
      const box = el => { const r = el.getBoundingClientRect();
        return {x:r.x,y:r.y,width:r.width,height:r.height}; };
      return {nav:box(nav), pill:box(pill), active:box(active), first:box(first),
        activeColor:getComputedStyle(active).color,
        pillOpacity:getComputedStyle(pill).opacity};
    });
    assert.ok(geometry.active.y > geometry.first.y + 4, 'fixture tabs must actually wrap');
    assert.equal(geometry.pillOpacity,'1');
    for (const key of ['x','y','width','height']) {
      assert.ok(Math.abs(geometry.pill[key]-geometry.active[key]) <= 3, // offsetWidth/Height are integer-rounded
        'pill '+key+' '+geometry.pill[key]+' must match active tab '+geometry.active[key]);
    }
    assert.ok(geometry.pill.height < geometry.nav.height - 4, 'pill must not span the full wrapped height');
    assert.equal(geometry.activeColor,'rgb(255, 255, 255)','active text must be readable on the dark pill');
    // Hovering a first-row tab moves the pill there, with light text too.
    await page.locator('.directory-segments.liquid-tabs a').first().hover();
    await page.waitForTimeout(600);
    const hovered = await page.evaluate(() => {
      const nav = document.querySelector('.directory-segments.liquid-tabs');
      const pill = nav.querySelector('.liquid-pill').getBoundingClientRect();
      const first = nav.querySelector('a');
      const r = first.getBoundingClientRect();
      return {dy:Math.abs(pill.y-r.y), dx:Math.abs(pill.x-r.x), color:getComputedStyle(first).color};
    });
    assert.ok(hovered.dy <= 2 && hovered.dx <= 2, 'pill must follow hover to the first row');
    assert.equal(hovered.color,'rgb(255, 255, 255)');
    assert.deepEqual(pageErrors,[]);
    await page.close();
  } finally { await browser.close(); await new Promise(resolve=>host.close(resolve)); }
});

test('signature motion: magnetic, tilt, waterfall, flip, drag-confirm, reduced and no-JS', {skip:!process.env.VIDYANIDHI_BROWSER_TEST}, async () => {
  const { chromium } = await import('playwright');
  const session = html => html.replace('name="office-session" content=""','name="office-session" content="9:1800000"');
  const manager = session(officeDashboard('manager','2026-12-15',{
    display_name:'পরীক্ষা ম্যানেজার',has_photo:false,active_members:10,collected_members:1,
    total:'500',savings_total:'1000',active_loans:1,outstanding:'500',cash:null,bank:null,
    pending:0,new_members:0,loans:0,arrears_count:0,unassigned:0,opening_posted:true,
    incomplete:0,officers:[],recent:[],weekly:[{day:'2026-12-15',amount:500}],
  },'9','',true));
  const memberRow = id => ({id:String(id),total_count:2,has_photo:false,full_name:'সদস্য '+id,
    member_number:'TEST-'+id,mobile_prefix:'',officer_name:'পরীক্ষা অফিসার',officer_role:'credit_officer',
    officer_id:'7',status:'active',loan_state:'regular',loan_cycles:1,installments:12,
    paid_installments:3,late_installments:0,savings_balance:'1000',registered_by:'7'});
  const members = session(renderMemberDirectory([memberRow(1),memberRow(2)],
    {role:'credit_officer',canRegister:false,canAssign:false,canCollect:true,canEdit:false,sharedPc:false,photoSync:false},
    {page:1,filters:{},officers:[],operator:{},accountId:'7',qrKey:'',
     tabCounts:{all:2,regular:2,overdue:0,no_loan:0,incomplete:0}}));
  const profile = manager.replace('</main>',
    '<div class="member-identity" data-motion="flip-target"><span class="member-photo">স</span><div><h2>সদস্য 1</h2></div></div></main>');
  assert.notEqual(profile,manager);
  const collection = session(collectionPage(
    {id:'1',assignment_id:'2',full_name:'পরীক্ষার সদস্য',member_number:'TEST-1',installment_due:'500',fund_due:false}));
  const pages = new Map([['/login',loginPage()],['/dashboard',manager],['/members',members],
    ['/members/profile',profile],['/collection',collection]]);
  const assets = new Map([
    ['/assets/app.css',['text/css',await readFile(new URL('../assets/app.css',import.meta.url))]],
    ['/assets/fonts/noto-sans-bengali-v33.woff2',['font/woff2',await readFile(new URL('../assets/fonts/noto-sans-bengali-v33.woff2',import.meta.url))]],
    ['/assets/vidyanidhi-seal.png',['image/png',logoBytes]],
  ]);
  let submissions = 0;
  const host = createServer((request,response) => {
    const path = new URL(request.url,'http://localhost').pathname;
    if (path === '/office/session') {
      return response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({remaining:1800000}));
    }
    const asset = assets.get(path);
    if (asset) return response.writeHead(200,{'content-type':asset[0]}).end(asset[1]);
    if (request.method === 'POST') { submissions++; return response.end('Saved'); }
    response.writeHead(200,{'content-type':'text/html; charset=utf-8',
      'content-security-policy':workspaceSecurityPolicy()}).end(pages.get(path) || manager);
  });
  const browser = await chromium.launch({executablePath:process.env.VIDYANIDHI_CHROME||undefined});
  host.listen(0,'127.0.0.1');
  await once(host,'listening');
  const origin='http://127.0.0.1:'+host.address().port;
  try {
    const page = await browser.newPage({viewport:{width:1366,height:820}});
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.on('console', message => {
      if (message.type()==='error' && /Content Security Policy/i.test(message.text())) errors.push(message.text());
    });

    // Motion 3: magnetic login button follows the cursor (fine pointer).
    await page.goto(origin+'/login');
    const magnetic = page.locator('[data-motion="magnetic"]');
    const box = await magnetic.boundingBox();
    await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2);
    await page.waitForTimeout(200);
    assert.match(await magnetic.evaluate(node => node.style.transform), /translate\(/);
    await page.mouse.move(10,10);
    await page.waitForTimeout(600);
    assert.equal(await magnetic.evaluate(node => node.style.transform), '');

    // Motion 7: KPI card tilts in 3D, capped well under the brief limit.
    await page.goto(origin+'/dashboard');
    const card = page.locator('[data-motion~="tilt"]').first();
    await card.scrollIntoViewIfNeeded();
    const cardBox = await card.boundingBox();
    await page.mouse.move(cardBox.x + cardBox.width - 6, cardBox.y + 6);
    await page.waitForTimeout(200);
    const tilt = await card.evaluate(node => node.style.transform);
    assert.match(tilt, /perspective\(720px\) rotateX\(-?[\d.]+deg\) rotateY\(-?[\d.]+deg\)/);
    for (const deg of tilt.match(/-?[\d.]+(?=deg)/g)) assert.ok(Math.abs(Number(deg)) <= 4.01);

    // Motion 10 + 11: waterfall rows stagger, profile click stores FLIP
    // origin and the profile identity animates from it.
    await page.goto(origin+'/members');
    const rows = page.locator('tr[data-motion="waterfall"]');
    assert.equal(await rows.count(), 2);
    assert.equal(await rows.nth(0).evaluate(node => getComputedStyle(node).animationName), 'vn-waterfall');
    assert.equal(await rows.nth(1).evaluate(node => getComputedStyle(node).animationDelay), '0.04s');
    await page.locator('a[data-motion="flip-profile"]').first().click();
    await page.waitForURL('**/members/profile?id=1');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('vn-flip')), null,
      'FLIP origin must be consumed on the profile page');
    assert.ok(await page.locator('[data-motion="flip-target"]').evaluate(
      node => node.getAnimations().length) >= 1, 'profile identity must FLIP in');

    // Motion 13: drag knob — mid-drag release does not submit, keyboard
    // arrows step it to the end and submit exactly once.
    await page.goto(origin+'/collection');
    await page.locator('#amount').fill('500');
    const knob = page.locator('.drag-confirm-knob');
    assert.equal(await knob.count(), 1);
    assert.equal(await page.getByRole('button',{name:'আদায় সংরক্ষণ করুন'}).isVisible(), true,
      'real submit button must remain as the plain alternative');
    const knobBox = await knob.boundingBox();
    await page.mouse.move(knobBox.x + knobBox.width/2, knobBox.y + knobBox.height/2);
    await page.mouse.down();
    await page.mouse.move(knobBox.x + 60, knobBox.y + knobBox.height/2, {steps:5});
    await page.mouse.up();
    await page.waitForTimeout(600);
    assert.equal(submissions, 0, 'releasing mid-drag must not submit');
    await knob.focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    assert.equal(submissions, 0);
    await page.keyboard.press('ArrowRight');
    await page.getByText('Saved').waitFor();
    assert.equal(submissions, 1, 'keyboard drag to the end must submit once');

    // Pointer drag all the way also submits.
    await page.goto(origin+'/collection');
    await page.locator('#amount').fill('500');
    const track = await page.locator('.drag-confirm').boundingBox();
    const knob2 = await page.locator('.drag-confirm-knob').boundingBox();
    await page.mouse.move(knob2.x + knob2.width/2, knob2.y + knob2.height/2);
    await page.mouse.down();
    await page.mouse.move(track.x + track.width - 10, knob2.y + knob2.height/2, {steps:10});
    await page.mouse.up();
    await page.getByText('Saved').waitFor();
    assert.equal(submissions, 2, 'full pointer drag must submit');

    // Reduced motion: no drag control, no waterfall, submit still works.
    const reducedPage = await browser.newPage({viewport:{width:1366,height:820}, reducedMotion:'reduce'});
    await reducedPage.goto(origin+'/collection');
    assert.equal(await reducedPage.locator('.drag-confirm').count(), 0);
    await reducedPage.locator('#amount').fill('500');
    await reducedPage.evaluate(() => document.fonts.ready);
    await reducedPage.getByRole('button',{name:'আদায় সংরক্ষণ করুন'}).scrollIntoViewIfNeeded();
    await reducedPage.getByRole('button',{name:'আদায় সংরক্ষণ করুন'}).click();
    await reducedPage.getByText('Saved').waitFor();
    assert.equal(submissions, 3);
    await reducedPage.goto(origin+'/members');
    assert.equal(await reducedPage.locator('tr[data-motion="waterfall"]').first()
      .evaluate(node => getComputedStyle(node).animationName), 'none');
    await reducedPage.close();

    // No JS at all: login and collection forms still submit as plain POST.
    const noJs = await browser.newContext({javaScriptEnabled:false});
    const noJsPage = await noJs.newPage();
    await noJsPage.goto(origin+'/collection');
    assert.equal(await noJsPage.locator('.drag-confirm').count(), 0);
    await noJsPage.locator('#amount').fill('500');
    await noJsPage.waitForTimeout(1500); // entry animations settle; no JS to await them
    await noJsPage.getByRole('button',{name:'আদায় সংরক্ষণ করুন'}).scrollIntoViewIfNeeded();
    await noJsPage.getByRole('button',{name:'আদায় সংরক্ষণ করুন'}).click();
    await noJsPage.getByText('Saved').waitFor();
    assert.equal(submissions, 4, 'collection must submit without JS');
    await noJsPage.goto(origin+'/login');
    await noJsPage.locator('#email').fill('officer@example.com');
    await noJsPage.locator('#password').fill('123456');
    await noJsPage.waitForTimeout(1200); // auth entry animation settles
    await noJsPage.locator('#password').press('Enter');
    await noJsPage.getByText('Saved').waitFor();
    assert.equal(submissions, 5, 'login must submit without JS');
    await noJs.close();

    assert.deepEqual(errors, []);
    await page.close();
  } finally { await browser.close(); await new Promise(resolve=>host.close(resolve)); }
});
