// The command line as it is really started, without the network.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import { decodePaymentRequiredHeader, encodePaymentRequiredHeader } from '@x402/core/http';
import { USDC_TESTNET_ADDRESS } from '@x402/stellar';
import { XLM } from '../js/chain.js';
import { readJson, writeOwner } from '../js/store.js';
import { NOBODY, SELLER, accountOn, at, folder, offer } from './helpers.js';

const PROGRAM = fileURLToPath(new URL('../quasar.js', import.meta.url));

/** Starts `node quasar <args>`. `first` is code to run before it. */
function start(home, args, first) {
  const before = first ? ['--import', `data:text/javascript,${encodeURIComponent(first)}`] : [];
  return spawn(process.execPath, [...before, PROGRAM, ...args], { env: { ...process.env, QUASAR_HOME: home, QUASAR_PASSWORD: '' }, timeout: 120_000 }); // time enough for a slow computer
}

/** Runs it with this text on its input, and gives what it printed and its exit code. */
async function run(home, args, { input = '', encoding, first } = {}) {
  const program = start(home, args, first);
  const said = { out: [], err: [] };
  program.stdout.on('data', (d) => said.out.push(d));
  program.stderr.on('data', (d) => said.err.push(d));
  program.stdin.end(input);
  const [code] = await once(program, 'close');
  return { out: Buffer.concat(said.out).toString(encoding), err: Buffer.concat(said.err).toString(), code };
}

/** Has it serve on a free port until the test ends, and gives the link it prints. */
async function serving(t, home, args, first) {
  const spare = createServer();
  const { port } = new URL(await at(t, spare));
  await new Promise((free) => spare.close(free));
  const program = start(home, [...args, '--port', port], first);
  t.after(() => program.kill());
  let said = '';
  const link = await new Promise((done) => {
    program.stdout.on('data', (part) => /http:\S+\n/.test(said += part) && done(/http:\S+/.exec(said)[0]));
    program.on('exit', () => done());
  });
  return new URL(link ?? assert.fail(`${args[0]} ended with ${said} and gave no link`));
}

const WALLET = `import { Wallet } from ${JSON.stringify(new URL('../js/wallet.js', import.meta.url))};`;
/** Code that puts these answers in place of what the wallet would do. `words` are those it was called with. */
const instead = (answers) => `${WALLET} ${Object.entries(answers).map(([method, answer]) => `Wallet.prototype.${method} = async (...words) => (${answer});`).join(' ')}`;
const TERMINAL = 'process.stdin.isTTY = true;';
const LINK = 'https://stellar.expert/explorer/testnet/tx/HASH\n';
const PAGE = 'http://x.test/';

/** What the wallet is called with, and what the program says when it answers like this. */
async function says(home, args, method, answer = "{ hash: 'HASH' }") {
  const { out, err, code } = await run(home, args, { first: instead({ [method]: `console.log(JSON.stringify(words)), ${answer}` }) });
  assert.deepEqual([err, code], ['', 0], args.join(' '));
  const [words, ...lines] = out.split('\n');
  return [JSON.parse(words), lines.join('\n')];
}

describe('the command line', { concurrency: 4 }, () => {
  test('help lists the commands, and a wrong one is a mistake', async (t) => {
    const home = await folder(t);
    const [help, short, nothing, wrong, option] = await Promise.all([['--help'], ['status', '-h'], [], ['nope'], ['status', '--nope']].map((args) => run(home, args)));
    assert.equal(help.code, 0);
    assert.deepEqual([short, nothing], [help, help]);
    for (const command of ['init', 'panel', 'allow', 'block', 'price', 'pay', 'ask', 'mcp', 'status', 'service']) assert.match(help.out, new RegExp(`node quasar ${command}\\b`));
    assert.deepEqual([wrong.code, wrong.err], [1, `unknown command: nope\n\n${help.out}`]);
    assert.deepEqual([option.code, option.err], [1, "Unknown option '--nope'\nSee: node quasar --help\n"]);
  });

  test('a command says how it is used, and that an account comes first', async (t) => {
    const home = await folder(t);
    const [usage, ...early] = await Promise.all([['allow', PAGE], ['status'], ['mcp'], ['panel']].map((args) => run(home, args)));
    assert.deepEqual([usage.code, usage.err], [1, 'usage: node quasar allow <page or address> <amount per day>\n']);
    for (const { code, err, out } of early) assert.deepEqual([code, err, out], [1, `no account in ${home} yet, run: node quasar init\n`, '']);
  });

  test('an agent talks to the server over its input and output, and gets nothing but answers', async (t) => {
    const { home } = await accountOn(t);
    const call = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const input = [call(1, 'initialize', { protocolVersion: '2025-06-18' }), '\r', JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), 'not json', 'null', call(2, 'tools/list'), call(3, 'tools/call', { name: 'ask_owner', arguments: {} })].join('\n');
    const { out, err, code } = await run(home, ['mcp'], { input: `${input}\n`, first: instead({ ask: '{ asked: false }' }) });
    assert.deepEqual([err, code], ['', 0]);
    const answers = out.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(answers.map((a) => a.id).sort(), [1, 2, 3, null, null]);
    assert.deepEqual(answers.filter((a) => a.id === null).map((a) => a.error.message).sort(), ['not JSON', 'not a request']);
    assert.equal(answers.find((a) => a.id === 2).result.tools.length, 4);
    assert.match(answers.find((a) => a.id === 3).result.content[0].text, /^No need to ask/, 'the tools have the wallet of this account');
  });

  // By then it is paid for, and it may be a picture or something for another program.
  test('a page comes out as it was sent, and nothing else with it', async (t) => {
    const { home } = await accountOn(t);
    const icon = await readFile(new URL('../panel/icon.png', import.meta.url));
    const url = await at(t, createServer((_request, response) => response.end(icon)));
    assert.deepEqual(await run(home, ['pay', url], { encoding: 'base64' }), { out: icon.toString('base64'), err: '', code: 0 });
  });

  test('a page that fails without a word is not passed over in silence', async (t) => {
    const { home } = await accountOn(t);
    const url = await at(t, createServer((request, response) => response.writeHead(Number(request.url.slice(1))).end()));
    const [missing, empty] = await Promise.all(['/404', '/204'].map((path) => run(home, ['pay', new URL(path, url).href])));
    assert.deepEqual(missing, { out: '', err: 'The page answered HTTP 404\n', code: 1 });
    assert.deepEqual(empty, { out: '', err: '', code: 0 }, 'that one has nothing to say');
  });

  test('what was paid is printed after the page, whatever came of it', async (t) => {
    const { home } = await accountOn(t);
    const half = "new ReadableStream({ start: (page) => page.enqueue('the first half'), pull: (page) => new Promise((gone) => setTimeout(gone, 50)).then(() => page.error(new Error('gone'))) })";
    const paid = `{ response: new Response(${half}), payment: { amount: '0.1', symbol: 'XLM', to: 'GSHOP', hash: 'HASH', done() {} } }`;
    const together = 'process.stderr.write = (...words) => process.stdout.write(...words);';
    const { out, code } = await run(home, ['pay', PAGE], { first: `${together} ${instead({ fetch: paid })}` });
    assert.deepEqual([out, code], [`the first halfThe answer broke off: gone\n\nPaid 0.1 XLM to GSHOP\n${LINK}`, 1]);
  });

  test('where limits stand in the way, it says how the owner can change them', async (t) => {
    const { home } = await accountOn(t);
    const hint = '\nThe owner can change that in the panel, or with: node quasar allow <page> <n>\n';
    const pay = (code) => run(home, ['pay', PAGE], { first: instead({ fetch: `Promise.reject(Object.assign(new Error('refused'), { code: '${code}' }))` }) });
    const price = (code) => run(home, ['price', PAGE], { first: instead({ price: `{ price: '0.1', symbol: 'XLM', to: 'GSHOP', canPay: false, code: '${code}', reason: 'refused' }` }) });
    const told = (await Promise.all([pay('NotApproved'), pay('BadSignature'), price('OverDailyLimit'), price('Asleep')])).map(({ out, err }) => out + err);
    assert.deepEqual(told, [`refused${hint}`, 'refused\n', `0.1 XLM to GSHOP\nThe agent cannot pay it: refused${hint}`, '0.1 XLM to GSHOP\nThe agent cannot pay it: refused\n']);
  });

  describe('what is paid for and reaches nobody', { concurrency: true }, () => {
    /**
     * A page that is sold over a network that is made up, while all the rest is real. The first who has paid waits for it until `answer`,
     * which gives the `rest` of it a moment after the beginning, and no end if that is null, with this `status`. `more` is code for all
     * programs.
     */
    async function selling(t, extensions = { 'payment-identifier': { info: { required: false } } }, more = '') {
      const { home } = await accountOn(t);
      const seen = [];
      let paid;
      const first = new Promise((done) => (paid = done));
      const terms = { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader({ x402Version: 2, resource: { url: PAGE }, accepts: [offer({ asset: XLM })], extensions }) };
      const url = await at(t, createServer((request, response) => {
        const payment = request.headers['payment-signature'];
        if (!payment) return response.writeHead(402, terms).end();
        if (seen.includes(payment) || seen.push(payment) > 1) return response.end(`page ${seen.indexOf(payment) + 1}`);
        return paid((rest = '1', status = 200) => {
          response.writeHead(status).write('page ');
          if (rest) setTimeout(() => response.end(rest), 100);
        });
      }));
      const network = `import { Chain } from ${JSON.stringify(new URL('../js/chain.js', import.meta.url))};
        import { QuasarExactScheme } from ${JSON.stringify(new URL('../x402/scheme.js', import.meta.url))};
        import { offline } from ${JSON.stringify(new URL('helpers.js', import.meta.url))};
        Chain.prototype.look = async () => ({ value: null });
        const [network, { prepare }] = [offline(), Chain.prototype];
        Chain.prototype.prepare = (...payment) => prepare.apply(network, payment);
        QuasarExactScheme.prototype.landed = async () => 'HASH';
        ${more}`;
      return { seen, first, url, program: (...args) => start(home, args, network), pay: () => run(home, ['pay', url], { first: network }) };
    }

    // As when an agent's program crashes, or somebody closes it.
    test('a program that is killed after it has paid costs nothing: the next one gets the page for the same payment', async (t) => {
      const { seen, first, url, program, pay } = await selling(t);
      const buyer = program('pay', url);
      await first;
      assert.equal((await pay()).out, 'page 2', 'as long as the first one is at work the next one pays for itself');
      buyer.kill('SIGKILL');
      const { out, err, code } = await pay();
      assert.deepEqual([out, code, seen.length], ['page 1', 0, 2]);
      const [asking, ...paid] = err.split('\n\n');
      assert.equal(asking, 'An earlier call ended without this page. Asking the network what became of its payment, which can take a minute');
      assert.match(paid.join(), /^Paid 0\.0000005 XLM to G\w{55}, by an earlier call at .* UTC that ended without the page\. Nothing was paid now\n.*\/tx\/HASH\n$/);
    });

    // As in `node quasar pay <page> | jqq`, where no program has that name. The seller is one like most: it gives a page only once.
    test('a page that nobody reads any more is there for the next call', async (t) => {
      const { seen, first, url, program, pay } = await selling(t, {});
      const buyer = program('pay', url);
      const answer = await first;
      buyer.stdout.destroy();
      let said = '';
      buyer.stderr.on('data', (part) => (said += part));
      answer();
      const [code] = await once(buyer, 'close');
      assert.deepEqual([code, said.startsWith('The answer broke off: ')], [1, true], said);
      assert.deepEqual([(await pay()).out, seen.length], ['page 1', 1]);
      assert.equal((await pay()).out, 'page 2', 'one that has been printed is not kept');
    });

    test('an error in the place of the page leaves the payment to the next call', async (t) => {
      const { seen, first, url, program, pay } = await selling(t);
      const buyer = program('pay', url);
      const answer = await first;
      answer('1', 404);
      await once(buyer, 'close');
      assert.deepEqual([(await pay()).out, seen.length], ['page 1', 1]);
    });

    test('nobody waits for ever for the rest of a page that nobody reads', { timeout: 60_000 }, async (t) => {
      const soon = 'const { timeout } = AbortSignal; AbortSignal.timeout = (ms) => timeout.call(AbortSignal, ms / 100);';
      const { first, url, program } = await selling(t, {}, soon);
      const buyer = program('pay', url);
      const answer = await first;
      buyer.stdout.destroy();
      answer(null);
      const [code] = await once(buyer, 'close');
      assert.equal(code, 1);
    });

    test('nor for that of a page that costs nothing', { timeout: 25_000 }, async (t) => {
      const { home } = await accountOn(t);
      const buyer = start(home, ['pay', await at(t, createServer((_request, response) => response.write('a word, and nothing after it')))]);
      buyer.stdout.destroy();
      const [code] = await once(buyer, 'close');
      assert.equal(code, 1);
    });

    test('whoever has been told where the money went pays with the next call', async (t) => {
      const { seen, first, url, program, pay } = await selling(t, {});
      const buyer = program('pay', url);
      await first;
      buyer.kill('SIGKILL');
      await once(buyer, 'close');
      const { out, err, code } = await pay();
      assert.deepEqual([out, code, seen.length], ['', 1, 1]);
      assert.match(err, /after it had paid 0\.0000005 XLM to G\w{55}, transaction .*\. One more call pays again\n$/);
      assert.deepEqual([(await pay()).out, seen.length], ['page 2', 2]);
    });

    // It is a program of its own, and the seller here is one like most: it gives a page only once.
    test('when an agent crashes, its server still gets the page, and the next one has it from there', async (t) => {
      const { seen, first, url, program } = await selling(t, {});
      const agent = () => {
        const server = program('mcp');
        t.after(() => server.kill());
        server.over = once(server, 'close');
        server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'paid_fetch', arguments: { url } } })}\n`);
        return server;
      };
      const crashed = agent();
      const answer = await first;
      crashed.stdin.end();
      crashed.stdout.destroy();
      const restarted = agent();
      setTimeout(answer, 2000);
      const [line] = await once(restarted.stdout.setEncoding('utf8'), 'data');
      const [page, paid] = JSON.parse(line).result.content;
      assert.deepEqual([page.text, seen.length], ['HTTP 200\npage 1', 1]);
      assert.match(paid.text, /An earlier call did that at .* UTC, and ended without the page\. Nothing was paid now\.$/);
      restarted.kill();
      await Promise.all([crashed.over, restarted.over]);
    });
  });

  // No limit holds that key back.
  test('the owner sees the price and whom it goes to before their own key pays', async (t) => {
    const { home } = await accountOn(t);
    const asks = `{ price: '0.1', symbol: 'XLM', to: 'GSHOP', token: '${XLM}' }`;
    const page = "{ response: new Response('the page'), payment: { amount: '0.1', symbol: 'XLM', to: 'GSHOP', hash: 'HASH', done() {} } }";
    const pay = (options, { answer, terminal } = {}) => run(home, ['pay', PAGE, '--as-owner', ...options], {
      input: `${answer}\n`,
      first: `${terminal ? TERMINAL : ''} ${instead({ payAsOwner: `(await words[1].agree(${asks})) ? ${page} : Promise.reject(new Error('Nothing was paid'))` })}`,
    });
    const question = `${PAGE} asks for 0.1 XLM, paid to GSHOP. Pay it with your own key? (y/n) `;
    const paid = `\nPaid 0.1 XLM to GSHOP, signed with your post-quantum key\n${LINK}`;
    const [yes, no, nothing, enough, tooMuch, nobody] = await Promise.all([
      pay([], { terminal: true, answer: 'y' }), pay([], { terminal: true, answer: 'n' }), pay([], { terminal: true, answer: '' }), pay(['--max', '0.1']), pay(['--max', '0.09']), pay([], { answer: 'y' }),
    ]);
    assert.deepEqual(yes, { out: 'the page', err: `${question}${paid}`, code: 0 });
    for (const refused of [no, nothing]) assert.deepEqual(refused, { out: '', err: `${question}Nothing was paid\n`, code: 1 });
    assert.deepEqual(enough, { out: 'the page', err: paid, code: 0 });
    assert.deepEqual(tooMuch, { out: '', err: `${PAGE} asks for 0.1 XLM, paid to GSHOP, and your --max is 0.09. Nothing was paid\n`, code: 1 });
    assert.deepEqual(nobody, { out: '', err: 'run this in a terminal to see the price first, or say with --max <n> how much it may be\n', code: 1 });
  });

  test('a limit for the owner key is in XLM unless the owner names another token', async (t) => {
    const { home } = await accountOn(t);
    const token = async (...options) => (await says(home, ['pay', PAGE, '--as-owner', ...options], 'payAsOwner', "{ response: new Response(''), payment: null }"))[0][1].token;
    assert.deepEqual(await Promise.all([token('--max', '1'), token('--max', '1', '--token', 'USDC')]), [XLM, USDC_TESTNET_ADDRESS]);
  });

  test('a page that breaks off is no reason to stop half way', async (t) => {
    const { home } = await accountOn(t);
    const half = createServer((_request, response) => {
      response.writeHead(200, { 'content-length': '5000' }).write('the first half');
      setTimeout(() => response.destroy(), 50);
    });
    assert.deepEqual(await run(home, ['pay', await at(t, half)]), { out: 'the first half', err: 'The answer broke off: terminated\n', code: 1 });
  });

  // An agent on the same account may have bought it a moment ago.
  test('a page that somebody else was given a moment ago is not called lost', async (t) => {
    const { home } = await accountOn(t);
    const told = async (more) => {
      const paid = `{ response: new Response('the page'), payment: { amount: '0.1', symbol: 'XLM', to: 'GSHOP', hash: 'HASH', done() {}, earlier: 'NOON'${more} } }`;
      return (await run(home, ['pay', PAGE], { first: instead({ fetch: paid }) })).err;
    };
    assert.deepEqual(await Promise.all([told(''), told(', answeredAt: 1')]), [
      `\nPaid 0.1 XLM to GSHOP, by an earlier call at NOON that ended without the page. Nothing was paid now\n${LINK}`,
      `\nPaid 0.1 XLM to GSHOP, by an earlier call at NOON. Nothing was paid now\n${LINK}`,
    ]);
  });

  test('without a receipt the person learns what the network knows about the payment', async (t) => {
    const { home } = await accountOn(t);
    const told = async (landed) => {
      const paid = `{ response: new Response('the page'), payment: { amount: '0.1', symbol: 'XLM', to: 'GSHOP', hash: null, done() {}, landed: async () => ${landed} } }`;
      const { out, err, code } = await run(home, ['pay', 'http://x.test/'], { first: instead({ fetch: paid }) });
      assert.deepEqual([out, code], ['the page', 0]);
      assert.match(err, /gave no receipt/);
      return err;
    };
    const [paid, not, unknown] = await Promise.all(["'HASH'", 'null', 'undefined'].map(told));
    assert.match(paid, /Paid 0\.1 XLM to GSHOP\n.*\/tx\/HASH\n$/);
    assert.match(not, /no money left the account\n$/);
    assert.match(unknown, /may have gone through.*node quasar history\n$/);
  });

  test('in a terminal a page cannot move the cursor over what stands there, and no letter is cut in two', async (t) => {
    const { home } = await accountOn(t);
    const bytes = String.raw`new ReadableStream({ start(page) { for (const byte of Buffer.from('one\x1b[1A2 €')) page.enqueue(Uint8Array.of(byte)); page.close(); } })`;
    const { out } = await run(home, ['pay', PAGE], { first: `${instead({ fetch: `{ response: new Response(${bytes}), payment: null }` })} process.stdout.isTTY = true;` });
    assert.equal(out, 'one[1A2 €\n');
  });

  test('an owner learns of an agent key that is not here and still pays', async (t) => {
    const { home } = await accountOn(t);
    const says = async (over) => {
      const status = JSON.stringify({ account: 'C', explorer: '', balances: [], services: [{}], requests: [], unfinished: [], agentCanPay: false, activeUntil: 'later', ...over });
      return (await run(home, ['status'], { first: instead({ status }) })).out;
    };
    assert.match(await says({ anotherKeyCanPay: true }), /Whoever has it can pay.* node quasar agent-key remove/);
    assert.match(await says({ anotherKeyCanPay: false }), /has no working key and cannot pay/);
  });

  test('status tells what the agent asks for, and with which command to approve it', async (t) => {
    const { home } = await accountOn(t);
    const requests = [
      { page: 'http://a.test/', token: XLM, price: '1', symbol: 'XLM', reason: '', problem: 'no key' },
      { page: 'http://b.test/', token: SELLER, price: '2', symbol: 'X', reason: 'for the report' },
    ];
    const status = JSON.stringify({ account: 'C', explorer: 'http://e.test/', balances: [], services: [], requests, agentCanPay: true, activeUntil: '2027-01-24' });
    const { out } = await run(home, ['status'], { first: instead({ status, ownerKey: "'locked'" }) });
    assert.equal(out, `C
http://e.test/

Active   until 2027-01-24, extend with: node quasar renew

No approved service is on the list here. Approve one with: node quasar allow <page> <n>

The agent asks to pay http://a.test/, 1 XLM a request
  Not possible when it asked: no key
  Approve with: node quasar allow "http://a.test/" <n> --max <n> --days <n>

The agent asks to pay http://b.test/, 2 X a request: "for the report"
  Approve with: node quasar allow "http://b.test/" <n> --max <n> --days <n> --token ${SELLER}
`);
  });

  // As after a crash, when nobody knows any more what was asked for.
  test('status names what is paid for and has reached nobody', async (t) => {
    const { home } = await accountOn(t);
    const lost = { page: 'http://a.test/?q=1', method: 'GET', amount: '0.1', symbol: 'XLM', to: 'GSHOP', at: '2026-12-26 10:00 UTC' };
    const unfinished = [lost, { ...lost, method: 'POST' }, { ...lost, page: 'http://a.test/$(reboot)' }];
    const status = JSON.stringify({ account: 'C', explorer: '', balances: [], services: [{}], requests: [], unfinished, agentCanPay: true, activeUntil: 'later', perDayInAll: [] });
    const { out } = await run(home, ['status'], { first: instead({ status }) });
    const line = (page) => `\nA payment of 0.1 XLM to GSHOP was signed at 2026-12-26 10:00 UTC, and nobody got the page: ${page}\n`;
    const again = '  The same call finds out what became of it before anything more is paid';
    assert.ok(out.includes(`${line('GET http://a.test/?q=1')}${again}: node quasar pay "http://a.test/?q=1"\n${line('POST http://a.test/?q=1')}${again}\n${line('GET http://a.test/$(reboot)')}${again}\n`), out);
  });

  // The agent's own program can write files among the requests.
  test('nothing that strangers wrote steers the terminal or gets into a command to copy', async (t) => {
    const { home } = await accountOn(t);
    const request = { page: 'http://a.test/', token: 'C; echo hacked', price: '\x1b[2J1', symbol: 'X', reason: '' };
    const status = JSON.stringify({ account: 'C', explorer: '', balances: [], services: [], requests: [request], unfinished: [], agentCanPay: true, activeUntil: 'later' });
    const [{ out }, { err }] = await Promise.all([
      run(home, ['status'], { first: instead({ status }) }),
      run(home, ['price', 'http://x.test/'], { first: instead({ price: String.raw`Promise.reject(new Error('no\x1b[1A'))` }) }),
    ]);
    assert.doesNotMatch(out, /\x1b|hacked/);
    assert.match(out, /Approve it in the panel/);
    assert.equal(err, 'no[1A\n');
  });

  test('status tells of the money, what is left at each service, and what has ended or sleeps', async (t) => {
    const { home } = await accountOn(t);
    const terms = { service: 'http://a.test/', to: 'GSHOP', leftToday: '1', perDay: '2', perPayment: '0.5', symbol: 'XLM', until: '2027-01-01 12:00 UTC' };
    const services = [terms, { ...terms, ended: true }, { ...terms, service: 'GSHOP', until: null, asleep: true }]; // the last one has no name
    const says = async (activeUntil) => {
      const perDayInAll = [{ amount: '4', symbol: 'XLM' }, { amount: '1', symbol: 'USDC' }];
      const status = JSON.stringify({ account: 'C', explorer: 'http://e.test/', balances: [{ amount: '100', symbol: 'XLM' }], services, perDayInAll, requests: [], unfinished: [], agentCanPay: true, activeUntil });
      return (await run(home, ['status'], { first: instead({ status }) })).out;
    };
    const [active, sleeping] = await Promise.all([says('2027-01-24'), says(null)]);
    const left = '\n  1 of 2 XLM left today, up to 0.5 a payment';
    const page = `http://a.test/\n  paid to GSHOP${left}`;
    const rest = `${page}, until 2027-01-01 12:00 UTC\n\n${page}, ended 2027-01-01 12:00 UTC\n\nGSHOP${left}\n`;
    const all = '\nAll together up to 4 XLM and 1 USDC a day\n';
    const wake = 'wake it with: node quasar renew\n';
    assert.ok(active.startsWith(`C\nhttp://e.test/\n\nBalance  100 XLM\nActive   until 2027-01-24, extend with: node quasar renew\n\n${rest}  Asleep, ${wake}${all}\n`), active);
    assert.ok(sleeping.includes(`The account is asleep and the agent cannot pay. ${wake.replace('w', 'W')}\n${rest}${all}\n`), 'with it sleeps everything');
  });

  test('an owner command has the wallet do what it says, and tells what came of it', async (t) => {
    const { home } = await accountOn(t);
    const shop = "to: 'GSHOP', symbol: 'XLM', hash: 'HASH'";
    assert.deepEqual(await Promise.all([
      says(home, ['allow', PAGE, '2', '--max', '0.5', '--days', '7'], 'allow', `{ ${shop}, price: '0.1' }`),
      says(home, ['allow', PAGE, '2', '--days', '1', '--token', XLM], 'allow', `{ ${shop} }`),
      says(home, ['allow', SELLER, '2'], 'allow', `{ ${shop} }`),
      says(home, ['block', SELLER, '--token', XLM], 'block', `[{ ${shop} }, { ${shop}, symbol: 'USDC' }]`),
      says(home, ['send', SELLER, '5', '--token', XLM], 'send', `{ ${shop} }`),
      says(home, ['agent-key', 'replace'], 'replaceAgentKey'),
      says(home, ['agent-key', 'remove'], 'removeAgentKey'),
      says(home, ['owner-key', 'replace'], 'replaceOwnerKey'),
      says(home, ['renew'], 'renew', "{ activeUntil: '2027-01-24', hash: 'HASH' }"),
    ]), [
      [[PAGE, '2', { perPayment: '0.5', days: '7' }], `The agent may pay GSHOP up to 2 XLM a day, 0.5 in one payment, for 7 days. It asks 0.1 XLM a request\n${LINK}`],
      [[PAGE, '2', { token: XLM, days: '1' }], `The agent may pay GSHOP up to 2 XLM a day, 2 in one payment, for 1 day\n${LINK}`],
      [[SELLER, '2', {}], `The agent may pay GSHOP up to 2 XLM a day, 2 in one payment, until you block it\n${LINK}`],
      [[SELLER, XLM], `The agent can no longer pay GSHOP in XLM\n${LINK}The agent can no longer pay GSHOP in USDC\n${LINK}`],
      [[SELLER, '5', XLM], `Sent 5 XLM to ${SELLER}\n${LINK}`],
      [[], `The agent has a new key, the old one no longer works\n${LINK}`],
      [[], `The agent can no longer pay\n${LINK}`],
      [[], `The account has a new owner key, the old one no longer works\n${LINK}Keep a new copy of ${join(home, 'owner.json')}: an older one cannot move the money\n`],
      [[], `The account is active until 2027-01-24\n${LINK}`],
    ]);
  });

  test('a token goes by its address, or by its name if it is one we know', async (t) => {
    const { home } = await accountOn(t);
    const [named, other] = await Promise.all([says(home, ['send', SELLER, '5', '--token', 'USDC'], 'send'), run(home, ['send', SELLER, '5', '--token', 'USDT'])]);
    assert.deepEqual(named[0], [SELLER, '5', USDC_TESTNET_ADDRESS]);
    assert.deepEqual(other, { out: '', err: 'not the address of a token: USDT\n', code: 1 });
  });

  // Whoever keeps the key away from the agent does well, and the agent may still look at the account.
  test('status needs nothing of the owner', async (t) => {
    const { home } = await accountOn(t);
    const status = JSON.stringify({ account: 'C', explorer: '', balances: [], services: [{}], requests: [], unfinished: [], agentCanPay: true, activeUntil: 'later' });
    const { err, code } = await run(home, ['status'], { first: instead({ status, ownerKey: "Promise.reject(new Error('EACCES'))" }) });
    assert.deepEqual([err, code], ['', 0]);
  });

  test('what a page costs, whether to ask for it, and what was paid is told in words', async (t) => {
    const { home } = await accountOn(t);
    const price = "price: '0.1', symbol: 'XLM', to: 'GSHOP'";
    assert.deepEqual(await Promise.all([
      says(home, ['price', PAGE], 'price', `{ ${price}, canPay: true, leftToday: '2' }`),
      says(home, ['price', PAGE], 'price', `{ ${price}, canPay: false, reason: 'not approved' }`),
      says(home, ['ask', PAGE, 'why'], 'ask', '{ asked: true }'),
      says(home, ['ask', PAGE, 'why'], 'ask', '{ asked: false }'),
      says(home, ['history'], 'history', "[{ at: 'TODAY', amount: '0.1', symbol: 'XLM', to: 'GSHOP', hash: 'HASH' }]"),
      says(home, ['history'], 'history', '[]'),
    ]), [
      [[PAGE], '0.1 XLM to GSHOP\nThe agent may pay it: 2 XLM left today\n'],
      [[PAGE], '0.1 XLM to GSHOP\nThe agent cannot pay it: not approved\n'],
      [[PAGE, 'why'], 'The owner will see the request in the panel and in: node quasar status\n'],
      [[PAGE, 'why'], 'No need to ask: the agent may pay for it now\n'],
      [[], `TODAY  0.1 XLM to GSHOP\n  ${LINK}`],
      [[], 'No payments in the last day.\n'],
    ]);
  });

  test('a new account comes with where its owner key is and what to do next', async (t) => {
    const home = await folder(t);
    const init = (options, before, ownerKey, input) => run(home, ['init', ...options], { input, first: `${before} ${WALLET} Wallet.create = async ({ ownerFile, onStep, newPassword }) => {
      onStep(JSON.stringify([ownerFile, await newPassword()]));
      return { account: 'CNEW', ownerKey: async () => '${ownerKey}' };
    };` });
    const given = (password) => `process.env.QUASAR_PASSWORD = '${password}';`;
    const [open, locked, typed, none, short] = await Promise.all([
      init(['--no-password'], '', 'open'), init(['--owner-key', 'usb.json'], given('password'), 'locked'), init([], TERMINAL, 'locked', '\n'), init([], '', 'open'), init([], given('pw'), 'open'),
    ]);
    assert.match(open.out, /^\[null,""\]\n\nYour account: CNEW\nhttps:.*\/testnet\/contract\/CNEW\n/);
    assert.ok(open.out.includes(`\nThe owner key is in ${join(home, 'owner.json')}\nKeep a copy`));
    assert.match(open.out, /\nThe owner key has no password.*could raise its own limits, and send all the money away.*\n\nNext, approve services and connect an agent: node quasar panel\n$/);
    assert.match(locked.out, /^\["usb\.json","password"\]\n[^]*\nThe owner key is in usb\.json\n[^]*: node quasar panel --owner-key "usb\.json"\n$/);
    assert.doesNotMatch(locked.out, /has no password/);
    assert.match(typed.err, /^New password for the owner key/);
    // An account whose key any program here could use is made only for somebody who asks for it.
    assert.deepEqual(none, { out: '', err: 'the owner key needs a password: run this in a terminal, set QUASAR_PASSWORD, or go without one with --no-password\n', code: 1 });
    assert.deepEqual(short, { out: '', err: 'the password in QUASAR_PASSWORD is too short, 8 characters at least\n', code: 1 });
  });

  test('the password of the owner key is typed in a terminal, or not changed at all', async (t) => {
    const { home } = await accountOn(t);
    const change = (first, ...option) => run(home, ['owner-key', 'password', ...option], { first });
    const [locked, open, elsewhere] = await Promise.all([
      change(TERMINAL + instead({ setOwnerPassword: "{ locked: words[0].name === 'newPassword' }" })), change(instead({ setOwnerPassword: '{ locked: await words[0]() }' }), '--no-password'), change(),
    ]);
    assert.equal(locked.out, 'The owner key is locked. Without this password nobody can use it, you included.\n');
    assert.match(open.out, /^The owner key has no password.*Lock it with: node quasar owner-key password\n$/);
    assert.deepEqual(elsewhere, { out: '', err: 'run this in a terminal, the new password has to be typed\n', code: 1 });
  });

  test('the owner key can be somewhere else', async (t) => {
    const { home } = await accountOn(t);
    const file = join(home, 'usb.json');
    assert.equal((await run(home, ['renew', '--owner-key', file])).err, `the owner key is not at ${file}. If it is somewhere else, start with --owner-key <file>\n`);
  });

  test('whoever starts the server for agents by hand learns where it belongs', async (t) => {
    const { home } = await accountOn(t);
    const { out, err, code } = await run(home, ['mcp'], { first: TERMINAL });
    assert.deepEqual([out, code], ['', 0]);
    assert.deepEqual(JSON.parse(/\{[^]*\}/.exec(err)[0]).mcpServers.quasar.args, [PROGRAM, 'mcp']);
  });

  test('the paid page to try it with has a price, and the same seller every time', async (t) => {
    const home = await folder(t);
    const alone = "globalThis.fetch = async (url) => { if (!/^https:.*friendbot.*addr=G/.test(url)) throw new TypeError('fetch failed'); return new Response(''); };";
    const terms = async (...price) => {
      const answer = await fetch(await serving(t, home, ['service', ...price], alone));
      assert.equal(answer.status, 402);
      const [{ payTo, asset, amount }] = decodePaymentRequiredHeader(answer.headers.get('PAYMENT-REQUIRED')).accepts;
      return { payTo, asset, amount };
    };
    const first = await terms('--price', '0.3');
    const { secret } = await readJson(join(home, 'service.json'));
    assert.deepEqual(first, { payTo: Keypair.fromSecret(secret).publicKey(), asset: XLM, amount: '3000000' });
    assert.deepEqual(await terms(), { ...first, amount: '1000000' });
  });

  test('a seller that got no account sells nothing', async (t) => {
    const home = await folder(t);
    const { out, err, code } = await run(home, ['service'], { first: "globalThis.fetch = async () => new Response('', { status: 403 });" });
    assert.deepEqual([out, err, code], ['Opening an account for the seller\n', 'no test XLM from friendbot (HTTP 403)\n', 1]);
    assert.equal(await readJson(join(home, 'service.json')), undefined);
  });

  // Whoever has the link controls the account.
  test('the panel answers this computer only, and its link is another one each time', async (t) => {
    const { home } = await accountOn(t);
    const link = () => serving(t, home, ['panel']);
    const [one, two] = await Promise.all([link(), link()]);
    assert.match(one.hash, /^#[\w-]{43}$/);
    assert.notEqual(one.hash, two.hash);
    assert.equal((await fetch(one)).status, 200);
    await assert.rejects(fetch(`http://127.0.0.2:${one.port}/`, { signal: AbortSignal.timeout(2000) }), 'a server for the whole network would answer there too');
  });

  test('the panel is about this account and its owner key, and asks for the password in the browser', async (t) => {
    const { home } = await accountOn(t);
    const file = join(home, 'owner.json');
    await writeOwner(file, { ...(await readJson(file)), password: 'pw' });
    assert.equal((await run(home, ['renew'])).err, 'the owner key is locked: run this in a terminal, or set QUASAR_PASSWORD\n');
    const asks = async (...options) => {
      const link = await serving(t, home, ['panel', ...options], instead({ status: "{ account: 'C', ledger: 1 }" }));
      const headers = { authorization: `Bearer ${link.hash.slice(1)}` };
      const [account, renew] = await Promise.all([fetch(new URL('/api/account', link), { headers }), fetch(new URL('/api/renew', link), { method: 'POST', body: '{}', headers })]);
      return [await account.json(), await renew.json()];
    };
    const [[{ connect, ...here }, locked], [{ ownerKey }]] = await Promise.all([asks(), asks('--owner-key', join(home, 'usb.json'))]);
    assert.deepEqual(here, { account: 'C', ledger: 1, ownerKey: 'locked' });
    assert.deepEqual(connect.mcpServers.quasar.args, [PROGRAM, 'mcp']);
    assert.equal(locked.password, 'needed');
    assert.equal(ownerKey, 'missing');
  });

  test('a mistake is told in one line', async (t) => {
    const { home } = await accountOn(t);
    assert.deepEqual(await run(home, ['price', NOBODY]), { out: '', err: `${NOBODY} cannot be reached: ECONNREFUSED\n`, code: 1 });
  });

  // A limit typed at the wrong command would otherwise look as if it held.
  test('words and options that mean nothing to a command are a mistake', async (t) => {
    const { home } = await accountOn(t);
    const mistakes = [
      [['status', 'now'], 'usage: node quasar status'], [['agent-key', 'new'], 'usage: node quasar agent-key replace|remove'], [['owner-key', 'new'], 'usage: node quasar owner-key replace|password'],
      [['pay', NOBODY, '--max', '0.1'], '--max is only for: allow, pay --as-owner'], [['status', '--days', '7'], '--days is only for: allow'], [['price', NOBODY, '--token', XLM], '--token is only for: allow, block, send, pay --as-owner'],
      [['owner-key', 'replace', '--no-password'], '--no-password is only for: init, owner-key password'], [['price', NOBODY, '--as-owner'], '--as-owner is only for: pay'], [['pay', NOBODY, '--as-owner', '--max', 'much'], 'not an amount: much'],
      [['allow', NOBODY, '1', '--price', '0.1'], '--price is only for: service'], [['history', '--port', '9000'], '--port is only for: service, panel'],
    ];
    await Promise.all(mistakes.map(async ([args, err]) => assert.deepEqual(await run(home, args), { out: '', err: `${err}\n`, code: 1 })));
  });

  test('a price or a port that cannot be is named', async (t) => {
    const { home } = await accountOn(t);
    const { port } = new URL(await at(t, createServer()));
    const mistakes = [
      [['service', '--price', '0'], 'a price has to be above zero'], [['panel', '--port', '80.5'], 'not a port: 80.5'], [['panel', '--port', '0'], 'not a port: 0'], [['panel', '--port', '65536'], 'not a port: 65536'], [['panel', '--port', port], `port ${port} is busy, pick another with --port`],
    ];
    await Promise.all(mistakes.map(async ([args, err]) => assert.deepEqual(await run(home, args), { out: '', err: `${err}\n`, code: 1 })));
  });
});
