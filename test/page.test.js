// The panel's page as the owner sees it, in a browser without a window, over a real wallet on a scripted network.
// Where there is no browser these tests are skipped.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createAdaptorServer } from '@hono/node-server';
import { Hono } from 'hono';
import { Keypair, scValToNative } from '@stellar/stellar-sdk';
import { encodePaymentSignatureHeader } from '@x402/core/http';
import { XLM, address, amount, call } from '../js/chain.js';
import { AgentKey } from '../js/keys.js';
import { createPanel } from '../js/panel.js';
import { nameOf, putDown } from '../js/payments.js';
import { leaveRequest } from '../js/requests.js';
import { readJson, writeOwner } from '../js/store.js';
import { openBrowser } from './browser.js';
import { SELLER, accountOn, asked, asks, at, contract, offer, offline, page, paid, renting, running } from './helpers.js';

const browser = await openBrowser();
after(() => browser?.close());
const watch = (name, look) => test(name, { skip: !browser && 'there is no browser here' }, look);

const THIEF = Keypair.random().publicKey();
const ONE = 10_000_000n; // XLM
const shortly = (address) => `${address.slice(0, 6)}...${address.slice(-4)}`;
const shop = (t, payTo = SELLER) => page(t, asks(offer({ payTo, asset: XLM, amount: '200000' })));

/**
 * The panel of an account with 100 XLM that lets its agent pay these services 1 XLM a day, for ever unless they say `until` when.
 * `limits` is what the network has, by address, and `calls` what it was told to do, each once `ready` is. `network` is what else it answers.
 */
async function panel(t, { services = [], request, password, width, height, events = [], ready, ...network } = {}) {
  const limits = new Map(services.map(({ to, until = null }) => [to, { per_payment: ONE, per_day: ONE, left_today: ONE, until }]));
  const calls = [];
  const agent = new AgentKey();
  let known = agent.publicKey;
  const answers = { agent: () => known, balance: (id) => (id === XLM ? 100n * ONE : 0n), allowance: (_id, _token, to) => limits.get(scValToNative(to)) ?? null, ...network };
  const { home, chain, open } = await accountOn(t, answers, { agentSecret: agent.secret, services: services.map(({ url, to, token = XLM }) => ({ token, url, to })) });
  chain.server = { ...renting(1000, ...Array(10_000).fill(2_000_000)), getHealth: async () => ({}), getEvents: async () => ({ events }) };
  chain.change = async (operation) => {
    const [, method = 'renew', ...args] = operation.body.invokeHostFunctionOp ? asked(operation) : [];
    const [, to, per_payment, per_day, until] = args;
    calls.push(method);
    await ready;
    if (method === 'block') limits.delete(to);
    if (method === 'allow') limits.set(to, { per_payment, per_day, left_today: per_day, until });
    if (method === 'set_agent') [known] = args;
    return { hash: 'a'.repeat(64) };
  };
  if (password) {
    const file = join(home, 'owner.json');
    await writeOwner(file, { ...(await readJson(file)), password });
  }
  if (request) await leaveRequest(home, { reason: 'the forecast', price: '0.02', symbol: 'XLM', token: XLM, method: 'GET', ...request });
  let app;
  const url = await at(t, createAdaptorServer({ fetch: (...asking) => app.fetch(...asking) }));
  app = createPanel({ open: (askPassword) => open({ askPassword }), secret: 'SECRET', host: new URL(url).host, connect: {} });
  const view = await browser.page(`${url}/#SECRET`, { width, height });
  await view.until(() => document.body.dataset.state === 'open'); // before that no button does anything
  return { home, limits, calls, view };
}

const form = () => document.querySelector('.limits').checkVisibility() && document.getElementById('approve').innerText;
const error = () => document.getElementById('approve-error').textContent;
const note = () => document.getElementById('note').checkVisibility() && document.getElementById('note').innerText;
const values = () => ['per-day', 'per-payment', 'days'].map((id) => document.getElementById(id).value);

// agent.json is on the agent's side. A program there can give a service of its own the name of one that the owner trusts.
watch('a request gets limits for the address that its page names, not for one that goes by the same name', async (t) => {
  const honest = await shop(t);
  const { limits, view } = await panel(t, { services: [{ url: honest, to: THIEF }], request: { page: honest, to: THIEF } });
  await view.press('Set limits');
  assert.ok((await view.until(form)).includes(`0.02 XLM a request, paid to ${SELLER}`));
  await view.fill({ 'per-day': '20' });
  await view.press('Approve');
  assert.match(await view.until(note), /The agent may pay/);
  assert.deepEqual([limits.get(SELLER)?.per_day, limits.get(THIEF).per_day], [20n * ONE, ONE]);
});

watch('new limits show whose they are, and are not set if the page is paid somewhere else', async (t) => {
  const honest = await shop(t);
  const { limits, view } = await panel(t, { services: [{ url: honest, to: THIEF }] });
  await view.press('Change');
  assert.ok((await view.until(form)).includes(THIEF));
  await view.fill({ 'per-day': '20' });
  await view.press('Approve');
  assert.ok((await view.until(error)).includes(`paid to another address, ${SELLER}`));
  assert.equal(limits.get(THIEF).per_day, ONE);
  await view.fill({ 'per-day': '0.5', 'per-payment': '0.5' });
  await view.press('Approve');
  assert.match(await view.until(note), /The agent may pay/, 'to give it less is always possible');
  assert.equal(limits.get(THIEF).per_day, ONE / 2n);
});

watch('for a service that is approved already the form has its present limits, however the owner gets there', async (t) => {
  const url = await shop(t);
  const { limits, view } = await panel(t, { services: [{ url, to: SELLER }], request: { page: url, to: SELLER } });
  const begin = [
    () => view.press('Set limits'), () => view.press('Change'),
    ...[url, SELLER].map((typed) => async () => {
      await view.press('Add a service');
      await view.fill({ target: typed });
      await view.press('Check the price');
    }),
  ];
  for (const open of begin) {
    await open();
    assert.match(await view.until(form), new RegExp(`^New limits for [^]*paid to ${SELLER}`, 'i'));
    assert.deepEqual(await view.look(values), ['1', '1', '']);
    await view.press('Cancel');
  }
  await view.press('Change');
  await view.fill({ 'per-day': '3', days: '7' });
  await view.press('Approve');
  await view.until(note);
  assert.equal(limits.get(SELLER).per_day, 3n * ONE);
  await view.until(() => document.querySelector('#services li').innerText.includes('3 XLM a day, 1 a payment, until '));
});

// Without a word it would go on for ever.
watch('new limits leave the end of an approval where it is, unless the owner chooses another', async (t) => {
  const [url, until] = [await shop(t), 4_102_444_800n];
  const { limits, view } = await panel(t, { services: [{ url, to: SELLER, until }, { to: THIEF, until: 1_700_000_000n }] });
  const ends = () => [document.getElementById('days').value, document.getElementById('days').selectedOptions[0].text, document.getElementById('days').options.length];
  await view.press('Change');
  assert.deepEqual(await view.look(ends), ['keep', 'on 1\u00a0January\u00a02100', 6]);
  await view.fill({ 'per-day': '3', 'per-payment': '2' });
  await view.press('Approve');
  await view.until(note);
  assert.deepEqual(limits.get(SELLER), { per_payment: 2n * ONE, per_day: 3n * ONE, left_today: 3n * ONE, until });
  await view.press('Change', '#services li + li');
  assert.deepEqual(await view.look(ends), ['30', 'in a month', 5], 'what has ended has no end to keep');
});

// Another window may have changed it, or the server that is asked for it now is not honest.
watch('an end is not signed if it is not the one on the screen any more', async (t) => {
  const { limits, calls, view } = await panel(t, { services: [{ url: await shop(t), to: SELLER, until: 4_102_444_800n }] });
  await view.press('Change');
  limits.get(SELLER).until = null;
  await view.press('Approve');
  assert.ok((await view.until(error)).includes('does not end on 2100-01-01 00:00 UTC any more'));
  assert.deepEqual(calls, []);
});

// An approval is for an address, and that may have more than one page.
watch('another page of a seller that is approved gets the limits it would share, and they are enough for it', async (t) => {
  const url = await page(t, asks(offer({ payTo: SELLER, asset: XLM, amount: '30000000' })));
  const { view } = await panel(t, { services: [{ url: 'http://first.test/', to: SELLER }] });
  await view.press('Add a service');
  await view.fill({ target: url });
  await view.press('Check the price');
  assert.match(await view.until(form), new RegExp(`3 XLM a request, paid to ${SELLER}. That address is approved already, for first.test. These limits replace the present ones.`));
  assert.deepEqual(await view.look(values), ['3', '3', '']);
});

// What was paid today still counts after the limits have been changed.
watch('when the limit of today is used up, the form proposes one that is enough and says why', async (t) => {
  const url = await shop(t);
  const { limits, view } = await panel(t, { services: [{ url, to: SELLER }, { to: THIEF, until: 1_700_000_000n }], request: { page: url, to: SELLER } });
  const left = async (sum, words) => {
    limits.get(SELLER).left_today = sum;
    await view.press('Extend to 30 days'); // looks at the account again
    await view.until((words) => document.querySelector('#services .left').innerText.startsWith(words), words);
  };
  const usedUp = () => left(100_000n, '0.01 XLM');
  limits.get(THIEF).left_today = 0n; // as of any that has ended, whether something was paid or not
  await left(5_000_000n, '0.5 XLM');
  await view.press('Set limits');
  assert.doesNotMatch(await view.until(form), /today/, 'there is enough left');
  assert.deepEqual(await view.look(values), ['1', '1', '']);
  await view.press('Cancel');
  await usedUp();
  await view.press('Set limits');
  assert.ok((await view.until(form)).includes(`0.02 XLM a request, paid to ${SELLER}. The agent has spent 0.99 XLM of the limit today.`));
  assert.deepEqual(await view.look(values), ['1.01', '1', '']);
  await view.press('Approve');
  assert.match(await view.until(() => /may pay/.test(document.getElementById('note').innerText) && document.getElementById('note').innerText), /^The agent may pay 127\.0\.0\.1:\d+ up to 1\.01 XLM a day\./);
  assert.equal(limits.get(SELLER).per_day, 10_100_000n);
  await view.press('Change');
  assert.deepEqual(await view.look(values), ['1.01', '1', '']);
  await view.press('Cancel');
  await usedUp();
  await view.press('Add a service');
  await view.fill({ target: await shop(t) });
  await view.press('Check the price');
  assert.match(await view.until(form), /That address is approved already, for 127\.0\.0\.1:\d+\. These limits replace the present ones\. The agent has spent 1 XLM of the limit today\./);
  await view.press('Add a service');
  await view.fill({ target: await shop(t, THIEF) });
  await view.press('Check the price');
  assert.doesNotMatch(await view.until(form), /today/);
  assert.deepEqual(await view.look(values), ['1', '1', '30']);
});

const pending = () => ['submit', 'cancel'].map((id) => document.getElementById(id)).every((button) => button.disabled) && document.getElementById('submit').innerText;

watch('an approval on its way can neither be cancelled nor sent twice', async (t) => {
  const { promise: ready, resolve: go } = Promise.withResolvers();
  const { calls, view } = await panel(t, { ready });
  await view.press('Add a service');
  await view.fill({ target: SELLER });
  await view.press('Check the price');
  await view.until(form);
  await view.fill({ 'per-day': '1', 'per-payment': '1' });
  await view.press('Approve');
  assert.equal(await view.until(pending), 'Approving');
  const sent = await view.look(() => {
    const { fetch } = window;
    let requests = 0;
    window.fetch = (...asking) => (requests++, fetch(...asking));
    document.getElementById('approve').requestSubmit(); // as Enter does
    window.fetch = fetch;
    return requests;
  });
  assert.equal(sent, 0);
  go();
  await view.until(note);
  await view.press('Add a service');
  assert.equal(await view.look(() => document.getElementById('cancel').disabled), false);
  assert.deepEqual(calls.filter((method) => method === 'allow'), ['allow']);
});

watch('another address in the form is checked before it gets the limits', async (t) => {
  const { view } = await panel(t);
  await view.press('Add a service');
  await view.fill({ target: SELLER });
  await view.press('Check the price');
  await view.until(form);
  await view.fill({ target: THIEF });
  assert.equal(await view.look(form), false);
  await view.press('Check the price');
  assert.ok(await view.until(form));
});

watch('a form that was cancelled does not come back when a slow page answers', async (t) => {
  const { promise: ready, resolve: go } = Promise.withResolvers();
  const slow = new Hono().get('/', async (c) => (await ready, c.body('', 402, asks(offer({ asset: XLM })))));
  const { view } = await panel(t, { services: [{ to: SELLER }] });
  await view.press('Add a service');
  await view.fill({ target: `${await running(t, slow)}/` });
  await view.press('Check the price');
  await view.press('Cancel');
  go();
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(await view.look(() => document.getElementById('approve').checkVisibility()), false);
});

watch('what has been done is not told on top of the buttons of the next form', async (t) => {
  const { view } = await panel(t, { services: [{ to: THIEF }, { to: SELLER }], height: 720 });
  await view.press('Block');
  await view.until(note);
  await view.press('Add a service');
  assert.equal(await view.look(note), false);
  await view.fill({ target: SELLER });
  await view.press('Check the price');
  await view.until(form);
  await view.press('Copy address'); // with the form still open
  await view.until(note);
  const inReach = () => ['submit', 'cancel'].map((id) => document.getElementById(id)).every((button) => {
    const { left, top, width, height } = button.getBoundingClientRect();
    return document.elementFromPoint(left + width / 2, top + height / 2) === button;
  });
  assert.ok(await view.look(inReach));
});

// It pushes everything below it down.
watch('a click that was on its way when a request turned up does nothing', async (t) => {
  const { home, limits, view } = await panel(t, { services: [{ to: SELLER }] });
  await view.until(() => document.querySelector('#services .stop'));
  await view.look(() => {
    window.click = () => document.querySelector('#services .stop').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    new MutationObserver(window.click).observe(document.getElementById('requests'), { childList: true });
  });
  await leaveRequest(home, { page: 'http://x.test/', reason: 'the forecast', price: '0.02', symbol: 'XLM', to: SELLER, token: XLM });
  await view.until(() => document.querySelector('#requests li'));
  await new Promise((done) => setTimeout(done, 1000));
  assert.deepEqual([limits.size, await view.look(note)], [1, false]);
  await view.look(() => window.click());
  await view.until(note);
  assert.equal(limits.size, 0);
});

watch('a request that is there stays the same when another one comes, with the button the owner is at', async (t) => {
  const request = { page: 'http://x.test/', reason: 'the forecast', price: '0.02', symbol: 'XLM', to: SELLER, token: XLM };
  const { home, view } = await panel(t, { request });
  await view.until(() => document.querySelector('#requests button')?.focus() ?? document.activeElement.textContent === 'Set limits');
  await leaveRequest(home, { ...request, page: 'http://y.test/' });
  await view.until(() => document.querySelectorAll('#requests li').length === 2);
  assert.equal(await view.look(() => document.activeElement.closest('li')?.innerText.includes('x.test')), true);
  assert.ok(await view.look(() => document.querySelector('#requests li').innerText.includes('y.test')), 'the newest is on top');
});

// The list of payments has this one too, and says nothing of a page.
watch('the owner sees what was signed for a page that nobody got, for as long as nobody has it', async (t) => {
  const { home, view } = await panel(t);
  const transfer = call(XLM, 'transfer', address(contract(1)), address(SELLER), amount(ONE / 4n));
  const { tx } = await offline().prepare(transfer, { as: { account: contract(1), key: new AgentKey() }, ledgers: 10 });
  const payment = encodePaymentSignatureHeader({ x402Version: 2, payload: { transaction: tx.toXDR() } });
  const url = 'http://x.test/weather';
  const at = new Date(Date.now() - 26 * 3_600_000); // a job that runs every night looks for it a day later
  const sent = { payment, account: contract(1), url, method: 'GET', at: at.toISOString() };
  const [one, another] = await Promise.all([1, 2].map(async () => putDown(home, await nameOf(contract(1), url), sent))); // by two programs
  one.leave();
  another.leave();
  const cards = () => document.querySelectorAll('#unfinished li').length === 2 && document.querySelector('#unfinished li').innerText;
  const time = [at.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }), at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })];
  const words = `^No page yet from x\\.test/weather\\s+0\\.25 XLM to ${shortly(SELLER)}, signed on ${time.join(' at ')}\\. When your agent asks for this page again, it looks for this payment before it pays anything\\.$`;
  assert.match(await view.until(cards), new RegExp(words));
  await Promise.all([one.drop(), another.drop()]);
  await view.until(() => !document.querySelector('#unfinished li'));
});

// While it stood there, a second click could hit what had taken the place of the next one: the button that blocks a service.
watch('a request that is dismissed goes at once, and does not come back', async (t) => {
  const { view } = await panel(t, { request: { page: 'http://x.test/', to: SELLER } });
  await view.look(() => {
    const { fetch } = window;
    window.looks = [];
    window.fetch = async (...asking) => {
      const answer = await fetch(...asking);
      if (asking[0] === '/api/account') await new Promise((goOn) => window.looks.push(goOn));
      return answer;
    };
  });
  await view.until(() => window.looks.length === 1);
  await view.press('Dismiss');
  await view.until(() => window.looks.length === 2);
  assert.equal(await view.look(() => document.querySelectorAll('#requests li').length), 0);
  await view.look(() => void window.looks[0]());
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(await view.look(() => document.querySelectorAll('#requests li').length), 0);
});

const sum = () => document.getElementById('balance').innerText;

watch('the panel looks at the account as soon as its owner comes back to it', async (t) => {
  const url = await shop(t);
  const { home, view } = await panel(t);
  await leaveRequest(home, { page: url, to: SELLER, reason: 'the forecast', price: '0.02', symbol: 'XLM', token: XLM, method: 'GET' });
  const back = Date.now();
  await view.look(() => document.dispatchEvent(new Event('visibilitychange')));
  await view.until(() => document.querySelector('#requests li'));
  assert.ok(Date.now() - back < 4000, 'by itself it looks every six seconds');
});

// The panel has the same address after every start. What is new follows the #, and for that alone no browser loads a page again.
watch('a new link works in the tab that is open already, and an old one shows nothing of the account', async (t) => {
  const { view } = await panel(t, { services: [{ to: SELLER }] });
  const goTo = (secret) => view.look((secret) => void (location.hash = secret), secret);
  await goTo('OLD');
  await view.until(() => document.getElementById('balance').innerText === 'This link is out of date');
  assert.equal(await view.look(() => document.querySelector('main').checkVisibility()), false);
  await goTo('SECRET');
  await view.until(() => document.body.dataset.state === 'open');
  assert.match(await view.look(sum), /^100.XLM$/);
});

watch('when the panel has stopped, its page says so, shows nothing of the account and calls for nobody', async (t) => {
  const { view } = await panel(t, { services: [{ to: SELLER }], request: { page: 'http://x.test/', to: SELLER } });
  await view.until(() => document.title.startsWith('(1)'));
  await view.look(() => void (window.fetch = () => Promise.reject(new TypeError('Failed to fetch'))));
  await view.press('Dismiss');
  await view.until(() => document.getElementById('balance').innerText === 'The panel is not running');
  assert.deepEqual(await view.look(() => [document.title, document.querySelector('main').checkVisibility()]), ['Quasar panel', false]);
});

const today = () => document.getElementById('today').innerText.replaceAll('\u00a0', ' ');

watch('the agent may spend what the limits leave, or the balance if there is less, and nothing at a service that has ended or sleeps', async (t) => {
  const services = [{ to: SELLER }, { to: THIEF }, { to: contract(5), until: 1_700_000_000n }];
  const says = async (options) => (await panel(t, { services, ...options })).view.look(today);
  assert.equal(await says(), 'Your agent may spend 2 XLM more today');
  assert.equal(await says({ balance: () => ONE / 2n }), 'Your agent may spend 0.5 XLM more today');
  const { view } = await panel(t, { services, fees: { allowance: 71_874 } });
  assert.equal(await view.look(today), 'Your agent has nothing left to spend on the services below');
  assert.deepEqual(await view.look(() => [...document.querySelectorAll('#services .left')].map((left) => left.innerText)), ['Asleep', 'Asleep', 'Ended']);
  assert.match(await view.look(() => document.getElementById('active').innerText), /Extend it to wake the services that are asleep\.$/);
});

const keys = () => [document.getElementById('key-state').innerText, ...[...document.querySelectorAll('[aria-labelledby=key-title] button')].filter((b) => b.checkVisibility()).map((b) => b.innerText)];

watch('the agent key can be turned off and on again', async (t) => {
  const { calls, view } = await panel(t, { services: [{ to: SELLER }] });
  assert.deepEqual(await view.look(keys), ['The key is on. Replace it if it may have been copied.', 'Replace', 'Turn off']);
  await view.press('Turn off');
  assert.equal(await view.until(note), 'The agent can no longer pay. See the transaction');
  assert.deepEqual(await view.look(keys), ['The agent has no working key and cannot pay.', 'Turn on']);
  assert.equal(await view.look(today), 'Your agent cannot pay now');
  await view.press('Turn on');
  await view.until(() => document.getElementById('key-state').innerText.startsWith('The key is on.'));
  assert.deepEqual(calls, ['set_agent', 'set_agent']);
});

watch('a button at work says so until it is done, whatever else happens on the page', async (t) => {
  const { promise: ready, resolve: go } = Promise.withResolvers();
  let xlm = 100n * ONE;
  const { view } = await panel(t, { ready, balance: () => xlm, request: { page: 'http://x.test/', to: SELLER } });
  await view.press('Replace');
  xlm = 99n * ONE;
  await view.press('Dismiss');
  await view.until(() => document.getElementById('balance').innerText.startsWith('99')); // the page has looked again
  assert.deepEqual((await view.look(keys)).slice(1), ['Replacing', 'Turn off']);
  go();
  await view.until(note);
  assert.deepEqual((await view.look(keys)).slice(1), ['Replace', 'Turn off']);
});

watch('the owner learns of a key that is not here, and of one that has no password', async (t) => {
  const warned = () => document.getElementById('unlocked').checkVisibility();
  const { view } = await panel(t, { services: [{ to: SELLER }], agent: () => new AgentKey().publicKey });
  assert.deepEqual(await view.look(keys), ['The account has a key that is not the one here. Whoever has it can pay.', 'Replace', 'Turn off']);
  assert.equal(await view.look(today), 'A key that is not here may spend 1 XLM more today');
  assert.equal(await view.look(warned), true);
  assert.equal(await (await panel(t, { password: 'right' })).view.look(warned), false);
});

watch('the account can be kept active for longer', async (t) => {
  const { calls, view } = await panel(t);
  await view.press('Extend to 30 days');
  assert.equal(await view.until(note), 'The account is active for 30 days from now. See the transaction');
  assert.deepEqual(calls, ['renew']);
});

watch('all payments of a day can be seen', async (t) => {
  const { view } = await panel(t, { events: Array.from({ length: 12 }, (_, n) => paid(900 + n, ONE)) });
  const rows = () => document.querySelectorAll('#payments li').length;
  assert.equal(await view.until(rows), 8);
  await view.press('Show all 12');
  assert.equal(await view.look(rows), 12);
  assert.equal(await view.look(() => document.getElementById('all-payments').checkVisibility()), false);
});

// The network can take longer to answer one question than the next.
watch('an older look at the account does not take the place of a newer one', async (t) => {
  const { view } = await panel(t, { services: [{ to: SELLER }] });
  await view.look(() => {
    const { fetch } = window;
    window.fetch = async (...asking) => {
      const answer = await fetch(...asking);
      if (asking[0] === '/api/account' && !window.late) await new Promise((goOn) => (window.late = goOn));
      return answer;
    };
  });
  await view.until(() => window.late);
  await view.press('Block');
  await view.until(() => !document.querySelector('#services li'));
  await view.look(() => void window.late());
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(await view.look(() => document.querySelectorAll('#services li').length), 0);
});

// The name comes from agent.json as well, so it never stands alone.
watch('the address of a service is beside its name, and in the words about it', async (t) => {
  const { view, limits } = await panel(t, { services: [{ url: 'http://honest.test/', to: THIEF }] });
  assert.equal(await view.until(() => document.querySelector('#services li > div')?.innerText.split('\n').filter(Boolean).slice(0, 2).join()), `honest.test,Paid to ${shortly(THIEF)}`);
  await view.press('Block');
  assert.ok((await view.until(note)).startsWith(`honest.test (${shortly(THIEF)}) is blocked.`));
  assert.equal(limits.size, 0);
  await view.until(() => !document.querySelector('#services li'));
});

watch('the list of payments has the address beside the name as well', async (t) => {
  const { view } = await panel(t, { services: [{ url: 'http://honest.test/', to: THIEF }], events: [paid(900, ONE, THIEF)] });
  assert.equal(await view.until(() => document.querySelector('#payments li span')?.innerText.replaceAll(/\s+/g, ' ')), `honest.test (${shortly(THIEF)})`);
});

watch('an address that has no room beside the name stands right under it', async (t) => {
  const { view } = await panel(t, { services: [{ url: 'http://honest.test/data', to: THIEF }], events: [paid(900, ONE, THIEF)], width: 390 });
  const [name, address] = await view.until(() => {
    const of = document.querySelector('#payments li span');
    if (!of) return undefined;
    const words = document.createRange();
    words.selectNodeContents(of.lastChild);
    words.setStart(of.lastChild, of.lastChild.data.indexOf('('));
    return [of.firstChild, words].map((part) => (({ left, top }) => ({ left, top }))(part.getBoundingClientRect()));
  });
  assert.deepEqual([address.left, address.top > name.top], [name.left, true]);
});

// Nobody may take these numbers for money.
watch('the page says that this is a test network, and how much all services together may get a day', async (t) => {
  const { view } = await panel(t, { services: [{ to: SELLER }, { to: THIEF }] });
  const inAll = () => document.getElementById('in-all').checkVisibility() && document.getElementById('in-all').innerText;
  assert.equal(await view.until(inAll), 'Together: 2\u00a0XLM a day');
  assert.match(await view.look(() => document.querySelector('header .top').innerText), /on testnet$/);
  await view.press('Block');
  await view.until(() => !document.getElementById('in-all').checkVisibility());
});

// The panel may be behind other windows. The agent cannot call its owner.
watch('the name of the tab says how many requests are waiting, also while nobody looks at the page', async (t) => {
  const page = 'http://x.test/';
  const { home, view } = await panel(t, { services: [{ to: SELLER }], request: { page, to: SELLER } });
  assert.equal(await view.until(() => document.title.startsWith('(') && document.title), '(1) Quasar panel');
  await view.press('Dismiss');
  await view.until(() => document.title === 'Quasar panel');
  await view.look(() => Object.defineProperty(document, 'hidden', { value: true }));
  await leaveRequest(home, { page, reason: 'the forecast', price: '0.02', symbol: 'XLM', to: SELLER, token: XLM });
  const later = (ms) => (Date.now = () => performance.timeOrigin + performance.now() + ms);
  await view.look(later, 50_000);
  await new Promise((done) => setTimeout(done, 6500));
  assert.equal(await view.look(() => document.title), 'Quasar panel', 'the network is not asked for every few seconds then');
  await view.look(later, 61_000);
  assert.ok(await view.until(() => document.title.startsWith('(1)')));
});

watch('the whole address of the account can be copied, to send money there', async (t) => {
  const { view } = await panel(t);
  await view.look(() => void (navigator.clipboard.writeText = async (text) => void (window.copied = text)));
  await view.press('Copy address');
  assert.match(await view.until(note), /^Copied/);
  assert.equal(await view.look(() => window.copied), contract(1));
});

watch('a locked key asks for its password, and again after a wrong one', async (t) => {
  const { limits, view } = await panel(t, { services: [{ to: SELLER }], password: 'right' });
  await view.press('Block');
  for (const [typed, hint] of [['wrong', ''], ['right', 'That is not the password']]) {
    await view.until((hint) => document.getElementById('ask').open && document.getElementById('ask-error').textContent === hint, hint);
    assert.equal(limits.size, 1);
    await view.fill({ password: typed });
    await view.press('Continue');
  }
  await view.until(note);
  assert.equal(limits.size, 0);
});

watch('what strangers write is shown as text', async (t) => {
  const markup = '<img src=x onerror=alert(1)><b>free</b>';
  const { view } = await panel(t, { request: { page: 'http://x.test/', reason: markup, price: markup, symbol: markup, problem: markup, to: SELLER } });
  assert.equal(await view.until(() => document.querySelector('#requests q')?.textContent), markup);
  assert.equal(await view.look(() => document.querySelector('#requests .rules').textContent), `${markup} ${markup} a request. Not possible when it asked: ${markup}`);
  assert.equal(await view.look(() => document.querySelectorAll('#requests :is(img, b)').length), 0);
});

watch('the page fits a phone', async (t) => {
  const url = `http://${'long-name.'.repeat(12)}test/${'a'.repeat(150)}`;
  const { view } = await panel(t, { services: [{ url, to: SELLER }], request: { page: url, to: SELLER, reason: 'w'.repeat(200) }, width: 360 });
  const [name, account] = await view.look(() => ['.logo', '#explorer'].map((one) => document.querySelector(one).getBoundingClientRect().toJSON()));
  assert.ok(name.right + 12 <= account.left && account.top < name.bottom, `in one line, with room between them: ${JSON.stringify({ name, account })}`);
  await view.press('Change');
  await view.until(form);
  assert.equal(await view.look(() => document.documentElement.scrollWidth), 360);
  await view.press('Block');
  await view.until(note);
  assert.ok(await view.look(() => document.getElementById('note').scrollWidth <= document.getElementById('note').clientWidth));
});

// A token of a stranger is shown with its address, and may have any number of them.
watch('long sums and large letters leave room for everything else', async (t) => {
  const much = 9_223_372_036_854_775_807n;
  const limits = { per_payment: much, per_day: much, left_today: much, until: null };
  const { view } = await panel(t, { services: [{ url: 'http://honest.test/', to: SELLER, token: contract(9) }], allowance: () => limits, balance: () => much, width: 1280 });
  assert.ok(await view.look(() => document.querySelector('.name').getBoundingClientRect().width) > 200);
  const { view: phone } = await panel(t, { services: [{ to: SELLER }], balance: () => 994_582_331n, width: 360 });
  const touching = await phone.look(() => Array.from({ length: 101 }, (_, n) => 100 + n).filter((size) => {
    document.documentElement.style.fontSize = `${size}%`;
    const [name, account] = ['.logo', '#explorer'].map((one) => document.querySelector(one).getBoundingClientRect());
    return account.top < name.bottom && account.left < name.right + 12;
  }));
  assert.deepEqual(touching, [], 'the name and the address move into two lines before they touch');
  await phone.look(() => void (document.documentElement.style.fontSize = '200%'));
  assert.equal(await phone.look(() => document.documentElement.scrollWidth), 360);
  const [link, balance] = await phone.look(() => ['explorer', 'balance'].map((id) => document.getElementById(id).getBoundingClientRect().toJSON()));
  assert.ok(balance.left >= 0 && balance.right <= 360 && link.bottom <= balance.top, JSON.stringify({ link, balance }));
  assert.ok(await phone.look(() => document.getElementById('balance').scrollWidth <= document.getElementById('balance').clientWidth), 'the sum is not cut off');
});

// Something else may be done while the form is open, and that is told at the bottom of the window.
watch('a form that opens can be seen whole, with room below it for what is told', async (t) => {
  const { view } = await panel(t, { services: [{ url: 'http://honest.test/', to: SELLER }], width: 1280, height: 700 });
  await view.press('Change');
  await view.until(form);
  const { top, below } = await view.look(() => {
    const { top, bottom } = document.getElementById('approve').getBoundingClientRect();
    return { top, below: innerHeight - bottom };
  });
  assert.ok(top >= 0 && below > 100, JSON.stringify({ top, below }));
});
