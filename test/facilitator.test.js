// Who settles the payments: the public service, or this computer while that one is out of order or busy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { Hono } from 'hono';
import { xdr } from '@stellar/stellar-sdk';
import { ExactStellarScheme } from '@x402/stellar/exact/facilitator';
import { address, amount } from '../js/chain.js';
import { AgentKey } from '../js/keys.js';
import { accountsOf, findFacilitator, ownFacilitator } from '../x402/facilitator.js';
import { QuasarExactScheme } from '../x402/scheme.js';
import { NOBODY, byHand, contract, matching, offer, offline, onNetwork, running, silent } from './helpers.js';

const kind = (network) => ({ x402Version: 2, scheme: 'exact', network, extra: { areFeesSponsored: true } });
const answering = (t, kinds, verify, settle) => running(t, new Hono()
  .get('/supported', (c) => c.json({ kinds, extensions: [], signers: {} }))
  .post('/verify', verify).post('/settle', settle));
const asked = { scheme: 'exact', network: 'stellar:testnet' };
const payment = [{ x402Version: 2, accepted: { ...asked, network: 'stellar:pubnet' }, payload: {} }, asked];
const done = { success: true, transaction: 'ab'.repeat(32), network: 'stellar:testnet' };

test('the public facilitator is used as long as it works', async (t) => {
  const url = await answering(t, [kind('eip155:84532'), kind('stellar:testnet')], (c) => c.json({ isValid: true }), (c) => c.json(done));
  const needless = () => assert.fail('no help is needed');
  const { facilitator, name } = await findFacilitator({ url, fund: needless, tell: needless });
  assert.equal(name, url);
  assert.deepEqual((await facilitator.getSupported()).kinds[1], kind('stellar:testnet'));
  assert.equal((await facilitator.verify(...payment)).isValid, true);
  assert.deepEqual(await facilitator.settle(...payment), done);
});

// It submits everybody's payments from one account, so of two at the same time one fails.
test('a payment the public one does not get done is done on this computer', async (t) => {
  const failed = { success: false, transaction: '', network: 'stellar:testnet', errorReason: 'settle_exact_stellar_transaction_submission_failed' };
  for (const settle of [(c) => c.json(failed), (c) => c.html('<p>Gateway timeout</p>', 504)]) {
    const url = await answering(t, [kind('stellar:testnet')], (c) => c.text('too many requests', 429), settle);
    const [funded, told] = [[], []];
    const { facilitator, name } = await findFacilitator({ url, fund: async (key) => funded.push(key), tell: (line) => told.push(line) });
    assert.deepEqual([name, funded], [url, []]);
    // This payment is for another network, and only the code that runs here says so.
    assert.equal((await facilitator.verify(...payment)).invalidReason, 'network_mismatch');
    assert.equal((await facilitator.settle(...payment)).errorReason, 'network_mismatch');
    assert.equal(funded.length, 1);
    assert.deepEqual(told, ['verify', 'settle'].map((what) => `${url} did not ${what} this payment, so this computer does`));
  }
});

// The seller's kit asks the same facilitator once more then, and gets the end of it.
test('a payment the public one has sent, and does not know the end of yet, is left to it', async (t) => {
  const pending = { success: false, errorReason: 'settlement_pending', transaction: 'ab'.repeat(32), network: 'stellar:testnet' };
  const needless = () => assert.fail('no help is needed');
  for (const status of [200, 500]) {
    const url = await answering(t, [kind('stellar:testnet')], needless, (c) => c.json(pending, status));
    const { facilitator } = await findFacilitator({ url, fund: needless, tell: needless });
    const { success, errorReason, transaction } = await facilitator.settle(...payment);
    assert.deepEqual({ success, errorReason, transaction, network: 'stellar:testnet' }, pending);
  }
});

test('when nobody gets a payment done, the buyer learns which transaction may have been it', async (t) => {
  const failed = { success: false, errorReason: 'settle_exact_stellar_transaction_failed', transaction: 'cd'.repeat(32), network: 'stellar:testnet' };
  const url = await answering(t, [kind('stellar:testnet')], (c) => c.body(null, 500), (c) => c.json(failed));
  const { facilitator } = await findFacilitator({ url, fund: async () => {}, tell: () => {} });
  assert.deepEqual(await facilitator.settle(...payment), failed);
});

// x402.org gave up on a payment on 28 December 2026 that got into the ledger all the same, and here it was too late for another one.
test('the ledger has the last word on a payment that nobody claims to have made', { timeout: 30_000 }, async (t) => {
  const [account, price, hash] = [contract(1), offer(), 'ab'.repeat(32)];
  const lost = (c) => c.html('<p>Gateway timeout</p>', 504);
  let settle = lost;
  const url = await answering(t, [kind('stellar:testnet')], lost, (c) => settle(c));
  const sold = { txHash: hash, topic: [xdr.ScVal.scvSymbol('transfer'), address(account), address(price.payTo)], value: amount(5n) };
  /** A shop that has just got a payment. `events` are in the ledger by then, and without `fund` there is nothing here to pay the fees with. */
  const shop = async (events, { fund = async () => {}, latestLedger = 1005 } = {}) => {
    const { payload } = await new QuasarExactScheme({ account, key: new AgentKey() }, offline()).createPaymentPayload(2, price);
    const server = { getEvents: async ({ filters }) => ({ latestLedger, events: matching(filters, events) }), getTransaction: async () => onNetwork(payload.transaction) };
    const told = [];
    const { facilitator } = await findFacilitator({ url, fund, tell: (line) => told.push(line), server });
    return { told, take: () => facilitator.settle({ ...payment[0], payload }, price) };
  };
  const found = { success: true, transaction: hash, network: 'stellar:testnet' };
  for (const fund of [undefined, () => Promise.reject(new Error('no test XLM'))]) {
    const { take, told } = await shop([sold], { fund });
    assert.deepEqual(await take(), found);
    assert.deepEqual(told, [`${url} did not settle this payment, so this computer does`, 'It had been settled after all, the ledger shows']);
    const again = await take();
    assert.deepEqual([again.success, again.transaction], [false, hash], 'one payment buys one page');
  }
  // The same payment twice at the same moment.
  const { take } = await shop([sold]);
  assert.deepEqual((await Promise.all([take(), take()])).map((said) => said.success).sort(), [false, true]);
  // What the public one has said counts as well.
  const { take: sell } = await shop([sold]);
  settle = (c) => c.json(done);
  assert.deepEqual(await sell(), done);
  settle = lost;
  assert.equal((await sell()).success, false);
  // Nothing has arrived, or something else, and nothing will any more.
  for (const events of [[], [{ ...sold, value: amount(4n) }]]) assert.equal((await (await shop(events, { latestLedger: 1010 })).take()).errorReason, 'network_mismatch');
  // It may still arrive, but the buyer has to hear something.
  const [runOut, { take: wait }] = [byHand(t), await shop([])];
  const refused = wait();
  while (!AbortSignal.timeout.mock.calls.some(({ arguments: [ms] }) => ms > 14_000 && ms <= 15_000)) await setImmediate(undefined, { signal: t.signal });
  runOut();
  assert.equal((await refused).errorReason, 'network_mismatch');
  // A signature lives for a minute, so after an hour nobody can show it any more.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { take: show } = await shop([sold]);
  for (const [later, success] of [[0, true], [3_599_999, false], [1, true]]) {
    t.mock.timers.tick(later);
    assert.equal((await show()).success, success);
  }
});

// A signature lives for a minute, so there is no time to wait until the public one gives up.
test('a payment the public one is slow with is tried here too, and whoever gets it done counts', { timeout: 30_000 }, async (t) => {
  let [arrived, answer] = [];
  const slow = (c) => new Promise((ready) => (arrived(), (answer = () => ready(c.json(done)))));
  const url = await answering(t, [kind('stellar:testnet')], slow, slow);
  const helpers = [async () => {}, async () => Promise.reject(new Error('no test XLM'))].map((fund) => findFacilitator({ url, fund, tell: () => {} }));
  const [able, unable] = (await Promise.all(helpers)).map((f) => f.facilitator);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = async (facilitator, what) => {
    const here = new Promise((ready) => (arrived = ready));
    const result = facilitator[what](...payment);
    await here;
    t.mock.timers.tick(15_000);
    return { result };
  };
  const { mock } = t.mock.method(ExactStellarScheme.prototype, 'verify', async () => ({ isValid: true }));
  assert.equal((await (await late(able, 'verify')).result).isValid, true); // it has not said anything to this day
  mock.restore();
  // Here it is refused, as it is when the public one has just settled it, or there is nothing here to pay the fees with.
  for (const facilitator of [able, unable]) {
    const { result } = await late(facilitator, 'settle');
    setImmediate().then(answer);
    assert.deepEqual(await result, done);
  }
  let refused;
  (await late(able, 'settle')).result.then((said) => (refused = said));
  while (!refused) await setImmediate(undefined, { signal: t.signal }).then(() => t.mock.timers.tick(15_000)); // nor is it held up by silence for good
  assert.equal(refused.errorReason, 'network_mismatch');
});

test('without it the same code runs on this computer, with a key of its own', async (t) => {
  for (const url of [NOBODY, await answering(t, [kind('eip155:84532'), { ...kind('stellar:testnet'), scheme: 'upto' }])]) {
    const funded = [];
    const { facilitator, name } = await findFacilitator({ url, fund: async (key) => (await setImmediate(), funded.push(key)) });
    assert.equal(name, 'this computer');
    const { kinds, signers } = await facilitator.getSupported();
    assert.deepEqual(kinds, [kind('stellar:testnet')]);
    assert.deepEqual(Object.values(signers).flat(), funded);
    assert.equal(funded.length, 1);
  }
});

// The public one offers the least, 100 stroops, and a full ledger has no place for that. So whoever comes second offers more.
test('the one here offers more for a place in a ledger, and pays no more for the rest', async (t) => {
  const facilitator = await ownFacilitator(async () => {});
  const { mock } = t.mock.method(ExactStellarScheme.prototype, 'settle', async () => done);
  assert.deepEqual(await facilitator.settle(...payment), done);
  const [{ this: { inclusionFeeStroops: bid, maxTransactionFeeStroops: most } }] = mock.calls;
  assert.deepEqual([bid, most - bid], [1_000_000, 50_000]);
});

test('with several keys it gets several payments into one ledger', async () => {
  const funded = [];
  const facilitator = await ownFacilitator(async (key) => funded.push(key), 3);
  assert.equal(funded.length, 3);
  assert.deepEqual(Object.values(facilitator.getSupported().signers).flat(), funded);
});

test('one that does not even say what it can do is not waited for', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const found = findFacilitator({ url: await silent(t), fund: async () => {} });
  t.mock.timers.tick(15_000);
  assert.equal((await found).name, 'this computer');
});

test('a hosted one may say which accounts it submits payments from, and nobody waits long for that', { timeout: 30_000 }, async (t) => {
  const saying = (signers) => running(t, new Hono().get('/supported', (c) => c.json({ kinds: [], extensions: [], signers })));
  assert.deepEqual(await accountsOf(await saying({ 'eip155:*': ['0xA'], 'stellar:*': ['GA', 'GB'] })), ['GA', 'GB']);
  for (const url of [await saying({}), await saying(undefined), NOBODY]) assert.deepEqual(await accountsOf(url), []);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mute = accountsOf(await silent(t));
  t.mock.timers.tick(15_000);
  assert.deepEqual(await mute, []);
});

test('several payments at once open one account for the fees', async (t) => {
  const url = await answering(t, [kind('stellar:testnet')], (c) => c.text('too many requests', 429));
  const funded = [];
  const { facilitator } = await findFacilitator({ url, fund: async (key) => (await setImmediate(), funded.push(key)), tell: () => {} });
  await Promise.all([1, 2, 3].map(() => facilitator.verify(...payment)));
  assert.equal(funded.length, 1);
});

// The money for its fees comes from friendbot, which can be out of order as well.
test('help that could not come for one payment can still come for the next', async (t) => {
  const url = await answering(t, [kind('stellar:testnet')], (c) => c.text('too many requests', 429));
  const funds = [() => Promise.reject(new Error('no test XLM')), async () => {}];
  const { facilitator } = await findFacilitator({ url, fund: () => funds.shift()(), tell: () => {} });
  await assert.rejects(facilitator.verify(...payment), /no test XLM/);
  assert.equal((await facilitator.verify(...payment)).invalidReason, 'network_mismatch');
});
