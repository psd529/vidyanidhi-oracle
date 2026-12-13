import { once } from 'node:events';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { collectionPage, workspaceSecurityPolicy } from '../server.mjs';

test('collection form keeps its draft across expiry and requires allocation confirmation', {skip:!process.env.VIDYANIDHI_BROWSER_TEST}, async () => {
  const { chromium } = await import('playwright');
  const html = collectionPage({id:'1',assignment_id:'2',full_name:'পরীক্ষার সদস্য',member_number:'TEST-1',installment_due:'500',fund_due:true})
    .replace('name="office-session" content=""','name="office-session" content="1:1800000"');
  const assets = new Map([
    ['/assets/app.css',['text/css',await readFile(new URL('../assets/app.css',import.meta.url))]],
    ['/assets/fonts/noto-sans-bengali-v33.woff2',['font/woff2',await readFile(new URL('../assets/fonts/noto-sans-bengali-v33.woff2',import.meta.url))]],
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
    }).end(html);
  });
  const browser = await chromium.launch({executablePath:process.env.VIDYANIDHI_CHROME||undefined});
  host.listen(0,'127.0.0.1');
  await once(host,'listening');
  try {
    const page = await browser.newPage({viewport:{width:360,height:800}});
    const consoleErrors = [];
    page.on('console',message => { if (message.type()==='error' && /Content Security Policy/i.test(message.text())) consoleErrors.push(message.text()); });
    await page.goto('http://127.0.0.1:'+host.address().port);
    const amount = page.locator('#amount');
    await amount.fill('১২৫০');
    const confirm = page.getByRole('checkbox',{name:'এই ভাগে জমা নিশ্চিত করছি'});
    await confirm.waitFor();
    if (process.env.VIDYANIDHI_SCREENSHOTS) {
      await mkdir(process.env.VIDYANIDHI_SCREENSHOTS,{recursive:true});
      for (const width of [360,1366]) {
        await page.setViewportSize({width,height:820});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
        await page.screenshot({path:join(process.env.VIDYANIDHI_SCREENSHOTS,'collection-'+width+'.png')});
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
    assert.deepEqual(consoleErrors,[]);
  } finally { await browser.close(); await new Promise(resolve=>host.close(resolve)); }
});
