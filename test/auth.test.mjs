import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLoginLimiter, loginClient } from '../src/auth/login-limit.mjs';
import { validNewPassword } from '../src/auth/password-policy.mjs';

test('valid accounts have independent retry budgets per source', () => {
  let now=100;
  const limit=createLoginLimiter(()=>now);
  for(let n=0;n<8;n++) assert.equal(limit.account('192.0.2.1','a@example.test'),0);
  assert.equal(limit.account('192.0.2.1','a@example.test'),60);
  assert.equal(limit.account('192.0.2.1','b@example.test'),0);
  assert.equal(limit.account('192.0.2.2','a@example.test'),0);
  now+=60_001;
  assert.equal(limit.account('192.0.2.1','a@example.test'),0);
});

test('trusts a real client address only from an enabled local proxy', () => {
  const request={socket:{remoteAddress:'::ffff:127.0.0.1'},headers:{'x-real-ip':'192.0.2.10'}};
  assert.equal(loginClient(request,true),'192.0.2.10');
  assert.equal(loginClient(request,false),'127.0.0.1');
  request.socket.remoteAddress='192.0.2.12';
  assert.equal(loginClient(request,true),'192.0.2.12');
});

test('new passwords share the same character and byte floor and cap', () => {
  assert.equal(validNewPassword('1234'),false);
  assert.equal(validNewPassword('12345'),true);
  assert.equal(validNewPassword('123456'),true);
  assert.equal(validNewPassword('ত'.repeat(12)),true);
  assert.equal(validNewPassword('ত'.repeat(86)),false);
});
