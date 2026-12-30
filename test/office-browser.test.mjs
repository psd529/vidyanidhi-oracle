import { once } from 'node:events';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pinSwitchPage, adminMasterPage, dailyReportPage, cashbookPage, collectionDeskPage, collectionPage, loginPage, logoBytes, officeDashboard, phonePhotoPage, photoTransferDesktopPage, photoTransferProgress, readProfilePhoto, renderMemberDirectory, renderWorkspace, expensePage, memberPage, officerSwitchPanel, profileRingPanel, workspaceSecurityPolicy } from '../server.mjs';

test('collection form keeps its draft across expiry and requires allocation confirmation', {skip:!process.env.VIDYANIDHI_BROWSER_TEST}, async () => {
  const { chromium } = await import('playwright');
  const member={id:'1',assignment_id:'2',full_name:'পরীক্ষার সদস্য',member_number:'TEST-1',installment_due:'500',fund_due:true};
  const html = collectionPage(member)
    .replace('name="office-session" content=""','name="office-session" content="1:1800000"');
  const success=collectionPage(member,[],undefined,'রসিদ নম্বর ১।',false,'credit_officer','regular',{id:'1',amount:1250}).replace('name="office-session" content=""','name="office-session" content="1:1800000"');
  const invalid=collectionPage(member,[],undefined,'',true,'credit_officer','regular',null,'abcd','সঠিক অঙ্ক লিখুন।');
  const dashboard=adminMasterPage('2026-12-13',{cash:2500,bank:12000,total:1250,active_members:5,members:6,
    members_collected:1,overdue:0,outstanding:2000,loan_pending:1,second_pending:0,member_changes:0,closing_pending:0,
    staff:2,managers:1,credit_officers:0,setup:{unnamed:1,unassigned:5,incomplete:3,opening_posted:false},
    officers:[],mobile:500,desktop:750,trend:[{day:'2026-12-13',total:1250}],
    live_staff:[{id:'7',name:'পরীক্ষা অফিসার',role:'credit_officer',has_session:true,last_source:'mobile',today_total:750,
      timeline:[{kind:'staff_signed_in',at:'2026-12-13T09:00:00Z'}]}]},'1');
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
      return response.end('<!doctype html><style>@view-transition{navigation:auto}</style>Saved');
    }
    response.writeHead(200,{
      'content-type':'text/html; charset=utf-8',
      'content-security-policy':workspaceSecurityPolicy(),
    }).end(path==='/pin'?pinSwitchPage('test@example.test','',true):path==='/success'?success:path==='/invalid'?invalid:path==='/dashboard'?dashboard:html);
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
    // M4 gate: warning tick missing -> submit and drag knob stay disabled.
    assert.equal(await page.locator('.hold-confirm').isDisabled(),true);
    assert.equal(await page.locator('.drag-confirm-knob').isDisabled(),true);
    assert.equal(submissions,0);
    assert.equal(await confirm.evaluate(box=>box.validity.valueMissing),true);
    await confirm.check();
    assert.equal(await page.locator('.hold-confirm').isDisabled(),false);
    assert.equal(await page.locator('.drag-confirm-knob').isDisabled(),false);
    await page.locator('.hold-confirm').press('Enter');
    await page.getByRole('link',{name:'নতুন ট্যাবে লগইন করুন'}).waitFor();
    assert.equal(await amount.inputValue(),'১,২৫০');
    assert.equal(submissions,0);
    authenticated = true;
    await page.locator('.hold-confirm').press('Enter');
    await page.getByText('Saved').waitFor();
    assert.equal(submissions,1);
    await page.goto(origin+'/success');
    const notice = page.locator('.dynamic-island');
    assert.equal(await notice.locator('span').nth(1).textContent(),'জমা হয়েছে ৳১,২৫০ · রসিদ নং ১');
    assert.ok((await notice.boundingBox()).y < 60);
    await notice.waitFor({state:'detached',timeout:7000});
    assert.equal(await page.locator('.collection-success a').first().getAttribute('href'),'/print/receipt?id=1&from=desk');
    assert.equal(await page.locator('#amount').count(),0);
    assert.equal(await page.locator('.collection-success-icon').evaluate(node=>getComputedStyle(node).animationName),'receipt-pop');
    const dock = page.locator('.mobile-navigation-credit');
    assert.equal(await dock.locator('.mobile-tab').count(),4);
    const marker = () => dock.evaluate(el=>getComputedStyle(el,'::before').left);
    const initial = await marker();
    await dock.locator('summary.mobile-tab').click();
    await dock.locator('a[href="/loans"]').waitFor({timeout:2500});
    await page.waitForTimeout(400);
    assert.ok(parseFloat(await marker())>parseFloat(initial));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    assert.equal(await marker(),initial);
    await page.goto(origin+'/pin');
    for(const digit of ['1','2','erase','3','4','5','6'])await page.locator('[data-digit="'+digit+'"]').click({timeout:3000});
    assert.equal(await page.locator('[name=pin]').inputValue(),'1345');
    assert.equal(await page.locator('[name=new_pin]').inputValue(),'6');
    assert.equal(await page.locator('[name=pin]').getAttribute('type'),'password');
    await page.goto(origin+'/invalid');
    assert.equal(await page.locator('#amount').getAttribute('aria-describedby'),'amount-error');
    assert.equal(await page.locator('#amount').evaluate(node=>getComputedStyle(node).animationName),'field-shake');
    await page.goto(origin+'/dashboard');
    const timeline=page.locator('.staff-timeline');
    await page.getByRole('button',{name:'টাইমলাইন দেখুন'}).click();
    assert.equal(await timeline.evaluate(node=>node.matches(':popover-open')),true);
    await page.keyboard.press('Escape');
    assert.equal(await timeline.evaluate(node=>node.matches(':popover-open')),false);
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
  // The video dashboard shows cash, bank and today's collections. Paisa and
  // the member-count note must survive the count-up animation.
  const manager = session(officeDashboard('manager','2026-12-15',{
    display_name:'পরীক্ষা ম্যানেজার',has_photo:false,active_members:154,collected_members:10,
    total:'1250.55',savings_total:'42000',active_loans:12,outstanding:'5000',
    cash:'13000',bank:'42000',pending:0,new_members:0,loans:0,arrears_count:0,
    unassigned:0,opening_posted:true,incomplete:0,officers:[],recent:[],
    weekly:[{day:'2026-12-14',amount:1000},{day:'2026-12-15',amount:1250.55}],
  },'9','',true));
  const desk = session(collectionDeskPage('2026-12-15', {
    display_name:'পরীক্ষা অফিসার', has_photo:false, mobile:0, total:'0', members:1,
    officers:[{id:'7',role:'credit_officer',display_name:'পরীক্ষা অফিসার',members:1}],
    rows:[{id:'11',assignment_id:'21',officer_id:'7',officer_role:'credit_officer',officer_name:'পরীক্ষা অফিসার',full_name:'পরীক্ষার সদস্য',member_number:'TEST-1',joined_on:null,has_photo:false,loan_cycles:1,due:{number:1,count:12,amount:'500'},receipt_id:null,entry_source:null,installment_total:'0',savings_total:'0',eligible:true,receipt_cycle:null}],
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
      return response.end('<!doctype html><style>@view-transition{navigation:auto}</style>Saved');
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
      ['৳১৩,০০০','৳৪২,০০০','৳১,২৫০.৫৫']);
    assert.match(await page.locator('.dashboard-kpis dd > small').nth(2).textContent(),/১০ জন সদস্য/);
    assert.equal(await page.locator('.dashboard-tree').count(),0);

    await page.setViewportSize({width:390,height:900}); // keypad/hold are mobile-only by CSS
    await page.goto(origin+'/desk');
    assert.equal(await page.locator('.bn-keypad').count(),1,'Bengali keypad must render on the desk');
    assert.equal(await page.locator('.hold-confirm').count(),1,'hold-to-confirm must render on the desk');
    const field = page.locator('[data-collection-total]');
    await page.locator('.video-collection-members button').click();
    assert.equal(await field.evaluate(node=>document.activeElement===node),true);
    assert.equal(await page.locator('.collect-sheet-open').count(),0);
    assert.equal(await field.getAttribute('inputmode'),'none','native keyboard stays down while keypad is active');
    assert.equal(await page.locator('.keypad-wrap.is-active').count(),1);
    for (const key of ['৫','০','০']) {
      await page.getByRole('button',{name:key,exact:true}).click();
    }
    assert.equal(await field.inputValue(),'৫০০');
    // Allocation preview still splits: due ৫০০, so installment ৫০০, savings ০.
    assert.equal(await page.locator('[data-collection-part="installment"]').textContent(),'৳৫০০');
    assert.equal(await page.locator('[data-collection-part="savings"]').textContent(),'৳০');
    // Clearing the amount resets the vessel fill to zero.
    await field.fill('');
    assert.equal(await page.locator('[data-vessel="installment"]').evaluate(node=>node.style.getPropertyValue('--fill')),'0');
    await field.fill('৫০০');
    await page.getByRole('checkbox',{name:'আমি সদস্যকে কিস্তি/সঞ্চয়ের ভাগটি জানিয়েছি'}).check();
    assert.equal(await page.locator('.bn-keypad button').count(),12);
    assert.equal(await page.locator('.bn-keypad button',{hasText:'✓'}).count(),0);
    const hold = page.locator('.hold-confirm');
    const output = process.env.VIDYANIDHI_SCREENSHOTS;
    if (output) {
      await mkdir(output,{recursive:true});
      await field.evaluate(async node=>{
        await document.fonts.ready;
        window.scrollTo({top:node.getBoundingClientRect().top+scrollY-265,behavior:'instant'});
      });
      await page.screenshot({path:join(output,'credit-officer-desk-keypad-test.png'),animations:'disabled'});
    }
    const pointer = {pointerId:1,pointerType:'touch',isPrimary:true,button:0};
    assert.equal(await hold.isVisible(),true);
    await hold.dispatchEvent('pointerdown',pointer);
    await hold.dispatchEvent('pointerup',pointer);
    await hold.dispatchEvent('click',{detail:1});
    assert.equal(submissions,0,'single tap must not post');
    await hold.dispatchEvent('pointerdown',pointer);
    await hold.dispatchEvent('pointercancel',pointer);
    await page.waitForTimeout(1050);
    assert.equal(submissions,0,'pointercancel must cancel hold-confirm');
    await hold.dispatchEvent('pointerdown',pointer);
    await field.fill('৬০০');
    await page.getByRole('checkbox',{name:'আমি সদস্যকে কিস্তি/সঞ্চয়ের ভাগটি জানিয়েছি'}).check();
    await page.waitForTimeout(1100);
    assert.equal(submissions,0,'changing the amount must cancel a pending hold');
    await field.fill('৫০০');
    await page.getByRole('checkbox',{name:'আমি সদস্যকে কিস্তি/সঞ্চয়ের ভাগটি জানিয়েছি'}).check();
    await hold.dispatchEvent('pointerdown',pointer);
    assert.equal(await hold.evaluate(el=>el.classList.contains('holding')),true);
    await page.waitForTimeout(700);
    assert.equal(submissions,0,'the hold must last a full second');
    await page.getByText('Saved').waitFor({timeout:5000});
    assert.equal(submissions,1,'holding the button must submit the collection form exactly once');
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
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await page.waitForFunction(() => {
      const nav = document.querySelector('.directory-segments.liquid-tabs');
      const pill = nav?.querySelector('.liquid-pill')?.getBoundingClientRect();
      const active = nav?.querySelector('[aria-current]')?.getBoundingClientRect();
      return pill && active && Math.abs(pill.x - active.x) <= 2 && Math.abs(pill.y - active.y) <= 2
        && getComputedStyle(nav.querySelector('.liquid-pill')).opacity === '1';
    }, undefined, {timeout:5000});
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
    // Root smooth scrolling would keep animating after Playwright's own
    // scroll-into-view and slide the tab out from under the pointer.
    await page.evaluate(() => { document.documentElement.style.scrollBehavior = 'auto';
      document.querySelector('.directory-segments.liquid-tabs').scrollIntoView({block:'center'}); });
    await page.locator('.directory-segments.liquid-tabs a').first().hover();
    await page.waitForFunction(() => {
      const nav = document.querySelector('.directory-segments.liquid-tabs');
      const pill = nav.querySelector('.liquid-pill').getBoundingClientRect();
      const r = nav.querySelector('a').getBoundingClientRect();
      return Math.abs(pill.y-r.y) <= 2 && Math.abs(pill.x-r.x) <= 2;
    }, undefined, {timeout:3000}).catch(() => {});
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
    {page:1,filters:{},officers:[],operator:{},accountId:'7',qrReady:false,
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
    if (request.method === 'POST') { submissions++; return response.end('<!doctype html><style>@view-transition{navigation:auto}</style>Saved'); }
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

    // Observe the actual animation even if page load takes longer than its duration.
    await page.addInitScript(()=>{
      const animate=Element.prototype.animate;
      Element.prototype.animate=function(...args){
        const animation=animate.apply(this,args);
        if(this.dataset.motion==='flip-target')window.profileFlip=animation.effect.getKeyframes();
        return animation;
      };
    });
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
      () => window.profileFlip?.[0].transform.includes('translate') && window.profileFlip.at(-1).transform==='none'), 'profile identity must FLIP in');

    await page.goto(origin+'/members');
    await page.locator('tr[data-profile-href]').first().locator('td[data-label="সঞ্চয় স্থিতি"]').click();
    await page.waitForURL('**/members/profile?id=1');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('vn-flip')), null);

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
    const cancelTrack = await page.locator('.drag-confirm').boundingBox();
    const cancelKnob = await knob.boundingBox();
    await page.mouse.move(cancelKnob.x + cancelKnob.width/2, cancelKnob.y + cancelKnob.height/2);
    await page.mouse.down();
    await page.mouse.move(cancelTrack.x + cancelTrack.width - 10, cancelKnob.y + cancelKnob.height/2, {steps:8});
    await knob.dispatchEvent('pointercancel',{pointerId:1,pointerType:'mouse',isPrimary:true});
    await page.mouse.up();
    assert.equal(submissions, 0, 'cancelling a full drag must leave the collection unsaved');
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
    await page.locator('.drag-confirm').scrollIntoViewIfNeeded();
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

test('review batch: dock range, no-JS tabs, Alt+O, draft isolation, auto-lock, cashbook live, QR sync', {skip:!process.env.VIDYANIDHI_BROWSER_TEST}, async () => {
  const { chromium } = await import('playwright');
  const session = (html, id='7', shared=false, email='officer@example.com') => html
    .replace('name="office-session" content=""','name="office-session" content="'+id+':1800000"')
    .replace('</head>','<meta name="office-draft-key" content="'+Buffer.alloc(32,Number(id)).toString('base64')+'"></head>')
    .replace('data-shared-pc=""','data-shared-pc="'+(shared?'1':'0')+'"')
    .replace('data-lock-email=""','data-lock-email="'+email+'"');
  const roster = [
    {id:'1',name:'অ্যাডমিন এক',email:'admin@example.com',role:'admin',has_photo:false},
    {id:'9',name:'ম্যানেজার দুই',email:'manager@example.com',role:'manager',has_photo:false},
    {id:'7',name:'অফিসার তিন',email:'officer@example.com',role:'credit_officer',has_photo:false},
  ];
  const dashboard = session(officeDashboard('manager','2026-12-15',{
    display_name:'ম্যানেজার দুই',has_photo:false,active_members:10,collected_members:1,
    total:'0',savings_total:'0',active_loans:0,outstanding:'0',cash:null,bank:null,
    pending:0,new_members:0,loans:0,arrears_count:0,unassigned:0,opening_posted:true,
    incomplete:0,officers:[],recent:[],weekly:[{day:'2026-12-15',amount:0}],roster,
  },'9','',true),'9',true,'manager@example.com');
  const row = (id,name) => ({id,assignment_id:String(Number(id)+10),officer_id:'7',officer_role:'credit_officer',
    officer_name:'অফিসার তিন',full_name:name,member_number:'TEST-'+id,joined_on:null,has_photo:false,
    loan_cycles:1,due:{number:1,count:12,amount:'500'},receipt_id:null,entry_source:null,
    installment_total:'0',savings_total:'0',eligible:true,receipt_cycle:null});
  const desk = session(collectionDeskPage('2026-12-15',{
    display_name:'অফিসার তিন',has_photo:false,mobile:0,total:'0',members:2,
    officers:[{id:'7',role:'credit_officer',display_name:'অফিসার তিন',members:2}],
    rows:[row('11','পরীক্ষার সদস্য এক'),row('12','পরীক্ষার সদস্য দুই')],
  },{role:'credit_officer',canCollect:true,sharedPc:true},'7',
  {today:'2026-12-15',officer:'',term:'',device:'mobile',notice:''}),'7',true);
  const profile = session(collectionPage({id:'11',assignment_id:'21',full_name:'পরীক্ষার সদস্য এক',
    member_number:'TEST-11',installment_due:'500',operator_id:'7',operator_name:'অফিসার তিন',operator_photo:false},
    [],undefined,'',false,'credit_officer'),'7',true);
  const otherDesk=desk.replace('content="7:1800000"','content="9:1800000"')
    .replace(Buffer.alloc(32,7).toString('base64'),Buffer.alloc(32,9).toString('base64'));
  const dailySheet=session(dailyReportPage('2026-12-15',{total:'100.25',count:'2',installment_total:'80',savings_total:'20.25',
    officers:[{email:'রহিমা',role:'manager',count:'2',total:'100.25',installment_total:'80',savings_total:'20.25'}],receipts:[]},'manager'));
  const cashbook = session(cashbookPage('2026-12-15',{opening:'200.00',received:'1500.00',paid:'700.00',
    closing:'1000.00',counted:null,pending:0,accounts:[],recent:[],more:false,debit:'1000.00',credit:'1000.00'},'admin'),'1',true,'admin@example.com');
  const transfer = {kind:'member',id:'11',expires:Date.now()+300000,phoneSeen:false};
  const assets = new Map([
    ['/assets/app.css',['text/css',await readFile(new URL('../assets/app.css',import.meta.url))]],
    ['/assets/fonts/noto-sans-bengali-v33.woff2',['font/woff2',await readFile(new URL('../assets/fonts/noto-sans-bengali-v33.woff2',import.meta.url))]],
    ['/assets/vidyanidhi-seal.png',['image/png',logoBytes]],
  ]);
  let lockHits = 0, logoutHits = 0;
  const host = createServer(async (request,response) => {
    const url = new URL(request.url,'http://localhost');
    const path = url.pathname;
    const html = body => response.writeHead(200,{'content-type':'text/html; charset=utf-8',
      'content-security-policy':workspaceSecurityPolicy()}).end(body);
    if (path === '/office/session') return response.writeHead(200,{'content-type':'application/json'}).end('{"remaining":1800000}');
    if(path==='/office/unlock'){
      let data='';
      for await(const chunk of request)data+=chunk;
      const form=new URLSearchParams(data);
      const ok=form.get('pin')==='1234'&&form.get('challenge')==='test-only';
      return response.writeHead(ok?200:403,{'content-type':'application/json'}).end(JSON.stringify({ok,error:'PIN ভুল'}));
    }
    if (path === '/office/lock') { lockHits++; return response.writeHead(200,{'content-type':'application/json'})
      .end(JSON.stringify({challenge:'test-only',login:'/login?email=officer%40example.com'})); }
    if (path === '/logout') {
      logoutHits++;
      return response.writeHead(303,{location:'/login?email='+encodeURIComponent(url.searchParams.get('next_email')||'')+'&switch=1'}).end();
    }
    if (path === '/login') return html(loginPage('','','',url.searchParams.get('email')||''));
    const asset = assets.get(path);
    if (asset) return response.writeHead(200,{'content-type':asset[0]}).end(asset[1]);
    if (path === '/photo-transfer/status') {
      if (transfer.expires <= Date.now()) return response.writeHead(404).end('');
      return response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
        hasFront:Boolean(transfer.photo),hasBack:Boolean(transfer.back),
        ready:Boolean(transfer.photo && (transfer.kind!=='nid' || transfer.back)),
        phoneSeen:transfer.phoneSeen,progress:photoTransferProgress(transfer),
        expiresAt:transfer.expires,remaining:Math.max(0,transfer.expires-Date.now())}));
    }
    if (path === '/photo-transfer/image') return transfer.photo
      ? response.writeHead(200,{'content-type':transfer.type}).end(transfer.photo)
      : response.writeHead(404).end('');
    if (path === '/photo-transfer/qr') return response.writeHead(200,{'content-type':'image/png'}).end(logoBytes);
    if (path === '/photo-transfer/phone') {
      transfer.phoneSeen = true;
      if (request.method === 'GET') return html(phonePhotoPage(false,'front','/photo-transfer/phone?key=test'));
      const {photo,type,status} = await readProfilePhoto(request);
      if (status) return response.writeHead(status,{'content-type':'text/html; charset=utf-8'})
        .end('<p>৫০০ কিলোবাইট এর মধ্যে JPG বা PNG ছবি দিন।</p><a href="/photo-transfer/phone?key=test">আবার চেষ্টা করুন</a>');
      transfer.photo = photo; transfer.type = type;
      transfer.expires = Math.min(Date.now() + 600000, transfer.expires + 300000);
      return html('<img class="phone-thumb" src="/photo-transfer/image?key=test" alt="পাঠানো ছবি" width="160"><p>ছবি পাঠানো হয়েছে।</p>');
    }
    if (path === '/qr') return html(session(photoTransferDesktopPage(transfer,'test'),'7',true));
    if (path === '/other-desk') return html(otherDesk);
    if (request.method === 'POST') return response.end('<!doctype html><style>@view-transition{navigation:auto}</style>Saved');
    if(path==='/shift')return html(desk.replace('7:1800000','7:28800000:shift'));
    if(path==='/warning')return html(desk.replace('7:1800000','7:59000'));
    if (path === '/desk-lock') return html(desk.replace('data-lock-idle-ms="900000"','data-lock-idle-ms="1800"'));
    return html(path==='/dashboard'?dashboard:path==='/desk'?desk:path==='/profile'?profile
      :path==='/daily-sheet'?dailySheet:path==='/cashbook'?cashbook:dashboard);
  });
  const browser = await chromium.launch({executablePath:process.env.VIDYANIDHI_CHROME||undefined});
  host.listen(0,'127.0.0.1');
  await once(host,'listening');
  try {
    const origin = 'http://127.0.0.1:' + host.address().port;
    const page = await browser.newPage({viewport:{width:800,height:900}});
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));

    // 721–900px keeps a navigation: dock visible, sidebar hidden.
    let alerts={'alert-new-members':2,'alert-loans':1,'alert-arrears':7};
    await page.route('**/office/alert-counts',route=>route.fulfill({status:alerts?200:503,json:alerts||{}}));
    await page.goto(origin+'/dashboard');
    assert.equal(await page.locator('.mobile-navigation').isVisible(), true, 'dock at 800px');
    assert.equal(await page.locator('.desktop-navigation').isVisible(), false, 'sidebar hidden at 800px');
    await page.setViewportSize({width:1366,height:900});
    assert.equal(await page.locator('.desktop-navigation').isVisible(), true, 'sidebar at 1366px');
    assert.equal(await page.locator('.mobile-navigation').isVisible(), false, 'dock hidden at 1366px');

    const bell=page.locator('.topbar-bell');
    await page.locator('.topbar-alert-count').waitFor({state:'visible'});
    assert.equal(await page.locator('.topbar-alert-count').textContent(),'১০');
    alerts={};
    await bell.click();
    await page.locator('.topbar-alert-empty').waitFor({state:'visible',timeout:4000});
    await page.keyboard.press('Escape');
    assert.ok(await page.locator('.topbar-alert-panel').isHidden());
    await page.setViewportSize({width:390,height:844});
    alerts={'alert-new-members':3};
    await bell.click();
    const fresh=page.locator('.topbar-alert-panel a[href="/members?today=1"]');
    await fresh.waitFor({state:'visible',timeout:4000});
    assert.equal(await fresh.locator('span').textContent(),'৩');
    const box=await page.locator('.topbar-alert-panel').boundingBox();
    assert.ok(box.x>=0&&box.x+box.width<=390);
    await page.keyboard.press('Escape');
    alerts=null;
    await bell.click();
    await page.locator('.alert-error').waitFor({state:'visible',timeout:4000});
    await page.mouse.click(5,500);
    assert.ok(await page.locator('.topbar-alert-panel').isHidden());
    alerts={};
    await page.setViewportSize({width:1366,height:900});

    // Officer panel + Alt+O focuses another officer, never while typing.
    assert.equal(await page.locator('[data-officer-switch]').count(), 2);
    assert.equal(await page.locator('[data-switch-id="1"]').count(), 0);
    assert.match(await page.locator('[aria-current="true"]').first().textContent(), /এখন সক্রিয়/);
    await page.evaluate(() => { document.body.insertAdjacentHTML('beforeend','<input id="typing">'); });
    await page.locator('#typing').focus();
    await page.keyboard.press('Alt+o');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'typing', 'Alt+O must not hijack typing');
    await page.locator('h1').first().click();
    await page.keyboard.press('Alt+o');
    assert.equal(await page.locator('.officer-switch-dialog').isVisible(),true);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.switchId), '9');
    const modal=await page.locator('.officer-switch-dialog').boundingBox();
    const center=await page.locator('[data-switch-position="0"]').boundingBox();
    assert.ok(Math.abs(modal.y)<2 && Math.abs(modal.height-900)<2,'picker covers the viewport');
    assert.ok(Math.abs(center.x+center.width/2-683)<3 && center.y<350,'selected card stays centered near the top');
    if (process.env.VIDYANIDHI_SCREENSHOTS) {
      await mkdir(process.env.VIDYANIDHI_SCREENSHOTS,{recursive:true});
      await page.screenshot({path:join(process.env.VIDYANIDHI_SCREENSHOTS,'officer-switch-test.png'),animations:'disabled'});
    }
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.switchId), '7');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.officer-switch-dialog').isVisible(),false);

    // The same member's draft survives reload and a different officer's login.
    await page.setViewportSize({width:390,height:844});
    await page.goto(origin+'/desk');
    const fields = page.locator('[data-collection-total]');
    await fields.nth(0).focus();
    assert.equal(await page.locator('.keypad-wrap.is-active').count(), 1, 'one keypad at a time');
    await fields.nth(0).fill('৭০০');
    await page.locator('.video-collection-members button').nth(1).click();
    await fields.nth(1).focus();
    assert.equal(await page.locator('.keypad-wrap.is-active').count(), 1);
    assert.equal(await fields.nth(0).getAttribute('inputmode'), 'decimal');
    await page.waitForFunction(() => !!sessionStorage.getItem('vn-sealed-draft:7:11'));
    assert.equal(await page.evaluate(() => sessionStorage.getItem('vn-draft:7:11')),null);
    await page.reload();
    await page.waitForFunction(() => document.querySelector('[data-collection-total]').value==='৭০০');
    assert.equal(await fields.nth(0).inputValue(), '৭০০', 'same officer restores draft after reload');
    await page.goto(origin+'/other-desk');
    assert.notEqual(await fields.nth(0).inputValue(),'৭০০','another officer cannot restore the amount');
    // Profile collection page has keypad+hold and operator identity.
    await page.goto(origin+'/profile');
    assert.match(await page.locator('.collection-operator').textContent(), /অফিসার তিন/);
    await page.locator('#amount').focus();
    assert.equal(await page.locator('.keypad-wrap.is-active .bn-keypad').isVisible(), true);
    assert.equal(await page.locator('#amount').getAttribute('inputmode'), 'none');
    await page.locator('#amount').fill('৭০০');
    await page.locator('h1').click();
    await page.keyboard.press('Alt+o');
    const draftPrompt=page.getByRole('dialog',{name:'সংরক্ষণ হয়নি এমন লেখা আছে'});
    await draftPrompt.getByRole('button',{name:'ফিরে যান'}).click();
    assert.equal(await draftPrompt.isVisible(),false);
    assert.equal(await page.locator('#amount').inputValue(),'৭০০');
    assert.equal(logoutHits,0);
    // Closing the picker keeps the session; continuing opens sign-in with the draft retained.
    await page.goto(origin+'/dashboard');
    await page.keyboard.press('Alt+o');
    await page.keyboard.press('Escape');
    assert.equal(logoutHits, 0, 'cancelled switch does not log out');
    await page.keyboard.press('Alt+o');
    await page.locator('dialog.officer-switch-dialog[open] [data-switch-id="9"]:focus').waitFor();
    await page.keyboard.press('ArrowLeft');
    const selected=page.locator('[data-switch-position="0"] [data-switch-id="7"]');
    await selected.waitFor();
    await selected.evaluate(el=>Promise.all(el.closest('dialog').getAnimations({subtree:true})
      .filter(a=>Number.isFinite(a.effect.getComputedTiming().endTime)).map(a=>a.finished.catch(()=>{}))));
    await Promise.all([page.waitForURL(/\/login\?.*switch=1/), selected.click()]);
    assert.equal(await page.locator('#email').inputValue(), 'officer@example.com', 'switch prefills that officer email');
    assert.ok(await page.evaluate(() => sessionStorage.getItem('vn-sealed-draft:7:11')));
    await page.goto(origin+'/desk');
    await page.waitForFunction(() => document.querySelector('[data-collection-total]').value==='৭০০');

    await page.goto(origin+'/warning');
    assert.equal(await page.locator('body').getAttribute('data-lock-idle-ms'),'900000');
    const ring=page.locator('.session-notice:not(.idle-warning) .session-ring');
    await ring.waitFor({timeout:3000});
    const before=await ring.textContent();
    await page.waitForTimeout(1100);
    assert.notEqual(await ring.textContent(),before);
    assert.ok(await page.locator('.session-notice:not(.idle-warning) a').isVisible());
    const timed=await browser.newContext();
    const peer=await timed.newPage();
    const clockTime=Date.now()+5000;
    await peer.clock.install({time:clockTime});
    await peer.goto(origin+'/shift');
    await peer.clock.fastForward(841000);
    await peer.locator('.idle-warning').waitFor({timeout:3000});
    assert.match(await peer.locator('.idle-warning .session-ring').textContent(),/^[০-৯]:[০-৯]{2}$/);
    await peer.emulateMedia({media:'print'});
    assert.ok(await peer.locator('.idle-warning').isHidden());
    await peer.emulateMedia({media:'screen'});
    await peer.locator('.idle-warning button').click();
    await peer.locator('.idle-warning').waitFor({state:'hidden',timeout:3000});
    await peer.clock.fastForward(841000);
    await peer.locator('.idle-warning').waitFor({timeout:3000});
    const activityTab=await timed.newPage();

    await activityTab.goto(origin+'/shift');
    await activityTab.keyboard.press('Tab');
    await peer.locator('.idle-warning').waitFor({state:'hidden',timeout:4000});
    await activityTab.close();
    const hitsBeforeIdle=lockHits;
    await peer.clock.fastForward(901000);
    await peer.locator('dialog.idle-lock:modal').waitFor({timeout:3000});
    await peer.locator('.idle-lock input').waitFor({timeout:3000});
    assert.ok(lockHits>hitsBeforeIdle);
    await timed.close();
    await page.goto(origin+'/desk-lock');
    const unfinished=page.locator('[data-collection-total]').first();
    await unfinished.fill('৭২৫');
    const pin=page.locator('.idle-lock input');
    await pin.waitFor({timeout:7000});
    assert.ok(lockHits>=1);
    await page.keyboard.press('Escape');
    assert.ok(await page.locator('dialog.idle-lock').evaluate(el=>el.matches(':modal')));
    await page.emulateMedia({media:'print'});
    assert.ok(await unfinished.isHidden());
    await page.emulateMedia({media:'screen'});
    await pin.fill('0000');
    assert.equal(await page.locator('.idle-lock .pin-dots i.on').count(),4);
    await pin.press('Enter');
    await page.locator('.idle-lock [role=status]').filter({hasText:'PIN ভুল'}).waitFor({timeout:3000});
    assert.equal(await page.locator('.idle-lock .pin-dots i.on').count(),0);
    await pin.fill('1234');
    await pin.press('Enter');
    await pin.waitFor({state:'detached',timeout:3500});
    assert.equal(await unfinished.inputValue(),'৭২৫');
    assert.equal(page.url(),origin+'/desk-lock');
    const mismatch=route=>route.fulfill({status:409,json:{error:'account'}});
    await page.route('**/office/session*',mismatch);
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    const back=page.locator('.idle-lock button[type=button]');
    await back.click({timeout:3000});
    await page.locator('.idle-lock [role=status]').filter({hasText:'যাচাই করা যায়নি'}).waitFor({timeout:3000});
    assert.equal(await page.locator('dialog.idle-lock:modal').count(),1);
    await page.unroute('**/office/session*',mismatch);
    await back.click();
    await back.waitFor({state:'detached',timeout:3000});
    assert.equal(await unfinished.inputValue(),'৭২৫');

    // Cashbook live diff + tilt.
    await page.setViewportSize({width:1366,height:900});
    await page.goto(origin+'/daily-sheet');
    assert.equal(await page.locator('.report-sheet tbody tr').count(),1);
    assert.equal(await page.locator('.report-view-tabs a').nth(1).getAttribute('href'),'/reports/cashbook?day=2026-12-15&view=ledger');
    assert.equal(await page.locator('.report-view-tabs a').nth(2).getAttribute('href'),'/reports/loan-arrears?day=2026-12-15');
    await page.emulateMedia({media:'print'});
    assert.ok(await page.locator('.report-sheet tfoot').isVisible());
    assert.match(await page.locator('.report-sheet').innerText(),/১৫ ডিসেম্বর,? ২০২৬[\s\S]*৳১০০\.২৫/);
    assert.ok(await page.locator('.report-audit-filters').isHidden());
    await page.emulateMedia({media:'screen'});
    await page.goto(origin+'/cashbook');
    const pan=page.locator('[data-counted-out]');
    const closeDay=page.locator('#close-day-submit');
    assert.match(await pan.textContent(),/১,৭০০/);
    await page.locator('#counted-cash').fill('১০,০০');
    assert.ok(await closeDay.isDisabled());
    assert.equal(await pan.textContent(),'—');
    await page.locator('#counted-cash').fill('৯০০');
    assert.match(await pan.textContent(),/১,৬০০/);
    assert.ok(await closeDay.isDisabled());
    assert.match(await page.locator('[data-scale-diff]').textContent(), /পার্থক্য ৳১০০ · গোনা নগদ কম/);
    assert.match(await page.locator('.scale-beam').evaluate(node=>node.style.getPropertyValue('--tilt')), /^-0\.8/);
    await page.locator('#counted-cash').fill('১,০০০.০০');
    assert.ok(await closeDay.isEnabled());
    assert.equal(await page.locator('.balance-scale').getAttribute('data-balanced'),'1');
    assert.match(await pan.textContent(),/১,৭০০/);
    assert.match(await page.locator('[data-scale-diff]').textContent(), /মিলেছে · পার্থক্য ৳০/);

    const bookDate=page.locator('#cashbook-day');
    await bookDate.fill('2026-12-14');
    assert.ok(await closeDay.isDisabled());
    assert.match(await page.locator('#cash-count-hint').textContent(),/তারিখ বদলেছে/);
    await bookDate.fill('2026-12-15');
    assert.ok(await closeDay.isEnabled());
    await page.locator('.cash-day-form').evaluate(form=>form.addEventListener('submit',event=>event.preventDefault()));
    await closeDay.click();
    assert.ok(await closeDay.isDisabled());
    const sharedContext=await browser.newContext();
    const logoutTab=await sharedContext.newPage();
    const sibling=await sharedContext.newPage();
    await Promise.all([logoutTab,sibling].map(tab=>tab.goto(origin+'/dashboard')));
    let refuse=true;
    await logoutTab.goto(origin+'/dashboard?second=1');
    await logoutTab.route('**/logout',route=>route.fulfill({status:refuse?503:204}));
    await logoutTab.evaluate(()=>sessionStorage.setItem('vn-test-draft','kept'));
    await logoutTab.locator('.topbar-bell').click();
    const logoutButton=logoutTab.locator('.topbar-alert-panel button');
    await logoutButton.click();
    await logoutTab.getByText(/লগ আউট নিশ্চিত করা যায়নি/).waitFor({timeout:4000});
    assert.equal(await logoutTab.evaluate(()=>sessionStorage.getItem('vn-test-draft')),'kept');
    refuse=false;
    await logoutButton.click();
    await logoutTab.locator('.logout-finale[open]').waitFor({timeout:5000});
    await sibling.waitForURL(origin+'/login',{timeout:5000});
    assert.equal(await logoutTab.evaluate(()=>sessionStorage.getItem('vn-test-draft')),null);
    await logoutTab.locator('.logout-finale button').click();
    assert.ok(await logoutTab.locator('#email').isVisible());
    // A network history restore gets the same login redirect as the revoked DB session.
    await logoutTab.route('**/dashboard',route=>route.fulfill({status:303,headers:{location:'/login'}}));
    await logoutTab.goBack();
    await logoutTab.waitForURL(origin+'/login',{timeout:5000});
    assert.ok(await logoutTab.locator('#email').isVisible());
    assert.equal(await logoutTab.locator('.topbar-alert-menu').count(),0);
    await sharedContext.close();
    // QR synthetic sync: phone upload -> desktop preview.
    await page.close();
    const desktop = await browser.newPage({viewport:{width:390,height:844}});
    await desktop.goto(origin+'/qr');
    let previewNavigations = 0;
    const countPreviewNavigation = frame => {
      if(frame===desktop.mainFrame())previewNavigations++;
    };
    desktop.on('framenavigated',countPreviewNavigation);
    assert.equal(await desktop.locator('.qr-progress i').evaluate(node=>node.style.width), '0%');
    const phone = await browser.newPage({viewport:{width:390,height:844}});
    await phone.goto(origin+'/photo-transfer/phone?key=test');
    assert.equal(await phone.locator('#phone-send').isDisabled(), true);
    // 1x1 synthetic PNG through the gallery path; canvas re-encodes to JPEG.
    const png = logoBytes; // synthetic stand-in photo (real PNG bytes)
    await phone.locator('#phone-gallery').setInputFiles({name:'synthetic.png',mimeType:'image/png',buffer:png});
    await phone.locator('#phone-preview').waitFor({state:'visible'});
    assert.equal(await phone.locator('#phone-send').isDisabled(), false);
    await phone.locator('#phone-retake').click();
    assert.equal(await phone.locator('#phone-send').isDisabled(), true, 'retake resets the form');
    await phone.locator('#phone-gallery').setInputFiles({name:'synthetic.png',mimeType:'image/png',buffer:png});
    await phone.locator('#phone-send').click();
    await phone.getByText('ছবি পাঠানো হয়েছে।').waitFor();
    assert.equal(await phone.locator('.phone-thumb').count(), 1, 'success page shows thumbnail');
    await desktop.locator('.qr-preview img').waitFor({timeout:8000});
    assert.match(await desktop.locator('body').textContent(), /আবার তুলুন \(নতুন QR\)/);
    assert.equal(previewNavigations,0,'the image arrives without navigating the desktop');
    desktop.off('framenavigated',countPreviewNavigation);
    // Wrong type upload is rejected with a retry link.
    const wrong = await phone.evaluate(async () => {
      const body = new FormData();
      body.append('photo', new File(['not an image'],'x.txt',{type:'text/plain'}));
      const response = await fetch('/photo-transfer/phone?key=test',{method:'POST',body});
      return {status:response.status, text:await response.text()};
    });
    assert.equal(wrong.status, 400);
    assert.match(wrong.text, /আবার চেষ্টা করুন/);
    // Expiry: status stops, desktop says the QR is no longer active.
    transfer.photo = null; transfer.phoneSeen = false; transfer.expires = Date.now() - 1000;
    await desktop.goto(origin+'/qr');
    await desktop.waitForFunction(() => /QR আর সক্রিয় নেই|মেয়াদ শেষ/.test(document.getElementById('qr-sync-status')?.textContent||''), null, {timeout:8000});
    // The desktop NID studio keeps both previews visible before OCR.
    Object.assign(transfer,{kind:'nid',expires:Date.now()+300000,phoneSeen:false});
    await desktop.setViewportSize({width:1366,height:900});
    await desktop.goto(origin+'/qr');
    desktop.on('framenavigated',countPreviewNavigation);
    await desktop.locator('.screenshot-sidebar [data-simple="members"][aria-current="page"]').waitFor();
    assert.equal(await desktop.locator('.screenshot-sidebar a[href="/members/nid"]').count(),0);
    await desktop.locator('.qr-phone-camera img').waitFor();
    await desktop.setViewportSize({width:1366,height:633});
    for (const selector of ['.qr-studio-code','.qr-phone-screen']) {
      const box=await desktop.locator(selector).boundingBox();
      assert.ok(box.y>=0 && box.y+box.height<=633,selector+' bottom '+(box.y+box.height));
    }
    await desktop.setViewportSize({width:1366,height:900});
    Object.assign(transfer,{photo:png,phoneSeen:true});
    await desktop.getByAltText('NID-এর সামনের ছবি').waitFor();
    await desktop.getByText('পেছনের ছবির অপেক্ষায়').waitFor();
    transfer.back=png;
    await desktop.getByAltText('NID-এর পেছনের ছবি').waitFor();
    assert.equal(await desktop.locator('.qr-studio-preview .qr-preview img:visible').count(),2);
    assert.equal(await desktop.getByRole('button',{name:'তথ্য পড়ুন'}).count(),1);
    assert.equal(previewNavigations,0,'both NID sides arrive without navigating the desktop');
    await phone.close(); await desktop.close();

    // Reduced motion: keep the one-second hold without the animation; touch targets are 44px.
    const reduced = await browser.newContext({reducedMotion:'reduce', viewport:{width:390,height:844}});
    const reducedPage = await reduced.newPage();
    await reducedPage.goto(origin+'/profile');
    await reducedPage.locator('#amount').focus();
    const reducedHold = reducedPage.locator('.hold-confirm');
    await reducedPage.locator('#amount').fill('৫০০');
    await reducedHold.click();
    assert.equal(reducedPage.url(),origin+'/profile');
    await reducedHold.dispatchEvent('pointerdown',{pointerId:1,isPrimary:true,button:0});
    assert.equal(await reducedHold.evaluate(el=>getComputedStyle(el).animationName),'none');
    await reducedPage.waitForURL(/\/members\/collection/,{timeout:5000});
    await reducedPage.goto(origin+'/dashboard');
    const targetHeight = await reducedPage.evaluate(() => {
      const nav = document.createElement('nav');
      nav.className = 'directory-segments';
      nav.innerHTML = '<a href="#" aria-current="true">সবাই</a>';
      document.body.append(nav);
      return nav.querySelector('a').getBoundingClientRect().height;
    });
    assert.ok(targetHeight >= 44, 'directory tab touch target is at least 44px');
    await reduced.close();

    // No-JS member tab stays readable (not white on transparent).
    const noJs = await browser.newContext({javaScriptEnabled:false, viewport:{width:390,height:844}});
    const noJsPage = await noJs.newPage();
    await noJsPage.goto(origin+'/dashboard');
    const tabStyle = await noJsPage.evaluate(() => {
      const nav = document.createElement('nav');
      nav.className = 'member-tabs liquid-tabs';
      nav.innerHTML = '<a href="#" aria-current="true">সবাই</a><a href="#">বকেয়া</a>';
      document.body.append(nav);
      const style = getComputedStyle(nav.querySelector('[aria-current]'));
      return {color:style.color, background:style.backgroundColor, image:style.backgroundImage};
    });
    assert.ok(tabStyle.color !== 'rgb(255, 255, 255)' || tabStyle.image.includes('gradient'),
      'no-JS active tab must not be white text on a transparent background');
    await noJs.close();
    assert.deepEqual(errors, []);

  } finally { await browser.close(); await new Promise(resolve=>host.close(resolve)); }
});

test('M3 ring + tab VT names and M8 swipe sheet (keyboard, touch-drag, reduced, no-JS, CSP)', {skip:!process.env.VIDYANIDHI_BROWSER_TEST}, async () => {
  const { chromium } = await import('playwright');
  const session = html => html.replace('name="office-session" content=""','name="office-session" content="7:1800000"');
  const row = id => ({id:String(id),total_count:2,has_photo:false,full_name:'সদস্য '+id,
    member_number:'TEST-'+id,mobile_prefix:'',officer_name:'পরীক্ষা অফিসার',officer_role:'credit_officer',
    officer_id:'7',status:'active',loan_state:'regular',loan_cycles:1,installments:12,
    paid_installments:3,late_installments:0,savings_balance:'1000',registered_by:'7'});
  const members = session(renderMemberDirectory([row(1),row(2)],
    {role:'credit_officer',canRegister:false,canAssign:false,canCollect:true,canEdit:false,sharedPc:false,photoSync:false},
    {page:1,filters:{},officers:[],operator:{},accountId:'7',qrReady:false,
     tabCounts:{all:2,regular:2,overdue:0,no_loan:0,incomplete:0}}));
  const profile = session(renderWorkspace('সদস্য প্রোফাইল','members','credit_officer',
    profileRingPanel({paidInstallments:3,totalInstallments:12,savingsLabel:'৳১,০০০'})+
    '<nav class="member-profile-tabs" data-vt="member-profile-tabs"><a href="/members/profile" aria-current="page">লেনদেন</a><a href="/members/profile?tab=cycles">ঋণ চক্র</a></nav>',
    {directory:{action:''}}));
  const pages = new Map([['/members',members],['/members/profile',profile]]);
  const assets = new Map([
    ['/assets/app.css',['text/css',await readFile(new URL('../assets/app.css',import.meta.url))]],
    ['/assets/fonts/noto-sans-bengali-v33.woff2',['font/woff2',await readFile(new URL('../assets/fonts/noto-sans-bengali-v33.woff2',import.meta.url))]],
    ['/assets/vidyanidhi-seal.png',['image/png',logoBytes]],
  ]);
  const host = createServer((request,response) => {
    const path = new URL(request.url,'http://localhost').pathname;
    if (path === '/office/session' || path === '/office/alert-counts')
      return response.writeHead(200,{'content-type':'application/json'}).end('{"remaining":1800000}');
    const asset = assets.get(path);
    if (asset) return response.writeHead(200,{'content-type':asset[0]}).end(asset[1]);
    response.writeHead(200,{'content-type':'text/html; charset=utf-8',
      'content-security-policy':workspaceSecurityPolicy()}).end(pages.get(path) || members);
  });
  const browser = await chromium.launch({executablePath:process.env.VIDYANIDHI_CHROME||undefined});
  host.listen(0,'127.0.0.1'); await once(host,'listening');
  const origin='http://127.0.0.1:'+host.address().port;
  try {
    const errors=[];
    const page = await browser.newPage({viewport:{width:390,height:844}, hasTouch:true, isMobile:true});
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type()==='error' && /Content Security Policy/i.test(m.text())) errors.push(m.text()); });
    await page.goto(origin+'/members/profile');
    assert.equal(await page.locator('.profile-ring').getAttribute('aria-label'),
      'কিস্তি ৩/১২ পরিশোধিত। মোট সঞ্চয় ৳১,০০০');
    assert.equal(await page.locator('.profile-ring-value').evaluate(n=>getComputedStyle(n).animationName),
      'profile-ring-fill');
    assert.equal(await page.locator('[data-vt="member-profile-tabs"] a[aria-current]')
      .evaluate(n=>getComputedStyle(n).viewTransitionName), 'member-profile-tab-pill');
    await page.goto(origin+'/members');
    const names = await page.evaluate(() => [...document.querySelectorAll('*')]
      .map(n=>getComputedStyle(n).viewTransitionName).filter(n=>n && n!=='none'));
    assert.equal(new Set(names).size, names.length, 'duplicate view-transition-name: '+names);
    assert.ok(names.includes('member-tab-pill'));
    // Keyboard path: the sheet button is a real 44px button.
    const openBtn = page.locator('.collect-sheet-open').first();
    assert.equal(await page.locator('.video-member-directory .directory-action-menu, .member-row-actions .directory-primary:visible').count(),0);
    const btnBox = await openBtn.boundingBox();
    assert.ok(btnBox.height >= 44 && btnBox.width >= 44);
    await openBtn.focus(); await page.keyboard.press('Enter');
    await page.locator('.collect-sheet[open]').waitFor();
    assert.match(await page.locator('.collect-sheet-go').getAttribute('href'), /\/members\/collection\?id=1/);
    assert.equal(await page.locator('.collect-sheet form').count(), 0, 'money form must not be cloned');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.collect-sheet').open);
    // Swipe right on the row: green reveal follows, release opens the sheet.
    const cell = page.locator('tr[data-collect-href] td:visible').first();
    await cell.evaluate(n => n.scrollIntoView({block:'center'}));
    await page.waitForTimeout(300);
    const box = await cell.boundingBox();
    const cdp = await page.context().newCDPSession(page);
    const touch = (type,x,y) => cdp.send('Input.dispatchTouchEvent',
      {type, touchPoints: type==='touchEnd' ? [] : [{x,y,id:1}]});
    await touch('touchStart', box.x+20, box.y+box.height/2);
    await touch('touchMove', box.x+70, box.y+box.height/2);
    assert.equal(await page.locator('.swipe-reveal').count(), 1);
    await touch('touchMove', box.x+130, box.y+box.height/2);
    await touch('touchEnd', box.x+130, box.y+box.height/2);
    await page.locator('.collect-sheet[open]').waitFor();
    // Drag the sheet down to dismiss.
    await page.locator('.collect-sheet').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
    const sheetBox = await page.locator('.collect-sheet').boundingBox();
    await touch('touchStart', sheetBox.x+sheetBox.width/2, sheetBox.y+24);
    await touch('touchMove', sheetBox.x+sheetBox.width/2, sheetBox.y+120);
    await touch('touchMove', sheetBox.x+sheetBox.width/2, sheetBox.y+200);
    await touch('touchEnd', sheetBox.x+sheetBox.width/2, sheetBox.y+200);
    await page.waitForFunction(() => !document.querySelector('.collect-sheet').open);
    assert.deepEqual(errors, []);
    // Reduced motion: no ring/sheet animation, sheet still opens.
    const reduced = await browser.newContext({reducedMotion:'reduce', viewport:{width:390,height:844}});
    const rp = await reduced.newPage();
    await rp.goto(origin+'/members/profile');
    assert.equal(await rp.locator('.profile-ring-value').evaluate(n=>getComputedStyle(n).animationName), 'none');
    assert.equal(await rp.locator('[data-vt="member-profile-tabs"] a[aria-current]')
      .evaluate(n=>getComputedStyle(n).viewTransitionName), 'none');
    await rp.goto(origin+'/members');
    await rp.locator('.collect-sheet-open').first().click();
    await rp.locator('.collect-sheet[open]').waitFor();
    assert.equal(await rp.locator('.collect-sheet').evaluate(n=>getComputedStyle(n).animationName), 'none');
    await reduced.close();
    // No JS: the plain entry link is still there.
    const noJs = await browser.newContext({javaScriptEnabled:false, viewport:{width:390,height:844}});
    const np = await noJs.newPage();
    await np.goto(origin+'/members');
    assert.match(await np.locator('a[href="/members/collection?id=1"]').first().getAttribute('href'), /collection/);
    await noJs.close();
  } finally { await browser.close(); host.close(); }
});

test('video follow: expense preview, stepped member and shared-PC carousel (CSP, reduced, JS-off)',
  {skip:!process.env.VIDYANIDHI_BROWSER_TEST}, async () => {
  const { chromium } = await import('playwright');
  const session = html => html
    .replace('name="office-session" content=""','name="office-session" content="9:1800000"')
    .replace('data-shared-pc=""','data-shared-pc="1"')
    .replace('</head>','<meta name="office-draft-key" content="'+Buffer.alloc(32,9).toString('base64')+'"></head>')
    .replace('data-lock-email=""','data-lock-email="manager@example.test"');
  const expense = session(expensePage(
    {cash:'4000',bank:'9000',pending_count:2,pending_total:'12000',posted_total:'0',approver:'রহিমা',rows:
      ['1','9','12'].map(id=>({id,entry_day:'2026-12-18',account_code:'expense_5101_rent',payment_method:'cash',
        amount:'6000',note:'ভাড়া',status:id==='12'?'posted':'pending',requested_by:id,requester:id==='1'?'অ্যাডমিন':'রহিমা'}))},
    'manager','9',{today:'2026-12-18'}));
  const member = session(memberPage([], '', true, '', 1, false, 'admin', true, false,
    new URLSearchParams(), false, false, false, 'তথ্য লিখুন।', '',
    [{id:'7',username:'officer@example.test',display_name:'অফিসার তিন',role:'credit_officer',password_change_required:false}]));
  const roster = [1,9,7,8,10].map(id => ({id:String(id),name:'অফিসার '+id,
    email:'officer'+id+'@example.test',role:id===1?'admin':id===9?'manager':'credit_officer',has_photo:false}));
  const dashboard = session(renderWorkspace('আজকের কাজ','office','manager',
    officerSwitchPanel(roster,'9',true)));
  const nid = session(renderWorkspace('সদস্য প্রোফাইল','members','admin',
    '<section class="video-nid-card" data-nid-flip><div class="nid-stage"><div class="nid-rotor"><a class="nid-face" data-nid-side="front" href="/front"><img src="/assets/vidyanidhi-seal.png" alt="সামনের ছবি"></a><a class="nid-face" data-nid-side="back" href="/back" hidden><img src="/assets/vidyanidhi-seal.png" alt="পেছনের ছবি"></a></div></div><span role="status" hidden></span><button type="button" aria-pressed="false" hidden>পেছনের দিক দেখুন</button></section>'));
  const pages = new Map([['/expenses',expense],['/member',member],['/dashboard',dashboard],['/nid',nid]]);
  const assets = new Map([
    ['/assets/app.css',['text/css',await readFile(new URL('../assets/app.css',import.meta.url))]],
    ['/assets/fonts/noto-sans-bengali-v33.woff2',['font/woff2',await readFile(new URL('../assets/fonts/noto-sans-bengali-v33.woff2',import.meta.url))]],
    ['/assets/vidyanidhi-seal.png',['image/png',logoBytes]],
  ]);
  const host = createServer((request,response) => {
    const path = new URL(request.url,'http://localhost').pathname;
    if (path === '/office/session' || path === '/office/alert-counts')
      return response.writeHead(200,{'content-type':'application/json'}).end('{"remaining":1800000}');
    const asset = assets.get(path);
    if (asset) return response.writeHead(200,{'content-type':asset[0]}).end(asset[1]);
    response.writeHead(200,{'content-type':'text/html; charset=utf-8',
      'content-security-policy':workspaceSecurityPolicy()}).end(pages.get(path) || dashboard);
  });
  const browser = await chromium.launch({executablePath:process.env.VIDYANIDHI_CHROME||undefined});
  host.listen(0,'127.0.0.1'); await once(host,'listening');
  const origin = 'http://127.0.0.1:' + host.address().port;
  try {
    const errors = [];
    const page = await browser.newPage({viewport:{width:390,height:844}});
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type()==='error' && /Content Security Policy/i.test(m.text())) errors.push(m.text()); });

    // Expense journal preview mirrors amount, warns past cash, routes >5000.
    await page.goto(origin + '/expenses');
    assert.notEqual(await page.locator('.expense-entry').getAttribute('open'),null);
    await page.setViewportSize({width:1366,height:633});
    for (const selector of ['.expense-photo-qr','.expense-submit-actions']) {
      const bounds=await page.locator(selector).boundingBox();
      assert.ok(bounds && bounds.y>=0 && bounds.y+bounds.height<=633,selector);
    }
    await page.setViewportSize({width:390,height:844});
    await page.locator('button[popovertarget="expense-reverse-12"]').first().click();
    const reverse=page.locator('#expense-reverse-12:popover-open');
    assert.match(await reverse.innerText(),/ডেবিট · হাতে নগদ.*৬,০০০[\s\S]*ক্রেডিট · ৫১০১.*৬,০০০/);
    const reason=reverse.locator('[name=reason]');
    await reason.fill('   ');
    assert.ok(!await reason.evaluate(el=>el.validity.valid));
    await reason.fill('ভুল খাতে লেখা হয়েছিল');
    await reverse.locator('[name=confirm]').check();
    assert.ok(await reason.evaluate(el=>el.form.checkValidity()));
    await page.keyboard.press('Escape');
    assert.equal(await reverse.count(),0);
    const approval=page.locator('.expense-approval');
    assert.equal(await approval.count(),1,'no approval on own voucher');
    await approval.locator('summary').click();
    const checker=approval.locator('input[name=pin]');
    assert.equal(await checker.getAttribute('type'),'password');
    assert.match(await approval.textContent(),/রহিমা · আপনার PIN দিন/);
    assert.equal(await approval.locator('[name=voucher]').inputValue(),'1');
    await checker.fill('১২৩');
    assert.ok(!await checker.evaluate(el=>el.validity.valid));
    await checker.fill('১২৩৪');
    assert.ok(await checker.evaluate(el=>el.validity.valid));
    await checker.fill('');
    await approval.locator('summary').click();
    await page.locator('#expense-amount').fill('৬০০০');
    assert.match(await page.locator('[data-expense-warning]').textContent(), /সতর্কতা/);
    assert.match(await page.locator('[data-expense-route]').textContent(), /অনুমোদনের পর/);
    assert.match(await page.locator('[data-expense-debit]').textContent(), /৫১০১/);
    const previewAmounts = await page.locator('[data-expense-amount]').allTextContents();
    assert.equal(previewAmounts[0], previewAmounts[1], 'debit = credit in preview');

    // The QR receipt arrives in the existing multipart form without navigating.
    await page.route('**/photo-transfer/start', route => route.fulfill({json:{key:'receipt-test'}}));
    await page.route('**/photo-transfer/status?*', route => route.fulfill({json:{ready:true}}));
    for (const path of ['image','qr']) {
      await page.route('**/photo-transfer/'+path+'?*', route => route.fulfill({body:logoBytes,contentType:'image/png'}));
    }
    await page.locator('#expense-note').fill('রসিদের খসড়া');
    await page.locator('[data-expense-qr]').click();
    await page.locator('[data-expense-photo-preview]').waitFor({state:'visible'});
    assert.equal(await page.locator('#expense-photo').evaluate(input=>input.files[0]?.name),'receipt.png');
    assert.equal(await page.locator('#expense-note').inputValue(),'রসিদের খসড়া');
    assert.equal(await page.locator('#expense-amount').inputValue(),'৬০০০');

    // A late phone response must not overwrite a newer local selection.
    const photo=page.locator('#expense-photo');
    const qr=page.locator('[data-expense-qr]');
    const late='**/photo-transfer/image?*';
    let finish;
    const wait=new Promise(resolve=>{finish=resolve});
    const slow=async route=>{await wait;await route.fulfill({body:logoBytes,contentType:'image/png'});};
    await page.route(late,slow);
    const inFlight=page.waitForRequest(req=>req.url().includes('/photo-transfer/image?'));
    await qr.click();
    await inFlight;
    const blocked=await photo.evaluate(el=>!el.validity.valid);
    await photo.setInputFiles({name:'local.png',mimeType:'image/png',buffer:logoBytes});
    const response=page.waitForResponse(res=>res.url().includes('/photo-transfer/image?'));
    finish();
    await (await response).finished();
    await page.waitForTimeout(150);
    await page.unroute(late,slow);
    assert.equal(await photo.evaluate(el=>el.files[0].name),'local.png');
    assert.ok(blocked,'pending QR blocks submitting an incomplete receipt');
    assert.ok(await photo.evaluate(el=>el.validity.valid));
    const value=page.locator('#expense-amount');
    assert.equal(await value.evaluate(el=>el.validity.valid),false);
    await page.locator('[name=method][value=bank]').check();
    assert.equal(await value.evaluate(el=>el.validity.valid),true);
    await page.locator('[data-remove-receipt]').click({timeout:2500});
    assert.equal(await photo.evaluate(el=>el.files.length),0);
    assert.ok(await page.locator('[data-expense-photo-preview]').isHidden());
    assert.equal(await page.locator('#expense-note').inputValue(),'রসিদের খসড়া');
    assert.equal(await value.inputValue(),'৬০০০');
    await value.fill('১,২');
    assert.ok(!await value.evaluate(el=>el.validity.valid));
    await value.fill('৯,০০০');
    assert.ok(await value.evaluate(el=>el.validity.valid));
    const totals=await page.locator('.expense-preview tfoot td').allTextContents();
    assert.deepEqual(totals,['৳৯,০০০','৳৯,০০০']);
    await page.route('**/photo-transfer/status?*',route=>route.fulfill({json:{ready:false,remaining:50000}}));
    await qr.click();
    await page.locator('[data-expense-qr-close]').click();
    assert.ok(await photo.evaluate(el=>el.validity.valid));
    await page.unroute('**/photo-transfer/status?*');
    await page.route('**/photo-transfer/status?*',route=>route.fulfill({json:{ready:true}}));

    await page.reload();
    await page.locator('[data-expense-qr]').click();
    await page.locator('[data-expense-photo-preview]').waitFor({state:'visible'});
    await page.locator('.topbar-officer-switch').click();
    const receiptDraftPrompt = page.getByRole('dialog',{name:'সংরক্ষণ হয়নি এমন লেখা আছে'});
    await receiptDraftPrompt.waitFor({state:'visible'});
    await receiptDraftPrompt.getByRole('button',{name:'ফিরে যান'}).click();
    assert.equal(await page.locator('#expense-photo').evaluate(input=>input.files[0]?.name),'receipt.png');

    await page.goto(origin + '/nid');
    await page.waitForSelector('[data-nid-flip] button:enabled');
    await page.locator('[data-nid-side="front"]').click();
    assert.equal(await page.locator('[data-nid-side="back"]').evaluate(el=>!el.inert && !el.hidden),true);
    await page.locator('[data-nid-flip] button').click();
    assert.equal(await page.locator('[data-nid-side="front"]').evaluate(el=>!el.inert && !el.hidden),true);

    // Stepped member form: one step visible, validation blocks empty next.
    await page.setViewportSize({width:1366,height:633});
    await page.goto(origin + '/member');
    const nextBox=await page.locator('[data-step-next]').boundingBox();
    assert.ok(nextBox.y+nextBox.height<=633,'next bottom '+(nextBox.y+nextBox.height));
    assert.equal(await page.locator('fieldset[data-step]:visible').count(), 1);
    assert.match(await page.locator('.member-step-progress span').textContent(), /ধাপ ১ \/ ৫/);
    await page.locator('[data-step-next]').click();
    assert.match(await page.locator('.member-step-progress span').textContent(), /ধাপ ১/,
      'empty required fields block the next step');
    await page.locator('#member-number').fill('TEST-99');
    await page.locator('#member-name').fill('পরীক্ষার সদস্য');
    await page.locator('#member-birth').fill('1990-01-01');
    await page.locator('[data-step-next]').click();
    assert.match(await page.locator('.member-step-progress span').textContent(), /ধাপ ২ \/ ৫/);
    await page.locator('#member-address').fill('নমুনা বর্তমান ঠিকানা');
    await page.getByRole('checkbox',{name:'বর্তমান ঠিকানার মতোই'}).check();
    assert.equal(await page.locator('#member-permanent').inputValue(),'নমুনা বর্তমান ঠিকানা');
    await page.locator('#member-address').fill('পরিবর্তিত নমুনা ঠিকানা');
    assert.equal(await page.locator('#member-permanent').inputValue(),'পরিবর্তিত নমুনা ঠিকানা');
    await page.waitForFunction(()=>sessionStorage.getItem('vn-sealed-draft:9:registration'));
    await page.reload();
    await page.locator('#member-address').waitFor({timeout:4000});
    assert.equal(await page.locator('#member-name').inputValue(),'পরীক্ষার সদস্য');
    assert.equal(await page.locator('#member-address').inputValue(),'পরিবর্তিত নমুনা ঠিকানা');
    assert.equal(await page.getByRole('checkbox',{name:'বর্তমান ঠিকানার মতোই'}).isChecked(),true);
    await page.locator('#member-mobile').fill('০১৮১২-৩৪৫');
    await page.locator('[data-step-next]').click();
    assert.match(await page.locator('.member-step-progress span').textContent(), /ধাপ ২/);
    assert.match(await page.locator('#member-mobile-live-feedback').textContent(),/মোবাইল নম্বর ঠিক নয়/);
    await page.locator('#member-mobile').fill('01700000000');
    await page.locator('[data-step-next]').click();
    assert.match(await page.locator('.member-step-progress span').textContent(), /ধাপ ৩ \/ ৫/);
    await page.getByRole('button',{name:'এখন নয়, পরে দেব'}).click();
    assert.match(await page.locator('.member-step-progress span').textContent(), /ধাপ ৪ \/ ৫/);
    await page.locator('[data-step-back]').click();
    await page.locator('[data-step-back]').click();
    await page.locator('[data-step-back]').click();
    assert.match(await page.locator('.member-step-progress span').textContent(), /ধাপ ১ \/ ৫/);

    await page.goto(origin+'/member?fresh=1');
    assert.equal(await page.locator('#member-name').inputValue(),'');
    const desk = await browser.newPage({viewport:{width:1366,height:900}});
    desk.on('pageerror', e => errors.push(String(e)));
    desk.on('console', m => { if (m.type()==='error' && /Content Security Policy/i.test(m.text())) errors.push(m.text()); });
    await desk.goto(origin + '/dashboard');
    await desk.keyboard.press('Alt+o');
    const dialog = desk.getByRole('dialog', {name:'এক পিসিতে অফিসার বদল'});
    await dialog.waitFor();
    assert.equal(await dialog.locator('[data-officer-switch]').count(), 4);
    assert.equal(await dialog.locator('[data-switch-id="1"]').count(), 0);
    await dialog.getByRole('button', {name:'পরের অফিসার'}).press('Enter');
    assert.equal(await dialog.locator('[data-switch-position="0"] [data-officer-switch]').getAttribute('data-switch-id'), '7');
    await desk.waitForFunction(() => {
      const previous=document.querySelector('.officer-roster > [data-switch-position="-1"]');
      const current=document.querySelector('.officer-roster > [data-switch-position="0"]');
      return previous && current && previous.getBoundingClientRect().right < current.getBoundingClientRect().left;
    },null,{timeout:2500});
    await desk.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    await desk.close();

    const reduced = await browser.newContext({reducedMotion:'reduce', viewport:{width:390,height:844}});
    const rp = await reduced.newPage();
    await rp.goto(origin + '/member');
    assert.equal(await rp.locator('.member-step-progress b').evaluate(n => getComputedStyle(n).transitionDuration), '0s');
    await reduced.close();

    // JS-off: every member step and the submit are plainly there.
    const noJs = await browser.newContext({javaScriptEnabled:false, viewport:{width:390,height:844}});
    const np = await noJs.newPage();
    await np.goto(origin + '/member');
    assert.equal(await np.locator('fieldset[data-step]').count(), 5);
    assert.equal(await np.locator('fieldset[data-step][hidden]').count(), 0);
    assert.equal(await np.locator('form.member-registration button[type="submit"]').count(), 1);
    assert.equal(await np.locator('#member-officer-assign').count(), 1);
    await noJs.close();

    assert.deepEqual(errors, [], 'no CSP or page errors');
  } finally { await browser.close(); await new Promise(resolve => host.close(resolve)); }
});
