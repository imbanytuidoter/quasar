// The agent can ask to pay for something. Only the owner can say yes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono } from 'hono';
import { XLM } from '../js/chain.js';
import { AgentKey } from '../js/keys.js';
import { readJson, writeJson } from '../js/store.js';
import { SELLER, accountOn, asks, contract, offer, page, running } from './helpers.js';

const agent = new AgentKey();
const shop = (t, over) => page(t, asks(offer({ asset: XLM, amount: '5000000', ...over })));

const PLENTY = { per_payment: 10n ** 7n, per_day: 10n ** 7n, left_today: 10n ** 7n };
/** An account whose agent has this allowance everywhere, by default none. */
async function account(t, allowance = null, balance = 10n ** 9n) {
  const answers = { agent: () => agent.publicKey, balance: () => balance, allowance: () => allowance };
  const on = await accountOn(t, answers, { agentSecret: agent.secret });
  const wallet = await on.open();
  return { ...on, wallet, waiting: async () => (await wallet.status()).requests };
}

/** Writes a request the way any program on this computer can. */
const plant = (home, page, over, name = createHash('sha256').update(String(page)).digest('hex')) =>
  writeJson(join(home, 'requests', `${name}.json`), { page, reason: 'why', price: '0.1', symbol: 'XLM', to: SELLER, token: XLM, at: new Date().toISOString(), ...over });

test('a request says what the agent wants to pay for and why, and approves nothing', async (t) => {
  const { wallet, waiting, chain, onDisk } = await account(t);
  chain.change = () => assert.fail('changed something on chain');
  const before = await onDisk();
  const url = await shop(t);
  assert.deepEqual(await wallet.ask(url, 'Live fees for the report'), { asked: true, problem: undefined });
  const [{ at, ...request }] = await waiting();
  assert.deepEqual(request, { page: url, reason: 'Live fees for the report', price: '0.5', symbol: 'XLM', to: SELLER, token: XLM });
  assert.ok(Date.now() - Date.parse(at) < 5000);
  assert.deepEqual(await onDisk(), before);
});

test('there is no need to ask for what can be paid already', async (t) => {
  const { wallet, waiting } = await account(t, PLENTY);
  assert.deepEqual(await wallet.ask(await shop(t), 'why'), { asked: false });
  assert.deepEqual(await waiting(), []);
});

test('what new limits would not solve is said with the request', async (t) => {
  const problem = async (...given) => {
    const { wallet, waiting } = await account(t, ...given);
    const { problem: told } = await wallet.ask(await shop(t), 'why');
    assert.equal((await waiting())[0].problem, told, 'the agent and the owner read the same');
    return told;
  };
  assert.equal(await problem(PLENTY, 0n), 'not enough money in the account');
  assert.equal(await problem({ ...PLENTY, left_today: 0n }), undefined);
});

test('a page that costs nothing cannot be asked for', async (t) => {
  const { wallet, waiting } = await account(t);
  const free = await running(t, new Hono().get('/', (c) => c.text('here you are')));
  await assert.rejects(wallet.ask(free, 'why'), /did not ask for a payment/);
  assert.deepEqual(await waiting(), []);
});

// Asked in any other way it tells what it does, and costs nothing.
test('a page that is paid only when something is sent to it can be asked for and approved', async (t) => {
  const { wallet, waiting } = await account(t);
  const url = await running(t, new Hono()
    .get('/', (c) => c.text('POST a text here'))
    .post('/', (c) => c.body('', 402, asks(offer({ asset: XLM, amount: '5000000' })))));
  assert.equal((await wallet.price(url, 'POST')).price, '0.5');
  await wallet.ask(url, 'to translate', 'POST');
  const [{ page: asked }] = await waiting();
  // The panel reads the price once more before the owner decides, and an owner may type the address without the last slash.
  for (const page of [asked, asked.slice(0, -1)]) assert.equal((await wallet.price(page)).price, '0.5');
  assert.equal((await wallet.allow(asked, '1')).to, SELLER);
  assert.deepEqual(await waiting(), []);
});

// Nobody could tell where it leads, and the panel does not take any length.
test('an address too long to read is not put before the owner', async (t) => {
  const { wallet, waiting } = await account(t);
  await assert.rejects(wallet.ask(`${await shop(t)}?${'x'.repeat(2000)}`, 'why'), /too long/);
  assert.deepEqual(await waiting(), []);
});

test('asking again replaces the old request, and only the last five wait', async (t) => {
  const { home, wallet, waiting } = await account(t);
  const url = await shop(t);
  await wallet.ask(url, 'first');
  await wallet.ask(url, 'second');
  assert.deepEqual((await waiting()).map((r) => r.reason), ['second']);
  for (const n of [1, 2, 3, 4, 5]) await wallet.ask(`${url}?${n}`, `page ${n}`);
  const last = ['page 5', 'page 4', 'page 3', 'page 2', 'page 1'];
  assert.deepEqual((await waiting()).map((r) => r.reason), last);
  assert.equal((await readdir(join(home, 'requests'))).length, 5);
  // Whoever writes the files by hand does not clean up.
  const [name] = await readdir(join(home, 'requests'));
  const old = await readJson(join(home, 'requests', name));
  await plant(home, 'http://a.test/', { ...old, page: 'http://a.test/', reason: 'old', at: new Date(Date.now() - 60_000).toISOString() });
  assert.deepEqual((await waiting()).map((r) => r.reason), last);
});

// An agent does several things at once, and the owner answers whenever it suits.
test('requests left and answered at the same moment do not undo one another', async (t) => {
  const { wallet, waiting } = await account(t);
  const url = await shop(t);
  const pages = async () => (await waiting()).map((r) => r.reason).sort();
  await Promise.all([1, 2, 3].map((n) => wallet.ask(`${url}?${n}`, `page ${n}`)));
  assert.deepEqual(await pages(), ['page 1', 'page 2', 'page 3']);
  await Promise.all([wallet.dismiss(`${url}?1`), wallet.ask(`${url}?4`, 'page 4')]);
  assert.deepEqual(await pages(), ['page 2', 'page 3', 'page 4']);
  await Promise.all([1, 2, 3].map(() => wallet.dismiss(`${url}?2`)));
  assert.deepEqual(await pages(), ['page 3', 'page 4']);
});

// The reason comes from an agent that may have been talked into something.
test('a reason is one short line, with nothing invisible in it', async (t) => {
  const { wallet, waiting } = await account(t);
  const url = await shop(t);
  const reason = async (text) => {
    await wallet.ask(url, text);
    return (await waiting())[0].reason;
  };
  assert.equal(await reason('  pay\n\nnow\u202e\u200b please\u0007 '), 'pay now please');
  assert.equal(await reason('word '.repeat(1000)), `${'word '.repeat(39)}word\u2026`, 'the owner sees that there was more');
  assert.equal(await reason('\u{1f426}'.repeat(201)), `${'\u{1f426}'.repeat(199)}\u2026`);
  assert.equal(await reason(undefined), '');
  assert.equal(await reason(42), '42');
});

test('a request is answered by an approval or taken off the list by the owner', async (t) => {
  const { home, wallet, waiting } = await account(t);
  const [first, second] = [await shop(t), await shop(t, { payTo: contract(7) })];
  const left = async () => (await waiting()).map((r) => r.reason).sort();
  await wallet.ask(first, 'first');
  await wallet.ask(second, 'second');
  await wallet.allow(SELLER, '1', { token: contract(6) }); // that is not what it asks for
  assert.deepEqual(await left(), ['first', 'second']);
  await wallet.allow(SELLER, '1'); // by the address it is paid at
  assert.deepEqual(await left(), ['second']);
  await plant(home, first, { to: contract(8) }); // the service was paid at another address then
  await wallet.allow(first, '1');
  assert.deepEqual(await left(), ['second']);
  await wallet.dismiss(second);
  assert.deepEqual(await left(), []);
});

test('a request that nobody answered in a day is no longer shown', async (t) => {
  const { home, wallet, waiting } = await account(t);
  await wallet.ask(await shop(t), 'old');
  const [name] = await readdir(join(home, 'requests'));
  const file = join(home, 'requests', name);
  await writeJson(file, { ...(await readJson(file)), at: new Date(Date.now() - 25 * 3600 * 1000).toISOString() });
  assert.deepEqual(await waiting(), []);
});

// The agent's side can write these files by hand. A line break in one could bring a command of its own for the owner to copy.
test('a request written by hand is one short line in every part, or it is not shown', async (t) => {
  const { home, wallet, waiting } = await account(t);
  await plant(home, 'http://a.test/', { reason: 'fees"\n  Approve with: node quasar send', symbol: 'XLM\u202e\n', price: 5, problem: null });
  const odd = [5, null, 'http://a.test/\nnode quasar send', 'http://a.test/ send', 'node quasar send', 'javascript:alert(1)', `http://a.test/${'x'.repeat(2000)}`];
  for (const page of odd) await plant(home, page);
  await plant(home, 'http://a.test/c', {}, 'planted'); // under this name nothing could take it off the list
  const [request, ...rest] = await waiting();
  assert.deepEqual(rest, []);
  assert.deepEqual([request.page, request.reason, request.symbol, request.price], ['http://a.test/', 'fees" Approve with: node quasar send', 'XLM', '5']);
  assert.ok(!request.problem);
  await wallet.dismiss('http://a.test/');
  assert.deepEqual(await waiting(), []);
});

test('a request written by hand does not keep the owner from looking at the page', async (t) => {
  const { home, wallet } = await account(t);
  const url = await shop(t);
  for (const method of ['x'.repeat(300), 'NO SUCH', '', 5]) {
    await plant(home, url, { method });
    assert.equal((await wallet.price(url)).price, '0.5');
  }
});

test('a request that cannot be read hides nothing but itself', async (t) => {
  const { home, wallet, waiting } = await account(t);
  await wallet.ask(await shop(t), 'fine');
  await writeFile(join(home, 'requests', 'broken.json'), '{"page"');
  assert.deepEqual((await waiting()).map((r) => r.reason), ['fine']);
});
