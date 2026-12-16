import { once } from 'node:events';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { adminMasterPage, collectionPage, logoBytes, workspaceSecurityPolicy } from '../server.mjs';

test('collection form keeps its draft across expiry and requires allocation confirmation', {skip:!process.env.VIDYANIDHI_BROWSER_TEST}, async () => {
  const { chromium } = await import('playwright');
  const member={id:'1',assignment_id:'2',full_name:'পরীক্ষার সদস্য',member_number:'TEST-1',installment_due:'500',fund_due:true};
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
    const confirm = page.getByRole('checkbox',{name:'এই ভাগে জমা নিশ্চিত করছি'});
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
    assert.equal(await page.locator('.collection-success-icon').evaluate(node=>getComputedStyle(node).animationName),'receipt-pop, success-ring');
    await page.goto(origin+'/invalid');
    assert.equal(await page.locator('#amount').getAttribute('aria-describedby'),'amount-error');
    assert.equal(await page.locator('#amount').evaluate(node=>getComputedStyle(node).animationName),'field-shake');
    await page.goto(origin+'/dashboard');
    const setup=page.getByRole('region',{name:'অফিস সেটআপ'});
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
        document.querySelector('.mobile-more summary').addEventListener('pointerdown',()=>{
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
    await page.locator('.mobile-more summary').click();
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
