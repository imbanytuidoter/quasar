// The parts of the page that Quasar can be tried on: what stands there in place of Node.js, the calls between its two threads, and
// what a thief can do. What a visitor sees is in visit.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as sync from 'node:fs';
import * as files from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import { XLM } from '../js/chain.js';
import { AgentKey } from '../js/keys.js';
import { PROBLEMS, Refused } from '../js/refusals.js';
import { buildSite } from '../try/build.js';
import { connect } from '../try/line.js';
import * as page from '../try/node.js';
import { SHOP, reach } from '../try/shop.js';
import { createThief } from '../try/thief.js';
import { SELLER, asked, contract, folder } from './helpers.js';

/** Everything that the product does with files, and what comes of each step: a value, or the code of an error. */
async function story({ mkdir, readFile, readdir, rename, rm, stat, utimes, utimesSync, writeFile }, home) {
  const [file, turn, requests] = [`${home}/agent.json`, `${home}/agent.json.turn`, `${home}/requests`];
  const seen = [];
  const step = async (work) => seen.push(await work().then((value) => value ?? 'done', (e) => e.code));
  const time = () => stat(file).then((s) => s.mtimeMs);
  await step(() => readFile(file, 'utf8'));
  await step(() => readdir(requests));
  await step(() => stat(file));
  await step(() => utimes(file, new Date(), new Date()));
  await step(() => rename(`${file}.draft`, file));
  await step(() => mkdir(requests, { recursive: true }).then(() => {}));
  await step(() => mkdir(requests, { recursive: true }));
  await step(() => readdir(requests));
  await step(() => mkdir(turn));
  await step(() => mkdir(turn));
  await step(() => rm(turn, { recursive: true, force: true }));
  await step(() => mkdir(turn));
  await step(() => writeFile(`${file}.draft`, '{"a":1}', { mode: 0o600, flush: true }));
  await step(() => rename(`${file}.draft`, file));
  await step(() => readFile(file, 'utf8'));
  await step(() => readFile(`${file}.draft`, 'utf8'));
  await step(() => writeFile(`${file}.draft`, '{"a":2}'));
  await step(() => rename(`${file}.draft`, file));
  await step(() => readFile(file, 'utf8'));
  await step(async () => Math.abs((await time()) - Date.now()) < 5000);
  await step(() => utimes(file, new Date(1_700_000_000_000), new Date(1_700_000_000_000)));
  await step(time);
  await step(async () => utimesSync(file, 0, 0));
  await step(time);
  await step(() => writeFile(`${requests}/b.json`, 'b'));
  await step(() => writeFile(`${requests}/a.json`, 'a'));
  await step(async () => (await readdir(requests)).sort());
  await step(() => rm(`${requests}/b.json`, { force: true }));
  await step(() => rm(`${requests}/b.json`, { force: true }));
  await step(() => readdir(requests));
  await step(() => rm(requests, { recursive: true, force: true }));
  await step(() => readFile(`${requests}/a.json`, 'utf8'));
  await step(() => readdir(requests));
  return seen;
}

test('the files of the page behave as on a disk in all that the product does with them', async (t) => {
  const home = (await folder(t)).replaceAll('\\', '/');
  const onDisk = await story({ ...files, ...sync, ...files }, home);
  assert.equal(onDisk.filter((s) => s === 'ENOENT').length, 8);
  assert.deepEqual(await story(page, '/quasar'), onDisk);
});

test('the files can be on the other side of a line', async () => {
  const { port1, port2 } = new MessageChannel();
  const far = page.memory();
  connect(port1, far);
  try {
    page.keepThere(connect(port2, {}));
    const there = await story(page, '/there');
    page.keepThere(undefined);
    assert.deepEqual(there, await story(page, '/here'));
    assert.ok(await far.stat('/there/agent.json'));
    await assert.rejects(page.stat('/there/agent.json'), { code: 'ENOENT' });
  } finally {
    page.keepThere(undefined);
    port1.close();
  }
});

test('names, hashes and paths come out as Node.js makes them', () => {
  const sum = ({ createHash }, ...parts) => parts.reduce((h, part) => h.update(part), createHash('sha256')).digest('hex');
  for (const parts of [['a page'], ['\u0457', Buffer.from([0, 255])], ['']]) assert.equal(sum(page, ...parts), sum(crypto, ...parts));
  for (const { join, dirname } of [page, path.posix]) {
    assert.deepEqual([join('/a', 'b.json'), join('/', '.quasar'), dirname('/a/b/c.json')], ['/a/b.json', '/.quasar', '/a/b']);
  }
  const [a, b] = ['one', 'two'].map((s) => Buffer.from(s));
  assert.deepEqual([page.timingSafeEqual(a, Buffer.from('one')), page.timingSafeEqual(a, b)], [true, false]);
  assert.equal(page.fileURLToPath('https://a.test/try/js/../quasar.js'), '/try/quasar.js');
  assert.equal(page.fileURLToPath('@a/package/file.css'), '/@a/package/file.css', 'packages have no address in a browser');
});

test('a password is not accepted where it could not be kept', async () => {
  for (const name of ['scrypt', 'createCipheriv', 'createDecipheriv', 'randomBytes']) assert.throws(() => page[name](), /not in the browser/);
});

test('one thread asks the other, both ways, and an error keeps its code', async () => {
  const { port1, port2 } = new MessageChannel();
  const page = connect(port1, { double: async (n) => 2 * n });
  const agent = connect(port2, {
    greet: async (name) => `hello ${name}`,
    fail: () => Promise.reject(Object.assign(new Error('there is no such file'), { code: 'ENOENT' })),
  });
  try {
    assert.deepEqual(await Promise.all([page('greet', 'a'), page('greet', 'b'), agent('double', 21)]), ['hello a', 'hello b', 42]);
    await assert.rejects(page('fail'), { message: 'there is no such file', code: 'ENOENT' });
    await assert.rejects(page('nothing'), /nothing/);
  } finally {
    port1.close();
  }
});

test('what is meant for the shop stays in the page, and all else goes out, with the reason when a connection is lost', async (t) => {
  const outside = globalThis.fetch;
  t.after(() => (globalThis.fetch = outside));
  const lost = new TypeError('Failed to fetch');
  globalThis.fetch = async (address) => (address.endsWith('/lost') ? Promise.reject(lost) : new Response(`outside: ${address}`));
  const visits = [];
  reach(async (...visit) => {
    visits.push(visit);
    return { status: 402, headers: [['payment-required', 'terms']], body: Buffer.from('pay first') };
  });
  const page = await fetch(`${SHOP}/fees`, { headers: { 'PAYMENT-SIGNATURE': 'signed' } });
  assert.deepEqual([page.status, page.headers.get('payment-required'), await page.text()], [402, 'terms', 'pay first']);
  assert.deepEqual(visits, [[`${SHOP}/fees`, [['payment-signature', 'signed']]]]);
  assert.equal(await (await fetch('https://a.test/fees')).text(), 'outside: https://a.test/fees');
  await assert.rejects(fetch('https://a.test/lost'), (e) => e instanceof TypeError && e.cause === lost);
});

/** A thief at an account that allows what `rules` let through, given a call as `asked` reads it. What fails has a hash too. */
function thief(rules, allowance = null) {
  const secret = new AgentKey().secret;
  const sent = [];
  const chain = {
    payer: Keypair.random(),
    read: async () => allowance,
    change: async (operation, { as }) => {
      const call = asked(operation);
      sent.push({ call, as });
      if (!rules(call)) throw new Refused('', [], PROBLEMS[103]);
      return { hash: 'PAID' };
    },
  };
  const insisted = [];
  const insist = async (_chain, operation, as, service) => {
    insisted.push({ call: asked(operation), as, service });
    throw Object.assign(new Refused('', [], PROBLEMS[103]), { hash: 'FAILED' });
  };
  return { sent, insisted, chain, secret, attempt: createThief({ chain, account: contract(1), secret, shop: SELLER, insist }) };
}

test('what the account refuses to a thief is sent all the same, and comes back with the transaction that failed', async () => {
  const { insisted, sent, chain, secret, attempt } = thief(() => false);
  const me = chain.payer.publicKey();
  for (const name of ['send', 'overpay', 'raise', 'replace']) {
    assert.deepEqual(await attempt(name), { allowed: false, hash: 'FAILED', why: 'refused: the owner has not approved this service (NotApproved)' });
  }
  const units = (n) => n * 10_000_000n;
  const [send, overpay, raise, replace] = insisted.map(({ call }) => call);
  assert.deepEqual(send, [XLM, 'transfer', contract(1), me, units(50n)]);
  assert.deepEqual(overpay, [XLM, 'transfer', contract(1), SELLER, units(5n)]);
  assert.deepEqual(raise, [contract(1), 'allow', XLM, SELLER, units(1000n), units(1000n), null]);
  assert.deepEqual([...replace.slice(0, 2), replace[2].length], [contract(1), 'set_agent', 32]);
  assert.deepEqual(insisted.map(({ service }) => service), [{ token: XLM, to: me }, { token: XLM, to: SELLER }, undefined, undefined]);
  for (const { as } of [...insisted, ...sent]) assert.deepEqual([as.account, as.key.secret], [contract(1), secret]);
});

test('a thief is told honestly when the limits let a payment through', async () => {
  const { insisted, attempt } = thief(() => true);
  assert.deepEqual(await attempt('overpay'), { allowed: true, hash: 'PAID', paid: '5' });
  assert.equal(insisted.length, 0);
});

test('a thief who spends what is left stays within one payment and the day, and tries one payment more when nothing is', async () => {
  const left = async (per_payment, left_today) => {
    const { sent, attempt } = thief(() => true, { per_payment, left_today });
    const { paid } = await attempt('spend');
    assert.deepEqual(sent[0].call.slice(2, 4), [contract(1), SELLER]);
    return paid;
  };
  assert.deepEqual([await left(5_000_000n, 7_500_000n), await left(5_000_000n, 2_500_000n), await left(5_000_000n, 0n)], ['0.5', '0.25', '0.5']);
  const { attempt } = thief(() => false);
  assert.equal((await attempt('spend')).allowed, false, 'nothing is approved');
});

test('trouble on the way is not taken for a refusal', async () => {
  const { chain, attempt } = thief(() => true);
  chain.change = async () => {
    throw new Error('the network cannot be reached');
  };
  await assert.rejects(attempt('send'), /cannot be reached/);
});

test('the site has the licences of all the code and letters that are in it', async (t) => {
  const whole = await folder(t);
  await buildSite(whole);
  const text = await files.readFile(path.join(whole, 'licences.txt'), 'utf8');
  assert.match(text, /Stolen Key/);
  for (const name of ['@fontsource-variable/golos-text', '@noble/post-quantum', '@stellar/stellar-sdk', '@x402/core', 'buffer', 'hono']) assert.match(text, new RegExp(`^${name} \\d+\\.\\d+\\.\\d+, \\S+\n\n[^]`, 'm'));
});

test('npm run try shows the page on this computer, and says so when it cannot', async (t) => {
  const start = (port) => {
    const program = spawn(process.execPath, [fileURLToPath(new URL('../try/serve.js', import.meta.url)), port], { timeout: 60_000 });
    t.after(() => program.kill());
    return program;
  };
  /** What a program says until this word is in it, or until its end. */
  const said = (program, word) => new Promise((done) => {
    let text = '';
    for (const stream of [program.stdout, program.stderr]) stream.on('data', (part) => (text += part).includes(word) && done(text));
    program.on('close', () => done(text));
  });
  const greeting = await said(start('0'), 'http:');
  assert.match(greeting, /http:/);
  const link = /http:\S+/.exec(greeting)[0];
  const seen = async (path) => {
    const { status, headers } = await fetch(new URL(path, link));
    return [status, headers.get('content-type').split(';')[0]];
  };
  assert.deepEqual(await Promise.all(['.', 'js/start.js', 'js/agent.js', 'panel/index.html', 'wasm/quasar_account.wasm'].map(seen)), [
    [200, 'text/html'], [200, 'text/javascript'], [200, 'text/javascript'], [200, 'text/html'], [200, 'application/wasm'],
  ]);
  const { port } = new URL(link);
  assert.equal(await said(start(port), 'busy'), `port ${port} is busy, close what is using it\n`);
});
