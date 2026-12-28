#!/usr/bin/env node
// `npm run crashes`: what a crash costs, on Stellar testnet. A program buys a page, is killed on the way and is started again until it has
// the page. This is done at 10 moments spread evenly over a purchase (`npm run crashes 100` takes 100 of them), with the official x402
// client and an ordinary account, and with Quasar. Every crash gets a page of its own, so what was paid for it can be counted.
// Writes evidence/crashes.json.
// The facilitator is the official code on this computer: the public one settles one payment at a time, and others need it too.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import { serve } from '@hono/node-server';
import { x402Facilitator } from '@x402/core/facilitator';
import { decodePaymentResponseHeader } from '@x402/core/http';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/facilitator';
import { formatAmount, parseAmount } from './js/amounts.js';
import { Chain, TESTNET, XLM as token, address, friendbot, settled } from './js/chain.js';
import { writeJson } from './js/store.js';
import { Wallet } from './js/wallet.js';
import { seconds } from './js/web.js';
import { TESTNET_ID } from './x402/scheme.js';
import { createService } from './x402/service.js';

const TIMES = Number(process.argv[2] ?? 10);
const LAST = 9; // seconds. A purchase takes between four and ten, depending on which ledger its payment gets into
const PRICE = '0.1'; // XLM
const units = (xlm) => parseAmount(xlm, 7);
const path = (name) => fileURLToPath(new URL(name, import.meta.url));
const home = await mkdtemp(join(tmpdir(), 'quasar-crashes-'));
process.once('exit', () => rmSync(home, { recursive: true, force: true }));
process.once('SIGINT', () => process.exit(130)); // Ctrl+C, which would leave the keys behind

console.log('Opening the accounts');
const [seller, ordinary, ...payers] = Array.from({ length: 6 }, () => Keypair.random());
const [wallet] = await Promise.all([Wallet.create({ home }), ...[seller, ordinary, ...payers].map((keys) => friendbot(keys.publicKey()))]);

// The shop, which writes down what it was paid for each page. It can give a page again to who has paid for it.
const signers = payers.map((keys) => createEd25519Signer(keys.secret(), TESTNET_ID));
const facilitator = new x402Facilitator().register(TESTNET_ID, new ExactStellarScheme(signers));
const app = createService({ payTo: seller.publicKey(), asset: token, amount: units(PRICE), facilitator });
const paid = new Map(); // the transactions for each page
let atWork = 0; // on this many requests
const answer = async (request) => {
  atWork++;
  try {
    const page = await app.fetch(request);
    const receipt = page.ok && page.headers.get('PAYMENT-RESPONSE');
    if (receipt) paid.get(new URL(request.url).search).add(decodePaymentResponseHeader(receipt).transaction);
    return page;
  } finally {
    atWork--;
  }
};
const shop = await new Promise((ready) => {
  const server = serve({ fetch: answer, port: 0, hostname: '127.0.0.1' }, ({ port }) => ready({ server, url: `http://127.0.0.1:${port}/fees` }));
});
paid.set('', new Set()); // the page that the owner looks at
await wallet.allow(shop.url, '90', { perPayment: PRICE, days: '1' });

/** Runs a program until it ends or is killed, after so many seconds if they are given. */
async function run([file, ...args], env, killAfter) {
  const from = performance.now();
  const program = spawn(process.execPath, [path(file), ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const said = [];
  for (const output of [program.stdout, program.stderr]) output.on('data', (text) => said.push(text));
  const timer = killAfter && setTimeout(() => program.kill('SIGKILL'), killAfter * 1000);
  const [code, killed] = await once(program, 'close');
  clearTimeout(timer);
  return { after: Math.round(performance.now() - from) / 1000, killed: Boolean(killed), gotIt: code === 0, said: Buffer.concat(said).toString() };
}

/** Buys a page that nobody has bought before with a program that is killed on the way, and started again until the page is there. */
async function crash({ name, args, env }, number, killAfter) {
  const page = `?${name}=${number}`;
  paid.set(page, new Set());
  const buy = (...how) => run([...args, shop.url + page], env, ...how);
  const first = await buy(killAfter);
  let starts = 1;
  for (let { gotIt } = first; !gotIt; starts++) {
    const next = await buy();
    if (!next.gotIt && starts === 6) throw new Error(`${name} does not get its page: ${next.said}`);
    ({ gotIt } = next);
  }
  while (atWork) await seconds(0.1); // the shop goes on with what a program has asked for that is gone by now
  return { killed: first.killed, after: first.after, starts, paid: [...paid.get(page)] };
}

const chain = new Chain();
const buyers = [
  { name: 'official', what: 'The official x402 client with an ordinary account', account: ordinary.publicKey(), had: '10000', args: ['./try/ordinary.js'], env: { ACCOUNT_SECRET: ordinary.secret() } },
  { name: 'quasar', what: 'Quasar', account: wallet.account, had: '100', args: ['./quasar.js', 'pay'], env: { QUASAR_HOME: home } },
];
const crashAll = async (buyer) => {
  const crashes = [], over = []; // before its moment had come, so that it was no crash
  for (let i = 0, tries = 1; i < TIMES; tries++) {
    const { killed, ...one } = await crash(buyer, tries, ((i + 0.5) / TIMES) * LAST);
    if (!killed) {
      over.push(one);
      continue;
    }
    crashes.push(one);
    i++;
    console.log(`  ${buyer.name.padEnd(8)}  killed after ${one.after.toFixed(2)} s, then the page came. Payments for it: ${one.paid.length}`);
  }
  // Nothing of this has to be believed: every payment is on the ledger, and nothing else has left the account.
  const hashes = [...crashes, ...over].flatMap((one) => one.paid);
  for (const hash of hashes) {
    const { status } = await settled(chain.server, hash, Infinity, seconds);
    if (status !== 'SUCCESS') throw new Error(`${hash}: ${status}`);
  }
  const left = await chain.read(token, 'balance', address(buyer.account));
  if (left !== units(buyer.had) - units(PRICE) * BigInt(hashes.length)) throw new Error(`${buyer.account} has ${formatAmount(left, 7)} XLM left after ${hashes.length} payments`);
  const { what, account, had } = buyer;
  return { what, account, link: `${TESTNET.explorer}/${wallet.account === account ? 'contract' : 'account'}/${account}`, had, left: formatAmount(left, 7), crashes, over };
};

const startedAt = new Date().toISOString();
console.log(`Killing each buyer at ${TIMES} moments, from 0 to ${LAST} seconds after its start`);
const results = await Promise.all(buyers.map(crashAll));
shop.server.close();
await writeJson(path('./evidence/crashes.json'), { network: 'testnet', startedAt, endedAt: new Date().toISOString(), price: PRICE, seller: seller.publicKey(), seconds: LAST, results });
for (const { what, crashes } of results) {
  const twice = crashes.filter((one) => one.paid.length > 1).length;
  console.log(`\n${what}\n  ${crashes.length} crashes, ${twice} pages paid for more than once`);
}
