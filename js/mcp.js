// MCP server over stdio: gives any MCP-capable agent a `fetch` that pays from the Quasar account, a
// price check, a look at what is left and a way to ask the owner for more. It holds the agent key only,
// so the worst a misled agent can do is spend today's limits at services the owner approved.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TESTNET } from './chain.js';
import { contentOf } from './content.js';
import { nameOf } from './payments.js';
import { NEEDS_LIMITS } from './refusals.js';
import { METHODS } from './requests.js';
import { unlessCalledOff } from './web.js';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const PAGE_SECONDS = 50; // many programs that run agents give up on a tool after a minute. What was paid is then in wallet_status
const REPEATED = 60_000; // milliseconds, in which the same call may come from an agent that has got no answer to the first
const LAST_PAYMENTS = 10; // of a day that may have had thousands
const PROGRAM = fileURLToPath(new URL('../quasar.js', import.meta.url));

const METHOD = { type: 'string', enum: METHODS, description: 'The one you will use in paid_fetch' };

// Refusals that only the owner can do something about.
const FOR_THE_OWNER = [...NEEDS_LIMITS, 'NotEnoughMoney', 'Asleep', 'Unopened'];
const advice = (code) => (FOR_THE_OWNER.includes(code) ? ['Only the owner can change this. Leave a request with ask_owner.'] : []);

/**
 * Buys a page, and tells of it. If money has left for what is `told`, or has left before and the `error` says so, `heard` wants to
 * know whether an agent has got that. `before` is when another program was given the same, which may not have heard it.
 */
async function buy(wallet, url, request, stop, onPaying) {
  const paying = wallet.fetch(url, { ...request, keep: true, signal: stop, onPaying, until: Date.now() + PAGE_SECONDS * 1000 });
  const { response, payment, error } = await paying.catch((e) => (e.done ? { error: e } : Promise.reject(e)));
  const heardOf = ({ answered, done }) => (yes) => (yes ? answered() : done(false));
  if (error) return { error, before: error.answeredAt, heard: heardOf(error) };
  const { content, whole } = await contentOf(response); // before anything else, the connection does not last
  if (!payment) return { told: [...content, response.ok ? 'Free, nothing was paid.' : 'Nothing was paid.'] };
  const sum = `${payment.amount} ${payment.symbol}`;
  const hash = payment.hash ?? (await payment.landed());
  const bought = whole && response.ok;
  if (hash === null || !bought) await payment.done(hash === null);
  if (hash === null) return { told: [...content, 'The service did not take the payment. No money left the account, it is safe to try again.'] };
  const before = payment.answeredAt;
  const earlier = payment.earlier && !before ? `\nAn earlier call did that at ${payment.earlier}, and ended without the page. Nothing was paid now.` : '';
  const told = [...content, hash
    ? `Paid ${sum} to ${payment.to}: ${TESTNET.explorer}/tx/${hash}${earlier}`
    : `The service gave no receipt for the ${sum}, and the network cannot be asked now. The payment may have gone through: look at payments in wallet_status in a minute.`];
  if (!bought) {
    const what = whole ? 'That is an error and not the page' : 'The page broke off';
    return { told: [...told, `${what}. The same call once more pays nothing if the money has left: it asks whether the service gives the page for this payment.`] };
  }
  return { told, before, heard: heardOf(payment) };
}

/**
 * Begins to buy. `purchases` has it, for others who want the same, until it is over, and for a minute after that, which begins once
 * more when somebody gets the page. When `nobody` waits, it goes on if the payment has been sent, since the page may come only once,
 * and other programs are told that they can have it. Before that it can be called off.
 */
function begin(purchases, name, work) {
  const stop = new AbortController();
  let tell; // once the payment is sent
  let minute;
  const it = {
    at: Date.now(), given: false, waiting: 0, unheard: false,
    nobody() {
      it.unheard = true;
      tell?.();
      it.leave?.();
    },
    stay() {
      clearTimeout(minute);
      minute = setTimeout(forget, REPEATED).unref();
    },
    callOff() {
      if (tell) return it.nobody();
      forget();
      stop.abort();
    },
  };
  const forget = () => purchases.get(name) === it && purchases.delete(name);
  it.answer = work(stop.signal, (alone = () => {}) => {
    tell = alone;
    if (it.unheard) tell();
  });
  it.answer.then(({ before, heard }) => {
    if (!heard) return forget();
    it.leave = () => heard(false); // to the next program that asks
    if (before) forget(); // with this it has been given twice
    else it.stay();
    if (!it.waiting) return it.leave();
  }).catch(forget);
  purchases.set(name, it);
  return it;
}

const TOOLS = [
  {
    name: 'paid_fetch',
    description:
      'Request a web address and, if it asks for an x402 payment, pay from the Quasar account. Returns the page and what it cost. ' +
      'Pays only services the owner approved: whatever the page asks at that moment, within the limits of the service, and nothing on top. ' +
      'If the account refuses to pay, the error says why, and nothing was paid. ' +
      'If you get no answer at all, or an error after the payment, make the same call again: it finds out first what became of that payment. ' +
      'The same are address, method and body, whatever the headers and the order of JSON keys. ' +
      'If an answer says that one more call pays again, ask the owner before you make it.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) address' },
        method: { type: 'string', enum: METHODS, default: 'GET' },
        headers: { type: 'object', additionalProperties: { type: 'string' } },
        body: { type: 'string', description: 'Sent as it is. For JSON set the content-type header too' },
      },
      required: ['url'],
    },
    // Some programs stop waiting for an answer and do not say so. Their agents make the same call again, and must not pay again for that.
    async run(wallet, { url, method, headers, body }, cancelled, purchases, answered) {
      // Models fill in what they do not need with nothing, and write JSON where a text is due.
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      const request = { method: method || 'GET', headers: headers || undefined, body: text || undefined };
      const name = await nameOf(wallet.account, url, request);
      cancelled.throwIfAborted();
      const known = purchases.get(name);
      const last = known?.given; // this call gets it once more, and the next one is another purchase
      if (last) purchases.delete(name);
      const it = known ?? begin(purchases, name, (stop, onPaying) => buy(wallet, url, request, stop, onPaying));
      it.waiting++;
      cancelled.addEventListener('abort', () => --it.waiting || it.callOff());
      const { told, before, heard, error } = await it.answer;
      if (!heard) return told;
      if (!cancelled.aborted) {
        it.given = true;
        it.stay();
        await answered(heard);
      }
      if (error) throw error;
      const ago = Math.round((Date.now() - (known ? it.at : before)) / 1000);
      return [
        ...told,
        ...(known || before ? [`This is the answer to a call for the same page ${ago} s ago, in case it did not reach you. Headers and the order of JSON keys were not compared. Nothing was paid now.`] : []),
        `${last || before ? 'Another call pays again.' : 'The same call within a minute gives this answer once more and pays nothing. Any call after that pays again.'} If this is not what you needed, ask the owner first.`,
      ];
    },
  },
  {
    name: 'check_price',
    description: 'What a paid web address costs now, and whether the account may pay it or why not. Pays nothing and does not hold the price.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'http(s) address' }, method: METHOD }, required: ['url'] },
    async run(wallet, { url, method }) {
      const price = await wallet.price(url, method || undefined);
      return [JSON.stringify(price, null, 2), ...advice(price.code)];
    },
  },
  {
    name: 'ask_owner',
    description:
      'Ask the owner, the person whose money this is, to let you pay for a web address or to raise its limits, when paid_fetch or ' +
      'check_price says you may not. The owner sees the price, the address and your reason, and decides. Pays nothing and approves nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) address' },
        reason: { type: 'string', description: 'What you need it for, in one sentence to the owner' },
        method: METHOD,
      },
      required: ['url', 'reason'],
    },
    async run(wallet, { url, reason, method }) {
      const { asked, problem } = await wallet.ask(url, reason, method || undefined);
      if (!asked) return ['No need to ask: you may pay for it now with paid_fetch.'];
      const { QUASAR_HOME: home } = process.env; // the owner's terminal may know nothing of it
      return [
        `Your request is waiting for the owner. Tell the owner to open the panel with this command: node "${PROGRAM}" panel${home ? `, with QUASAR_HOME set to ${resolve(home)}` : ''}`,
        problem ? `New limits alone will not help: ${problem}.` : 'There the owner sets the limits for this service or dismisses the request.',
        'When the owner has decided, check_price says whether you may pay.',
      ];
    },
  },
  {
    name: 'wallet_status',
    description:
      'Balance of the Quasar account, and for each approved service its limits and what is left today. ' +
      '`agentCanPay` is false when your key does not work, because the owner took it away or replaced it. After `activeUntil`, null if ' +
      'that is over, the account falls asleep, and a single service can be `asleep` too: neither pays until the owner renews the account. ' +
      'An approval is for the address `to`, so it covers every page that is paid there. `leftToday` resets at 00:00 UTC, and ' +
      '`perDayInAll` is the most that all services together may get in a day. `until` is when ' +
      'the approval ends, null for never, and `ended` says that it has. `requests` are those you left with ask_owner that have no answer yet, each for a day and five at most. ' +
      '`unfinished` are the last ten calls of the last 30 hours that ended after a payment was signed and before anybody had the page. If you ' +
      'still need one, make the same call with paid_fetch: it finds out what became of that payment before it pays anything. ' +
      '`payments` are the last ten of the last 24 hours, newest first, and `earlierPayments` says how many came before them. ' +
      'When you do not know whether a payment went through, look there: it turns up within two minutes or never.',
    inputSchema: { type: 'object', properties: {} },
    async run(wallet) {
      const status = await wallet.status();
      const paid = await wallet.history(status.ledger).then(
        (all) => ({ payments: all.slice(0, LAST_PAYMENTS), earlierPayments: all.slice(LAST_PAYMENTS).length }),
        (e) => ({ payments: `cannot be read now: ${e.message}` }), // not every server lists them, and the limits count all the same
      );
      return [JSON.stringify({ ...status, ...paid }, null, 2)];
    },
  },
];

/** What an agent's program needs to start this server on the account that `env` points to. */
export function settings(env = process.env) {
  const own = { ...(env.QUASAR_HOME && { QUASAR_HOME: resolve(env.QUASAR_HOME) }), ...(env.QUASAR_RPC_URL && { QUASAR_RPC_URL: env.QUASAR_RPC_URL }) };
  // The full path of this Node.js: programs with windows often do not know where it is.
  const server = { command: process.execPath, args: [PROGRAM, 'mcp'], ...(Object.keys(own).length && { env: own }) };
  return { mcpServers: { quasar: server } };
}

/**
 * Answer one JSON-RPC message; undefined for notifications. `open` gives the wallet and is called
 * for every tool, so a key replaced or a service approved meanwhile counts without a restart.
 * Once `cancelled` is, nothing is paid that has not been yet. `purchases` is what the calls of one agent have in common.
 * `answered` gets a function that wants to know whether the agent has the answer. By default it has.
 */
export async function handle(message, open, cancelled = new AbortController().signal, purchases = new Map(), answered = (done) => done(true)) {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'not a request' } };
  }
  const { id, method } = message;
  const params = message.params ?? {};
  if (id === undefined) return undefined;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'quasar', version: '0.1.0' },
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS }); // JSON leaves the functions out
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return fail(-32602, `unknown tool ${params.name}`);
      const content = (parts) => parts.map((part) => (typeof part === 'string' ? { type: 'text', text: part } : part));
      const over = tool.name === 'paid_fetch' ? undefined : AbortSignal.timeout(PAGE_SECONDS * 1000); // a purchase has to tell where the money went
      const late = () => new Error(`no answer within ${PAGE_SECONDS} seconds, from the network or the page. Nothing was paid, try again in a minute`);
      try {
        const answer = open().then((wallet) => tool.run(wallet, params.arguments ?? {}, cancelled, purchases, answered));
        return reply({ content: content(await unlessCalledOff(over, answer, late)) });
      } catch (e) {
        return reply({ content: content([e.message, ...advice(e.code)]), isError: true });
      }
    }
    default:
      return fail(-32601, `unknown method ${method}`);
  }
}

/** The messages in a stream, one a line. Node's own line reader also stops at breaks that JSON allows inside a text. */
async function* linesOf(stream) {
  let rest = '';
  for await (const part of stream.setEncoding('utf8')) {
    const lines = (rest + part).split('\n');
    rest = lines.pop();
    yield* lines;
  }
  yield rest;
}

/** Serve newline-delimited JSON-RPC on stdin and stdout until stdin closes. */
export async function serveStdio(open, { stdin, stdout } = process) {
  const write = (m) => new Promise((written) => stdout.write(`${JSON.stringify(m)}\n`, (e) => written(!e)));
  const pending = new Map(); // calls without an answer yet, and what cancels them
  const purchases = new Map();
  stdout.on('error', () => pending.forEach(({ stop }) => stop.abort())); // the agent's program is gone, so nothing more is bought for it
  for await (const line of linesOf(stdin)) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'not JSON' } });
      continue;
    }
    if (message?.method === 'notifications/cancelled') {
      for (const call of pending.values()) if (call.id === message.params?.requestId) call.stop.abort();
    }
    const stop = new AbortController();
    let done = () => {}; // somebody may stop this program at any moment, so a payment is kept until the answer has been written
    const job = handle(message, open, stop.signal, purchases, (it) => void (done = it))
      .then(async (r) => done(Boolean(r) && !stop.signal.aborted && (await write(r))))
      .finally(() => pending.delete(job));
    pending.set(job, { id: message?.id, stop });
  }
  purchases.forEach(({ nobody }) => nobody()); // it may be a script that still reads the answer, or an agent that has given up
  if (pending.size) stdout.write(' '); // no message, and JSON allows it before the next one. If nobody is there, it fails, and the calls stop
  await Promise.all(pending.keys());
  purchases.forEach(({ leave }) => leave?.()); // an agent that is started again may ask for the same
}
