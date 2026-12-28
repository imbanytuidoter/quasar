// Shared by the tests: a folder that goes away afterwards, pages to pay for, and wallets on a network
// that answers from a script.
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { Hono } from 'hono';
import { createAdaptorServer } from '@hono/node-server';
import { Address, Keypair, SorobanDataBuilder, StrKey, TransactionBuilder, scValToNative, xdr } from '@stellar/stellar-sdk';
import { encodePaymentRequiredHeader } from '@x402/core/http';
import { Chain, TESTNET, XLM, address, amount } from '../js/chain.js';
import { AgentKey, OwnerKey } from '../js/keys.js';
import { PROBLEMS, Refused } from '../js/refusals.js';
import { readJson, writeJson, writeOwner } from '../js/store.js';
import { Wallet } from '../js/wallet.js';

export const contract = (n) => StrKey.encodeContract(Buffer.alloc(32, n));
/** Who gets the money: a plain account, as most services have. */
export const SELLER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 5));

export async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), 'quasar-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); // a program may still be writing there
  return dir;
}

/** Waits until something has happened, as long as `call` is going on. Once that has ended, it would wait for good. */
export async function until(happened, call) {
  let ended;
  call.then(() => (ended = new Error('the call has ended before that')), (e) => (ended = e));
  while (!happened()) {
    if (ended) throw ended;
    await setImmediate();
  }
}

/** Time limits run out when this is called, those that are at least so many milliseconds long, and never by themselves. */
export function byHand(t) {
  const limits = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    const limit = new AbortController();
    limits.push([ms, limit]);
    return limit.signal;
  });
  return (least = 0) => limits.forEach(([ms, limit]) => ms >= least && limit.abort(new DOMException('too late', 'TimeoutError')));
}

/** Serves on this computer until the test ends, also what has been left without an answer. */
export async function at(t, server) {
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  t.after(() => (server.closeAllConnections(), server.close()));
  return `http://127.0.0.1:${server.address().port}`;
}

/** The same for an app. */
export const running = (t, app) => at(t, createAdaptorServer({ fetch: app.fetch }));

/** The address of a server that takes requests and never answers. */
export const silent = (t) => at(t, createServer(() => {}));

/** An address where nobody is. The system gives such a low port to no server, so no other test can turn up there. */
export const NOBODY = 'http://127.0.0.1:2';

export const offer = (over) => ({ scheme: 'exact', network: 'stellar:testnet', payTo: SELLER, asset: contract(6), amount: '5', maxTimeoutSeconds: 60, extra: {}, ...over });

/** The header a page asks for a payment with, given what it would take. */
export const asks = (...accepts) => ({ 'PAYMENT-REQUIRED': encodePaymentRequiredHeader({ x402Version: 2, resource: { url: 'http://x.test/' }, accepts }) });

/** The address of a page that answers the first request with these headers and a paid one with `paid`. */
export async function page(t, required, paid = (c) => c.text('ok')) {
  const app = new Hono().get('/', (c) => (c.req.header('PAYMENT-SIGNATURE') ? paid(c) : c.body('', 402, required)));
  return `${await running(t, app)}/`;
}

/** What a call asks a contract for: `[contract, method, ...args]`. */
export const asked = ({ body }) => {
  const { contractAddress, functionName, args } = body.invokeHostFunctionOp.hostFunction.invokeContract;
  return [Address.fromScAddress(contractAddress).toString(), functionName.toString(), ...args.map(scValToNative)];
};

/** A chain whose server accepts every simulation, unless told what to answer instead. */
export function offline(answer = {}, payer = Keypair.random()) {
  const chain = new Chain({ payer, pause: async () => {} });
  chain.simulated = [];
  chain.server = {
    getLatestLedger: async () => ({ sequence: 1000, closeTime: '500000' }),
    getLedgerEntries: async (key) => ({ latestLedger: 1000, entries: [{ key, val: { account: { seqNum: 41n } } }] }),
    simulateTransaction: async (tx) => {
      chain.simulated.push(tx);
      return {
        _parsed: true, id: '1', latestLedger: 1000, events: [], minResourceFee: '100',
        transactionData: new SorobanDataBuilder(), result: { auth: [], retval: xdr.ScVal.scvU32(7) }, ...answer,
      };
    },
  };
  return chain;
}

/** What the network says of a transaction in which this payment was made. A signature that was used leaves its nonce in the ledger. */
export function onNetwork(payment, by) {
  const { address: payer, nonce } = TransactionBuilder.fromXDR(payment, TESTNET.passphrase).operations[0].auth[0].credentials.addressV2;
  const record = { contract: by ?? payer, key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })), durability: xdr.ContractDataDurability.temporary };
  return { resultMetaXdr: xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData(record)) };
}

/** A payment as the network tells of it. */
export const paid = (ledger, sum, to = SELLER) => ({
  ledger, ledgerClosedAt: '2026-12-24T17:00:00Z', txHash: `HASH${ledger}`, contractId: XLM,
  topic: [xdr.ScVal.scvSymbol('transfer'), address(contract(1)), address(to)], value: amount(sum),
});

/** What a server finds with these filters, where `*` stands for anything and a `**` at the end for whatever follows. */
export const matching = (filters, events) => events.filter(({ topic }) => filters.some(({ topics }) => topics.some((wanted) =>
  (wanted.at(-1) === '**' || wanted.length === topic.length) && wanted.every((w, i) => w === '**' || (topic[i] && (w === '*' || w === topic[i].toXDR('base64')))))));

/** A server where each record asked for lives until the next of these ledgers: 0 for an archived one, undefined for none. */
export const renting = (latestLedger, ...until) => ({
  async getLedgerEntries(...keys) {
    const entries = keys.map((key) => ({ key, liveUntilLedgerSeq: until.shift() })).filter((e) => e.liveUntilLedgerSeq !== undefined);
    for (const e of entries) if (!e.liveUntilLedgerSeq) delete e.liveUntilLedgerSeq; // a server may leave a zero out
    for (const e of entries) e.val = { contractData: { val: { instance: { executable: { wasmHash: Buffer.alloc(32, 9) } } } } };
    return { latestLedger, entries };
  },
});

/**
 * A network that answers from `answers`, one function per contract method, else with nothing, and accepts every
 * change and payment. `answers.fees` says what the network would charge for a method, in stroops. Any token is
 * called USD and has 7 decimals. As on the real one, it refuses to transfer more than there is, and only our account has money.
 */
function scripted(answers) {
  const transfer = async (id, from, _to, amount) => {
    if (scValToNative(amount) > ((await read(id, 'balance', from)) ?? 0n)) throw new Refused('', [], PROBLEMS[10]);
    return null;
  };
  const known = { symbol: () => 'USD', decimals: () => 7, transfer, ...answers };
  const read = async (id, method, ...args) => {
    if (method === 'balance' && scValToNative(args[0]) !== contract(1)) return 0n;
    return known[method] ? known[method](id, ...args) : null;
  };
  const look = async (...question) => ({ value: await read(...question), fee: answers.fees?.[question[1]] ?? 7000 });
  const signed = { fee: '17000', toXDR: () => 'TRANSACTION' };
  const chain = {
    read,
    look,
    prepare: async () => ({ tx: signed }),
    readAll: async (questions) => ({ ledger: 1000, answers: (await Promise.all(questions.map((q) => look(...q)))).map((a) => (a.value === undefined ? undefined : a)) }),
    change: async () => ({ hash: 'HASH' }),
    paidBy: (payer) => Object.assign(chain, { payer }),
    server: { getLedgerEntries: async () => ({ latestLedger: 1, entries: [] }) },
  };
  return chain;
}

/**
 * An account on such a network with both keys on disk. `saved` is what else agent.json says.
 * `open` opens it like another program would, `onDisk` reads agent.json.
 */
export async function accountOn(t, answers = {}, saved = {}) {
  const home = await folder(t);
  const [account, owner] = [contract(1), new OwnerKey()];
  await writeJson(join(home, 'agent.json'), { account, agentSecret: new AgentKey().secret, services: [], ...saved });
  await writeOwner(join(home, 'owner.json'), { account, seed: owner.seed, feeSecret: Keypair.random().secret() });
  const chain = scripted({ owner: () => owner.publicKey, ...answers });
  const open = async (options) => Object.assign(await Wallet.open({ home, ...options }), { chain });
  return { home, chain, open, onDisk: () => readJson(join(home, 'agent.json')) };
}
