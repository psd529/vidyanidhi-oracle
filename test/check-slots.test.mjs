import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCheckSlots } from '../src/auth/check-slots.mjs';

test('a burst of password checks waits for a free slot instead of failing', async () => {
  const slots=createCheckSlots({max:2,queueLimit:4,waitMs:1000});
  const first=await slots.acquire(), second=await slots.acquire();
  const third=slots.acquire(), fourth=slots.acquire();
  assert.equal(slots.active,2); assert.equal(slots.waiting,2);
  first(); first();
  const releaseThird=await third;
  assert.equal(typeof releaseThird,'function'); assert.equal(slots.active,2);
  second();
  const releaseFourth=await fourth;
  releaseThird(); releaseFourth();
  assert.equal(slots.active,0); assert.equal(slots.waiting,0);
});

test('waiting room is bounded and gives up after its wait time', async () => {
  const slots=createCheckSlots({max:1,queueLimit:1,waitMs:30});
  const held=await slots.acquire();
  const queued=slots.acquire();
  assert.equal(await slots.acquire(),null);
  assert.equal(await queued,null);
  assert.equal(slots.waiting,0);
  held();
  assert.equal(slots.active,0);
});
