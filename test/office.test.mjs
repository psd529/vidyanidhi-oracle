import { once } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizedAmount, officeSessionHash, server } from '../server.mjs';

test('accepts Bangla digits and valid groups without changing paisa', () => {
  for (const [value, expected] of [['৫০০','500'], ['12,500','12500'], ['১২,৫০,০০০.৫০','1250000.50']]) {
    assert.equal(normalizedAmount(value), expected);
  }
  for (const value of ['12,3,45','1.234','-5','0','1e3','1,00']) {
    assert.equal(normalizedAmount(value), null);
  }
  assert.equal(normalizedAmount('০', true), '0');
});

test('office session status requires an authenticated same-origin request', async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const expired = await fetch(origin + '/office/session', {method:'POST', headers:{origin}});
    assert.equal(expired.status, 401);
    assert.deepEqual(await expired.json(), {error:'expired'});
    assert.equal(expired.headers.get('set-cookie'), null);
    assert.match(expired.headers.get('content-security-policy'), new RegExp(officeSessionHash.replace(/[+]/g,'\\+')));
    const noOrigin = await fetch(origin + '/office/session?continue=1', {method:'POST'});
    assert.equal(noOrigin.status, 403);
    await noOrigin.arrayBuffer();
    const memberPage = await fetch(origin+'/members?page=2',{redirect:'manual'});
    assert.equal(memberPage.headers.get('location'),'/login?next=%2Fmembers%3Fpage%3D2');
    const login = await fetch(origin+memberPage.headers.get('location'));
    assert.match(await login.text(),/action="\/login\?next=%2Fmembers%3Fpage%3D2"/);
    const signIn = await fetch(origin+'/login?next=%2F%2Fexample.invalid');
    assert.match(await signIn.text(),/action="\/login"/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
