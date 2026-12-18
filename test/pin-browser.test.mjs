import { once } from 'node:events';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  logoBytes, officerSwitchPanel, pinSwitchPage, renderWorkspace, staffPinPanel,
  workspaceSecurityPolicy,
} from '../server.mjs';

// PIN panel/keypad in a real browser (storyboard beats 35, 38, 49, 53):
// card select, Bengali keypad, dot pop, keyboard entry, lock card, CSP
// silence, reduced motion, JS-off password path, no horizontal scroll.
const roster = [
  {id:'9', name:'রহিমা খাতুন', email:'manager@example.test', role:'manager', has_photo:false,
    pin_has:true, pin_temporary:false, pin_locked_until:null},
  {id:'7', name:'সুমি আক্তার', email:'officer@example.test', role:'credit_officer', has_photo:false,
    pin_has:true, pin_temporary:false, pin_locked_until:null},
  {id:'8', name:'ফারুক আহমেদ', email:'officer2@example.test', role:'credit_officer', has_photo:false,
    pin_has:true, pin_temporary:false,
    pin_locked_until:new Date(Date.now() + 12 * 60000).toISOString()},
];
const device = {id:'1', label:'অফিস পিসি ১', society_id:'1'};

test('PIN panel and keypad: cards, dots, keyboard, lock, CSP, widths',
  {skip:!process.env.VIDYANIDHI_BROWSER_TEST}, async () => {
  const { chromium } = await import('playwright');
  const panel = pinSwitchPage({device, roster, selectedId:'7', currentId:'9',
    error:'PIN ভুল · আরও ৪ বার'});
  const lockPanel = pinSwitchPage({device, roster, selectedId:'8', lockNotice:true});
  const dashboard = renderWorkspace('আজকের কাজ', 'office', 'manager',
    officerSwitchPanel(roster, '9', true, device) +
    staffPinPanel({role:'manager', accountId:'9', roster, device}))
    .replace('name="office-session" content=""', 'name="office-session" content="9:1800000"')
    .replace('data-shared-pc=""', 'data-shared-pc="1"')
    .replace('data-office-device=""', 'data-office-device="1"')
    .replace('data-lock-idle-ms="300000"', 'data-lock-idle-ms="180000"')
    .replace('data-lock-email=""', 'data-lock-email="manager@example.test"');
  const pages = new Map([['/switch', panel], ['/lock', lockPanel], ['/dashboard', dashboard]]);
  const assets = new Map([
    ['/assets/app.css', ['text/css', await readFile(new URL('../assets/app.css', import.meta.url))]],
    ['/assets/fonts/noto-sans-bengali-v33.woff2',
      ['font/woff2', await readFile(new URL('../assets/fonts/noto-sans-bengali-v33.woff2', import.meta.url))]],
    ['/assets/vidyanidhi-seal.png', ['image/png', logoBytes]],
  ]);
  let submissions = 0;
  const host = createServer((request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/office/session' || path === '/office/alert-counts') {
      return response.writeHead(200, {'content-type':'application/json'})
        .end('{"remaining":1800000}');
    }
    const asset = assets.get(path);
    if (asset) return response.writeHead(200, {'content-type':asset[0]}).end(asset[1]);
    if (request.method === 'POST') {
      submissions++;
      return response.end('<!doctype html>switched');
    }
    response.writeHead(200, {'content-type':'text/html; charset=utf-8',
      'content-security-policy':workspaceSecurityPolicy()}).end(pages.get(path) || panel);
  });
  const browser = await chromium.launch({executablePath:process.env.VIDYANIDHI_CHROME || undefined});
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  const origin = 'http://127.0.0.1:' + host.address().port;
  try {
    const output = process.env.VIDYANIDHI_SCREENSHOTS;
    if (output) await mkdir(output, {recursive:true});
    const page = await browser.newPage({viewport:{width:390, height:844}});
    const errors = [];
    page.on('pageerror', error => { if (!/ViewTransition/.test(String(error))) errors.push(String(error)); });
    page.on('console', message => {
      if (message.type() === 'error' && /Content Security Policy/i.test(message.text())) {
        errors.push(message.text());
      }
    });
    await page.goto(origin + '/switch');
    await page.getByText('PIN ভুল · আরও ৪ বার').waitFor();
    assert.equal(await page.locator('.pin-dots.pin-shake').count(), 1, 'wrong PIN shakes');
    assert.equal(await page.locator('[data-pin-card]').count(), 3);
    assert.equal(await page.locator('[data-pin-card][data-staff-id="1"]').count(), 0, 'no admin card');

    // Keypad taps fill dots; the fourth digit auto-submits.
    for (const digit of ['৫', '৮', '২']) {
      await page.locator('[data-pin-digit]').filter({hasText:digit}).first().click();
    }
    assert.equal(await page.locator('.pin-dots span.is-filled').count(), 3, 'dots pop per digit');
    assert.equal(await page.locator('#pin-input').inputValue(), '582');
    if (output) {
      for (const width of [360, 390, 430, 1366]) {
        await page.setViewportSize({width, height:width > 500 ? 900 : 844});
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
          false, 'no horizontal scroll at ' + width);
        await page.screenshot({path:join(output, 'pin-keypad-' + width + '.png'), fullPage:true});
      }
      await page.setViewportSize({width:390, height:844});
    }
    await page.locator('[data-pin-digit="7"]').click();
    await page.getByText('switched').waitFor();
    assert.equal(submissions, 1, 'fourth digit submits the switch');

    // Card select retargets the keypad; physical keyboard digits work.
    await page.goto(origin + '/switch');
    await page.locator('[data-pin-card][data-staff-id="9"]').click();
    assert.equal(await page.locator('[name="staff_id"]').inputValue(), '9');
    assert.equal(await page.locator('[data-pin-name]').textContent(), 'রহিমা খাতুন');
    await page.keyboard.press('5');
    await page.keyboard.press('8');
    assert.equal(await page.locator('#pin-input').inputValue(), '58', 'keyboard entry');
    await page.keyboard.press('Backspace');
    // Backspace inside the field is native; erase button clears one more.
    await page.locator('[data-pin-erase]').click();
    assert.equal(await page.locator('#pin-input').inputValue(), '');

    // Lock screen: locked card is greyed with minutes, panel says 3 minutes.
    await page.goto(origin + '/lock');
    await page.getByText('লক হয়েছে').first().waitFor();
    assert.match(await page.locator('.pin-card.is-locked').textContent(), /লক · ১২ মিনিট/);
    if (output) {
      for (const width of [360, 390, 430, 1366]) {
        await page.setViewportSize({width, height:width > 500 ? 900 : 844});
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
          false, 'lock panel no horizontal scroll at ' + width);
        await page.screenshot({path:join(output, 'pin-lock-' + width + '.png'), fullPage:true});
      }
      await page.setViewportSize({width:390, height:844});
    }

    // Dashboard PIN panel + staff list on the marked PC.
    await page.goto(origin + '/dashboard');
    await page.locator('#staff-pin').scrollIntoViewIfNeeded();
    assert.match(await page.locator('#officer-switch').textContent(), /অফিস পিসি ১/);
    assert.match(await page.locator('#staff-pin').textContent(), /স্টাফ ও PIN/);
    if (output) {
      for (const width of [360, 390, 430, 1366]) {
        await page.setViewportSize({width, height:width > 500 ? 900 : 844});
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
          false, 'dashboard no horizontal scroll at ' + width);
        await page.locator('#officer-switch').scrollIntoViewIfNeeded();
        await page.screenshot({path:join(output, 'pin-panel-' + width + '.png')});
      }
    }
    // Unsaved-work guard: typing in a form then tapping a PIN card warns
    // before leaving, exactly like the old logout switch.
    await page.setViewportSize({width:1366, height:900});
    await page.goto(origin + '/dashboard');
    await page.locator('#staff-pin').scrollIntoViewIfNeeded();
    await page.locator('#staff-pin .pin-issue summary').first().click();
    await page.locator('#staff-pin .pin-issue input[name="password"]').first().fill('x');
    let dialogMessage = '';
    page.once('dialog', async dialog => { dialogMessage = dialog.message(); await dialog.dismiss(); });
    await page.locator('#officer-switch a[href="/office/switch?staff=7"]').click();
    await page.waitForTimeout(300);
    assert.match(dialogMessage, /অসংরক্ষিত লেখা আছে/, 'dirty form warns before PIN switch');
    assert.match(page.url(), /\/dashboard$/, 'dismissing the warning stays put');
    assert.deepEqual(errors, [], 'no CSP or page errors');

    // Reduced motion: no shake animation.
    const reduced = await browser.newPage({viewport:{width:390, height:844},
      reducedMotion:'reduce'});
    await reduced.goto(origin + '/switch');
    assert.equal(await reduced.locator('.pin-dots').evaluate(
      node => getComputedStyle(node).animationName), 'none');
    await reduced.close();

    // JS off: plain PIN field, submit button and password login path remain.
    const noJs = await browser.newContext({javaScriptEnabled:false,
      viewport:{width:390, height:844}});
    const noJsPage = await noJs.newPage();
    await noJsPage.goto(origin + '/switch');
    assert.equal(await noJsPage.locator('#pin-input').count(), 1);
    assert.equal(await noJsPage.locator('.pin-enter').count(), 1);
    assert.match(await noJsPage.locator('[data-pin-login]').textContent(),
      /পাসওয়ার্ড দিয়ে লগইন করুন/);
    await noJs.close();
  } finally {
    await browser.close();
    host.close();
  }
});
