// The owner's panel. It can move the limits, so what matters most is who it listens to.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPanel } from '../js/panel.js';
import { WrongPassword } from '../js/store.js';

const SECRET = 'a'.repeat(43);
const HOST = '127.0.0.1:8403';

/** A panel over a wallet that notes what it was told, and whose owner key has this password. */
function panel({ password, ...methods } = {}) {
  const calls = [];
  const wallet = (ask) => {
    const signed = (name) => async (...args) => {
      if (password && (await ask()) !== password) throw new WrongPassword('wrong password');
      calls.push([name, ...args]);
      return { hash: 'HASH' };
    };
    return {
      status: async () => ({ account: 'CACCOUNT', services: [] }),
      ownerKey: async () => (password ? 'locked' : 'open'),
      history: async () => [{ amount: '0.2' }],
      price: async (url) => (calls.push(['price', url]), { price: '0.2', symbol: 'XLM', to: 'GSELLER', token: 'CTOKEN' }),
      allow: signed('allow'),
      block: async (...args) => [await signed('block')(...args)],
      renew: signed('renew'),
      dismiss: async (page) => void calls.push(['dismiss', page]),
      replaceAgentKey: signed('replaceAgentKey'),
      removeAgentKey: signed('removeAgentKey'),
      ...methods,
    };
  };
  const app = createPanel({ open: async (ask) => wallet(ask), secret: SECRET, host: HOST, connect: { mcpServers: {} } });
  const ask = (path, { body, headers = {}, method = body ? 'POST' : 'GET' } = {}) => {
    const sent = Object.entries({ host: HOST, authorization: `Bearer ${SECRET}`, 'content-type': 'application/json', ...headers });
    return app.request(`http://${HOST}${path}`, { method, body: body && JSON.stringify(body), headers: sent.filter(([, value]) => value !== undefined) });
  };
  return { ask, calls };
}
const APPROVAL = { target: 'http://x.test/a', payee: 'GSELLER', token: 'CTOKEN', perDay: '1', perPayment: '0.5', days: '30' };

test('without the secret from the terminal the panel tells and does nothing', async () => {
  const { ask, calls } = panel();
  for (const authorization of [undefined, '', 'Bearer ', `Bearer ${'b'.repeat(43)}`, `Bearer ${SECRET}x`, SECRET]) {
    for (const path of ['/api/account', '/api/payments', '/api/nothing']) {
      const answer = await ask(path, { headers: { authorization } });
      assert.deepEqual([answer.status, await answer.json()], [401, { error: 'open the link from the terminal' }]);
    }
    assert.equal((await ask('/api/allow', { body: APPROVAL, headers: { authorization } })).status, 401);
  }
  assert.deepEqual(calls, []);
});

test('a web site that points its own name at this computer gets nothing', async () => {
  const { ask, calls } = panel();
  for (const host of ['evil.test', 'evil.test:8403', '127.0.0.1:9999', '127.0.0.1.evil.test:8403']) {
    for (const path of ['/', '/api/account']) assert.equal((await ask(path, { headers: { host } })).status, 403);
    assert.equal((await ask('/api/allow', { body: APPROVAL, headers: { host } })).status, 403);
  }
  assert.deepEqual(calls, []);
});

test('the page may run only its own files and cannot be framed', async () => {
  const { ask } = panel();
  const page = await ask('/', { headers: { authorization: '' } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const policy = page.headers.get('content-security-policy');
  for (const rule of ["default-src 'none'", "script-src 'self'", "connect-src 'self'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'none'"]) assert.ok(policy.includes(rule), rule);
  assert.deepEqual(['x-content-type-options', 'referrer-policy', 'cache-control'].map((h) => page.headers.get(h)), ['nosniff', 'no-referrer', 'no-store']);
  assert.doesNotMatch(policy, /unsafe/);
  assert.doesNotMatch(await page.text(), /<script(?![^>]*\bsrc=)|\son\w+=|\sstyle=/i);
  const script = await ask('/panel.js');
  assert.match(script.headers.get('content-type'), /text\/javascript/);
  assert.doesNotMatch(await script.text(), /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, "a stranger's words go on the page as text");
});

test('every file the page needs is served as what it is', async () => {
  const { ask } = panel();
  const texts = await Promise.all(['index.html', 'panel.css', 'panel.js'].map((name) => readFile(new URL(`../panel/${name}`, import.meta.url), 'utf8')));
  const needed = [...texts.join('\n').matchAll(/(?:href="|src="|url\(|from '\.\/)([\w.]+)/g)].map(([, name]) => name);
  assert.ok(['panel.js', 'panel.css', 'amounts.js', 'golos.woff2', 'logo.svg'].every((name) => needed.includes(name)));
  const types = { css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', png: 'image/png', svg: 'image/svg+xml', webp: 'image/webp', woff2: 'font/woff2' };
  for (const name of needed) {
    const file = await ask(`/${name}`);
    assert.deepEqual([file.status, file.headers.get('content-type')], [200, types[name.split('.')[1]]], name);
    assert.ok((await file.arrayBuffer()).byteLength > 500, name);
  }
});

test('only the files of the page are served', async () => {
  const { ask } = panel();
  for (const path of ['/%2e%2e/package.json', '/..%2f.quasar/owner.json', '/owner.json', '/constructor']) assert.equal((await ask(path)).status, 404);
});

test('shows the account', async () => {
  const { ask, calls } = panel({ password: 'pw' });
  assert.deepEqual(await (await ask('/api/account')).json(), { account: 'CACCOUNT', services: [], ownerKey: 'locked', connect: { mcpServers: {} } });
  assert.deepEqual(await (await ask('/api/price', { body: { url: 'http://x.test/a' } })).json(), { price: '0.2', symbol: 'XLM', to: 'GSELLER', token: 'CTOKEN' });
  assert.deepEqual(calls, [['price', 'http://x.test/a']]);
});

// They take the network server longer than all the rest, and some servers cannot list them at all.
test('the payments are asked for on their own, as of the same ledger as the limits', async () => {
  const { ask } = panel({ status: async () => ({ ledger: 7, services: [] }), history: async (ledger) => (ledger === 7 ? [{ amount: '0.2' }] : Promise.reject(new Error('limit exceeded'))) });
  const { ledger, payments } = await (await ask('/api/account')).json();
  assert.equal(payments, undefined);
  assert.deepEqual(await (await ask(`/api/payments?ledger=${ledger}`)).json(), [{ amount: '0.2' }]);
  const failed = await ask('/api/payments?ledger=8');
  assert.deepEqual([failed.status, await failed.json()], [400, { error: 'limit exceeded' }]);
});

test('approves exactly what was on the screen, with its limits', async () => {
  const { ask, calls } = panel();
  assert.deepEqual(await (await ask('/api/allow', { body: APPROVAL })).json(), { hash: 'HASH' });
  assert.equal((await ask('/api/allow', { body: { ...APPROVAL, days: undefined } })).status, 200);
  assert.equal((await ask('/api/allow', { body: { ...APPROVAL, days: undefined, keepEnd: '2027-01-01 00:00 UTC' } })).status, 200);
  const limits = { token: 'CTOKEN', perPayment: '0.5', payee: 'GSELLER', keepEnd: undefined };
  assert.deepEqual(calls, [
    ['allow', 'http://x.test/a', '1', { ...limits, days: '30' }],
    ['allow', 'http://x.test/a', '1', { ...limits, days: undefined }],
    ['allow', 'http://x.test/a', '1', { ...limits, days: undefined, keepEnd: '2027-01-01 00:00 UTC' }],
  ]);
});

test('blocks a service, changes the agent key and renews', async () => {
  const { ask, calls } = panel();
  await ask('/api/block', { body: { to: 'GSELLER', token: 'CTOKEN' } });
  await ask('/api/agent-key/replace', { body: {} });
  await ask('/api/agent-key/remove', { body: {} });
  await ask('/api/renew', { body: {} });
  assert.deepEqual(calls, [['block', 'GSELLER', 'CTOKEN'], ['replaceAgentKey'], ['removeAgentKey'], ['renew']]);
});

test('a request of the agent can be taken off the list without the owner key', async () => {
  const { ask, calls } = panel({ password: 'pw' });
  assert.deepEqual(await (await ask('/api/dismiss', { body: { page: 'http://x.test/a' } })).json(), {});
  assert.deepEqual(calls, [['dismiss', 'http://x.test/a']]);
});

test('what is too long to be an address is turned down in words', async () => {
  const { ask, calls } = panel();
  const answer = await ask('/api/price', { body: { url: `http://x.test/?${'x'.repeat(10_000)}` } });
  assert.deepEqual([answer.status, await answer.json()], [413, { error: 'this is too long' }]);
  assert.deepEqual(calls, []);
});

test('asks for the password of a locked key, again after a wrong one', async () => {
  const { ask, calls } = panel({ password: 'pw' });
  const none = await ask('/api/renew', { body: {} });
  assert.equal(none.status, 403);
  assert.deepEqual(await none.json(), { error: 'the owner key is locked', password: 'needed' });
  const wrong = await ask('/api/renew', { body: { password: 'nope' } });
  assert.equal(wrong.status, 403);
  assert.deepEqual(await wrong.json(), { error: 'wrong password', password: 'wrong' });
  assert.deepEqual(calls, []);
  assert.equal((await ask('/api/renew', { body: { password: 'pw' } })).status, 200);
});

test('says what went wrong and goes on working', async () => {
  const fails = async () => { throw new Error('no connection'); };
  const { ask } = panel({ renew: fails, dismiss: fails });
  for (const path of ['/api/renew', '/api/dismiss']) {
    const failed = await ask(path, { body: {} });
    assert.deepEqual([failed.status, await failed.json()], [400, { error: 'no connection' }]);
  }
  assert.equal((await ask('/api/block', { body: { to: 'G', token: 'C' } })).status, 200);
  assert.equal((await ask('/api/renew', { method: 'POST' })).status, 400);
});

test('owner calls go one after another, or they would take the same turn on the network', async () => {
  let running = 0;
  let most = 0;
  const slow = async () => {
    most = Math.max(most, ++running);
    await new Promise((done) => setTimeout(done, 20));
    running--;
    return {};
  };
  const { ask } = panel({ renew: slow, allow: slow });
  await Promise.all([ask('/api/renew', { body: {} }), ask('/api/allow', { body: APPROVAL }), ask('/api/renew', { body: {} })]);
  assert.equal(most, 1);
});
