// The wallet: what it keeps on disk, what it says about the account and what it decides before going to the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { Keypair, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { USDC_TESTNET_ADDRESS } from '@x402/stellar';
import { Hono } from 'hono';
import { Chain, PAYER, XLM, address } from '../js/chain.js';
import { AS_NEW_OWNER, AgentKey, OwnerKey } from '../js/keys.js';
import { lastDay } from '../js/lifetime.js';
import { PROBLEMS, Refused } from '../js/refusals.js';
import { readJson, readOwner, writeJson, writeOwner } from '../js/store.js';
import { Wallet, endOf, homeOf } from '../js/wallet.js';
import { NoAnswer } from '../js/web.js';
import { QuasarExactScheme } from '../x402/scheme.js';
import { NOBODY, SELLER, accountOn, asked, asks, contract, folder, matching, offer, page, paid, renting, running } from './helpers.js';

const SHOP = 'GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR';
const OTHER = 'GDVMZ54D7QEGRNRD6WXLONWYXKHFE2UFXMQBVGUTLCAQGCSKWGIJSKK2';
const APPROVED = { payee: SHOP, token: XLM };
const token = contract(6);
const USD = 'USD (CADAMB...MSST)'; // what that one is called
const DAY = 17_280; // ledgers
const LIMITS = { per_payment: 5_000_000n, per_day: 20_000_000n, left_today: 15_000_000n };
const shop = (t, payTo, over) => page(t, asks(offer({ payTo, asset: XLM, ...over })));

/** A wallet whose owner key is somewhere else. */
async function agentOnly(t, saved) {
  const { home, open } = await accountOn(t, {}, saved);
  return { home, wallet: await open({ ownerFile: join(home, 'usb', 'owner.json') }) };
}

// Approving

// The list is no proof of who is paid there: the agent's side can write agent.json, and give one service the name of another.
test('a page that is paid somewhere else than the owner saw is not approved, whatever the list says', async (t) => {
  const url = await shop(t, OTHER);
  const { wallet } = await agentOnly(t, { services: [{ url, to: SHOP, token: XLM }] });
  await assert.rejects(wallet.allow(url, '1', APPROVED), { message: `${url} asks for 0.0000005 XLM, paid to another address, ${OTHER}. Nothing was approved` });
  await assert.rejects(wallet.allow(await shop(t, SHOP), '1', APPROVED), /owner key is not at/); // got past the check
  // Some pages name two addresses for the same token.
  const both = await page(t, asks(offer({ payTo: OTHER, asset: XLM }), offer({ payTo: SHOP, asset: XLM })));
  await assert.rejects(wallet.allow(both, '1', APPROVED), /owner key is not at/);
});

// Two services can share a page, an address or a token.
test('new limits go to the very service that was on the screen', async (t) => {
  const url = await shop(t, SHOP);
  const others = [{ url, to: OTHER, token: XLM }, { url, to: SHOP, token }];
  const { chain, open, onDisk } = await accountOn(t, {}, { services: [...others, { url: 'http://b.test/', to: SHOP, token: XLM }] });
  let told;
  chain.change = async (operation) => ((told ??= asked(operation)), { hash: 'HASH' });
  const wallet = await open();
  assert.deepEqual(await wallet.allow(url, '1', { payee: SHOP }), { url, to: SHOP, token: XLM, symbol: 'XLM', decimals: 7, price: '0.0000005', hash: 'HASH' });
  assert.deepEqual(told.slice(1, 4), ['allow', XLM, SHOP]);
  assert.deepEqual((await onDisk()).services, [...others, { url, to: SHOP, token: XLM }]);
  await assert.rejects(wallet.allow(url, '1', { payee: SHOP, token: contract(9) }), { message: `${url} asks for 0.0000005 XLM, paid to ${SHOP}. Nothing was approved` });
});

test('a block takes away what was named and nothing else', async (t) => {
  const [a, b] = ['http://a.test/', 'http://b.test/'];
  const services = [{ url: a, to: SHOP, token: XLM }, { url: a, to: SHOP, token }, { url: b, to: OTHER, token: XLM }];
  const blocking = async (...what) => {
    const { chain, open, onDisk } = await accountOn(t, {}, { services });
    const told = [];
    chain.change = async (operation) => (told.push(asked(operation).slice(1)), { hash: 'HASH' });
    await (await open()).block(...what);
    return [told, (await onDisk()).services];
  };
  assert.deepEqual(await blocking(a, token), [[['block', token, SHOP]], [services[0], services[2]]]);
  for (const page of [a, 'http://A.test']) assert.deepEqual(await blocking(page), [[['block', XLM, SHOP], ['block', token, SHOP]], [services[2]]]);
  assert.deepEqual(await blocking(SHOP), [[['block', XLM, SHOP], ['block', token, SHOP]], [services[2]]]);
  assert.deepEqual(await blocking(OTHER), [[['block', XLM, OTHER]], services.slice(0, 2)]);
  // It may be approved all the same: the list is on this computer, and the approvals are on the network.
  assert.deepEqual(await blocking(SELLER), [[['block', XLM, SELLER]], services]);
  assert.deepEqual(await blocking(SELLER, token), [[['block', token, SELLER]], services]);
});

test('a page approved by its address is blocked by its name as well, in the token that is approved', async (t) => {
  let blocked = false;
  const approved = (_id, asset) => (!blocked && asset.toXDR('base64') === address(token).toXDR('base64') ? LIMITS : null);
  const { chain, open, onDisk } = await accountOn(t, { allowance: approved, balance: () => 100n }, { services: [{ to: SHOP, token }] });
  chain.change = async () => (blocked = true, { hash: 'HASH' });
  const url = await page(t, asks(offer({ payTo: SHOP, asset: XLM }), offer({ payTo: SHOP, asset: token })));
  assert.deepEqual((await (await open()).block(url)).map((s) => [s.to, s.symbol]), [[SHOP, USD]]);
  assert.deepEqual((await onDisk()).services, []);
});

// The page may have asked for XLM when the owner looked, and 5 of something else can be a lot more.
test('a limit is in XLM unless the owner names another token', async (t) => {
  const { wallet } = await agentOnly(t, { tokens: [token] });
  const names = { [token]: [USD, token], [USDC_TESTNET_ADDRESS]: ['USDC', 'USDC'] }; // on the list, and for the command
  for (const [asset, [symbol, option]] of Object.entries(names)) {
    const url = await shop(t, SHOP, { asset });
    const message = `${url} asks for 0.0000005 ${symbol}, paid to ${SHOP}. Nothing was approved. For limits in that token add: --token ${option}`;
    await assert.rejects(wallet.allow(url, '5'), { message });
    await assert.rejects(wallet.allow(url, '5', { token: asset }), /owner key is not at/); // got past the check
  }
});

// The agent's side can write agent.json. With 14 decimals in it the owner's one XLM would be ten million.
test('an amount means what the owner typed, whatever agent.json says of the token', async (t) => {
  const services = [XLM, token].map((id) => ({ url: 'http://a.test/', to: SHOP, token: id, symbol: 'BTC', decimals: 14 }));
  const answers = { agent: () => null, allowance: () => LIMITS, balance: () => 10_000_000n };
  const amounts = [];
  const told = async (operation) => (amounts.push(...asked(operation).filter((a) => typeof a === 'bigint')), { hash: 'HASH' });
  const opened = async () => {
    const { chain, open } = await accountOn(t, answers, { services });
    return Object.assign(await open(), { chain: Object.assign(chain, { change: told }) });
  };
  const { balances, services: shown } = await (await opened()).status();
  assert.deepEqual(balances.map((b) => [b.amount, b.symbol]), [['1', 'XLM'], ['1', 'USDC'], ['1', USD]]);
  assert.deepEqual(shown.map((s) => [s.perDay, s.symbol]), [['2', 'XLM'], ['2', USD]], 'or the owner would confirm a limit that is not there');
  for (const { token } of services) {
    await (await opened()).allow(SHOP, '1', { token });
    await (await opened()).allow(await shop(t, SHOP, { asset: token }), '1', { token, payee: SHOP }); // as the panel does
    await (await opened()).send(SHOP, '1', token);
  }
  assert.deepEqual(amounts, Array(10).fill(10_000_000n));
});

test('when a page is gone, its address can still have new limits', async (t) => {
  const url = `${NOBODY}/`;
  const { wallet } = await agentOnly(t, { services: [{ url, to: SHOP, token: XLM }] });
  await assert.rejects(wallet.allow(url, '1', APPROVED), { message: `${url} cannot be reached: ECONNREFUSED. Limits can also be set for its address alone: ${SHOP}` });
  await assert.rejects(wallet.allow(url, '1'), { message: `${url} cannot be reached: ECONNREFUSED` });
  await assert.rejects(wallet.allow(SHOP, '1'), /owner key is not at/); // got past the check
});

// In the panel the owner sees whose limits these are, and no page has a say in getting less.
test('to give an approved service less, its page need not agree or even answer, but to give it more it has to', async (t) => {
  const present = { per_payment: 5_000_000n, per_day: 20_000_000n, left_today: 0n, until: 4_102_444_800n };
  const { chain, open, onDisk } = await accountOn(t, { allowance: () => present }, { services: [{ url: `${NOBODY}/`, to: SHOP, token: XLM }] });
  const told = [];
  chain.change = async (operation) => (told.push(asked(operation).slice(4)), { hash: 'HASH' });
  const wallet = await open();
  const allow = (perDay, perPayment, end) => wallet.allow(`${NOBODY}/`, perDay, { ...APPROVED, perPayment, ...end });
  const keep = { keepEnd: '2100-01-01 00:00 UTC' };
  await allow('2', '0.5', keep);
  await allow('1', '0.1', { days: '7' });
  assert.deepEqual(told.map(([perPayment, perDay]) => [perPayment, perDay]), [[5_000_000n, 20_000_000n], [1_000_000n, 10_000_000n]]);
  assert.deepEqual((await onDisk()).services, [{ url: `${NOBODY}/`, to: SHOP, token: XLM }]);
  for (const more of [['2.1', '0.5', keep], ['2', '0.6', keep], ['2', '0.5', {}], ['2', '0.5', { days: '99999' }]]) await assert.rejects(allow(...more), /cannot be reached/, more.join());
  present.until = null;
  await allow('2', '0.5');
  await allow('2', '0.5', { days: '99999' });
  assert.equal(told.length, 4);
});

test('limits that make no sense are turned down before anyone is asked for a password', async (t) => {
  const { wallet } = await agentOnly(t);
  const allow = (perDay, perPayment) => wallet.allow(SHOP, perDay, { token: XLM, perPayment });
  await assert.rejects(allow('0.2', '0.5'), { message: 'one payment cannot be above the daily limit' });
  await assert.rejects(allow('1', '0'), { message: 'an amount has to be above zero' });
  await assert.rejects(allow('1', '1'), /owner key is not at/);
});

// It would turn into a row of letters on the owner's list.
test('nothing, or more than a contract can count, is no amount to approve or to send', async (t) => {
  const { wallet } = await agentOnly(t);
  const most = '17014118346046923173168730371588.4105727'; // 2^127 - 1 of the smallest units
  for (const [amount, message] of [['0', 'an amount has to be above zero'], ['0.0', 'an amount has to be above zero'], [most.replace(/7$/, '8'), `${most.replace(/7$/, '8')} is more than a contract can count`]]) {
    await assert.rejects(wallet.send(SHOP, amount), { message });
    await assert.rejects(wallet.allow(SHOP, amount), { message });
  }
  await assert.rejects(wallet.send(SHOP, most), /owner key is not at/);
  await assert.rejects(wallet.allow(SHOP, most), /owner key is not at/);
});

test('a limit below the price of the page is a mistake, and nothing is approved', async (t) => {
  const { chain, open, onDisk } = await accountOn(t);
  chain.change = () => assert.fail('sent');
  const url = await shop(t, SHOP, { amount: '5000000' });
  for (const terms of [['0.4'], ['1', { perPayment: '0.4' }]]) {
    await assert.rejects((await open()).allow(url, ...terms), { message: `${url} asks for 0.5 XLM, so with a limit of 0.4 a payment the agent could never pay it` });
  }
  assert.deepEqual((await onDisk()).services, []);
});

test('a service approved by its address keeps the name of its page', async (t) => {
  const { open, onDisk } = await accountOn(t, {}, { services: [{ url: 'http://shop.test/', to: SHOP, token: XLM }] });
  await (await open()).allow(SHOP, '2');
  await (await open()).allow(SHOP, '2', { token });
  assert.deepEqual((await onDisk()).services, [{ url: 'http://shop.test/', to: SHOP, token: XLM }, { to: SHOP, token }]);
});

// The last characters of an address are a checksum, so that a slip of the hand does not send money away.
test('an address with a typing mistake is turned down', async (t) => {
  const { open } = await accountOn(t);
  const wrong = `${SHOP.slice(0, -1)}S`;
  for (const act of [(w) => w.allow(wrong, '1'), (w) => w.send(wrong, '1'), (w) => w.block(wrong)]) await assert.rejects(act(await open()), /not a.* Stellar address/);
});

test('changing a limit can leave the end of the approval where it is', () => {
  const now = 1_798_000_000;
  const present = { until: 1_798_113_600n };
  assert.equal(endOf({ days: '7' }, present, now), 1_798_604_800n);
  assert.equal(endOf({}, present, now), null);
  const keepEnd = '2026-12-24 12:00 UTC'; // as the owner sees it
  assert.equal(endOf({ keepEnd }, present, now), 1_798_113_600n);
  // Another window may have changed it, or the server that is asked for it now is not honest.
  for (const until of [null, 1_798_200_000n]) assert.throws(() => endOf({ keepEnd }, { until }, now), /does not end on 2026-12-24 12:00 UTC any more/);
  // Without an approval there is no end to keep, and "never" would be a guess in the agent's favour.
  assert.throws(() => endOf({ keepEnd }, null, now), /no longer approved/);
  assert.throws(() => endOf({ days: '1.5' }, present, now), /not a number of days/);
});

// An approval the owner cannot see is worse than a line for one that never came to be.
test('whatever goes wrong while a service is approved, the owner has it on the list', async (t) => {
  const { home, chain, open, onDisk } = await accountOn(t);
  chain.change = async () => {
    assert.deepEqual((await onDisk()).services.map((s) => s.to), [SHOP]);
    throw new Error('no connection');
  };
  const wallet = await open();
  for (const before of [() => {}, () => rm(join(home, 'agent.json'))]) {
    await before();
    await assert.rejects(wallet.allow(SHOP, '1'), /no connection/);
    assert.deepEqual((await onDisk()).services.map((s) => s.to), [SHOP]);
  }
});

test('once the network has approved a service, nothing that follows makes it look otherwise', async (t) => {
  const lost = async () => { throw new Error('no connection'); };
  for (const server of [{ getLedgerEntries: lost }, renting(1000, ...Array(3).fill(1000 + 30 * DAY))]) {
    const { chain, open } = await accountOn(t);
    chain.change = async () => (Object.assign(chain, { change: lost, server }), { hash: 'HASH' });
    assert.equal((await (await open()).allow(SHOP, '1')).hash, 'HASH');
    await setImmediate();
  }
});

// A token has the payment pay the rent of the money, and facilitators do not take more than some days of it.
test('approving a service pays the rent of the money in its token ahead, unless it is paid', async (t) => {
  const { chain, open } = await accountOn(t);
  const rents = [];
  chain.change = async ({ body }) => (body.extendFootprintTtlOp && rents.push(body.extendFootprintTtlOp.extendTo / DAY), { hash: 'HASH' });
  const allow = async (...days) => {
    chain.server = renting(1000, ...days.map((d) => d && 1000 + d * DAY));
    await (await open()).allow(SHOP, '1');
    return rents.splice(0);
  };
  assert.deepEqual(await allow(30, 30, 30), [60]);
  assert.deepEqual(await allow(30, 58, 30), []);
  assert.deepEqual(await allow(30, undefined, 30), [], 'there is no money in it yet');
});

test('what the command line saves while the panel is busy is not lost, nor the other way round', async (t) => {
  const { chain, open, onDisk } = await accountOn(t);
  const [panel, terminal] = [await open(), await open()];
  /** Lets the terminal finish something while the panel waits for the network. */
  const meanwhile = (work) => {
    chain.change = async () => {
      chain.change = async () => ({ hash: 'HASH' });
      await work();
      return { hash: 'HASH' };
    };
  };
  meanwhile(() => terminal.allow(OTHER, '1'));
  await panel.allow(SHOP, '1');
  assert.deepEqual((await onDisk()).services.map((s) => s.to), [SHOP, OTHER]);
  meanwhile(() => terminal.replaceAgentKey());
  const old = (await onDisk()).agentSecret;
  await panel.block(SHOP);
  const { agentSecret, services } = await onDisk();
  assert.notEqual(agentSecret, old);
  assert.deepEqual(services.map((s) => s.to), [OTHER]);
});

test('two commands that approve at the same moment both end up on the list', async (t) => {
  const { open, onDisk } = await accountOn(t);
  const payees = Array.from({ length: 6 }, (_, n) => contract(40 + n));
  await Promise.all(payees.map(async (payee) => (await open()).allow(payee, '1')));
  assert.deepEqual((await onDisk()).services.map((s) => s.to).sort(), payees);
});

test('blocking a service in all its tokens asks for the password once', async (t) => {
  const services = [token, XLM].map((id) => ({ to: SELLER, token: id }));
  const { home, open, onDisk } = await accountOn(t, {}, { services });
  await writeOwner(join(home, 'owner.json'), { ...(await readJson(join(home, 'owner.json'))), password: 'pw' });
  let asked = 0;
  const done = await (await open({ askPassword: async () => (asked++, 'pw') })).block(SELLER);
  assert.deepEqual(done.map((s) => s.symbol), [USD, 'XLM']);
  assert.equal(asked, 1);
  assert.deepEqual((await onDisk()).services, []);
});

// The network can take long to answer, and by then the owner may have approved the service again in another window.
test('a service that has been approved again since it was blocked stays on the list', async (t) => {
  const services = [{ to: SELLER, token: XLM }];
  const { open, onDisk } = await accountOn(t, { allowance: () => LIMITS }, { services });
  await (await open()).block(SELLER);
  assert.deepEqual((await onDisk()).services, services);
});

// The disk may be full by then.
test('a blocked service is blocked, whether that can be saved here or not, and an agent key that cannot be saved is not sent', async (t) => {
  const services = [token, XLM].map((id) => ({ to: SELLER, token: id }));
  const { home, chain, open } = await accountOn(t, {}, { services });
  const [one, other] = [await open(), await open()];
  const told = [];
  chain.change = async (operation) => (told.push(asked(operation)[1]), await writeFile(join(home, 'agent.json'), '{'), { hash: 'HASH' });
  assert.deepEqual((await one.block(SELLER)).map((s) => s.symbol), [USD, 'XLM']);
  await assert.rejects(other.replaceAgentKey(), /agent\.json/);
  assert.deepEqual(told, ['block', 'block']);
});

// A command can end at any moment, with the window it runs in or with the computer.
test('while the agent key is being replaced, both keys are on disk', async (t) => {
  const { home, chain, open, onDisk } = await accountOn(t);
  const { agentSecret: old } = await onDisk();
  let next;
  chain.change = async (operation) => {
    const { agentSecret, nextAgentSecret } = await onDisk();
    assert.equal(agentSecret, old);
    assert.ok(new AgentKey(nextAgentSecret).matches(asked(operation)[2]));
    next = nextAgentSecret;
    return { hash: 'HASH' };
  };
  assert.deepEqual(await (await open()).replaceAgentKey(), { hash: 'HASH' });
  const { agentSecret, nextAgentSecret } = await onDisk();
  assert.deepEqual([agentSecret, nextAgentSecret], [next, undefined]);
  // The network has the new key by then, so it counts, whether that can be noted here or not.
  chain.change = async () => (await writeFile(join(home, 'agent.json'), '{'), { hash: 'HASH' });
  assert.deepEqual(await (await open()).replaceAgentKey(), { hash: 'HASH' });
});

test('of two agent keys the one that the account knows pays, and is kept when it is replaced again', async (t) => {
  const [old, next] = [new AgentKey(), new AgentKey()];
  for (const known of [old, next]) {
    const answers = { agent: () => known.publicKey, allowance: () => LIMITS, balance: () => 10n ** 9n };
    const { chain, open, onDisk } = await accountOn(t, answers, { agentSecret: old.secret, nextAgentSecret: next.secret });
    const url = await shop(t, SHOP);
    const wallet = await open();
    assert.deepEqual([(await wallet.status()).agentCanPay, (await wallet.price(url)).canPay], [true, true]);
    const { prepare } = chain;
    let signer;
    chain.prepare = async (_, { as }) => (signer = as.key.secret, prepare());
    await wallet.fetch(url);
    assert.equal(signer, known.secret);
    let kept;
    chain.change = async () => (kept = (await onDisk()).agentSecret, { hash: 'HASH' });
    await wallet.replaceAgentKey();
    assert.equal(kept, known.secret);
  }
});

// The other tests let a wallet change anything. This one listens to what it says.
test('the contract is told what the owner decided, word for word, and by the owner', async (t) => {
  const allowance = (id, ...of) => ([contract(1), XLM, SHOP].join() === [id, ...of.map(scValToNative)].join() ? { ...LIMITS, until: 4_102_444_800n } : null);
  const { home, chain, open, onDisk } = await accountOn(t, { allowance });
  const { feeSecret } = await readJson(join(home, 'owner.json'));
  const told = [];
  chain.change = async ({ body }, { as }) => {
    const { functionName, args } = body.invokeHostFunctionOp.hostFunction.invokeContract;
    assert.ok(as.account === contract(1) && as.key instanceof OwnerKey);
    assert.equal(chain.payer.secret(), feeSecret);
    told.push([String(functionName), ...args.map(scValToNative)]);
    return { hash: 'HASH' };
  };
  const wallet = await open();
  const inAMonth = Date.now() / 1000 + 30 * 86_400;
  await wallet.allow(SHOP, '2', { perPayment: '0.5', days: '30' });
  assert.ok(Math.abs(Number(told[0].pop()) - inAMonth) < 60);
  await wallet.allow(SHOP, '2');
  await wallet.allow(SHOP, '3', { keepEnd: '2100-01-01 00:00 UTC', payee: SHOP });
  assert.deepEqual(await wallet.send(OTHER, '1.5'), { hash: 'HASH', symbol: 'XLM' });
  assert.deepEqual(await wallet.replaceAgentKey(), { hash: 'HASH' });
  const { agentSecret } = await onDisk();
  await wallet.removeAgentKey();
  await wallet.block(SHOP);
  assert.deepEqual(told, [
    ['allow', XLM, SHOP, 5_000_000n, 20_000_000n],
    ['allow', XLM, SHOP, 20_000_000n, 20_000_000n, null],
    ['allow', XLM, SHOP, 30_000_000n, 30_000_000n, 4_102_444_800n],
    ['transfer', wallet.account, OTHER, 15_000_000n],
    ['set_agent', Uint8Array.from(new AgentKey(agentSecret).publicKey)],
    ['set_agent', null],
    ['block', XLM, SHOP],
  ]);
});

test('renewing pays for the account, its code, every approval and the money', async (t) => {
  const { chain, open } = await accountOn(t, {}, { services: [{ to: SHOP, token }] });
  chain.server = renting(1000, ...Array(6).fill(1000 + 4 * DAY), ...Array(6).fill(1000 + 30 * DAY));
  const paid = [];
  let busy = false; // the network takes one transaction of the fee payer after another
  chain.change = async ({ body }, { touches }) => {
    assert.ok(!busy);
    busy = true;
    await setImmediate();
    busy = false;
    paid.push([body.extendFootprintTtlOp.extendTo / DAY, touches.resources.footprint.readOnly.length]);
    return { hash: `HASH${paid.length}` };
  };
  assert.deepEqual(await (await open()).renew(), { hash: 'HASH2', activeUntil: lastDay(30 * DAY) });
  assert.deepEqual(paid, [[30, 3], [60, 3]]);
});

// The keys

test('a new account has the keys that are on disk, and 100 test XLM', async (t) => {
  const [course, keys] = [[], []];
  const wasm = await readFile(new URL('../wasm/quasar_account.wasm', import.meta.url));
  t.mock.method(globalThis, 'fetch', async (url) => (course.push(['friendbot', new URL(url).searchParams.get('addr')]), new Response('')));
  t.mock.method(rpc.Server.prototype, 'getLedgerEntries', renting(1000, ...Array(3).fill(1000 + 30 * DAY)).getLedgerEntries);
  t.mock.method(Chain.prototype, 'create', async function (code, ...given) {
    assert.ok(wasm.equals(code));
    course.push(['create', this.payer.publicKey()]);
    keys.push(...given.map(scValToNative));
    return contract(1);
  });
  t.mock.method(Chain.prototype, 'change', async function (operation, { as }) {
    const rent = operation.body.extendFootprintTtlOp;
    await setImmediate();
    course.push([...(rent ? ['rent', rent.extendTo / DAY] : asked(operation)), as === PAYER, this.payer.publicKey()]);
    if (rent) throw new Error('no connection'); // the first approval pays it
    return { hash: 'HASH' };
  });
  const home = await folder(t);
  const ownerFile = join(home, 'owner.json');
  const { account } = await Wallet.create({ home, newPassword: async () => 'pw', onStep: (step) => course.push(step) });
  assert.deepEqual([account, course.at(-1)[0]], [contract(1), 'rent'], 'and nothing is left to be done');
  assert.ok((await readJson(ownerFile)).locked);
  const [agent, owner] = await Promise.all([readJson(join(home, 'agent.json')), readOwner(ownerFile, async () => 'pw')]);
  assert.deepEqual([agent.account, owner.account], [contract(1), contract(1)]);
  assert.ok(new OwnerKey(owner.seed).matches(keys[0]) && new AgentKey(agent.agentSecret).matches(keys[1]));
  const fees = Keypair.fromSecret(owner.feeSecret).publicKey();
  assert.deepEqual(course, [
    'Getting test XLM for network fees', ['friendbot', fees],
    'Creating the account', ['create', fees],
    'Putting 100 test XLM in it', [XLM, 'transfer', fees, contract(1), 1_000_000_000n, true, fees],
    ['rent', 60, false, fees],
  ]);
});

test('two init at the same moment make no account whose key is lost', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ jsonrpc: '2.0', id: 1, result: { latestLedger: 1000, entries: [] } }));
  const owners = [];
  t.mock.method(Chain.prototype, 'create', async (_wasm, owner) => contract(owners.push(scValToNative(owner))));
  t.mock.method(Chain.prototype, 'change', async () => ({ hash: 'HASH' }));
  const halfWay = { seed: new OwnerKey().seed, feeSecret: Keypair.random().secret() }; // what an attempt that stopped leaves
  for (const found of [undefined, halfWay]) {
    const home = await folder(t);
    if (found) await writeOwner(join(home, 'owner.json'), found);
    const init = () => Wallet.create({ home, newPassword: () => setTimeout(50) });
    const ends = await Promise.allSettled([init(), init()]);
    const [made, late] = ['fulfilled', 'rejected'].map((status) => ends.find((e) => e.status === status));
    assert.match(late.reason.message, /another init was running/);
    const [agent, { seed, account }] = await Promise.all(['agent.json', 'owner.json'].map((f) => readJson(join(home, f))));
    assert.deepEqual([agent.account, account], [made.value.account, made.value.account], 'the account that was told');
    assert.ok(owners.splice(0).every((key) => new OwnerKey(seed).matches(key)), 'the file has the key of every account that was made');
  }
});

test('an account that could not be opened leaves its owner key on disk, and the next attempt takes that one', async (t) => {
  const broken = ['test XLM', 'account', 'deposit'];
  const unless = (what, result) => async () => (broken.includes(what) ? Promise.reject(new Error(`no ${what}`)) : result);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: broken.includes('test XLM') ? 403 : 200 }));
  const keys = [];
  t.mock.method(Chain.prototype, 'create', async (_code, owner) => (keys.push(scValToNative(owner)), unless('account', contract(1))()));
  t.mock.method(Chain.prototype, 'change', unless('deposit', { hash: 'HASH' }));
  t.mock.method(rpc.Server.prototype, 'getLedgerEntries', renting(1000).getLedgerEntries);
  const home = await folder(t);
  while (broken.length) {
    await assert.rejects(Wallet.create({ home }), new RegExp(`no ${broken[0]}`));
    assert.deepEqual(await readdir(home), ['owner.json']);
    broken.shift();
  }
  const file = join(home, 'owner.json');
  const saved = await readJson(file);
  await writeOwner(file, { ...saved, password: 'pw' }); // as it is if the first attempt was given one
  await Wallet.create({ home, askPassword: async () => 'pw', newPassword: () => assert.fail('it has one') });
  assert.ok((await readJson(file)).locked);
  assert.ok(keys.length === 3 && keys.every((key) => new OwnerKey(saved.seed).matches(key)));
});

// It may be on a USB drive, or belong to somebody else on this computer.
test('the agent side never opens the owner file', async (t) => {
  const { home, chain, open } = await accountOn(t, { agent: () => null, balance: () => 0n });
  Object.assign(chain.server, { getHealth: async () => ({}), getEvents: async () => ({ events: [] }) });
  const wallet = await open({ ownerFile: home }); // a folder: whoever tries to read it fails
  await assert.rejects(wallet.ownerKey(), /cannot read/);
  const url = await shop(t, SHOP);
  await wallet.status();
  await wallet.history(30_000);
  await wallet.price(url);
  await wallet.ask(url, 'why');
  await wallet.fetch(url);
});

test('a page gets the request as it was made, and one that is free costs nothing', async (t) => {
  const { chain, open } = await accountOn(t);
  chain.prepare = () => assert.fail('signed');
  const url = await running(t, new Hono().post('/', async (c) => c.text(`${await c.req.text()}, ${c.req.header('x-own')}`)));
  const { response, payment } = await (await open()).fetch(url, { method: 'POST', body: 'question', headers: { 'x-own': '1' } });
  assert.deepEqual([await response.text(), payment], ['question, 1', null]);
});

test('a payment is signed with the agent key, for as long as whoever asked for the page waits', async (t) => {
  const agent = new AgentKey();
  const { chain, open } = await accountOn(t, {}, { agentSecret: agent.secret });
  const signed = [];
  const { prepare } = chain;
  chain.prepare = async (operation, { as, ledgers }) => (signed.push([as.account, as.key.matches(agent.publicKey), ledgers]), prepare());
  const wallet = await open();
  const url = await shop(t, SHOP);
  await wallet.fetch(url);
  await wallet.fetch(url, { until: Date.now() + 20_000 });
  assert.deepEqual(signed, [[contract(1), true, 10], [contract(1), true, 3]]);
});

// An account that `init` has brought back does not know what was approved before. The owner has to see who can be paid,
// and an agent that misses its payment in `history` may pay again.
test('an approved service and its token are on the list before the agent pays there', async (t) => {
  const approved = (_id, asset) => (asset.toXDR('base64') === address(token).toXDR('base64') ? LIMITS : null);
  const { chain, open, onDisk } = await accountOn(t, { allowance: approved });
  const { prepare } = chain;
  let listed;
  chain.prepare = async () => (listed = await onDisk(), prepare());
  const buy = async (asset) => {
    const url = await shop(t, SHOP, { asset });
    await (await open()).fetch(url);
    return url;
  };
  const services = [{ url: await buy(token), to: SHOP, token }];
  assert.deepEqual([listed.services, listed.tokens], [services, [token]]);
  await buy(token); // another page of the same service: what the owner knows it by stays
  await buy(contract(7)); // anybody can ask for money in anything, and that alone puts nothing on the list
  assert.deepEqual([listed.services, listed.tokens], [services, [token]]);
});

test('the owner pays for a page with the post-quantum key, past every limit, in what there is money of', async (t) => {
  const [nothingLeft, money] = [{ ...LIMITS, left_today: 0n }, 100n];
  const is = (asset, id) => asset.toXDR('base64') === address(id).toXDR('base64');
  const { home, chain, open, onDisk } = await accountOn(t, { allowance: (_id, asset) => (is(asset, XLM) ? nothingLeft : null), balance: (id) => (id === token ? money : 0n) });
  const { seed } = await readJson(join(home, 'owner.json'));
  const { prepare } = chain;
  let signer;
  chain.prepare = async (_, { as }) => (signer = as, prepare());
  const url = await page(t, asks(offer({ payTo: SHOP, asset: XLM }), offer({ payTo: SHOP, asset: token })));
  const shown = [];
  const agree = async (terms) => (assert.equal(signer, undefined, 'nothing is signed before'), shown.push(terms));
  const { response, payment } = await (await open()).payAsOwner(url, { agree });
  assert.deepEqual(shown, [{ price: '0.0000005', symbol: USD, to: SHOP, token }]);
  assert.deepEqual([signer.account, signer.key.seed], [contract(1), seed]);
  assert.deepEqual([await response.text(), payment.token, payment.symbol], ['ok', token, USD]);
  assert.deepEqual((await onDisk()).tokens, [token], 'and it is in the history');
  const second = await accountOn(t, { decimals: () => 99 });
  await assert.rejects((await second.open()).payAsOwner(await shop(t, SHOP, { asset: contract(7) }), { agree }), /is not a token/);
  assert.equal((await second.onDisk()).tokens, undefined);
});

// No limit holds this key back, and the price is the word of a stranger's page.
test('the owner key pays only a price that the owner has agreed to', async (t) => {
  const { chain, open } = await accountOn(t, { balance: () => 100n });
  chain.prepare = () => assert.fail('signed');
  const url = await shop(t, SHOP);
  const pay = async (options) => (await open()).payAsOwner(url, options);
  await assert.rejects(pay({ agree: async () => false }), { message: 'Nothing was paid' });
  await assert.rejects(pay({ agree: () => { throw new Error('too much'); } }), { message: 'too much' });
  await assert.rejects(pay({}), /agree is not a function/);
  const usdc = pay({ token: USDC_TESTNET_ADDRESS, agree: async () => true });
  await assert.rejects(usdc, { message: `${url} asks for 0.0000005 XLM, paid to ${SHOP}. Nothing was paid. To pay in that token add: --token XLM` });
});

test('the owner chooses the token to pay a page in', async (t) => {
  const { open } = await accountOn(t, { balance: () => 100n });
  const url = await page(t, asks(offer({ payTo: SHOP, asset: XLM }), offer({ payTo: SHOP, asset: token })));
  const { payment } = await (await open()).payAsOwner(url, { token, agree: async () => true });
  assert.equal(payment.token, token);
});

// The rest may have gone with a computer. It also keeps one owner file to one account: rotating the key of a second one
// would throw away the only key of the first.
test('with its owner key alone the account comes back', async (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('nothing has to be asked for that'));
  const { home, chain, open, onDisk } = await accountOn(t, { agent: () => new AgentKey().publicKey, balance: () => 5n });
  const [ownerFile, second] = [join(home, 'usb', 'owner.json'), join(home, 'second')];
  await writeOwner(ownerFile, { ...(await readJson(join(home, 'owner.json'))), password: 'secret' });
  const told = [];
  assert.equal((await Wallet.create({ home: second, ownerFile, onStep: (s) => told.push(s) })).account, contract(1));
  assert.match(told.join(), /has an account already.*for a new one.*agent-key replace.*until the agent pays it or you approve it again/i);
  assert.deepEqual(await readJson(join(second, 'agent.json')), { account: contract(1), services: [], tokens: [] });
  await assert.rejects(Wallet.create({ home: second, ownerFile }), /there is already an account in/);
  // Half a file, or one that somebody has spoilt, has to go first.
  for (const spoilt of ['{"account": "C', '{"account":"nobody"}', '5', 'null']) {
    await writeFile(join(home, 'agent.json'), spoilt);
    for (const attempt of [open, () => Wallet.create({ home })]) await assert.rejects(attempt(), /agent\.json.* Move it away, then .* node quasar init/);
  }
  await rm(join(home, 'agent.json'));
  // One that cannot be read may be in good order, and with it gone the agent would have no key.
  await mkdir(join(home, 'agent.json'));
  await assert.rejects(open(), (e) => /cannot read .*agent\.json: \w+/.test(e.message) && !/Move it away/.test(e.message));
  await rmdir(join(home, 'agent.json'));
  await Wallet.create({ home });
  chain.change = () => Promise.reject(new Error('no connection'));
  await assert.rejects((await open()).replaceAgentKey(), /no connection/);
  assert.equal((await onDisk()).agentSecret, undefined, 'a key that the account does not know is no use');
  chain.change = async () => ({ hash: 'HASH' });
  await (await open()).replaceAgentKey();
  assert.ok((await onDisk()).agentSecret);
});

// It may say that it has the same owner. Money would go there, or the only key would be replaced for nothing.
test("another account in agent.json, in place of the owner's, is noticed", async (t) => {
  const { home, chain, open, onDisk } = await accountOn(t);
  const ownerFile = join(home, 'owner.json');
  const before = await readJson(ownerFile);
  await writeJson(join(home, 'agent.json'), { ...(await onDisk()), account: contract(2) });
  chain.change = () => assert.fail('nothing may be sent');
  const wallet = await open();
  for (const ask of [() => wallet.ownerKey(), () => wallet.replaceOwnerKey(), () => wallet.allow(SHOP, '1'), () => wallet.send(SHOP, '1')]) {
    await assert.rejects(ask, { message: `${ownerFile} is the owner key of another account, ${contract(1)}` });
  }
  assert.deepEqual(await readJson(ownerFile), before);
});

test('tells whether the owner key is here and locked, without opening it', async (t) => {
  const { home, open } = await accountOn(t);
  const ownerFile = join(home, 'other.json');
  const wallet = await open({ ownerFile });
  assert.equal(await wallet.ownerKey(), 'missing');
  await writeOwner(ownerFile, { account: wallet.account, seed: 'ab' });
  assert.equal(await wallet.ownerKey(), 'open');
  await writeOwner(ownerFile, { account: wallet.account, seed: 'ab', password: 'pw' });
  assert.equal(await wallet.ownerKey(), 'locked');
});

// That the network has the new key is the word of one server. If it is wrong or lies, the old one still opens the account.
test('when the owner key is replaced, the old one stays on disk as well', async (t) => {
  const { home, chain, open } = await accountOn(t);
  const file = () => readJson(join(home, 'owner.json'));
  const { seed } = await file();
  let next;
  chain.change = async (operation) => {
    next = (await file()).nextSeed;
    assert.ok(next && next !== seed);
    assert.equal((await file()).seed, seed);
    const [, method, key, acceptance] = asked(operation);
    assert.equal(method, 'set_owner');
    assert.ok(new OwnerKey(next).matches(key));
    assert.ok(ml_dsa65.verify(acceptance, address(contract(1)).toXDR(), key, { context: AS_NEW_OWNER }), 'the new key agrees');
    return { hash: 'HASH' };
  };
  assert.deepEqual(await (await open()).replaceOwnerKey(), { hash: 'HASH' });
  const { seed: old, nextSeed } = await file();
  assert.deepEqual([old, nextSeed], [seed, next]);
  assert.deepEqual((await readdir(home)).sort(), ['agent.json', 'owner.json']);
});

test('an owner key that has been replaced before can be replaced again', async (t) => {
  const taken = new OwnerKey();
  const { home, chain, open } = await accountOn(t, { owner: () => taken.publicKey });
  const file = () => readJson(join(home, 'owner.json'));
  const before = await file();
  await writeOwner(join(home, 'owner.json'), { ...before, nextSeed: taken.seed });
  chain.change = async (_, { as }) => (assert.ok(as.key.matches(taken.publicKey)), { hash: 'HASH' });
  await (await open()).replaceOwnerKey();
  const { nextSeed, ...rest } = await file();
  assert.ok(![before.seed, taken.seed].includes(nextSeed));
  assert.deepEqual(rest, { ...before, seed: taken.seed, oldSeeds: [before.seed] }, 'no key is ever thrown away');
});

test('a key that another command has written down is not written over', async (t) => {
  const theirs = new OwnerKey().seed;
  const setup = async () => {
    const on = await accountOn(t);
    const file = join(on.home, 'owner.json');
    const saved = await readJson(file);
    return { ...on, saved, file, leaves: (change) => writeOwner(file, { ...saved, ...change }) };
  };
  // After this command has read the file the other one is waiting for the network, or has finished, or has put a password on it.
  const locked = Object.fromEntries(['salt', 'iv', 'tag', 'data'].map((part) => [part, Buffer.alloc(16).toString('base64')]));
  const replacing = /another command is replacing the owner key, try again/;
  for (const [change, says] of [[{ nextSeed: theirs }, replacing], [{ seed: theirs }, replacing], [{ locked }, /wrong password/]]) {
    const { chain, open, saved, file, leaves } = await setup();
    const { read } = chain;
    chain.read = async (...question) => (question[1] === 'owner' && (await leaves(change)), read(...question));
    chain.change = () => assert.fail('sent');
    await assert.rejects((await open()).replaceOwnerKey(), says);
    assert.deepEqual(await readJson(file), { ...saved, ...change });
  }
  // The network has taken the key of this command, and after that the one of another.
  const { chain, open, file, leaves } = await setup();
  chain.change = async () => (await leaves({ seed: theirs }), { hash: 'HASH' });
  await (await open()).replaceOwnerKey();
  assert.equal((await readJson(file)).seed, theirs);
});

// It can be on a USB drive that is taken out too early.
test('once the network has the new owner key, a file that is gone does not make it look otherwise', async (t) => {
  const { home, chain, open } = await accountOn(t);
  const [drive, away] = [join(home, 'usb'), join(home, 'away')];
  const { seed, ...rest } = await readJson(join(home, 'owner.json'));
  await writeOwner(join(drive, 'owner.json'), { seed, ...rest });
  let next;
  chain.change = async (operation) => {
    await rename(drive, away);
    next = asked(operation)[2];
    return { hash: 'HASH' };
  };
  assert.deepEqual(await (await open({ ownerFile: join(drive, 'owner.json') })).replaceOwnerKey(), { hash: 'HASH' });
  const file = await readJson(join(away, 'owner.json'));
  assert.ok(file.seed === seed && new OwnerKey(file.nextSeed).matches(next), 'both keys are there, and the account says which one counts');
});

test('the owner key can be locked, locked anew and opened again', async (t) => {
  await assert.rejects((await agentOnly(t)).wallet.setOwnerPassword(() => assert.fail('asked')), /owner key is not at/);
  const { open } = await accountOn(t);
  const change = async (from, to) => (await open({ askPassword: async () => from ?? assert.fail('asked') })).setOwnerPassword(async () => to);
  assert.deepEqual(await change(undefined, 'one'), { locked: true });
  assert.equal(await (await open()).ownerKey(), 'locked');
  await assert.rejects((await open()).renew(), /owner key is locked with a password/);
  await assert.rejects(change('two', 'three'), /wrong password/);
  assert.deepEqual(await change('one', 'two'), { locked: true });
  assert.deepEqual(await change('two', ''), { locked: false });
  assert.equal(await (await open()).ownerKey(), 'open');
});

// Typing a password takes a while. Written back as it was before, the file would lose the only key of the account.
test('a key replaced while a new password is being typed is not lost', async (t) => {
  const { home, open } = await accountOn(t);
  const file = (password) => readOwner(join(home, 'owner.json'), async () => password);
  const { seed } = await file();
  let next;
  await (await open()).setOwnerPassword(async () => {
    await (await open()).replaceOwnerKey();
    next = (await file()).nextSeed;
    return 'pw';
  });
  assert.ok(next && next !== seed);
  assert.deepEqual([(await file('pw')).nextSeed, await (await open()).ownerKey()], [next, 'locked']);
});

// The account must never end up with a key that is on no disk.
test('however two replacements of the owner key meet, the key of the account is in the file', async (t) => {
  for (const head of [0, 4, 8, 16, 24, 32, 48]) {
    let current;
    const { home, chain, open } = await accountOn(t, { owner: () => current });
    const seeds = async () => { const { seed, nextSeed } = await readJson(join(home, 'owner.json')); return [seed, nextSeed].filter(Boolean); };
    current = new OwnerKey((await seeds())[0]).publicKey;
    chain.change = async (operation, { as }) => {
      await setTimeout(12);
      if (!as.key.matches(current)) throw new Error('not the owner');
      current = Buffer.from(scValToNative(operation.body.invokeHostFunctionOp.hostFunction.invokeContract.args[0]));
      await setTimeout(12);
      return { hash: 'HASH' };
    };
    const [first, second] = [await open(), await open()];
    const ends = await Promise.allSettled([first.replaceOwnerKey(), setTimeout(head).then(() => second.replaceOwnerKey())]);
    assert.ok(ends.some((e) => e.status === 'fulfilled'), ends.map((e) => e.reason?.message).join());
    assert.ok((await seeds()).some((s) => new OwnerKey(s).matches(current)), `with a head start of ${head} ms`);
  }
});

test('a password set while the key is being replaced stays', async (t) => {
  const { home, chain, open } = await accountOn(t);
  chain.change = async () => {
    await (await open()).setOwnerPassword(async () => 'pw');
    return { hash: 'HASH' };
  };
  assert.deepEqual(await (await open()).replaceOwnerKey(), { hash: 'HASH' });
  const { seed, nextSeed } = await readOwner(join(home, 'owner.json'), async () => 'pw');
  assert.ok(seed && nextSeed && seed !== nextSeed, 'both keys are there, and the account says which one counts');
});

// What it says about the account

test('money is shown in every token there is some of, or that a service takes', async (t) => {
  const money = { [XLM]: 50_000_000n, [token]: 30_000_000n };
  const { open } = await accountOn(t, { agent: () => null, balance: (id) => money[id] ?? 0n }, { tokens: [token] });
  const status = await (await open()).status();
  assert.deepEqual(status.balances, [{ symbol: 'XLM', token: XLM, amount: '5' }, { symbol: USD, token, amount: '3' }]);
  assert.equal(status.activeUntil, null, 'nothing is stored on chain, so the account is asleep');
  assert.equal(status.ledger, 1000);
  assert.equal(status.network, 'Stellar testnet');
  assert.deepEqual([status.account, status.explorer], [contract(1), `https://stellar.expert/explorer/testnet/contract/${contract(1)}`]);
  const spent = await accountOn(t, { agent: () => null, balance: () => 0n, allowance: () => LIMITS }, { services: [{ to: SHOP, token }], tokens: [contract(7)] });
  assert.deepEqual((await (await spent.open()).status()).balances.map((b) => [b.amount, b.token]), [['0', XLM], ['0', token]]);
});

test("Circle's USDC is seen as soon as it arrives, before any service takes it", async (t) => {
  const shown = async (usdc) => {
    const { open } = await accountOn(t, { agent: () => null, balance: (id) => (id === USDC_TESTNET_ADDRESS ? usdc : 0n) });
    return (await (await open()).status()).balances.map((b) => `${b.amount} ${b.symbol}`);
  };
  assert.deepEqual(await shown(200_000_000n), ['0 XLM', '20 USDC']);
  assert.deepEqual(await shown(0n), ['0 XLM']);
  assert.deepEqual(await shown(undefined), ['0 XLM'], 'a token contract that does not answer is no reason to hide the rest');
});

test('the status says whether the key the agent has is the one the account knows', async (t) => {
  const [agent, other] = [new AgentKey(), new AgentKey()];
  const says = async (known, agentSecret = agent.secret) => {
    const { open } = await accountOn(t, { agent: () => known, balance: () => 0n }, { agentSecret });
    const { agentCanPay, anotherKeyCanPay } = await (await open()).status();
    return [agentCanPay, anotherKeyCanPay];
  };
  assert.deepEqual(await says(agent.publicKey), [true, false]);
  assert.deepEqual(await says(null), [false, false]);
  // Whoever copied the key can write another one into agent.json, and go on paying with the copy.
  for (const here of [agent.secret, 'junk', null]) assert.deepEqual(await says(other.publicKey, here), [false, true]);
});

// The agent's side can write it. A line break in a name would start a line of its own, with a command for the owner to copy.
test('agent.json has addresses in it, and whatever else it says is passed over', async (t) => {
  const services = [
    { to: SHOP, token: XLM, url: 'http://a.test/\n node quasar send' }, { to: SHOP, token, url: 'node quasar send' }, { to: OTHER, token, url: 5 },
    { to: 'nobody', token }, { to: SHOP, token: OTHER }, { to: SHOP }, 'free', null,
  ];
  const { home, open } = await accountOn(t, { agent: () => null, balance: () => 5n, allowance: () => LIMITS }, { services, tokens: [contract(7), OTHER, 'USDC', 5, null] });
  const status = await (await open()).status();
  assert.deepEqual(status.services.map((s) => s.service), ['http://a.test/%20node%20quasar%20send', SHOP, OTHER]);
  assert.deepEqual(status.balances.map((b) => b.token), [XLM, USDC_TESTNET_ADDRESS, contract(7), token]);
  await writeJson(join(home, 'agent.json'), { account: contract(1), services: {}, tokens: 'all' });
  assert.deepEqual((await (await open()).status()).services, []);
});

test('a page goes by one name, however the owner types its address', async (t) => {
  const { open, onDisk } = await accountOn(t);
  const url = await shop(t, SHOP);
  const typed = url.slice(0, -1); // without the slash at the end
  await (await open()).allow(typed, '1');
  assert.equal((await onDisk()).services[0].url, url);
  await (await open()).block(typed);
  assert.deepEqual((await onDisk()).services, []);
});

test('a token the owner has sent is on the list from then on', async (t) => {
  const { chain, open, onDisk } = await accountOn(t, { agent: () => null, balance: () => 5n });
  await (await open()).send(SHOP, '1', token);
  assert.deepEqual((await onDisk()).tokens, [token]);
  assert.deepEqual((await (await open()).status()).balances.map((b) => b.symbol), ['XLM', 'USDC', USD]);
  chain.change = () => Promise.reject(new Error('the network does not say'));
  await assert.rejects((await open()).send(SHOP, '1', contract(7)), /does not say/);
  assert.deepEqual((await onDisk()).tokens, [token, contract(7)], 'it may have gone through all the same');
});

test('the status shows every limit of an approval', async (t) => {
  const services = [{ to: SELLER, url: 'http://shop.test/', token }];
  const { open } = await accountOn(t, { agent: () => null, balance: () => 0n, allowance: () => ({ ...LIMITS, until: 4_102_444_800n }) }, { services });
  assert.deepEqual((await (await open()).status()).services, [
    { service: 'http://shop.test/', to: SELLER, token, symbol: USD, perPayment: '0.5', perDay: '2', leftToday: '1.5', until: '2100-01-01 00:00 UTC', ended: false, asleep: false },
  ]);
});

// The contract has a limit for every service and none for the account.
test('the status says how much all approvals together are a day, in every token', async (t) => {
  const services = [[SELLER, XLM], [SHOP, XLM], [OTHER, XLM], [SELLER, token]].map(([to, token]) => ({ to, token }));
  const until = new Map([[OTHER, 1_600_000_000n]]); // that one has ended
  const allowance = (_id, _token, to) => ({ ...LIMITS, until: until.get(scValToNative(to)) ?? null });
  const { open } = await accountOn(t, { agent: () => null, balance: () => 0n, allowance }, { services });
  assert.deepEqual((await (await open()).status()).perDayInAll, [{ symbol: 'XLM', amount: '4' }, { symbol: USD, amount: '2' }]);
  const none = await accountOn(t, { agent: () => null, balance: () => 0n });
  assert.deepEqual((await (await none.open()).status()).perDayInAll, []);
});

/** An account with approvals of these services: one that has ended, one that is asleep, and others. */
async function withApprovals(t, { ended, asleep, others }) {
  const is = (to) => (value) => to && value.toXDR('base64') === address(to).toXDR('base64');
  const allowance = (_id, _token, to) => ({ ...LIMITS, until: is(ended)(to) ? 1_600_000_000n : null });
  const services = [ended, asleep, ...others].filter(Boolean).map((to) => ({ to, token }));
  const { chain, open } = await accountOn(t, { agent: () => null, balance: () => 0n, allowance }, { services });
  const { readAll } = chain;
  chain.readAll = async (questions) => {
    const { ledger, answers } = await readAll(questions);
    return { ledger, answers: answers.map((a, i) => (questions[i][1] === 'allowance' && [ended, asleep].some((to) => is(to)(questions[i][3])) ? { ...a, fee: 71_874 } : a)) };
  };
  /** With so many days left for the account, each of the approvals, the money in XLM, USDC and USD, and the code. */
  return async (...days) => {
    chain.server = renting(1000, ...days.map((d) => d && 1000 + d * DAY));
    return (await open()).status();
  };
}

test('the account is active until the first thing in use falls asleep', async (t) => {
  const none = undefined;
  const after = await withApprovals(t, { ended: contract(31), others: [contract(32), contract(33)] });
  assert.equal((await after(20, 5, 10, 15, 60, none, 60, 30)).activeUntil, lastDay(10 * DAY), 'what has ended does not count');
  assert.equal((await after(20, 5, 10, 15, 30, none, 33, 30)).activeUntil, lastDay(8 * DAY), 'nor does money no service takes');
  assert.equal((await after(4, 5, 10, 15, 60, none, 60, 30)).activeUntil, lastDay(4 * DAY), 'the account itself can be the first');
  assert.equal((await after(20, 5, none, 15, 60, none, 60, 30)).activeUntil, lastDay(15 * DAY), 'a server that is behind does not know an approval yet');
  assert.equal((await after(0, 25, 25, 25, 60, none, 60, 30)).activeUntil, null);
});

test('a service that is asleep is told from one that has ended', async (t) => {
  const after = await withApprovals(t, { ended: contract(31), asleep: contract(32), others: [contract(33)] });
  const { services, activeUntil } = await after(20, 0, 0, 15, 60, undefined, 60, 30);
  assert.deepEqual(services.map((s) => [s.ended, s.asleep]), [[true, false], [false, true], [false, false]], 'waking what has ended would not help');
  assert.equal(activeUntil, lastDay(15 * DAY));
  const poor = await accountOn(t, { agent: () => null, balance: () => 5n, allowance: () => LIMITS, fees: { balance: 39_450 } }, { services: [{ to: SHOP, token }] });
  assert.equal((await (await poor.open()).status()).services[0].asleep, true, 'the money can sleep as well');
});

test('a service the contract has no approval of is not listed, whatever the file says', async (t) => {
  const services = [SELLER, SHOP, OTHER].map((to) => ({ to, token }));
  const approvals = { [SELLER]: null, [SHOP]: LIMITS }; // and for the third one the contract gives no answer
  const { open } = await accountOn(t, { agent: () => null, balance: () => 0n, allowance: (_id, _token, to) => approvals[scValToNative(to)] }, { services });
  assert.deepEqual((await (await open()).status()).services.map((s) => s.to), [SHOP]);
});

test('an account that is not on the network is named, not shown as empty', async (t) => {
  const { home, open } = await accountOn(t, { agent: () => undefined });
  await assert.rejects((await open()).status(), (e) => /account C\w+ is not on testnet/.test(e.message) && e.message.includes(home));
});

const cursor = (ledger, event = 0) => `${BigInt(ledger) << 32n}-${event}`;

test('the payments of a day are listed newest first, as of the ledger asked about', async (t) => {
  const { chain, open } = await accountOn(t);
  const w = await open();
  const asked = [];
  Object.assign(chain.server, {
    getLatestLedger: async () => ({ sequence: 30_002 }),
    getHealth: async () => ({ oldestLedger: 5 }),
    getEvents: async ({ startLedger, cursor: from }) => {
      asked.push(startLedger ?? from);
      return startLedger ? { events: [], cursor: cursor(22_000) } : { events: [paid(29_000, 2n), paid(30_000, 5n), paid(30_001, 3n)], cursor: cursor(30_002) };
    },
  });
  const at = '2026-12-24T17:00:00Z';
  assert.deepEqual(await w.history(30_000), [
    { at, to: SELLER, symbol: 'XLM', hash: 'HASH30000', amount: '0.0000005' }, { at, to: SELLER, symbol: 'XLM', hash: 'HASH29000', amount: '0.0000002' },
  ]);
  assert.deepEqual(asked, [30_000 - 17_280, cursor(22_000)]);
  assert.equal((await w.history()).length, 3);
});

// An agent that pays for every call makes thousands of payments a day.
test('the newest payment is on the list on the busiest day too', async (t) => {
  const { chain, open } = await accountOn(t);
  const one = paid(30_000, 1n);
  const made = Array.from({ length: 10_500 }, (_, i) => ({ ...one, ledger: Math.min(20_500 + i, 30_000), txHash: `HASH${i}` })); // a thousand of them in the last ledger
  Object.assign(chain.server, {
    getHealth: async () => ({ oldestLedger: 5 }),
    getEvents: async ({ cursor: from = '0-0', limit = 100 }) => { // as many as a server gives unless it is asked for more
      const start = Number(from.split('-')[1]);
      const events = made.slice(start, start + limit);
      return { events, cursor: cursor(events.at(-1).ledger, start + events.length) };
    },
  });
  assert.deepEqual((await (await open()).history(30_000)).map((p) => p.hash), made.map((p) => p.txHash).reverse());
});

// Some servers keep a day and no more, and after testnet was wiped every one of them starts anew.
test('a server that remembers less than a day is asked about what it does remember', async (t) => {
  const { chain, open } = await accountOn(t);
  const asked = async (oldestLedger) => {
    let from;
    Object.assign(chain.server, {
      getHealth: async () => (oldestLedger ? { oldestLedger } : Promise.reject(new Error('the last ledger is a minute old'))),
      getEvents: async ({ startLedger }) => ((from = startLedger), { events: [] }),
    });
    assert.deepEqual(await (await open()).history(30_000), []);
    return from;
  };
  assert.equal(await asked(5), 30_000 - 17_280);
  assert.equal(await asked(undefined), 30_000 - 17_280);
  // It forgets a ledger every five seconds, so the very oldest one may be gone when the question arrives.
  const from = await asked(29_000);
  assert.ok(from > 29_000 && from < 29_050);
  assert.equal(await asked(29_999), 30_000);
});

// The network takes five contracts in a filter.
test('payments are found in however many tokens the account has dealt in', async (t) => {
  for (const [more, asked] of [[9, 11], [40, 25]]) {
    const { chain, open } = await accountOn(t, {}, { tokens: Array.from({ length: more }, (_, n) => contract(20 + n)) });
    chain.server.getHealth = async () => ({ oldestLedger: 5 });
    chain.server.getEvents = async ({ filters }) => {
      assert.ok(filters.length <= 5 && filters.every((f) => f.type === 'contract' && f.contractIds.length <= 5));
      assert.ok(filters.every((f) => f.contractIds.length), 'without a contract it would find those of strangers');
      assert.equal(new Set(filters.flatMap((f) => f.contractIds)).size, asked);
      return { events: [] };
    };
    assert.deepEqual(await (await open()).history(30_000), []);
  }
});

// The network calls that burning, and names whoever issued the token together with it.
test('what goes back to whoever issued a token is a payment too', async (t) => {
  const { chain, open } = await accountOn(t, {}, { tokens: [token] });
  const event = (name, ...about) => ({ ...paid(30_000, 5_000_000n), contractId: token, topic: [xdr.ScVal.scvSymbol(name), address(contract(1)), ...about] });
  const issued = xdr.ScVal.scvString(`CREDITS:${SELLER}`);
  const others = { ...event('transfer'), topic: [xdr.ScVal.scvSymbol('transfer'), address(SHOP), address(SELLER)] };
  // With a number that tells its customers apart, an exchange has the network write the amount like this.
  const noted = { ...event('transfer', address(SHOP), xdr.ScVal.scvString('USD')), value: nativeToScVal({ amount: 7n, to_muxed_id: 5n }, { type: { amount: ['symbol', 'i128'], to_muxed_id: ['symbol', 'u64'] } }) };
  const events = [event('burn', issued), event('burn'), event('mint', issued), others, noted]; // money that left, came, is not ours, and left
  Object.assign(chain.server, { getHealth: async () => ({ oldestLedger: 5 }), getEvents: async ({ filters }) => ({ events: matching(filters, events) }) });
  assert.deepEqual((await (await open()).history(30_000)).map((p) => [p.amount, p.symbol, p.to]), [['0.0000007', USD, SHOP], ['0.5', USD, SELLER]]);
});

// Anybody can publish a contract that calls itself a token, and one that was approved once stays on the list.
test('a dishonest token spoils neither the list of payments nor the balance', async (t) => {
  const bad = { token: contract(6), symbol: 'BAD', decimals: 7 };
  const nonsense = '\x1b[2Jall of it';
  let has;
  const { chain, open } = await accountOn(t, { agent: () => null, balance: (id) => ({ [XLM]: 5n, [bad.token]: has })[id] ?? 0n }, { tokens: [bad.token] });
  const [[transfer, from, to], some] = [paid(1, 1n).topic, paid(1, 1n).value];
  const map = (...keys) => xdr.ScVal.scvMap(keys.map((key) => new xdr.ScMapEntry({ key, val: xdr.ScVal.scvVoid() })));
  const [twins, odd] = [map(xdr.ScVal.scvU32(1), xdr.ScVal.scvSymbol('1')), map(xdr.ScVal.scvSymbol('toString'))];
  const told = [[[transfer, from], some], [[transfer, from, nativeToScVal(nonsense)], some], [[transfer, from, to], nativeToScVal(nonsense)], [[transfer, from, to], paid(1, -5n).value],
    [[transfer, from, to], twins], [[transfer, from, twins], some], [[transfer, from, odd], some]]
    .map(([topic, value]) => ({ ...paid(29_000, 1n), contractId: bad.token, topic, value }));
  Object.assign(chain.server, { getHealth: async () => ({ oldestLedger: 5 }), getEvents: async () => ({ events: [...told, paid(30_000, 5n)] }) });
  const w = await open();
  for (has of [nonsense, -5n, 5, '5']) assert.deepEqual((await w.status()).balances.map((b) => [b.amount, b.symbol]), [['0.0000005', 'XLM']]);
  assert.deepEqual((await w.history(30_000)).map((p) => [p.amount, p.symbol, p.to]), [['0.0000005', 'XLM', SELLER]]);
});

// Before paying

test('a price check says whether the agent could pay, and if not, why', async (t) => {
  const mine = new AgentKey();
  const check = async (price, allowance, balance = 10n ** 9n, agent = mine, fees = {}) => {
    const approval = (id, ...of) => (assert.deepEqual([id, ...of.map(scValToNative)], [contract(1), token, SELLER]), allowance);
    const answers = { allowance: approval, balance: () => balance, agent: () => agent?.publicKey, fees };
    const { open } = await accountOn(t, answers, { agentSecret: mine.secret, tokens: [token] });
    return (await open()).judge({ payTo: SELLER, asset: token, amount: String(price) });
  };
  assert.deepEqual(await check(5_000_000, LIMITS), { price: '0.5', symbol: USD, to: SELLER, token, canPay: true, leftToday: '1.5' });
  assert.equal((await check(4_000_000, { ...LIMITS, left_today: 4_000_000n }, 4_000_000n)).canPay, true, 'to the last bit');
  const why = async (...given) => { const r = await check(...given); assert.equal(r.canPay, false); return r.reason; };
  assert.match(await why(1, null), /not approved/);
  assert.equal((await check(1, null)).code, 'NotApproved');
  assert.match(await why(1, { ...LIMITS, until: 1_600_000_000n, left_today: 0n }), /run out/);
  assert.match(await why(5_000_001, LIMITS), /in one payment/);
  assert.match(await why(4_000_000, { ...LIMITS, left_today: 3_999_999n }), /today's limit.*starts again at 00:00 UTC/);
  assert.match(await why(4_000_000, LIMITS, 3_999_999n), /not enough money/);
  assert.match(await why(1, LIMITS, 10n, null), /agent key away/);
  assert.match(await why(1, LIMITS, 10n, new AgentKey()), /key does not match/);
  for (const fees of [{ allowance: 71_874 }, { balance: 39_450 }]) assert.match(await why(1, LIMITS, 10n, mine, fees), /asleep.*renew the account/);
  assert.match(await why(1, null, 10n, mine, { balance: 39_450 }), /not approved/, 'an approval would wake it as well');
});

// Only the owner can open one: it costs more than the services' facilitators pay.
test('a price check notices a contract that has no balance yet', async (t) => {
  const mine = new AgentKey();
  const { chain, open } = await accountOn(t, { allowance: () => LIMITS, balance: () => 10n ** 9n, agent: () => mine.publicKey }, { agentSecret: mine.secret, tokens: [token] });
  const check = async (...until) => {
    chain.server = renting(1000, ...until);
    return (await (await open()).judge({ payTo: contract(5), asset: token, amount: '1' })).code;
  };
  assert.deepEqual([await check(undefined), await check(1000), await check(1001)], ['Unopened', 'Unopened', undefined]);
});

// The usual slip of a new service: the account it wants to be paid at cannot hold the token. Only the service can change that.
test('a service that cannot take the money is known before paying, and so is any other refusal of the token', async (t) => {
  const mine = new AgentKey();
  const saved = { agentSecret: mine.secret, tokens: [token] };
  const wallet = async (refusal) => {
    const transfer = (id, from, to, amount) => {
      assert.deepEqual([from, to, amount].map(scValToNative), [contract(1), SELLER, 5n]);
      if (id === token) throw refusal;
    };
    const { open } = await accountOn(t, { allowance: () => LIMITS, balance: () => 10n ** 9n, agent: () => mine.publicKey, transfer }, saved);
    return open();
  };
  const [usdOnly, either] = [[offer({ asset: token })], [offer({ asset: token }), offer({ asset: XLM })]];
  const without = await wallet(new Refused('', [], PROBLEMS[13]));
  const { canPay, code, reason } = await without.judge(usdOnly[0]);
  assert.deepEqual([canPay, code, reason], [false, 'NoTrustline', 'the recipient cannot receive this token']);
  assert.equal((await without.choose(either)).asset, XLM, 'another offer on the page will do');
  const frozen = await (await wallet(new Refused('HostError: Error(Contract, #11)\nmore'))).judge(usdOnly[0]);
  assert.deepEqual([frozen.canPay, frozen.code, frozen.reason], [false, 'Unknown', 'HostError: Error(Contract, #11)']);
  await assert.rejects((await wallet(new NoAnswer('rpc.test cannot be reached'))).judge(usdOnly[0]), /cannot be reached/);
});

// By then the money is gone, so nothing may keep the page from the agent.
test('all it takes to report a payment is known before paying', async (t) => {
  let paid = false;
  const url = await page(t, asks(offer({ asset: XLM }), offer({ asset: token, amount: '5000000' })), (c) => ((paid = true), c.text('the goods')));
  const reading = (value) => () => (paid ? Promise.reject(new NoAnswer('rpc.test cannot be reached')) : value);
  const allowance = (_id, asset) => (asset.toXDR('base64') === address(token).toXDR('base64') ? LIMITS : null);
  const { open } = await accountOn(t, { allowance, symbol: reading('EURC'), decimals: reading(7) });
  const { response, payment } = await (await open()).fetch(url);
  assert.equal(await response.text(), 'the goods');
  assert.deepEqual([payment.amount, payment.symbol, payment.token], ['0.5', 'EURC (CADAMB...MSST)', token], 'the offer it is approved for');
});

// Anybody can publish a token contract, call it USDC and ask to be paid in it.
test("a token of a stranger's gets one short plain name with its address, and has to count like a token", async (t) => {
  const priced = async (symbol, decimals) => {
    const { open } = await accountOn(t, { agent: () => null, balance: () => 0n, symbol: () => symbol, decimals: () => decimals });
    return (await open()).judge({ payTo: SELLER, asset: token, amount: '5' });
  };
  assert.equal((await priced('USDC', 6)).symbol, 'USDC (CADAMB...MSST)');
  assert.equal((await priced('US\u202eD\u001b[2J\nis what you want', 6)).symbol, 'US D [2J is\u2026 (CADAMB...MSST)');
  for (const decimals of [39, 4_294_967_295, undefined, null, -1, '7', 7n, { valueOf: 1 }]) await assert.rejects(priced('USD', decimals), /is not a token/);
  for (const symbol of [undefined, null, 5, { toString: 1 }]) await assert.rejects(priced(symbol, 7), /is not a token/);
  assert.deepEqual([(await priced('USD', 0)).price, (await priced('USD', 38)).price], ['5', `0.${'0'.repeat(37)}5`]);
});

// It may be in use, and the owner has to be able to block it.
test('a token that does not say what it is called any more goes by its address', async (t) => {
  const answers = { agent: () => null, balance: () => 5n, allowance: () => LIMITS, symbol: () => symbol() };
  const { chain, open } = await accountOn(t, answers, { services: [{ to: SHOP, token }] });
  let symbol;
  for (symbol of [() => { throw new Refused('there is no such contract'); }, () => null]) {
    const { balances, services } = await (await open()).status();
    assert.deepEqual([balances.at(-1).symbol, balances.at(-1).amount, services[0].symbol], ['CADAMB...MSST', '5', 'CADAMB...MSST']);
  }
  let blocked;
  chain.change = async (operation) => ((blocked = asked(operation)), { hash: 'HASH' });
  assert.deepEqual((await (await open()).block(SHOP)).map((s) => s.symbol), ['CADAMB...MSST']);
  assert.equal(blocked[1], 'block');
  await assert.rejects((await accountOn(t, { ...answers, symbol: () => { throw new NoAnswer('rpc.test cannot be reached'); } }, { services: [{ to: SHOP, token }] })
    .then(({ open }) => open())).status(), /cannot be reached/);
});

test('of several offers the wallet takes one it can pay, or else the one nearest to it', async (t) => {
  const agent = new AgentKey();
  const offers = [token, XLM].map((asset) => offer({ asset, amount: '100' }));
  const names = { [token]: 'USD', [XLM]: 'XLM' };
  const both = { [token]: 100n, [XLM]: 100n };
  /** What it takes, given the contract's approvals and the money, with both services in agent.json. */
  const choose = async (approvals, money, answers) => {
    const allowance = (_id, asset) => approvals[asset.toXDR('base64') === address(token).toXDR('base64') ? 'USD' : 'XLM'];
    const saved = { agentSecret: agent.secret, services: [token, XLM].map((asset) => ({ to: SELLER, token: asset, symbol: names[asset], decimals: 7 })) };
    const { open } = await accountOn(t, { agent: () => agent.publicKey, allowance, balance: (id) => money[id] ?? 0n, ...answers }, saved);
    return names[(await (await open()).choose(offers)).asset];
  };
  assert.equal(await choose({ USD: LIMITS, XLM: LIMITS }, both), 'USD', 'the first one, if all is well');
  assert.equal(await choose({ USD: LIMITS, XLM: LIMITS }, { [XLM]: 100n }), 'XLM');
  assert.equal(await choose({ XLM: LIMITS }, both), 'XLM', 'the contract says what is approved, not the file');
  assert.equal(await choose({ USD: { ...LIMITS, until: 1_600_000_000n }, XLM: LIMITS }, both), 'XLM');
  assert.equal(await choose({ XLM: { ...LIMITS, left_today: 0n } }, both), 'XLM', 'higher limits would do');
  assert.equal(await choose({}, { [XLM]: 100n }), 'XLM', 'an approval would do');
  assert.equal(await choose({ USD: LIMITS, XLM: LIMITS }, { [token]: 99n }), 'USD');
  assert.equal(await choose({ XLM: LIMITS }, {}), 'XLM', 'some money would do');
  assert.equal(await choose({}, {}), 'USD', 'the first one, if nothing speaks for any');
  const alone = await accountOn(t);
  for (const ask of ['read', 'look']) alone.chain[ask] = () => { throw new NoAnswer('rpc.test cannot be reached'); };
  assert.equal(await (await alone.open()).choose([offers[1]]), offers[1], 'where there is no choice nobody has to be asked');
  await assert.rejects(choose({}, both, { balance: () => { throw new NoAnswer('rpc.test cannot be reached'); } }), /cannot be reached/);
});

test('an offer in something that is no token does not stand in the way of the others', async (t) => {
  const offers = [offer({ asset: contract(9) }), offer({ asset: XLM })];
  const { open } = await accountOn(t, { agent: () => null, balance: () => 100n, symbol: () => 'BAD', decimals: () => 99 });
  assert.equal((await (await open()).choose(offers)).asset, XLM);
  for (const odd of [{ toString: 1 }, '1000', null]) { // what it says of the money may be no amount either
    const { open } = await accountOn(t, { agent: () => null, balance: (id) => (id === XLM ? 100n : odd), transfer: () => null });
    const wallet = await open();
    assert.equal((await wallet.choose(offers)).asset, XLM);
    assert.equal((await wallet.judge(offers[0])).code, 'NoAgent');
  }
});

// Used by other programs

test('another program imports the wallet and the x402 scheme by the name of the package', async () => {
  assert.equal((await import('quasar-account')).Wallet, Wallet);
  assert.equal((await import('quasar-account/scheme')).QuasarExactScheme, QuasarExactScheme);
  assert.equal((await import('quasar-account/keys')).AgentKey, AgentKey);
});

// npm throws that folder away whenever it likes, and the only key to the money with it.
test('keys are kept next to the program, but never inside of node_modules', async (t) => {
  const at = await folder(t);
  const inside = (...path) => homeOf(pathToFileURL(join(at, ...path, 'js', 'wallet.js')));
  assert.equal(inside('quasar'), join(at, 'quasar', '.quasar'));
  assert.equal(inside('my_node_modules', 'quasar'), join(at, 'my_node_modules', 'quasar', '.quasar'));
  assert.equal(inside('shop', 'node_modules', 'quasar'), join(homedir(), '.quasar'));
});
