// Asking servers that are busy, broken or not there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { NoAnswer, firstOf, patiently, request, unlessCalledOff } from '../js/web.js';
import { NOBODY, silent } from './helpers.js';

const pause = async () => {};

test('the error says who did not answer, and why', async (t) => {
  const quiet = await silent(t);
  await assert.rejects(request(NOBODY), (e) => e instanceof NoAnswer && e.message === `${NOBODY} cannot be reached: ECONNREFUSED`);
  await assert.rejects(request(quiet, { signal: AbortSignal.timeout(50) }), { message: `${quiet} cannot be reached: it does not answer` });
  await assert.rejects(request('http://127.0.0.1:1/'), { message: 'http://127.0.0.1:1/ cannot be reached: bad port' });
});

test('a request that makes no sense is not blamed on the server', async () => {
  for (const url of ['nonsense', 'file:///etc/passwd', 'http://weather.test@evil.test/', undefined]) await assert.rejects(request(url), { message: `not a web address: ${url}` });
  await assert.rejects(request(NOBODY, { body: 'x' }), (e) => !(e instanceof NoAnswer) && /GET/.test(e.message) && !/reached/.test(e.message));
});

// Node.js 24.14 begins with a form all the same, and then fails outside of the request. That would end the program.
test('a request that is called off before it begins is not made', async (t) => {
  const asked = t.mock.method(globalThis, 'fetch', async () => assert.fail('asked')).mock;
  await assert.rejects(request(NOBODY, { signal: AbortSignal.abort(new Error('enough')) }), { message: 'enough' });
  assert.equal(asked.callCount(), 0);
});

test('of several signals the first one counts, and those that are missing do not', () => {
  for (const n of [0, 1]) {
    const stops = [new AbortController(), new AbortController()];
    const signal = firstOf(undefined, ...stops.map((stop) => stop.signal), null);
    assert.equal(signal.aborted, false);
    stops[n].abort('enough');
    assert.deepEqual([signal.aborted, signal.reason], [true, 'enough']);
  }
  assert.equal(firstOf(undefined).aborted, false);
});

test('whoever has called something off does not wait for it, and hears why', { timeout: 5000 }, async () => {
  const never = new Promise(() => {});
  const stop = new AbortController();
  assert.equal(await unlessCalledOff(stop.signal, Promise.resolve('done')), 'done');
  await assert.rejects(unlessCalledOff(stop.signal, Promise.reject(new Error('broken'))), { message: 'broken' });
  const waiting = [unlessCalledOff(stop.signal, never), unlessCalledOff(stop.signal, never, () => new Error('nothing was paid'))];
  stop.abort(new Error('enough'));
  await assert.rejects(waiting[0], { message: 'enough' });
  await assert.rejects(waiting[1], { message: 'nothing was paid' });
  await assert.rejects(unlessCalledOff(stop.signal, never), { message: 'enough' }, 'it may have been before');
  assert.equal(await unlessCalledOff(undefined, Promise.resolve('done')), 'done');
});

/** A question that fails with these errors first. */
function failing(...errors) {
  const ask = async () => {
    ask.count++;
    if (errors.length) throw errors.shift();
    return 'answer';
  };
  ask.count = 0;
  return ask;
}

test('each time it waits a second longer before it asks again', async (t) => {
  const course = [];
  const ask = async () => (course.push('asked'), Promise.reject(new NoAnswer('rpc.test')));
  await assert.rejects(patiently(ask, async (n) => (await setImmediate(), course.push(n))), NoAnswer);
  assert.deepEqual(course, ['asked', 1, 'asked', 2, 'asked', 3, 'asked', 4, 'asked']);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let over = false;
  const answer = patiently(failing(new NoAnswer('rpc.test'))).finally(() => (over = true));
  for (const [ms, end] of [[999, false], [1, true]]) {
    await setImmediate();
    t.mock.timers.tick(ms);
    await setImmediate();
    assert.equal(over, end);
  }
  assert.equal(await answer, 'answer');
});

test('a question is asked again when that may help, and only then', async () => {
  const lost = new NoAnswer('rpc.test', new Error('fetch failed'));
  const saying = (status) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });
  assert.equal(await patiently(failing(lost, ...[408, 429, 500].map(saying)), pause), 'answer');
  assert.equal(await patiently(failing(...[502, 503, 504, 520].map(saying)), pause), 'answer');
  for (const status of [400, 403, 404]) await assert.rejects(patiently(failing(saying(status)), pause), { message: `HTTP ${status}` });
  const wrong = failing(new Error('invalid parameters'));
  await assert.rejects(patiently(wrong, pause), { message: 'invalid parameters' });
  assert.equal(wrong.count, 1);
  const never = failing(...Array(20).fill(lost));
  await assert.rejects(patiently(never, pause), (e) => e === lost);
  assert.equal(never.count, 5);
});
