// The memory for an ordinary wallet, under the official x402 client as it is.
import test from 'node:test';
import assert from 'node:assert/strict';
import files, { readdir, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Hono } from 'hono';
import { Account, Keypair, MuxedAccount } from '@stellar/stellar-sdk';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { address, amount, call } from '../js/chain.js';
import { AgentKey } from '../js/keys.js';
import { withMemory } from '../x402/memory.js';
import { NotPaid } from '../x402/agent.js';
import { SELLER, byHand, folder, offer, offline, onNetwork, running, silent, until } from './helpers.js';

const NAMES = 'payment-identifier';
const NAMED = { [NAMES]: { info: { required: false } } };
const signer = { account: Keypair.random().publicKey(), key: new AgentKey() };
const TX = (n) => `${n}`.padStart(64, '0'); // the name of the transaction in which the shop took its payment number n

/**
 * An ordinary account at a shop that sells a page, numbered by the payments it has taken. While `mute`, it takes them and does not
 * answer until it has to `hangUp`, and while `closed` it takes none and answers with an error. While it is `down` nobody gets anything,
 * and no answer if it is `mute` as well, and `lost` is how many answers will not arrive. With `goOn` its pages stop in the middle until
 * that is done. It gives a page again only if it knows payments by name, and nothing for those that are `stale`. `seen` has what it got:
 * the payment, the header `x-mine`, the body and its type.
 * The network is at `ledger`, and shows the payments that the shop has taken, unless it is `silent`.
 */
async function shopping(t, { extensions = NAMED, ...terms } = {}) {
  const shop = { taken: [], seen: [], stale: new Set(), mute: false, closed: false, down: false, lost: 0, goOn: undefined };
  const required = encodePaymentRequiredHeader({ x402Version: 2, resource: { url: 'http://x.test/' }, accepts: [offer({ maxTimeoutSeconds: 300, ...terms })], extensions });
  const url = await running(t, new Hono().all('*', async (c) => {
    const payment = c.req.header('PAYMENT-SIGNATURE');
    const body = Buffer.from(await c.req.arrayBuffer()).toString('latin1');
    shop.seen.push({ payment, mine: c.req.header('x-mine'), body, type: c.req.header('content-type') });
    shop.hangUp = () => c.env.outgoing.destroy();
    if (shop.down) return shop.mute ? new Promise(() => {}) : c.text('down', 503);
    if (!payment || shop.stale.has(payment)) return c.body('', 402, { 'PAYMENT-REQUIRED': required });
    if (shop.closed) return c.text('sorry', 503);
    if (!shop.taken.includes(payment)) shop.taken.push(payment);
    else if (!extensions[NAMES]) return c.body('', 402, { 'PAYMENT-REQUIRED': required });
    if (shop.lost && shop.lost--) shop.hangUp();
    const n = `${shop.taken.indexOf(payment) + 1}`;
    if (shop.goOn) return c.body(ReadableStream.from(['page ', shop.goOn.then(() => n)]).pipeThrough(new TextEncoderStream()));
    return shop.mute ? new Promise(() => {}) : c.text(`page ${n}`);
  }));
  const network = { ledger: 1000, silent: false };
  const chain = offline();
  chain.server = {
    ...chain.server,
    getEvents: async () => ({ latestLedger: network.ledger, events: network.silent ? [] : shop.taken.map((_, i) => ({ txHash: TX(i + 1) })) }),
    getTransaction: async (hash) => onNetwork(decodePaymentSignatureHeader(shop.taken[Number(hash) - 1]).payload.transaction),
  };
  const sign = async ({ payTo, asset, amount: sum, maxTimeoutSeconds }) => {
    const transfer = call(asset, 'transfer', address(signer.account), address(payTo), amount(BigInt(sum)));
    return (await offline().prepare(transfer, { as: signer, ledgers: Math.ceil(maxTimeoutSeconds / 5) })).tx.toXDR();
  };
  const scheme = { scheme: 'exact', createPaymentPayload: async (x402Version, offered) => ({ x402Version, payload: { transaction: await sign(offered) } }) };
  const client = new x402Client().setSpendControls(false).register('stellar:testnet', scheme);
  const kept = await folder(t);
  const remembering = (ask = fetch) => withMemory(ask, { folder: kept, chain });
  /** The official client as another program would open it, over a `fetch` with a memory or one without. */
  const program = (ask = remembering()) => {
    const buy = wrapFetchWithPayment(ask, client);
    return async (init, page = url) => (await buy(page, init)).text();
  };
  /** Has a program pay, and ends that before the page comes. On disk it looks the same if the program itself has been stopped. */
  const cutShort = async (buy, init) => {
    const before = shop.taken.length;
    shop.mute = true;
    const call = buy(init);
    await until(() => shop.taken.length > before, call);
    shop.hangUp();
    shop.mute = false;
    await assert.rejects(call, /^TypeError: fetch failed$/);
  };
  const onDisk = async () => (await readdir(join(kept, 'payments')).catch(() => [])).length;
  const payments = () => shop.seen.flatMap(({ payment }) => payment ?? []);
  return { shop, network, chain, url, client, sign, remembering, program, cutShort, kept, onDisk, payments };
}

// Node.js forgets to call off a request that was made with a `Request`, once nobody holds that any more.
// This test goes first: after the others it did not notice.
test('a call ends when it is called off, even if memory has been cleared before', { timeout: 30_000 }, async (t) => {
  const { shop, sign, remembering, url, onDisk } = await shopping(t);
  setFlagsFromString('--expose-gc');
  const clear = runInNewContext('gc');
  const terms = offer({ maxTimeoutSeconds: 300 });
  const headers = { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader({ x402Version: 2, accepted: terms, payload: { transaction: await sign(terms) } }) };
  shop.mute = true;
  for (const [what, page, init, sent] of [['asks for a price', await silent(t), {}, 0], ['pays', url, { headers }, 1], ['shows that payment again', url, {}, 2]]) {
    const stop = new AbortController();
    const call = remembering()(page, { ...init, signal: stop.signal });
    await until(() => shop.seen.length === sent, call);
    for (let i = 0; i < 5; i++) await setTimeout(20).then(() => clear()); // with an argument it clears only what is new
    stop.abort(new Error('enough'));
    const ended = await Promise.race([call.catch((e) => e.message), setTimeout(5000, 'goes on', { ref: false })]);
    assert.deepEqual([what, ended, await onDisk()], [what, 'enough', Math.min(sent, 1)]);
  }
});

test('a program with the official client that is stopped after paying gets the page with its next call', async (t) => {
  const { shop, program, cutShort, onDisk } = await shopping(t);
  await cutShort(program());
  const buy = program();
  assert.deepEqual([await buy(), shop.taken.length, await onDisk()], ['page 1', 1, 0]);
  assert.deepEqual([await buy(), shop.taken.length, await onDisk()], ['page 2', 2, 0], 'after that it is another purchase');
  await cutShort(program(fetch));
  assert.deepEqual([await program(fetch)(), shop.taken.length], ['page 4', 4], 'without a memory it pays twice');
});

test('two calls at once are two purchases', async (t) => {
  const { shop, program } = await shopping(t);
  const buy = program();
  assert.deepEqual([(await Promise.all([buy(), buy()])).sort(), shop.taken.length], [['page 1', 'page 2'], 2]);
});

// The service has five minutes to take a payment. Waiting for that to pass after each error would be worse than having no memory.
test('after an error the next call shows the same payment again, and signs no other', async (t) => {
  const { shop, program, payments } = await shopping(t);
  const buy = program();
  shop.closed = true;
  assert.equal(await buy(), 'sorry');
  shop.closed = false;
  assert.deepEqual([await buy(), shop.taken.length, new Set(payments()).size], ['page 1', 1, 1]);
});
test('so it does after an error that nobody has read', async (t) => {
  const { shop, remembering, url, client, program, payments } = await shopping(t);
  shop.closed = true;
  assert.equal((await wrapFetchWithPayment(remembering(), client)(url)).status, 503);
  shop.closed = false;
  assert.deepEqual([await program()(), shop.taken.length, new Set(payments()).size], ['page 1', 1, 1]);
});

test('where a page is not given again, the next call says where the money went, and only one more pays', async (t) => {
  const { shop, remembering, program, cutShort, onDisk } = await shopping(t, { extensions: {} });
  const answers = [];
  const buy = program(remembering((...request) => fetch(...request).then((answer) => (answers.push(answer), answer))));
  await cutShort(buy);
  await assert.rejects(buy(), (e) => e.hash === TX(1) && /an earlier call .*ended without the page, after it had paid, transaction 0{63}1\. The service does not give the page for that\. One more call pays again/.test(e.message));
  assert.deepEqual([shop.taken.length, await onDisk()], [1, 0]);
  assert.ok(answers.every((answer) => answer.bodyUsed), 'none is left half read, which would hold up its connection');
  assert.deepEqual([await buy(), shop.taken.length], ['page 2', 2]);
});
// It takes a moment to remove a file, and longer while a program that looks for viruses holds it.
test('whoever is told where the money went hears it, even if the time of the call ends just then', async (t) => {
  const { shop, program, cutShort, onDisk } = await shopping(t, { extensions: {} });
  const buy = program();
  await cutShort(buy);
  const stop = new AbortController();
  const { rm } = files;
  const { mock } = t.mock.method(files, 'rm', (...words) => (stop.abort(), rm(...words)));
  syncBuiltinESMExports();
  try {
    await assert.rejects(buy({ signal: stop.signal }), { hash: TX(1) });
  } finally {
    mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual([stop.signal.aborted, await onDisk(), await buy(), shop.taken.length], [true, 0, 'page 2', 2]);
});
// It may still have the page, and in half a minute nobody repairs a server.
test('while the service does not work, the payment is kept for later and nothing more is paid', async (t) => {
  const { shop, program, cutShort, onDisk } = await shopping(t);
  const buy = program();
  await cutShort(buy);
  shop.down = true;
  for (const time of ['first', 'second']) {
    await assert.rejects(buy(), (e) => !('hash' in e) &&
      /^an earlier call .*ended without the page, after it had paid, transaction 0{63}1\. The service does not work now, or not in time\. Nothing more was paid, and the same call later asks for the page again$/.test(e.message), time);
  }
  assert.equal(await onDisk(), 1);
  shop.down = false;
  assert.deepEqual([await buy(), shop.taken.length, await onDisk()], ['page 1', 1, 0]);
});
// Whatever it answers to the payment: if it asks everybody else for the money, it is in order.
test('a service that works and gives no page for the payment has refused it', async (t) => {
  for (const refuse of [(shop) => shop.stale.add(shop.taken[0]), (shop) => (shop.closed = true)]) {
    const { shop, remembering, program, cutShort, onDisk } = await shopping(t);
    const answers = [];
    const buy = program(remembering((...request) => fetch(...request).then((answer) => (answers.push(answer), answer))));
    await cutShort(buy);
    refuse(shop);
    await assert.rejects(buy(), { hash: TX(1) });
    assert.deepEqual([shop.taken.length, await onDisk()], [1, 0]);
    assert.ok(answers.every((answer) => answer.bodyUsed), 'none is left half read');
  }
});
test('a service that is still at work on the page is given half a minute', async (t) => {
  const { shop, chain, program, cutShort } = await shopping(t);
  await cutShort(program());
  shop.closed = true;
  let waited = 0;
  chain.pause = async (seconds) => {
    waited += seconds;
    shop.closed = waited < 24;
  };
  assert.deepEqual([await program()(), shop.taken.length, waited], ['page 1', 1, 25]);
});
test('a page that is lost on the way again is asked for once more', async (t) => {
  const { shop, program, cutShort } = await shopping(t);
  await cutShort(program());
  shop.lost = 2; // before the network is asked, and once after that
  assert.deepEqual([await program()(), shop.taken.length], ['page 1', 1]);
});

test('a page that is given again has to begin in time, and not to end', async (t) => {
  const { shop, url, remembering, program, cutShort } = await shopping(t);
  await cutShort(program());
  const [runOut, { promise, resolve }] = [byHand(t), Promise.withResolvers()];
  Object.assign(shop, { lost: 1, goOn: promise });
  const page = await remembering()(url);
  assert.ok(AbortSignal.timeout.mock.callCount(), 'it was asked for a second time');
  runOut();
  resolve();
  assert.equal(await page.text(), 'page 1');
});
test('a service that keeps silent about a payment it has taken is not waited for as long as it likes', { timeout: 30_000 }, async (t) => {
  const { shop, chain, program, cutShort } = await shopping(t);
  const pauses = [];
  chain.pause = async (seconds) => void pauses.push(seconds);
  const { timeout } = AbortSignal;
  t.after(() => Object.assign(AbortSignal, { timeout }));
  AbortSignal.timeout = () => timeout.call(AbortSignal, 200);
  const buy = program();
  await cutShort(buy);
  shop.mute = true;
  const call = buy();
  await until(() => shop.seen.length === 3, call);
  shop.hangUp(); // the first time that it is shown the payment again, it may be the first it hears of it
  const ended = await Promise.race([call.catch((e) => e.hash), setTimeout(5000, 'goes on', { ref: false })]);
  assert.equal(ended, TX(1));
  await setTimeout(50);
  assert.deepEqual(pauses, [1]); // nothing goes on behind the back of whoever has left
});
test('nor is one that keeps silent to everybody', { timeout: 30_000 }, async (t) => {
  const { shop, program, cutShort, onDisk } = await shopping(t);
  const { timeout } = AbortSignal;
  t.after(() => Object.assign(AbortSignal, { timeout }));
  AbortSignal.timeout = () => timeout.call(AbortSignal, 200);
  const buy = program();
  await cutShort(buy);
  Object.assign(shop, { mute: true, down: true });
  const call = buy();
  await until(() => shop.seen.length === 3, call);
  shop.hangUp();
  const ended = await Promise.race([call.catch((e) => e.message), setTimeout(5000, 'goes on', { ref: false })]);
  assert.match(ended, /transaction 0{63}1\. The service does not work now/);
  assert.equal(await onDisk(), 1);
});

test('nothing more is paid until the network says that the earlier payment did not go through', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { shop, network, chain, program, onDisk, payments } = await shopping(t);
  chain.pause = async (seconds) => t.mock.timers.tick(seconds * 1000);
  const buy = program();
  shop.closed = true;
  await buy();
  await assert.rejects(buy(), /an earlier call .*ended without the page, and the network does not say whether it has paid\. Nothing was paid now, and the same call asks again/);
  assert.equal(await onDisk(), 1);
  shop.closed = false;
  shop.stale.add(payments()[0]);
  await assert.rejects(buy(), /does not say/);
  assert.deepEqual([shop.taken.length, new Set(payments()).size], [0, 1]);
  network.ledger = 1060; // it was good until then
  assert.deepEqual([await buy(), new Set(payments()).size, await onDisk()], ['page 1', 2, 0]);
});

// The money can leave right after the payment was signed, and the next call come much later.
test('the ledger is searched for as long as the service had time to take the money', async (t) => {
  const { chain, program, cutShort } = await shopping(t, { extensions: {} });
  const { getEvents } = chain.server;
  let since;
  chain.server.getEvents = ({ startLedger }) => ((since = startLedger), getEvents());
  await cutShort(program());
  await assert.rejects(program()(), { hash: TX(1) });
  assert.equal(since, 1060 - 300 - 5);
});
test('a payment that could be taken for hours is not sent, nor one without a word about that', async (t) => {
  for (const maxTimeoutSeconds of [3601, undefined]) {
    const { shop, sign, url, remembering, payments, onDisk } = await shopping(t);
    const [terms, transaction] = [offer({ maxTimeoutSeconds }), await sign(offer({ maxTimeoutSeconds: 3600 }))];
    const headers = { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader({ x402Version: 2, accepted: terms, payload: { transaction } }) };
    await assert.rejects(remembering()(url, { headers }), (e) => e instanceof NotPaid && /^this service may still take the money in an hour, and until then nobody could say what became of it\. Nothing was paid$/.test(e.message));
    assert.deepEqual([payments(), shop.taken, await onDisk()], [[], [], 0]);
  }
});

const infoOf = (payment) => decodePaymentSignatureHeader(payment).extensions?.[NAMES]?.info;
test('a payment gets a name where the service knows payments by name, unless it has one', async (t) => {
  const { program, payments, client, sign, remembering, url } = await shopping(t);
  await program()();
  assert.match(infoOf(payments()[0]).id, /^pay_[0-9a-f-]{36}$/);
  assert.equal(infoOf(payments()[0]).required, false);
  const terms = offer({ maxTimeoutSeconds: 300 });
  const payment = { x402Version: 2, accepted: terms, payload: { transaction: await sign(terms) }, extensions: { [NAMES]: { info: { id: 'pay_given_by_the_program' } } } };
  await (await remembering()(url, { headers: { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payment) } })).text();
  assert.equal(infoOf(payments()[1]).id, 'pay_given_by_the_program');
  const other = await shopping(t, { extensions: {} });
  await wrapFetchWithPayment(other.remembering(), client)(other.url);
  assert.equal(infoOf(other.payments()[0]), undefined);
});

test('the service gets the same request as at first, and all of it goes through the given fetch', async (t) => {
  const { shop, remembering, program, cutShort } = await shopping(t);
  let asked = 0;
  const buy = program(remembering((...request) => (asked++, fetch(...request))));
  const post = (body) => ({ method: 'POST', body, headers: { 'x-mine': 'yes' } });
  await cutShort(buy, post('{"a": 1, "b": [2]}'));
  assert.equal(await buy(post('{"a":1,"b":[3]}')), 'page 2', 'another request');
  assert.equal(await buy(post('{ "b": [2], "a": 1 }')), 'page 1', 'the same in other words');
  assert.deepEqual([shop.seen.at(-1).body, shop.seen.at(-1).mine], ['{"a": 1, "b": [2]}', 'yes']);
  assert.equal(asked, shop.seen.length);
});
test('a program may count the bytes of its requests itself', async (t) => {
  const { shop, program, cutShort } = await shopping(t);
  const counted = (body) => ({ method: 'POST', body, headers: { 'content-length': `${body.length}` } });
  await cutShort(program(), counted('{"a": 1}'));
  assert.deepEqual([await program()(counted('{"a":1}')), shop.taken.length], ['page 1', 1]);
});
test('a method, bytes and forms are compared as they are', async (t) => {
  const { shop, program, cutShort } = await shopping(t);
  const buy = program();
  const post = (body) => ({ method: 'POST', body });
  await cutShort(buy, post(Buffer.from('["\xff"]', 'latin1')));
  assert.equal(await buy(post(Buffer.from('["\xfe"]', 'latin1'))), 'page 2');
  assert.equal(await buy(post(Buffer.from('["\xff"]', 'latin1'))), 'page 1');
  const form = (city) => (f => (f.set('city', city), f))(new FormData());
  await cutShort(buy, post(form('Kyiv')));
  assert.deepEqual([await buy(post(form('Lviv'))), await buy(post(form('Kyiv')))], ['page 4', 'page 3']);
  const { type, body } = shop.seen.at(-1);
  assert.ok(body.startsWith(`--${type.split('boundary=')[1]}`), 'the line between its parts is the one that its header names');
  await cutShort(buy, post());
  assert.deepEqual([await buy(), await buy(post())], ['page 6', 'page 5']);
  await cutShort(buy, post('\ufeff[1]')); // with a mark in front that a reader of texts leaves out
  assert.deepEqual([await buy(post('[1]')), await buy(post('\ufeff[1]'))], ['page 8', 'page 7']);
});

test('a payment to an address with a number in it is remembered like any other', async (t) => {
  const { shop, program, cutShort } = await shopping(t, { payTo: new MuxedAccount(new Account(SELLER, '0'), '7').accountId() });
  await cutShort(program());
  assert.deepEqual([await program()(), shop.taken.length], ['page 1', 1]);
});
test('what cannot be read on disk is no payment', async (t) => {
  const { shop, program, cutShort, kept, onDisk } = await shopping(t);
  await cutShort(program());
  const [name] = await readdir(join(kept, 'payments'));
  await writeFile(join(kept, 'payments', name), JSON.stringify({ at: new Date().toISOString(), payment: '%%%' }));
  assert.deepEqual([await program()(), shop.taken.length, await onDisk()], ['page 2', 2, 0]);
  assert.ok(shop.seen.every(({ payment }) => payment !== '%%%'), 'and no service is asked about it');
});

test('what is no exact payment on Stellar testnet goes through as it is and is not kept', async (t) => {
  const { shop, sign, remembering, url, payments, onDisk } = await shopping(t);
  const ask = remembering();
  const terms = offer({ maxTimeoutSeconds: 300 });
  const mainnet = encodePaymentSignatureHeader({ x402Version: 2, accepted: { ...terms, network: 'stellar:pubnet' }, payload: { transaction: await sign(terms) }, extensions: NAMED });
  const elsewhere = encodePaymentSignatureHeader({ x402Version: 2, accepted: { ...terms, network: 'eip155:8453' }, payload: { signature: '0x' }, extensions: NAMED });
  const another = encodePaymentSignatureHeader({ x402Version: 2, accepted: { ...terms, scheme: 'upto' }, payload: { transaction: await sign(terms) }, extensions: NAMED });
  const unreadable = encodePaymentSignatureHeader({ x402Version: 2, accepted: terms, payload: { transaction: 'AAAA' }, extensions: NAMED });
  shop.closed = true;
  for (const payment of [mainnet, elsewhere, another, unreadable, 'nonsense']) {
    assert.equal((await ask(url, { headers: { 'PAYMENT-SIGNATURE': payment } })).status, 503);
    assert.equal(payments().at(-1), payment);
  }
  assert.equal((await ask(url)).status, 402);
  assert.equal(await onDisk(), 0);
});

test('whoever stops waiting is not kept waiting by the network, and leaves the payment to the next call', async (t) => {
  const { shop, network, chain, program, cutShort, onDisk } = await shopping(t);
  await cutShort(program());
  network.silent = true;
  shop.closed = true;
  const stop = new AbortController();
  let looks = 0;
  chain.pause = async () => {
    await setImmediate();
    if (++looks === 3) stop.abort(new Error('enough'));
  };
  await assert.rejects(program()({ signal: stop.signal }), /^Error: enough$/);
  await setTimeout(50); // a program that has nothing else to do can end now
  assert.deepEqual([looks, await onDisk()], [3, 1]);
  shop.closed = false;
  assert.deepEqual([await program()(), shop.taken.length], ['page 1', 1]);
});
test('nor by a network that does not answer at all', { timeout: 10_000 }, async (t) => {
  const { shop, chain, program, cutShort, onDisk } = await shopping(t);
  await cutShort(program());
  shop.closed = true;
  const stop = new AbortController();
  const { getEvents } = chain.server;
  chain.server.getEvents = () => new Promise(() => stop.abort(new Error('enough')));
  await assert.rejects(program()({ signal: stop.signal }), /^Error: enough$/);
  assert.equal(await onDisk(), 1);
  Object.assign(shop, { closed: false });
  Object.assign(chain.server, { getEvents });
  assert.deepEqual([await program()(), shop.taken.length], ['page 1', 1]);
});
test('nor does it go on asking the service for them', async (t) => {
  const { shop, chain, program, cutShort, onDisk } = await shopping(t);
  await cutShort(program());
  shop.closed = true;
  const [stop, pauses] = [new AbortController(), []];
  chain.pause = async (seconds) => {
    pauses.push(seconds);
    stop.abort(new Error('enough'));
  };
  await assert.rejects(program()({ signal: stop.signal }), /^Error: enough$/);
  await setTimeout(50);
  assert.deepEqual([pauses, await onDisk()], [[1], 1]);
});
test('a purchase that is called off before the payment is sent leaves nothing behind', async (t) => {
  const { sign, remembering, url, payments, onDisk } = await shopping(t);
  const terms = offer({ maxTimeoutSeconds: 300 });
  const headers = { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader({ x402Version: 2, accepted: terms, payload: { transaction: await sign(terms) } }) };
  await assert.rejects(remembering()(url, { headers, signal: AbortSignal.abort(new Error('no more')) }), /^Error: no more$/);
  assert.deepEqual([payments(), await onDisk()], [[], 0]);
});
