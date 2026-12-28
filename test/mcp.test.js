import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { handle, serveStdio, settings } from '../js/mcp.js';
import { accountOn, byHand } from './helpers.js';

const program = fileURLToPath(new URL('../quasar.js', import.meta.url));

const wallet = {
  account: 'CACCOUNT',
  status: async () => ({ account: 'CACCOUNT', ledger: 7, balances: [{ symbol: 'XLM', amount: '99.5' }], services: [] }),
  history: async () => [],
  fetch: async (url, init) => ({
    response: new Response(`${init.method} ${url} ${init.body ?? ''}`, { status: 200 }),
    payment: { to: 'GSELLER', hash: 'HASH', amount: '0.1', symbol: 'XLM', done: async () => {}, answered: async () => {} },
  }),
};
const ask = (method, params, w = wallet) => handle({ jsonrpc: '2.0', id: 1, method, params }, async () => w);
/** What the server writes to a program that sends these messages, or lines as they are, and hangs up. */
async function said(w, ...messages) {
  const [stdin, stdout] = [new PassThrough(), new PassThrough()];
  stdin.end(messages.map((m) => `${typeof m === 'string' ? m : JSON.stringify({ jsonrpc: '2.0', ...m })}\n`).join(''));
  await serveStdio(async () => w, { stdin, stdout });
  return text(stdout.end());
}
const parsed = (lines) => lines.trim().split('\n').map((line) => JSON.parse(line));

// If it does not know the version it is asked for, it names the newest it knows.
test('introduces itself in every version of the protocol that programs use', async () => {
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
  for (const [asked, protocolVersion = asked] of [['2025-11-25'], ['2025-06-18'], ['2025-03-26'], ['2024-11-05'], ['2099-01-01', '2025-11-25']]) {
    assert.deepEqual((await ask('initialize', { protocolVersion: asked })).result, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'quasar', version } });
  }
});
test('every tool says what it is for, what it takes, and what it cannot do without', async () => {
  const { tools } = (await ask('tools/list')).result;
  assert.ok(tools.every((t) => t.description));
  const takes = ({ type, required, properties }) => [type, required, ...Object.entries(properties).map(([name, p]) => `${name}: ${p.type}`)];
  assert.deepEqual(tools.map((t) => [t.name, ...takes(t.inputSchema)]), [
    ['paid_fetch', 'object', ['url'], 'url: string', 'method: string', 'headers: object', 'body: string'],
    ['check_price', 'object', ['url'], 'url: string', 'method: string'],
    ['ask_owner', 'object', ['url', 'reason'], 'url: string', 'reason: string', 'method: string'],
    ['wallet_status', 'object', undefined],
  ]);
});
test('stays silent on notifications', async () => {
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, async () => wallet), undefined);
});
// Money that leaves after that would buy nothing.
test('the wallet learns until when the agent waits for the page', async () => {
  const before = Date.now();
  let given;
  await ask('tools/call', { name: 'paid_fetch', arguments: { url: 'http://x.test/' } }, { ...wallet, fetch: async (...a) => ((given = a[1]), wallet.fetch(...a)) });
  assert.ok(given.until >= before + 45_000 && given.until <= Date.now() + 50_000, `${given.until - before} ms`);
  assert.equal(given.signal.aborted, false, 'which is not the same as an agent that is gone');
  assert.equal(given.keep, true, 'and that a page which has been read is not with the agent yet');
});
// After a minute the agent's program would say itself that the tool does not work, and not why.
test('a tool that pays nothing says in time that there is no answer, and a purchase has its own time', { timeout: 10_000 }, async (t) => {
  const never = () => new Promise(() => {});
  const runOut = byHand(t);
  for (const name of ['check_price', 'ask_owner', 'wallet_status']) {
    const call = ask('tools/call', { name, arguments: { url: 'http://x.test/', reason: 'the forecast' } }, { price: never, ask: never, status: never });
    await pause(0);
    runOut();
    const { content: [{ text: said }], isError } = (await call).result;
    assert.deepEqual([said, isError], ['no answer within 50 seconds, from the network or the page. Nothing was paid, try again in a minute', true], name);
  }
  await ask('tools/call', { name: 'paid_fetch', arguments: { url: 'http://x.test/' } });
  assert.deepEqual(AbortSignal.timeout.mock.calls.map((c) => c.arguments), [[50_000], [50_000], [50_000]]);
});
// As when a person presses "stop" in the middle of a purchase.
test('a call that is cancelled stops, and gets no answer', { timeout: 30_000 }, async () => {
  const slow = { ...wallet, fetch: (_url, { signal }) => pause(60_000, undefined, { signal }) };
  const answers = await said(slow,
    { id: 1, method: 'tools/call', params: { name: 'paid_fetch', arguments: { url: 'http://x.test/' } } },
    { method: 'notifications/cancelled', params: { requestId: 1, reason: 'stop' } },
    { method: 'notifications/cancelled', params: { requestId: 7 } },
    { id: 2, method: 'ping' });
  assert.equal(answers, '{"jsonrpc":"2.0","id":2,"result":{}}\n');
});
test('a call goes on while others are cancelled', async () => {
  const answers = await said({ ask: () => pause(50, { asked: false }) },
    { id: 1, method: 'tools/call', params: { name: 'ask_owner', arguments: {} } },
    { method: 'notifications/cancelled', params: { requestId: 7 } },
    { method: 'notifications/cancelled' },
    { method: 'notifications/progress', params: { requestId: 1 } });
  assert.equal(parsed(answers).at(-1).id, 1);
});
// As a script does that sends its questions and then reads the answers to the end.
test('a program that has nothing more to say still gets its answers', async () => {
  const slow = { ask: () => pause(50, { asked: false }) };
  assert.deepEqual(parsed(await said(slow, { id: 1, method: 'tools/call', params: { name: 'ask_owner', arguments: {} } })).map((m) => m.id), [1]);
});
// The official client for Python 1.x ends with an error if one comes then, and may stop this program before a payment is marked.
test('a program that is about to end gets no message that it has not asked for', async () => {
  const [stdin, stdout] = [new PassThrough(), new PassThrough()];
  let ready;
  const slow = { ask: () => new Promise((done) => (ready = done)) };
  const served = serveStdio(async () => slow, { stdin, stdout });
  stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_owner', arguments: {} } })}\n`);
  await pause(50);
  assert.equal(String(stdout.read() ?? '').trim(), '');
  ready({ asked: false });
  await served;
});
// A program that has crashed, or that somebody has closed in the middle of a purchase.
test('when nobody is there any more, nothing is paid that has not been yet, and the server ends in peace', { timeout: 30_000 }, async () => {
  const stdin = new PassThrough();
  const stdout = new Writable({ write: (_part, _encoding, done) => done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })) });
  let stopped;
  const slow = { ...wallet, fetch: (_url, { signal }) => pause(60_000, undefined, { signal }).finally(() => (stopped = signal.aborted)) };
  const served = serveStdio(async () => slow, { stdin, stdout });
  stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'paid_fetch', arguments: { url: 'http://x.test/' } } })}\n`);
  await served;
  assert.equal(stopped, true);
});
// The seller may give the page only now. Another program may be started at once, and has to know that it is bought for nobody.
test('when nobody is there any more, a page that is paid for is still fetched, for the next program', { timeout: 30_000 }, async () => {
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'paid_fetch', arguments: { url: 'http://x.test/' } } };
  for (const last of [[], [{ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }]]) {
    const stdin = new PassThrough();
    const stdout = new Writable({ write: (_part, _encoding, done) => done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })) });
    const seen = [];
    const paying = { ...wallet, fetch: async (_url, { signal, onPaying }) => {
      onPaying(() => seen.push('alone'));
      stdin.end(last.map((m) => `${JSON.stringify(m)}\n`).join(''));
      await pause(100, undefined, { signal });
      return { response: new Response('the page'), payment: { hash: 'HASH', done: async (heard) => seen.push(heard), answered: async () => seen.push('answered') } };
    } };
    stdin.write(`${JSON.stringify(call)}\n`);
    await serveStdio(async () => paying, { stdin, stdout });
    assert.deepEqual([...new Set(seen)], ['alone', false]);
  }
});
// Somebody may stop this program at any moment, and an answer that is ready is not with the agent yet.
test('a payment counts as answered once the answer has been written, and is left to the next call if that fails', { timeout: 30_000 }, async () => {
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'paid_fetch', arguments: { url: 'http://x.test/' } } };
  for (const broken of [undefined, new Error('write EPIPE')]) {
    const [w, stdin] = [shop(), new PassThrough()];
    let before;
    const write = async (_part, _encoding, written) => {
      await pause(50);
      before ??= [...w.done];
      written(broken);
      stdin.end();
    };
    stdin.write(`${JSON.stringify(call)}\n`);
    await serveStdio(async () => w, { stdin, stdout: new Writable({ write }) });
    assert.deepEqual([before, [...new Set(w.done)]], [[], broken ? [false] : ['answered', false]], 'and at the end it is left to the next program');
  }
});
// A pipe cuts where it likes, and the last message may have no end.
test('a message that comes in pieces is put together again', async () => {
  const heard = [];
  const message = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_owner', arguments: { url: 'http://x.test/', reason: 'ціна' } } }));
  const half = message.indexOf('ц') + 1; // of this letter too
  const stdin = new PassThrough();
  stdin.write(message.subarray(0, half));
  setImmediate(() => stdin.end(message.subarray(half)));
  await serveStdio(async () => ({ ask: async (_url, why) => (heard.push(why), { asked: false }) }), { stdin, stdout: new PassThrough() });
  assert.deepEqual(heard, ['ціна']);
});
// JSON allows them inside a text as they are, and texts copied from the web have them.
test('no line break but \\n ends a message', async () => {
  const reason = 'one\u2028two\u2029three\u0085four';
  const heard = [];
  const answers = await said({ ...wallet, ask: async (_url, why) => (heard.push(why), { asked: true }) },
    { id: 1, method: 'tools/call', params: { name: 'ask_owner', arguments: { url: 'http://x.test/', reason } } });
  assert.deepEqual(heard, [reason]);
  assert.equal(answers.split('\n').length, 2);
});
test('paid_fetch returns the answer and what it cost', async () => {
  const { result } = await ask('tools/call', { name: 'paid_fetch', arguments: { url: 'http://x.test/a', method: 'POST', body: 'hi' } });
  assert.notEqual(result.isError, true);
  assert.match(result.content[0].text, /POST http:\/\/x\.test\/a hi/);
  assert.equal(result.content[1].text, 'Paid 0.1 XLM to GSELLER: https://stellar.expert/explorer/testnet/tx/HASH');
});
test('a page that asks for nothing is said to be free, unless it is an error', async () => {
  for (const [status, paid] of [[200, 'Free, nothing was paid.'], [502, 'Nothing was paid.']]) {
    const open = { fetch: async () => ({ response: new Response('hello', { status }), payment: null }) };
    const { result } = await ask('tools/call', { name: 'paid_fetch', arguments: { url: 'http://x.test/' } }, open);
    assert.deepEqual(result.content.map((c) => c.text), [`HTTP ${status}\nhello`, paid]);
  }
});
// Models fill in what they do not need with nothing, and write JSON where a text is due.
test('what an agent fills in clumsily is taken as it was meant', async () => {
  const sent = async (given) => {
    let init;
    const noting = { ...wallet, fetch: async (...a) => ((init = a[1]), wallet.fetch(...a)) };
    await ask('tools/call', { name: 'paid_fetch', arguments: { url: 'http://x.test/', ...given } }, noting);
    return [init.method, init.headers, init.body];
  };
  assert.deepEqual(await sent({}), ['GET', undefined, undefined]);
  assert.deepEqual(await sent({ method: '', headers: null, body: '' }), ['GET', undefined, undefined]);
  assert.deepEqual(await sent({ method: 'POST', headers: { a: 'b' }, body: { q: 1 } }), ['POST', { a: 'b' }, '{"q":1}']);
});
test('a refusal by the contract reads as a sentence the agent can act on', async () => {
  const poor = { ...wallet, fetch: async () => { throw new Error("refused: this would go over today's limit for this service"); } };
  const { result } = await ask('tools/call', { name: 'paid_fetch', arguments: { url: 'http://x.test/' } }, poor);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /today's limit for this service/);
});
test('check_price tells the price without paying', async () => {
  const asked = [];
  const curious = { price: async (...given) => (asked.push(given), { price: '0.5', symbol: 'XLM', canPay: false, reason: 'too much' }), fetch: () => assert.fail('paid') };
  for (const method of ['POST', '', undefined]) {
    const { result } = await ask('tools/call', { name: 'check_price', arguments: { url: 'http://x.test/a', method } }, curious);
    assert.deepEqual(JSON.parse(result.content[0].text), { price: '0.5', symbol: 'XLM', canPay: false, reason: 'too much' });
  }
  assert.deepEqual(asked, ['POST', undefined, undefined].map((method) => ['http://x.test/a', method]));
});
test('only web addresses are fetched', async (t) => {
  const real = await (await accountOn(t)).open();
  for (const name of ['paid_fetch', 'check_price', 'ask_owner']) {
    for (const given of [{ url: 'file:///etc/passwd' }, { url: 'nonsense' }, {}, undefined]) {
      const { result } = await ask('tools/call', { name, arguments: given }, real);
      assert.match(result.content[0].text, /not a web address/);
      assert.equal(result.isError, true);
    }
  }
});
test('unknown methods and tools are errors', async () => {
  assert.deepEqual(await ask('nope'), { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'unknown method nope' } });
  assert.deepEqual(await ask('tools/call', { name: 'nope' }), { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'unknown tool nope' } });
});

test('a malformed message is answered, not fatal', async () => {
  const refused = (code, message) => ({ jsonrpc: '2.0', id: null, error: { code, message } });
  for (const message of [null, 7, 'hi', []]) assert.deepEqual(await handle(message, async () => wallet), refused(-32600, 'not a request'));
  const answers = parsed(await said(wallet, 'hello', 'null', '', { id: 2, method: 'ping' }));
  assert.deepEqual(answers, [refused(-32700, 'not JSON'), refused(-32600, 'not a request'), { jsonrpc: '2.0', id: 2, result: {} }]);
  assert.equal((await ask('initialize', null)).result.serverInfo.name, 'quasar');
  assert.equal((await ask('tools/call', null)).error.code, -32602);
});
test('keys and approvals changed while the server runs take effect at once', async () => {
  let current = wallet;
  const status = () => handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wallet_status' } }, async () => current);
  assert.match((await status()).result.content[0].text, /99\.5/);
  current = { ...wallet, status: async () => ({ balances: 'after' }) };
  assert.match((await status()).result.content[0].text, /after/);
});
// An agent that got no answer to a payment looks here, and a busy day must not drown it.
test('wallet_status lists the last payments as of the same moment', async () => {
  const busy = { ...wallet, history: async (ledger) => Array.from({ length: 300 }, (_, i) => ({ hash: `${ledger}-${i}` })) };
  const seen = async (as) => JSON.parse((await ask('tools/call', { name: 'wallet_status' }, as)).result.content[0].text);
  const { payments, earlierPayments, balances } = await seen(busy);
  assert.equal(balances[0].amount, '99.5');
  assert.deepEqual([payments.length, payments[0].hash, earlierPayments], [10, '7-0', 290]);
  assert.equal((await seen({ ...wallet, history: async () => [{}] })).earlierPayments, 0);
  // Not every server lists payments, and the agent needs its limits all the same.
  const { payments: unknown, ...rest } = await seen({ ...wallet, history: async () => { throw new Error('rpc.test: limit exceeded'); } });
  assert.equal(unknown, 'cannot be read now: rpc.test: limit exceeded');
  assert.equal(rest.balances[0].amount, '99.5');
});
// Agents that see that their money left and have nothing for it tend to pay again: https://github.com/frostyhand/pay-twice
test('whatever came for the money, the agent is told what another call does', async () => {
  for (const body of ['fees: 100', '{"error":"try later"}']) {
    const paid = { ...wallet, fetch: async (...a) => ({ ...(await wallet.fetch(...a)), response: new Response(body) }) };
    const { result } = await ask('tools/call', { name: 'paid_fetch', arguments: { url: 'http://x.test/' } }, paid);
    assert.match(result.content[2].text, /any call after that pays again.*ask the owner first/i);
  }
  const unpaid = { ...wallet, fetch: async () => ({ response: new Response('sorry'), payment: { hash: null, landed: async () => null, done: async () => {} } }) };
  assert.equal((await ask('tools/call', { name: 'paid_fetch', arguments: { url: 'http://x.test/' } }, unpaid)).result.content.length, 2);
});
// It takes a while, and by then the connection to the page may be gone.
test('without a receipt the agent gets the page and what the network knows about the payment', async () => {
  const told = async (landed) => {
    const response = new Response('sorry', { status: 500 });
    const late = () => (assert.ok(response.bodyUsed, 'the page comes first'), landed());
    const silent = { ...wallet, fetch: async () => ({ response, payment: { to: 'GSELLER', hash: null, landed: late, amount: '0.1', symbol: 'XLM', done: async () => {} } }) };
    const { result } = await ask('tools/call', { name: 'paid_fetch', arguments: { url: 'http://x.test/' } }, silent);
    assert.equal(result.content[0].text, 'HTTP 500\nsorry');
    return result.content[1].text;
  };
  assert.match(await told(async () => 'HASH'), /^Paid 0\.1 XLM to GSELLER: .*HASH$/);
  assert.match(await told(async () => null), /no money left the account, it is safe to try again/i);
  assert.match(await told(async () => undefined), /0\.1 XLM.*may have gone through/);
});
// A payment is kept for the next call until then. Nobody may hear the answer if this program is stopped before it is ready.
test('the wallet learns that the agent has the page, or only a part of it', async () => {
  const buy = async (body, more, status = 200) => {
    const heard = [];
    const response = new Response(body, { status });
    const done = async (whole) => heard.push(response.bodyUsed, whole);
    const answered = () => done('answered');
    const { result } = await ask('tools/call', { name: 'paid_fetch', arguments: { url: 'http://x.test/' } }, { fetch: async () => ({ response, payment: { to: 'GSELLER', hash: 'HASH', amount: '0.1', symbol: 'XLM', done, answered, ...more } }) });
    return [heard, ...result.content.slice(1).map((c) => c.text)];
  };
  const paid = 'Paid 0.1 XLM to GSELLER: https://stellar.expert/explorer/testnet/tx/HASH';
  const again = 'The same call within a minute gives this answer once more and pays nothing. Any call after that pays again. If this is not what you needed, ask the owner first.';
  assert.deepEqual(await buy('the page'), [[true, 'answered'], paid, again]);
  // It was answered by a program that has ended since.
  assert.deepEqual(await buy('the page', { earlier: '2026-12-26 10:00 UTC', answeredAt: Date.now() - 7000 }), [[true, 'answered'], paid,
    'This is the answer to a call for the same page 7 s ago, in case it did not reach you. Headers and the order of JSON keys were not compared. Nothing was paid now.',
    'Another call pays again. If this is not what you needed, ask the owner first.']);
  assert.deepEqual(await buy('the page', { earlier: '2026-12-26 10:00 UTC' }), [[true, 'answered'], `${paid}\nAn earlier call did that at 2026-12-26 10:00 UTC, and ended without the page. Nothing was paid now.`, again]);
  const half = new ReadableStream({ pull: (c) => c.error(new Error('socket closed')) });
  const next = 'The same call once more pays nothing if the money has left: it asks whether the service gives the page for this payment.';
  assert.deepEqual(await buy(half), [[true, false], paid, `The page broke off. ${next}`]);
  assert.deepEqual(await buy('sorry', {}, 502), [[true, false], paid, `That is an error and not the page. ${next}`]);
});
test('a page that nobody waits for any more is left to the next call', async () => {
  const stop = new AbortController();
  const left = [];
  const response = new Response(new ReadableStream({ pull: (page) => (stop.abort(), page.close()) }, { highWaterMark: 0 }));
  const reading = { ...wallet, fetch: async (...a) => ({ response, payment: { ...(await wallet.fetch(...a)).payment, done: async (whole) => left.push(!whole) } }) };
  await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'paid_fetch', arguments: { url: 'http://x.test/' } } }, async () => reading, stop.signal);
  assert.deepEqual(left, [true]);
});

/** A wallet at a shop that numbers its pages by payments. `ready` says when the next one comes. */
function shop(ready = async () => {}) {
  const w = { ...wallet, payments: 0, done: [], fetch: async (_url, { signal, onPaying }) => {
    const page = `page ${++w.payments}`;
    await ready(signal, onPaying);
    return { response: new Response(page), payment: { to: 'GSELLER', hash: 'HASH', amount: '0.1', symbol: 'XLM', done: async (whole = true) => w.done.push(whole), answered: async () => w.done.push('answered') } };
  } };
  return w;
}
/** Makes calls of paid_fetch that one server gets, and gives what the agent reads. */
function calls(w) {
  const bought = new Map();
  return async (given, signal) => {
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'paid_fetch', arguments: { url: 'http://x.test/', ...given } } };
    return (await handle(message, async () => w, signal, bought)).result.content.map((c) => c.text);
  };
}
// The official client for Python stops waiting without a word, in some programs after five seconds, and a purchase takes as long.
test('a call that is made again while the first is at work gets the same page, which is paid for once', async () => {
  const w = shop(() => pause(50));
  const call = { method: 'tools/call', params: { name: 'paid_fetch', arguments: { url: 'http://x.test/' } } };
  const answers = parsed(await said(w, { id: 1, ...call }, { id: 2, ...call })).filter((m) => m.result);
  assert.deepEqual([answers.map((m) => [m.id, m.result.content[0].text]), w.payments], [[[1, 'HTTP 200\npage 1'], [2, 'HTTP 200\npage 1']], 1]);
});
test('for a minute the same call gets a page that is paid for once more, and then it pays again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const w = shop();
  const call = calls(w);
  const [first, second, third] = [await call(), (t.mock.timers.tick(7000), await call({ headers: { accept: 'text/plain' } })), await call()];
  assert.deepEqual([first[0], second[0], third[0], w.payments], ['HTTP 200\npage 1', 'HTTP 200\npage 1', 'HTTP 200\npage 2', 2]);
  assert.deepEqual(second.slice(2), [
    'This is the answer to a call for the same page 7 s ago, in case it did not reach you. Headers and the order of JSON keys were not compared. Nothing was paid now.',
    'Another call pays again. If this is not what you needed, ask the owner first.',
  ]);
  assert.deepEqual(third, ['HTTP 200\npage 2', ...first.slice(1)], 'which is a purchase like the first');
  t.mock.timers.tick(60_000);
  assert.equal((await call())[0], 'HTTP 200\npage 3', 'after a minute the agent wants a new one');
});
// Whoever has given up may come back when most of a minute is over, and is told that the same call gives the page once more.
test('the minute begins when somebody first gets the page', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const stop = new AbortController();
  const w = shop(async (_signal, onPaying) => {
    await Promise.resolve(); // or nobody would notice yet that the call is cancelled
    onPaying();
    stop.abort();
  });
  const call = calls(w);
  await call({}, stop.signal);
  t.mock.timers.tick(55_000);
  const second = await call();
  t.mock.timers.tick(7000);
  const third = await call();
  assert.match(second[3], /^The same call within a minute gives this answer once more and pays nothing\./);
  assert.deepEqual([second[0], third[0], w.payments], ['HTTP 200\npage 1', 'HTTP 200\npage 1', 1]);
});
// One that waits for two seconds only has given up on several before the page is there.
test('a call that has got a page of another one leaves it to the next', async () => {
  const w = shop(() => pause(50));
  const call = calls(w);
  const [, joined] = await Promise.all([call(), call()]);
  assert.match(joined[2], /^This is the answer to a call for the same page 0 s ago/);
  assert.match(joined[3], /^The same call within a minute gives this answer once more and pays nothing\. Any call after that pays again\./);
  assert.deepEqual([(await call())[0], (await call())[0]], ['HTTP 200\npage 1', 'HTTP 200\npage 2']);
});
// After a crash, at a seller that does not know payments by name. The agent may have stopped waiting when it is told, and the next call pays.
test('that money has left and no page came for it is told once more within a minute, and only then the next call pays', async () => {
  const lost = { ...wallet, asked: 0, done: [], fetch: async () => {
    lost.asked++;
    throw Object.assign(new Error('an earlier call has paid. One more call pays again'), { hash: 'HASH', done: async (heard = true) => lost.done.push(heard), answered: async () => lost.done.push('answered') });
  } };
  const call = calls(lost);
  const [first, second] = [await call(), await call()];
  assert.deepEqual([first, second[0], lost.asked, lost.done], [['an earlier call has paid. One more call pays again'], first[0], 1, ['answered', 'answered']]);
  await call();
  assert.equal(lost.asked, 2);
  const { result } = await ask('tools/call', { name: 'paid_fetch', arguments: { url: 'http://x.test/' } }, lost);
  assert.equal(result.isError, true);
});
// That program has ended, and with this the agent has been told twice.
test('what another program has told within the last minute is told once, and then the same call pays', async () => {
  const told = { hash: 'HASH', answeredAt: Date.now() - 7000, done: async () => {}, answered: async () => {} };
  const lost = Object.assign(new Error('an earlier call has paid. One more call pays again'), told);
  for (const first of [async () => ({ response: new Response('the old page'), payment: told }), async () => Promise.reject(lost)]) {
    let asked = 0;
    const call = calls({ ...wallet, fetch: (...a) => (asked++ ? wallet.fetch(...a) : first()) });
    assert.match((await call()).join(), /another call pays again|one more call pays again/i);
    assert.match((await call())[1], /^Paid 0\.1 XLM/);
    assert.equal(asked, 2);
  }
});
test('each of two addresses that are none is told about its own', async () => {
  const w = { ...wallet, fetch: async (url) => Promise.reject(new Error(`not a web address: ${url}`)) };
  const call = calls(w);
  const said = await Promise.all(['api.weather.test/today', 'http://user:pass@bank.test/'].map((url) => call({ url })));
  assert.deepEqual(said.map(([text]) => text.split(': ').at(-1)), ['api.weather.test/today', 'http://user:pass@bank.test/']);
});
/** A shop whose page comes when `ready` is called, and calls that can be cancelled. One that is called off takes a moment to end, as it looks for its payment. */
function slowShop() {
  const it = { signals: [], ready: undefined, sent: undefined };
  const w = shop((signal, onPaying) => new Promise((done, failed) => {
    it.signals.push(signal);
    [it.ready, it.sent] = [done, onPaying];
    signal.addEventListener('abort', () => setTimeout(failed, 100, signal.reason));
  }));
  const call = calls(w);
  const start = () => {
    const stop = new AbortController();
    return { answer: call({}, stop.signal), cancel: () => stop.abort() };
  };
  return Object.assign(it, { w, start });
}
test('a purchase goes on as long as somebody waits for it', { timeout: 30_000 }, async () => {
  const at = slowShop();
  const [first, second] = [at.start(), at.start()];
  await pause(20);
  first.cancel();
  assert.equal(at.signals[0].aborted, false);
  at.ready();
  assert.deepEqual([(await second.answer)[0], at.w.payments], ['HTTP 200\npage 1', 1]);
});
test('a purchase that nobody waits for is called off, and the next call does not wait for it either', { timeout: 30_000 }, async () => {
  const at = slowShop();
  const both = [at.start(), at.start()];
  await pause(20);
  for (const { cancel } of both) cancel();
  assert.equal(at.signals[0].aborted, true);
  const next = at.start();
  await pause(20);
  at.ready();
  assert.deepEqual([(await next.answer)[0], at.signals.map((s) => s.aborted)], ['HTTP 200\npage 2', [true, false]]);
});
// OpenAI's Agents SDK for Python stops waiting after five seconds and says so. A seller that does not know payments by name gives the page only now.
test('once the payment is sent the purchase goes on for nobody, and the next call gets the page', { timeout: 30_000 }, async () => {
  for (const early of [true, false]) {
    const at = slowShop();
    const first = at.start();
    await pause(20);
    at.sent();
    first.cancel();
    assert.equal(at.signals[0].aborted, false);
    let next;
    if (early) next = at.start();
    else at.ready();
    await pause(20);
    assert.deepEqual(at.w.done, early ? [] : [false], 'nobody has the page yet, so its payment is left to whoever asks for it');
    at.ready();
    next ??= at.start();
    const said = await next.answer;
    assert.deepEqual([said[0], at.w.payments, at.w.done.at(-1)], ['HTTP 200\npage 1', 1, 'answered']);
    assert.match(said[2], /^This is the answer to a call for the same page \d+ s ago, in case it did not reach you\./);
  }
});
// Whoever gets it then is the first to have it, so it is there once more for them too.
test('a page that came for nobody is given twice, like any other, and then the same call pays', { timeout: 30_000 }, async () => {
  const at = slowShop();
  const first = at.start();
  await pause(20);
  at.sent();
  first.cancel();
  at.ready();
  await first.answer;
  const said = [await at.start().answer, await at.start().answer];
  assert.deepEqual(said.map(([page]) => page), ['HTTP 200\npage 1', 'HTTP 200\npage 1']);
  assert.match(said[0][3], /^The same call within a minute gives this answer once more and pays nothing\. Any call after that pays again\./);
  assert.match(said[1][3], /^Another call pays again\./);
  const next = at.start();
  await pause(20);
  at.ready();
  assert.equal((await next.answer)[0], 'HTTP 200\npage 2');
});
// An agent that gives up without a word ends its session next, and the same call may come from another one at once.
test('when no more messages can come, other programs learn that they can have what is being bought', { timeout: 30_000 }, async () => {
  for (const early of [true, false]) {
    const [stdin, stdout] = [new PassThrough(), new PassThrough()];
    let told = 0;
    const left = [];
    const paying = { ...wallet, fetch: async (_url, { onPaying }) => {
      if (early) onPaying(() => told++);
      stdin.end();
      await pause(50);
      if (!early) onPaying(() => told++);
      return { response: new Response('the page'), payment: { hash: 'HASH', done: async (heard) => left.push(heard), answered: async () => left.push('answered') } };
    } };
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'paid_fetch', arguments: { url: 'http://x.test/' } } })}\n`);
    await serveStdio(async () => paying, { stdin, stdout });
    assert.equal(told, 1);
    assert.equal(parsed(await text(stdout.end())).at(-1).id, 1, 'and a script that still reads gets its answer');
    assert.deepEqual(left, ['answered', false], 'which other programs can have at once when this one ends');
  }
});
// An agent that is started again asks for it at once, while its old server may be busy with another purchase.
test('when no more messages can come, a page that is there already is left to other programs at once', { timeout: 30_000 }, async () => {
  const [stdin, stdout] = [new PassThrough(), new PassThrough()];
  const left = [];
  let ready;
  const w = { ...wallet, fetch: async (url) => {
    if (url === 'http://slow.test/') await new Promise((done) => (ready = done));
    return { response: new Response('the page'), payment: { hash: 'HASH', done: async (heard) => left.push([url, heard]), answered: async () => {} } };
  } };
  const served = serveStdio(async () => w, { stdin, stdout });
  for (const url of ['http://x.test/', 'http://slow.test/']) stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: url, method: 'tools/call', params: { name: 'paid_fetch', arguments: { url } } })}\n`);
  await pause(50);
  stdin.end();
  await pause(50);
  assert.deepEqual(left, [['http://x.test/', false]]);
  ready();
  await served;
});
test('a call that is cancelled before anything is bought buys nothing', { timeout: 30_000 }, async () => {
  const at = slowShop();
  const { answer, cancel } = at.start();
  cancel();
  await answer;
  assert.equal(at.w.payments, 0);
});
test('nothing but a page that is paid for is given again', async () => {
  const times = async (outcome, given = [{}, {}]) => {
    let count = 0;
    const call = calls({ ...wallet, fetch: async (...a) => (count++, outcome(...a)) });
    for (const one of given) await call(one);
    return count;
  };
  const paid = (body, more) => async (...a) => ({ response: new Response(body), payment: { ...(await wallet.fetch(...a)).payment, ...more } });
  const half = () => paid(new ReadableStream({ pull: (page) => page.error(new Error('socket closed')) }))('http://x.test/', {});
  assert.equal(await times(paid('page')), 1);
  assert.equal(await times(half), 2);
  assert.equal(await times(paid('sorry', { hash: null, landed: async () => null })), 2);
  assert.equal(await times(async () => ({ response: new Response('free'), payment: null })), 2);
  assert.equal(await times(() => Promise.reject(new Error('refused'))), 2);
  assert.equal(await times(paid('page'), [{}, { url: 'http://x.test/b' }, { method: 'POST' }, { method: 'POST', body: 'a' }, { method: 'POST', body: 'b' }]), 5);
});

// By then it is paid for, so the agent has to get it in a form it can use.
const sold = async (body, type) => {
  const selling = { ...wallet, fetch: async (...a) => ({ ...(await wallet.fetch(...a)), response: new Response(body, { headers: { 'content-type': type } }) }) };
  return (await ask('tools/call', { name: 'paid_fetch', arguments: { url: 'http://x.test/' } }, selling)).result.content;
};
test('an image is shown as an image, going by what it is and not by what it is called', async () => {
  const icon = await readFile(new URL('../panel/icon.png', import.meta.url));
  const [status, image, paid] = await sold(icon, 'application/octet-stream');
  assert.deepEqual([status.text, image], ['HTTP 200', { type: 'image', data: icon.toString('base64'), mimeType: 'image/png' }]);
  assert.match(paid.text, /Paid 0\.1 XLM/);
  // Agents' programs choke on an image that is none.
  assert.equal((await sold('<h1>Sorry</h1>', 'image/png'))[0].text, 'HTTP 200\n<h1>Sorry</h1>');
});
test('text comes as text in any wrapping, and what cannot be shown is named', async () => {
  assert.equal((await sold('ціна 5', 'application/json'))[0].text, 'HTTP 200\nціна 5');
  assert.equal((await sold(Buffer.from([0x63, 0xe9, 0x21]), 'text/plain; charset=latin1'))[0].text, 'HTTP 200\nc\ufffd!');
  const [file, paid] = await sold(Buffer.from('%PDF-1.7\n%\xe2\xe3', 'latin1'), 'application/pdf');
  assert.equal(file.text, 'HTTP 200\napplication/pdf: this tool shows only text, and images of up to 3 MB');
  assert.match(paid.text, /Paid 0\.1 XLM/);
});
// The answer of a model comes word by word, and it is paid for by then.
test('of an answer that breaks off the agent gets what has come, and what was paid', async () => {
  const cut = (...parts) => new ReadableStream({ pull: (c) => (parts.length ? c.enqueue(parts.shift()) : c.error(new Error('socket closed'))) });
  const [text, paid] = await sold(cut(Buffer.from('the first '), Buffer.from('half')), 'text/plain');
  assert.equal(text.text, 'HTTP 200\nthe first half\n(the answer broke off: socket closed)');
  assert.match(paid.text, /Paid 0\.1 XLM/);
  // Half an image is none.
  const [image] = await sold(cut((await readFile(new URL('../panel/icon.png', import.meta.url))).subarray(0, 200)), 'image/png');
  assert.equal(image.text, 'HTTP 200\nimage/png: this tool shows only text, and images of up to 3 MB\n(the answer broke off: socket closed)');
});
test('no more is read than an agent could use', async () => {
  let sent = 0;
  const endless = (chunk) => new ReadableStream({ pull: (c) => { sent += chunk.length; c.enqueue(chunk); } });
  const [text] = await sold(endless(new TextEncoder().encode('ї'.repeat(50_000))), 'application/json');
  assert.equal(text.text, `HTTP 200\n${'ї'.repeat(100_000)}\n(cut)`);
  // Half a character is no text to many programs, and they would not read the answer at all.
  assert.ok((await sold(`a${'🙂'.repeat(50_000)}`))[0].text.isWellFormed());
  const icon = await readFile(new URL('../panel/icon.png', import.meta.url));
  assert.match((await sold(endless(icon), 'image/png'))[0].text, /only text, and images of up to 3 MB/);
  assert.ok(sent < 7_000_000, `${sent} bytes`);
});

test('when only the owner can help, the agent is told what to ask for', async () => {
  const help = /only the owner can change this.*ask_owner/is;
  const say = async (name, w) => (await ask('tools/call', { name, arguments: { url: 'http://x.test/' } }, w)).result.content.map((c) => c.text).join('\n');
  for (const code of ['NotApproved', 'Expired', 'OverPaymentLimit', 'OverDailyLimit', 'NotEnoughMoney', 'Asleep']) {
    const refusing = { fetch: async () => { throw Object.assign(new Error('refused: no'), { code }); }, price: async () => ({ canPay: false, code, reason: 'no' }) };
    assert.match(await say('paid_fetch', refusing), help);
    assert.match(await say('check_price', refusing), help);
  }
  const broken = { fetch: async () => { throw new Error('fetch failed'); }, price: async () => ({ canPay: true }) };
  assert.doesNotMatch(await say('paid_fetch', broken), help);
  assert.doesNotMatch(await say('check_price', broken), help);
});
test('wallet_status explains what its answer means', async () => {
  const { tools } = (await ask('tools/list')).result;
  const { description } = tools.find((t) => t.name === 'wallet_status');
  for (const field of ['activeUntil', 'asleep', 'until', 'ended', 'leftToday', 'agentCanPay', 'requests', 'unfinished', 'payments', 'earlierPayments']) assert.ok(description.includes(field), field);
});

test('ask_owner says where the owner decides, how, and how to learn what was decided', async (t) => {
  const seen = [];
  const say = async (answer, method = 'POST') => {
    const asking = { ask: async (...given) => (seen.push(given), answer) };
    return (await ask('tools/call', { name: 'ask_owner', arguments: { url: 'http://x.test/a', reason: 'live fees', method } }, asking)).result.content.map((c) => c.text).join('\n');
  };
  const waiting = await say({ asked: true });
  assert.ok(waiting.includes(`node "${program}" panel`), waiting);
  assert.match(waiting, /waiting for the owner.*sets the limits.*check_price/is);
  process.env.QUASAR_HOME = 'keys';
  t.after(() => delete process.env.QUASAR_HOME);
  assert.ok((await say({ asked: true })).includes(`panel, with QUASAR_HOME set to ${resolve('keys')}\n`), 'or it opens another account');
  assert.match(await say({ asked: true, problem: 'not enough money in the account' }), /waiting for the owner.*not enough money in the account/is);
  assert.match(await say({ asked: false }, ''), /no need to ask.*paid_fetch/is);
  assert.deepEqual(seen, ['POST', 'POST', 'POST', undefined].map((method) => ['http://x.test/a', 'live fees', method]));
});

test('the settings for an agent start this server with the same account, and never carry a password', () => {
  const env = { QUASAR_HOME: 'keys', QUASAR_RPC_URL: 'https://rpc.test/', QUASAR_PASSWORD: 'secret', PATH: '/bin' };
  assert.deepEqual(settings({}), { mcpServers: { quasar: { command: process.execPath, args: [program, 'mcp'] } } });
  assert.deepEqual(settings(env).mcpServers.quasar.env, { QUASAR_HOME: resolve('keys'), QUASAR_RPC_URL: 'https://rpc.test/' });
});
