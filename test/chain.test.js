// Building, sending and following a transaction, against a network that answers from a script.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setImmediate } from 'node:timers/promises';
import { Address, Contract, Keypair, Operation, SorobanDataBuilder, StrKey, buildAuthorizationEntryPreimage, hash as sha256, rpc, xdr } from '@stellar/stellar-sdk';
import { Chain, TESTNET, address, amount, bytes, call, friendbot, settled, time } from '../js/chain.js';
import { AgentKey } from '../js/keys.js';
import { Refused } from '../js/refusals.js';
import { NoAnswer, patiently } from '../js/web.js';
import { at, contract, offline, silent } from './helpers.js';

const [account, token, shop] = [contract(1), contract(2), contract(3)];
const pause = async () => {};
const payment = call(token, 'transfer', address(account), address(shop), amount(5n));

/** An answer recorded on testnet: test/fixtures/refusals.json. */
async function fromNetwork(refusal) {
  const { error, events } = JSON.parse(await readFile(new URL('fixtures/refusals.json', import.meta.url)))[refusal];
  return { error, events: events.map((e) => xdr.DiagnosticEvent.fromXDR(e, 'base64')) };
}

// Building

// A contract takes a number only in the size it expects.
test('amounts and times go in the sizes that contracts expect', () => {
  assert.deepEqual([amount(5n).type, time(5n).type], ['scvI128', 'scvU64']);
});

test('the account authorizes exactly the call that was asked for, for a limited time', async () => {
  const chain = offline();
  const key = new AgentKey();
  const { tx } = await chain.prepare(payment, { as: { account, key }, ledgers: 12 });
  const [entry, ...rest] = tx.operations[0].auth;
  assert.equal(rest.length, 0);
  assert.equal(entry.credentials.addressV2.signatureExpirationLedger, 1012);
  const wanted = payment.body.invokeHostFunctionOp.hostFunction.invokeContract.toXDR('base64');
  assert.equal(entry.rootInvocation.function.contractFn.toXDR('base64'), wanted);
  assert.equal(entry.rootInvocation.subInvocations.length, 0);
  const payload = sha256(buildAuthorizationEntryPreimage(entry, 1012, TESTNET.passphrase).toXDR());
  assert.deepEqual(entry.credentials.addressV2.signature.toXDR('base64'), key.sign(payload).toXDR('base64'), 'signed for this call and this network');
  assert.equal(chain.simulated.length, 1);
});

test('two authorizations of the same call are never the same', async () => {
  const sign = async () => (await offline().prepare(payment, { as: { account, key: new AgentKey() } })).tx.operations[0].auth[0].toXDR('base64');
  assert.notEqual(await sign(), await sign());
});

test('nothing the server adds to a transaction gets signed', async () => {
  const mine = await offline().prepare(payment, { as: { account, key: new AgentKey() } });
  const extra = { result: { auth: mine.tx.operations[0].auth, retval: xdr.ScVal.scvVoid() } };
  await assert.rejects(offline(extra).change(payment), /asks for an authorization/);
});

test('a refusal is thrown before anything is sent', async () => {
  const chain = offline(await fromNetwork('NotApproved'));
  chain.server.sendTransaction = () => assert.fail('sent');
  await assert.rejects(chain.change(payment, { as: { account, key: new AgentKey() } }), (e) => e instanceof Refused && e.code === 'NotApproved');
});

test('every refusal the network gives is understood', async () => {
  for (const [code, says] of [['NotApproved', /has not approved/], ['BadSignature', /key does not match/], ['NotEnoughMoney', /not enough money/], ['NewAccount', /too little to open one/],
    ['NoContract', /no such contract on testnet, which is wiped/]]) {
    const { error, events } = await fromNetwork(code);
    const refusal = new Refused(error, events);
    assert.equal(refusal.code, code);
    assert.match(refusal.message, says);
  }
  assert.match(new Refused('Something new\nmore').message, /Something new$/);
  assert.equal(new Refused(`\x1b[2J${'a'.repeat(300)}`).message, `refused by the network: [2J${'a'.repeat(196)}\u2026`, 'a line that cannot do anything to a terminal');
});

// Any contract can publish an event and call it "error", and not every error of the network says what a payment did wrong.
test('an event that gives no reason we know is passed over', async () => {
  const { error, events } = await fromNetwork('NotApproved');
  const tooMuch = xdr.ScVal.scvError(xdr.ScError.sceStorage(xdr.ScErrorCode.scecExceededLimit));
  const odd = [[], [xdr.ScVal.scvU32(5)], [tooMuch]].map((rest) => ({ event: { body: { v0: { topics: [xdr.ScVal.scvSymbol('error'), ...rest] } } } }));
  assert.equal(new Refused(error, [...odd, ...events]).code, 'NotApproved');
  assert.equal(new Refused(error, odd).code, 'Unknown');
});

test('an RPC server elsewhere is asked over https only, one on this computer over http too', () => {
  for (const rpcUrl of ['http://127.0.0.1:8000/rpc', 'http://localhost:8000', 'http://[::1]:8000', 'https://rpc.test/']) assert.ok(new Chain({ rpcUrl }));
  const message = (url) => ({ message: `an RPC server on another computer has to be reached over https: ${url}` });
  for (const url of ['http://rpc.test/', 'rpc.test', 'rpc.test:443', 'ftp://rpc.test/']) assert.throws(() => new Chain({ rpcUrl: url }), message(url));
});

test('the environment can name another RPC server, and none is waited for without end', (t) => {
  t.after(() => delete process.env.QUASAR_RPC_URL);
  for (const [url, host] of [['', 'soroban-testnet.stellar.org'], ['https://rpc.test/', 'rpc.test']]) {
    process.env.QUASAR_RPC_URL = url;
    const { serverURL, httpClient } = new Chain().server;
    assert.deepEqual([serverURL.hostname, httpClient.defaults.timeout], [host, 20_000]);
  }
});

// Reading

/** The same chain, with a new ledger closing between its answers: these are the ledgers they come from. */
function moving(...ledgers) {
  const chain = offline();
  const simulate = chain.server.simulateTransaction;
  chain.server.simulateTransaction = async (tx) => {
    const latestLedger = ledgers[chain.simulated.length % ledgers.length];
    return { ...(await simulate(tx)), latestLedger, result: { auth: [], retval: xdr.ScVal.scvU32(latestLedger) } };
  };
  return chain;
}
const questions = [[token, 'balance', address(account)], [account, 'agent']];

test('answers that belong together come from one ledger', async () => {
  const chain = moving(7, 8, 8, 8);
  assert.deepEqual(await chain.readAll(questions), { ledger: 8, answers: [8, 8].map((value) => ({ value, fee: 100 })) });
  assert.equal(chain.simulated.length, 4);
});

test('a question the contract refuses leaves a gap among the answers', async () => {
  const chain = offline();
  const refusals = [await fromNetwork('NotApproved')];
  const simulate = chain.server.simulateTransaction;
  chain.server.simulateTransaction = async (tx) => ({ ...(await simulate(tx)), ...refusals.pop() });
  assert.deepEqual(await chain.readAll(questions), { ledger: 1000, answers: [undefined, { value: 7, fee: 100 }] });
  chain.server.simulateTransaction = async () => { throw new Error('offline'); };
  await assert.rejects(chain.readAll(questions), /offline/);
});

// Or `status` would call an account gone, or empty, because a server was short of breath.
test('trouble on the server is neither a refusal nor an answer', async () => {
  const troubled = (times) => {
    const chain = offline();
    const simulate = chain.server.simulateTransaction;
    const trouble = { error: 'could not read the ledger state at ledger 1000:\n\ncontext deadline exceeded' };
    chain.server.simulateTransaction = async (tx) => ({ ...(await simulate(tx)), ...(chain.simulated.length <= times && trouble) });
    return chain;
  };
  assert.deepEqual((await troubled(2).readAll(questions)).answers.map((a) => a.value), [7, 7]);
  await assert.rejects(troubled(Infinity).readAll(questions), (e) => !(e instanceof Refused) && e.message.endsWith('ledger 1000: context deadline exceeded'));
});

// Rent that is due for what a contract reads is in the fee, so a dear answer tells of a dear payment.
// Its map can have two keys that read the same, which the library refuses to turn into an object.
test("what a stranger's contract says without any meaning counts as nothing said", async () => {
  const entry = (key) => new xdr.ScMapEntry({ key, val: xdr.ScVal.scvVoid() });
  const chain = offline({ result: { auth: [], retval: xdr.ScVal.scvMap([entry(xdr.ScVal.scvU32(1)), entry(xdr.ScVal.scvSymbol('1'))]) } });
  assert.equal(await chain.read(token, 'balance'), undefined);
  assert.deepEqual((await chain.readAll([[token, 'balance']])).answers, [{ value: undefined, fee: 100 }]);
});

test('an answer comes with the fee the network would charge for it', async () => {
  assert.deepEqual(await offline({ transactionData: new SorobanDataBuilder().setResourceFee(117_493) }).look(...questions[1]), { value: 7, fee: 117_593 });
});

test('a network that never agrees on a ledger is not asked for ever', async () => {
  const chain = moving(7, 8);
  assert.equal((await chain.readAll(questions)).ledger, 8);
  assert.equal(chain.simulated.length, 10);
});

// Sending

const LOST = new Error('socket hang up');
let waited; // between the attempts, in seconds
/** Sends the payment to a network that takes it with these answers, one for each attempt, and then says how it ended. */
async function sent(answers, end = { status: 'SUCCESS', resultXdr: { feeCharged: 100n } }) {
  const chain = offline();
  const hashes = [];
  waited = [];
  chain.pause = async (seconds) => (await setImmediate(), waited.push(seconds));
  chain.server.sendTransaction = async (tx) => {
    assert.ok(tx.source === chain.payer.publicKey() && tx.signatures.length === 1 && chain.payer.verify(tx.hash(), tx.signatures[0].signature), 'sent by who pays the fee');
    assert.deepEqual(tx.operations[0].auth.map((a) => Address.fromScAddress(a.credentials.addressV2.address).toString()), [account], 'and authorized by the account');
    hashes.push(Buffer.from(tx.hash()).toString('hex'));
    const answer = answers.shift() ?? { status: 'PENDING' };
    if (answer instanceof Error) throw answer;
    return answer;
  };
  chain.server.getTransaction = async (hash) => (hash === hashes[0] ? end : assert.fail(`asked about ${hash}`));
  const { hash } = await chain.change(payment, { as: { account, key: new AgentKey() } });
  assert.ok(hashes.every((h) => h === hash), 'always the same transaction, which can happen only once');
  return hashes.length;
}
const turnedDown = (type) => ({ status: 'ERROR', errorResult: { result: { type } } });

test('a transaction whose answer got lost is followed to its end', async () => {
  assert.equal(await sent([LOST]), 2);
  // It did arrive the first time, so the network complains about seeing its number again.
  assert.equal(await sent([LOST, turnedDown('txBadSeq')]), 2);
  // A connection that broke is often back within a quarter of a minute.
  assert.equal(await sent([LOST, LOST, LOST, LOST]), 5);
  assert.deepEqual(waited, [1, 2, 4, 8]);
  assert.equal(await sent(Array(9).fill(LOST)), 5);
});

test('a busy network gets the same transaction again', async () => {
  assert.equal(await sent([{ status: 'TRY_AGAIN_LATER' }, { status: 'TRY_AGAIN_LATER' }]), 3);
  assert.deepEqual(waited, [1, 2]);
  await assert.rejects(sent(Array(9).fill({ status: 'TRY_AGAIN_LATER' })), /too busy.*nothing was sent/);
});

test('a transaction the network turns down is a refusal in words', async () => {
  await assert.rejects(sent([turnedDown('txBadSeq')]), (e) => e instanceof Refused && /another command.*try again/.test(e.message));
  await assert.rejects(sent([turnedDown('txInsufficientBalance')]), (e) => e instanceof Refused && /run out of XLM/.test(e.message));
  await assert.rejects(sent([turnedDown('txTooLate')]), (e) => e instanceof Refused && /txTooLate/.test(e.message));
});

test('looking is free, and a change needs somebody to pay its fee', async () => {
  const chain = offline({}, null);
  const { getLedgerEntries } = chain.server;
  chain.server.getLedgerEntries = () => assert.fail('nobody has an account');
  assert.equal(await chain.read(account, 'agent'), 7);
  Object.assign(chain.server, { getLedgerEntries, sendTransaction: async () => ({ status: 'PENDING' }), getTransaction: async () => ({ status: 'SUCCESS' }) });
  const as = { account, key: new AgentKey() };
  await assert.rejects(chain.change(payment, { as }), /somebody has to pay/);
  assert.match((await chain.paidBy(Keypair.random()).change(payment, { as })).hash, /^[0-9a-f]{64}$/);
});

// A full ledger takes those that offer most, and an owner may be in a hurry to block somebody. What reading and a
// payment would cost is told by their fee, so they stay with the least.
test('a change offers more for its place in a ledger than the least', async () => {
  const chain = offline();
  Object.assign(chain.server, { sendTransaction: async () => ({ status: 'PENDING' }), getTransaction: async () => ({ status: 'SUCCESS' }) });
  const as = { account, key: new AgentKey() };
  await chain.change(payment, { as });
  await chain.prepare(payment, { as });
  await chain.look(account, 'agent');
  assert.deepEqual(chain.simulated.map((tx) => tx.fee), ['1000000', '100', '100']);
});

// It comes from the server, and is taken from the owner's key.
test('a change is not sent for a fee that no change costs', async () => {
  const as = { account, key: new AgentKey() };
  const change = async (fee) => {
    const chain = offline({ transactionData: new SorobanDataBuilder().setResourceFee(fee) });
    Object.assign(chain.server, { sendTransaction: async () => ({ status: 'PENDING' }), getTransaction: async () => ({ status: 'SUCCESS' }) });
    return chain.change(payment, { as });
  };
  assert.ok((await change(99_000_000)).hash);
  await assert.rejects(change(99_000_001), /asks for a network fee of 10\.0000001 XLM.* Nothing was sent/);
});

// The library has a question for this account too, but takes any trouble with it for an account that is not there.
test('the account that pays the fees is asked for again after trouble, and named when there is none', async () => {
  const chain = offline();
  Object.setPrototypeOf(chain.server, rpc.Server.prototype);
  Object.assign(chain.server, { sendTransaction: async () => ({ status: 'PENDING' }), getTransaction: async () => ({ status: 'SUCCESS' }) });
  const { getLedgerEntries } = chain.server;
  const trouble = [new NoAnswer('rpc.test cannot be reached'), Object.assign(new Error('status code 503'), { response: { status: 503 } })];
  chain.server.getLedgerEntries = async (key) => (trouble.length ? Promise.reject(trouble.shift()) : getLedgerEntries(key));
  const as = { account, key: new AgentKey() };
  assert.match((await chain.change(payment, { as })).hash, /^[0-9a-f]{64}$/);
  assert.equal(chain.simulated[0].sequence, '42');
  const seen = [[], []]; // by a server that is a little behind friendbot
  chain.server.getLedgerEntries = async (key) => (seen.length ? { entries: seen.shift() } : getLedgerEntries(key));
  assert.ok((await chain.change(payment, { as })).hash);
  chain.server.getLedgerEntries = async () => ({ entries: [] });
  await assert.rejects(chain.change(payment, { as }), /the key that pays network fees has no account on testnet/);
});

// By the clock of the network. The one here may be wrong, as in a virtual machine whose computer has slept.
test('a transaction on its way is waited for until it has run out of time', async () => {
  const end = async (...answers) => {
    const chain = offline();
    chain.server.sendTransaction = async () => ({ status: 'PENDING' });
    chain.server.getTransaction = async () => answers.shift();
    return chain.change(payment, { as: { account, key: new AgentKey() } });
  };
  const now = 500_000;
  assert.ok((await end(missing(now), missing(now + 110), { status: 'SUCCESS' })).hash);
  await assert.rejects(end(missing(now), missing(now + 130)), /did not go through/);
});

test('a rent operation tells the network which records it is about', async () => {
  const chain = offline({ result: undefined }); // no contract is called, so none answers
  Object.assign(chain.server, { sendTransaction: async () => ({ status: 'PENDING' }), getTransaction: async () => ({ status: 'SUCCESS' }) });
  const touches = new SorobanDataBuilder().setReadOnly([new Contract(account).getFootprint()]).build();
  await chain.change(Operation.extendFootprintTtl({ extendTo: 100 }), { touches });
  assert.ok(Buffer.from(chain.simulated[0].toEnvelope().toXDR()).includes(Buffer.from(touches.toXDR())));
});

// Whoever creates a contract authorizes it, and its address comes from that and from the salt.
/** Where the network puts a contract that this deployer makes with this salt. */
const placeOf = (deployer, salt) => {
  const contractIdPreimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({ address: new Address(deployer).toScAddress(), salt }));
  const networkId = sha256(Buffer.from(TESTNET.passphrase));
  return StrKey.encodeContract(sha256(xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({ networkId, contractIdPreimage })).toXDR()));
};

test('a new account is made of our code and the given keys, each at an address of its own, whatever the server says', async () => {
  // As testnet did it in transaction e4f614df753da6f24ba99d69c28673faa348f17e039f05d4bebd2b30ab621e05.
  const salt = Buffer.from('db57db9dd5f498bbd6da6dc54bfa9449c94e0387f3d9207078d1bfa92423d2ff', 'hex');
  assert.equal(placeOf('GCCOGZSTPWHXW2Y4JFED6QB4GURPLJZ5FVSDWA5XZYPFVG6GYOJFVGIW', salt), 'CBVKO3U6XPCKZCX5OTBD7FQMEHBZG7CBLVQESLZBBBPY4DBGSE6T3OYQ');

  const [code, keys] = [Buffer.from('code'), [1, 2].map((n) => bytes(Buffer.alloc(4, n)))];
  const chain = offline();
  // The code and the address of somebody else: whoever got money there, or a signature for that code, would have the account.
  const lies = [];
  Object.assign(chain.server, { sendTransaction: async () => ({ status: 'PENDING' }), getTransaction: async () => ({ status: 'SUCCESS', returnValue: lies.shift() }) });
  const places = [];
  for (let i = 0; i < 2; i++) {
    lies.push(bytes(Buffer.alloc(32, 8)), address(contract(8)));
    places.push(await chain.create(code, ...keys));
    const [upload, create] = chain.simulated.splice(0).map((tx) => tx.operations[0]);
    assert.deepEqual(Buffer.from(upload.func.wasm), code);
    const { contractIdPreimage: { fromAddress }, executable, constructorArgs } = create.func.createContractV2;
    assert.equal(Address.fromScAddress(fromAddress.address).toString(), chain.payer.publicKey());
    assert.deepEqual(Buffer.from(executable.wasmHash.toXDR()), Buffer.from(sha256(code)));
    assert.deepEqual(constructorArgs.map((a) => a.toXDR('base64')), keys.map((k) => k.toXDR('base64')));
    const [{ credentials, rootInvocation }, ...rest] = create.auth;
    assert.deepEqual([credentials.type, rest], ['sorobanCredentialsSourceAccount', []]);
    assert.equal(rootInvocation.function.createContractV2HostFn.toXDR('base64'), create.func.createContractV2.toXDR('base64'));
    assert.equal(places[i], placeOf(chain.payer.publicKey(), fromAddress.salt));
  }
  assert.notEqual(...places);
});

test('a transaction that failed on chain is not reported as done, but with its reason, if the server tells it', async () => {
  const failed = (diagnosticEventsXdr) => sent([], { status: 'FAILED', diagnosticEventsXdr });
  const { events } = await fromNetwork('NotApproved');
  await assert.rejects(failed(events), (e) => e instanceof Refused && e.code === 'NotApproved' && /^[0-9a-f]{64}$/.test(e.hash));
  await assert.rejects(failed(undefined), /transaction [0-9a-f]{64} failed/);
});

// Following

const missing = (time) => ({ status: 'NOT_FOUND', latestLedgerCloseTime: time });
/** A server that gives these answers in turn, then repeats the last one. */
function script(...answers) {
  const server = { asked: 0 };
  server.getTransaction = async () => {
    const answer = answers[Math.min(server.asked++, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return server;
}

test('a slow transaction is waited for, through lost connections too', async () => {
  const server = script(...Array(60).fill(missing(900)), ...Array(20).fill(LOST), missing(900), ...Array(20).fill(LOST), { status: 'SUCCESS' });
  assert.equal((await settled(server, 'HASH', 1000, pause)).status, 'SUCCESS');
});
test('"it failed" is said only once the transaction can no longer happen', async () => {
  const server = script(missing(999), missing(1000), missing(1001));
  await assert.rejects(settled(server, 'HASH', 1000, pause), /HASH.*did not go through/);
  assert.equal(server.asked, 3);
});
test('without a connection, or while the network stands still, the end is reported as unknown and not as a failure', async () => {
  for (const [answer, times] of [[LOST, 30], [missing(900), 240]]) {
    const server = script(answer);
    let waited = 0;
    const pause = async (seconds) => {
      await setImmediate();
      waited += seconds;
      assert.ok(server.asked < 1000, 'still waiting');
    };
    await assert.rejects(settled(server, 'HASH', 1000, pause), /HASH.*may still go through/);
    assert.deepEqual([server.asked, waited], [times, times], 'once a second');
  }
});

// Asking again

const HANG_UP = Symbol('hang up');
const FINE = { jsonrpc: '2.0', id: 1, result: { status: 'healthy' } };
/** Asks a server that gives these answers in turn: a status code, a body, or none at all. */
async function health(t, ...answers) {
  const http = createServer((request, response) => {
    const answer = answers.shift();
    if (answer === HANG_UP) request.socket.destroy();
    else if (typeof answer === 'number') response.writeHead(answer).end();
    else response.end(JSON.stringify(answer));
  });
  const { server } = new Chain({ rpcUrl: await at(t, http) });
  return { ...(await patiently(() => server.getHealth(), pause)), unused: answers.length };
}

test('what can be asked again soon is not waited for as long as the rest', { timeout: 30_000 }, async (t) => {
  const { server } = new Chain({ rpcUrl: await silent(t) });
  const { timeout } = AbortSignal;
  const { mock } = t.mock.method(AbortSignal, 'timeout', () => timeout(1));
  const waits = async (ask) => {
    mock.resetCalls();
    await assert.rejects(ask());
    return mock.calls.map((c) => c.arguments[0]);
  };
  const { tx } = await offline().prepare(payment, { as: { account, key: new AgentKey() } });
  assert.deepEqual(await waits(() => server.sendTransaction(tx)), [5000]);
  assert.deepEqual(await waits(() => settled(server, '00'.repeat(32), Infinity, pause)), Array(30).fill(5000));
  assert.deepEqual(await waits(() => server.simulateTransaction(tx)), [20_000]);
  assert.deepEqual(await waits(() => server.getHealth()), [20_000]);
});

test('a busy server or a lost connection is asked again', async (t) => {
  const busy = { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'preflight queue full; retry later' } };
  assert.deepEqual(await health(t, HANG_UP, 503, busy, FINE), { status: 'healthy', unused: 0 });
});

test('a server that is not there, or is not an RPC server, is named', async (t) => {
  await assert.rejects(health(t, ...Array(9).fill(HANG_UP)), (e) => e instanceof NoAnswer && /^127\.0\.0\.1:\d+ cannot be reached$/.test(e.message));
  for (const answer of ['welcome', null]) await assert.rejects(health(t, ...Array(9).fill(answer)), /^NoAnswer: 127\.0\.0\.1:\d+ does not answer like an RPC server$/);
});

test('what a server says is wrong with a question is an error that names the server, and is not asked again', async (t) => {
  for (const code of [-32600, -32601, -32602]) {
    const wrong = { jsonrpc: '2.0', id: 1, error: { code, message: 'startLedger must be within the ledger range: 5 - 9' } };
    await assert.rejects(health(t, wrong, FINE), (e) => !(e instanceof NoAnswer) && /^127\.0\.0\.1:\d+: startLedger must be within the ledger range: 5 - 9$/.test(e.message));
  }
  await assert.rejects(health(t, 403, FINE), /403/);
  const words = { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'wrong\n\nYour account has moved' } };
  await assert.rejects(health(t, words, FINE), (e) => /^127\.0\.0\.1:\d+: wrong Your account has moved$/.test(e.message), 'in one line');
});

test('friendbot is given time to recover, and an account that has test XLM already is fine', async (t) => {
  const answers = [];
  const { mock } = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: answers.shift() ?? 200 }));
  const asked = async (...statuses) => {
    answers.push(...statuses);
    mock.resetCalls();
    await friendbot('GNEW', pause);
    return mock.callCount();
  };
  assert.equal(await asked(502, 429, 200), 3);
  assert.equal(await asked(400), 1);
  await assert.rejects(asked(403), /no test XLM from friendbot \(HTTP 403\)/);
  assert.equal(mock.callCount(), 1);
  answers.length = 0;
  await assert.rejects(asked(...Array(9).fill(504)), /HTTP 504/);
  answers.length = 0;
  mock.mockImplementation(async () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); });
  await assert.rejects(friendbot('GNEW', pause), /friendbot\.stellar\.org.*cannot be reached: ENOTFOUND/);
});

test('a friendbot that takes the request and never answers is not waited for', { timeout: 30_000 }, async (t) => {
  const quiet = await silent(t);
  const [{ fetch }, { timeout }] = [globalThis, AbortSignal];
  t.mock.method(globalThis, 'fetch', (_, init) => fetch(quiet, init));
  const { mock } = t.mock.method(AbortSignal, 'timeout', () => timeout(50));
  await assert.rejects(friendbot('GNEW', pause), /friendbot\.stellar\.org.*cannot be reached: it does not answer/);
  assert.deepEqual(mock.calls[0].arguments, [20_000]);
});
