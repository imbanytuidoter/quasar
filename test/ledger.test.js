// Looking a recorded run up on the ledger. Here a server answers for it, like Horizon does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { Keypair, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { TESTNET, XLM, address, amount, call, meaning } from '../js/chain.js';
import { AgentKey, OwnerKey } from '../js/keys.js';
import { BAD_SIGNATURE, Refused } from '../js/refusals.js';
import { check } from '../try/ledger.js';
import { NOBODY, SELLER, contract, offline, running } from './helpers.js';

const account = contract(1);
const FACILITATOR = 'FACILITATOR';
const [ORDINARY, REMEMBERING] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
const CODE = Buffer.from('code');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/**
 * A network where the account runs `CODE`, has so much `left` and takes no key that it does not know. `asked` gets whoever tries.
 * The ordinary account with a memory has `leftThere`.
 */
function network({ asked = [], left = 0n, leftThere = 0n } = {}) {
  const chain = offline();
  const balances = { [account]: left, [REMEMBERING]: leftThere };
  chain.read = async (token, method, who) => (token === XLM && method === 'balance' ? balances[meaning(who)] : undefined) ?? assert.fail();
  const val = { contractData: { val: { instance: { executable: { wasmHash: new xdr.Hash(sha256(CODE)) } } } } };
  chain.server.getLedgerEntries = async (key) => ({ latestLedger: 1, entries: [{ key, val }] });
  chain.prepare = async (_operation, { as }) => {
    asked.push(as);
    throw new Refused('', [], BAD_SIGNATURE);
  };
  return chain;
}

const HASH = Buffer.alloc(32);
const fee = { feeCharged: 1n, ext: xdr.TransactionResultExt.v0() };

/** How Horizon tells of a payment out of `from`, signed with `key`. */
async function payment(key, end, { from = account } = {}) {
  const { tx } = await offline().prepare(call(XLM, 'transfer', address(from), address(SELLER), amount(5n)), { as: { account: from, key } });
  const [through, results] = [end === 'invokeHostFunctionSuccess', [xdr.OperationResult.opInner(xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult[end](HASH)))]];
  return {
    transaction: {
      envelope_xdr: tx.toXDR(), fee_account: 'SOMEBODY',
      result_xdr: new xdr.TransactionResult({ ...fee, result: xdr.TransactionResultResult[through ? 'txSuccess' : 'txFailed'](results) }).toXDR('base64'),
    },
    asset_balance_changes: through ? [{ asset_type: 'native', from, to: SELLER, amount: '0.2500000' }] : null,
  };
}

/** The same, submitted by a facilitator, inside a transaction of its own. */
async function facilitated(key) {
  const { transaction, ...rest } = await payment(key, 'invokeHostFunctionSuccess');
  const { result: { results } } = xdr.TransactionResult.fromXDR(transaction.result_xdr, 'base64');
  const inner = new xdr.InnerTransactionResult({ ...fee, result: xdr.InnerTransactionResultResult.txSuccess(results), ext: xdr.InnerTransactionResultExt.v0() });
  const result = xdr.TransactionResultResult.txFeeBumpInnerSuccess(new xdr.InnerTransactionResultPair({ transactionHash: HASH, result: inner }));
  const signed = TransactionBuilder.fromXDR(transaction.envelope_xdr, TESTNET.passphrase);
  const wrapped = TransactionBuilder.buildFeeBumpTransaction(Keypair.random(), '100000', signed, TESTNET.passphrase);
  return { ...rest, transaction: { envelope_xdr: wrapped.toXDR(), result_xdr: new xdr.TransactionResult({ ...fee, result }).toXDR('base64'), fee_account: FACILITATOR } };
}

/** What comes of looking up one step after another. The ledger has `records`, each under a hash of its own. */
async function looked(t, records, { chain = network(), wasm = CODE } = {}) {
  const ledger = new Hono().get('/transactions/:hash/operations', (c) => {
    const record = records[c.req.param('hash')];
    return record && c.req.query('join') === 'transactions' ? c.json({ _embedded: { records: [record] } }) : c.json({ status: 404 }, 404);
  });
  const step = (hash) => ({ what: `step ${hash}`, hash });
  const steps = (kind) => Object.keys(records).filter((n) => n.startsWith(kind)).map(step);
  const others = { ordinary: { account: ORDINARY, paid: steps('ordinary') }, remembering: { account: REMEMBERING, paid: steps('remembering') } };
  const run = { account, done: steps('done'), refused: steps('refused'), ...others };
  return check(run, { chain, wasm, horizon: await running(t, ledger), facilitators: [FACILITATOR] });
}

test('each step is on the ledger, with the key that signed it, what was paid and who submitted it', async (t) => {
  const [agent, owner] = [new AgentKey(), new OwnerKey()];
  const [, , , , , ...steps] = await looked(t, {
    'done-agent': await facilitated(agent),
    'done-owner-replaces-the-agent-key': await payment(owner, 'invokeHostFunctionSuccess'),
    'refused-agent': await payment(agent, 'invokeHostFunctionTrapped'),
  });
  assert.deepEqual(steps, [
    { what: 'step done-agent', ok: true, seen: 'went through, signed with the agent key (Ed25519, 64 bytes), paid 0.25 XLM, submitted by x402.org' },
    { what: 'step done-owner-replaces-the-agent-key', ok: true, seen: 'went through, signed with the owner key (ML-DSA-65, 3309 bytes), paid 0.25 XLM' },
    { what: 'step refused-agent', ok: true, seen: 'refused by the contract, signed with the agent key (Ed25519, 64 bytes)' },
  ]);
});

test('a step that another key has signed than the one it names is not as recorded', async (t) => {
  const steps = await looked(t, {
    'done-owner': await payment(new AgentKey(), 'invokeHostFunctionSuccess'),
    'done-replaced-agent-key': await payment(new OwnerKey(), 'invokeHostFunctionSuccess'),
    'done-nobody': await payment(new AgentKey(), 'invokeHostFunctionSuccess'),
  });
  assert.deepEqual(steps.slice(5).map(({ ok }) => ok), [false, false, false]);
});

test('what went another way than recorded is told, and so is a transaction of another account or none at all', async (t) => {
  const key = new AgentKey();
  const steps = (await looked(t, {
    'done-agent-1': await payment(key, 'invokeHostFunctionTrapped'),
    'done-agent-2': await payment(key, 'invokeHostFunctionSuccess', { from: contract(2) }),
    'done-agent-3': undefined,
    'refused-agent-1': await payment(key, 'invokeHostFunctionSuccess'),
    'refused-agent-2': await payment(key, 'invokeHostFunctionResourceLimitExceeded'), // it failed, but the contract has not been asked
  })).slice(5);
  assert.deepEqual(steps.map(({ ok }) => ok), [false, false, false, false, false]);
  const [refused, other, none, through, limits] = steps.map(({ seen }) => seen);
  assert.match(refused, /^refused by the contract/);
  assert.match(other, new RegExp(`of another account, ${contract(2)}`));
  assert.match(none, /not on testnet/);
  assert.match(through, /^went through/);
  assert.match(limits, /ResourceLimitExceeded/);
});

test('the account runs the code of this repository, and refuses a key that it does not know', async (t) => {
  const strangers = [];
  const chain = network({ asked: strangers });
  const [, , , code, stranger] = await looked(t, {}, { chain });
  assert.deepEqual([code.ok, code.seen], [true, `SHA-256 ${sha256(CODE)}`]);
  assert.deepEqual([stranger.ok, stranger.seen], [true, 'refused: the key does not match the account (BadSignature)']);
  assert.equal(strangers[0].account, account);

  const [, , , other] = await looked(t, {}, { chain, wasm: Buffer.from('other code') });
  assert.equal(other.ok, false);
  chain.server.getLedgerEntries = async () => ({ latestLedger: 1, entries: [] });
  chain.prepare = async () => ({});
  const [, , , gone, open] = await looked(t, {}, { chain });
  assert.deepEqual([gone.ok, open.ok], [false, false], 'no account, or one that lets everybody in');
});

test('what is left in the account shows that nothing was paid besides, so no page twice', async (t) => {
  const steps = { done1: await payment(new AgentKey(), 'invokeHostFunctionSuccess'), done2: await payment(new OwnerKey(), 'invokeHostFunctionSuccess') };
  const [exact] = await looked(t, steps, { chain: network({ left: 995_000_000n }) });
  assert.deepEqual([exact.ok, exact.seen], [true, '99.5 XLM are left of the 100 it was opened with, and the payments below add up to 0.5']);
  const [less] = await looked(t, steps, { chain: network({ left: 992_500_000n }) });
  assert.deepEqual([less.ok, less.seen.slice(0, 9)], [false, '99.25 XLM']);
  const [more] = await looked(t, steps, { chain: network({ left: 2_000_000_000n }) });
  assert.equal(more.ok, true, 'anybody may send it money');
});

/** How Horizon tells of a payment by an ordinary account, whose signature nobody looks at here. */
const paid = ({ from = ORDINARY, to = SELLER, sum = '0.2500000' } = {}) =>
  ({ transaction: {}, asset_balance_changes: [{ asset_type: 'native', from, to, amount: sum }] });

test('an ordinary account has paid twice for one page: two payments from it to the same service', async (t) => {
  const seen = async (...payments) => {
    const [, without] = await looked(t, Object.fromEntries(payments.map((p, i) => [`ordinary${i}`, p])));
    return without;
  };
  assert.deepEqual(await seen(paid(), paid()), {
    what: 'The same crash without Quasar: an ordinary account paid twice for one page', ok: true,
    seen: `${ORDINARY} paid 0.25 XLM and 0.25 XLM to one service`,
  });
  const others = [[paid()], [paid(), undefined], [paid(), paid({ from: SELLER })], [paid(), paid({ to: ORDINARY })], [paid(), paid({ sum: '0.5000000' })],
    [paid(), { transaction: {}, asset_balance_changes: null }]];
  for (const payments of others) assert.equal((await seen(...payments)).ok, false);
});

test('an ordinary account with a memory has paid once, and nothing else has left it', async (t) => {
  const mine = paid({ from: REMEMBERING });
  const seen = async (leftThere, ...payments) => {
    const [, , remembering] = await looked(t, Object.fromEntries(payments.map((p, i) => [`remembering${i}`, p])), { chain: network({ leftThere }) });
    return remembering;
  };
  assert.deepEqual(await seen(99_997_500_000n, mine), {
    what: 'The same crash with nothing but Quasar\'s memory added: an ordinary account paid once', ok: true,
    seen: `${REMEMBERING} paid 0.25 XLM, and 9999.75 XLM are left of the 10000 it was opened with`,
  });
  const others = [[99_995_000_000n, mine], [99_997_500_000n], [99_997_500_000n, undefined], [99_997_500_000n, paid()], [99_995_000_000n, mine, mine]];
  for (const [left, ...payments] of others) assert.equal((await seen(left, ...payments)).ok, false);
});

test('no transaction stands for two steps', async () => {
  const steps = ['a', 'b', 'c', 'd'].map((hash) => ({ what: 'step', hash }));
  const [ordinary, remembering] = [{ account: ORDINARY, paid: [steps[2]] }, { account: REMEMBERING, paid: [steps[3]] }];
  const recorded = { account, done: [steps[0]], refused: [steps[1]], ordinary, remembering };
  const twice = [{ done: [steps[0], steps[0]] }, { refused: [steps[0]] }, { ordinary: { account: ORDINARY, paid: [steps[2], steps[2]] } }, { remembering: ordinary }];
  for (const more of twice) {
    await assert.rejects(check({ ...recorded, ...more }, { chain: network(), wasm: CODE, facilitators: [], horizon: NOBODY }), /two steps of this run name the same transaction/);
  }
});

test('a ledger that does not answer is trouble, and not a step that failed', async (t) => {
  const trouble = new Hono().get('*', (c) => c.text('no', 400));
  const run = { account, done: [{ what: 'step', hash: 'a' }], refused: [], ordinary: { account: ORDINARY, paid: [] }, remembering: { account: REMEMBERING, paid: [] } };
  await assert.rejects(check(run, { chain: network(), wasm: CODE, facilitators: [], horizon: await running(t, trouble) }), /HTTP 400/);
  const chain = network();
  chain.prepare = async () => Promise.reject(new Error('the network cannot be reached'));
  await assert.rejects(looked(t, {}, { chain }), /cannot be reached/);
});
