#!/usr/bin/env node
// `npm run demo`: the whole product on Stellar testnet in about three minutes. Opens a fresh account and starts a paid service. The
// agent pays it through a stock x402 facilitator and is killed before the page comes. Started again, it gets the page and pays
// nothing. An ordinary account with the official x402 client goes through the same and pays twice, and with Quasar's memory of
// payments added to that client once. A second service cannot give a page again, and there the agent that is started again pays
// nothing either. After that a connection breaks, the contract refuses ten things it must refuse, and both keys are replaced.
// Writes evidence/run.json, where each of these has its transaction.
// Keys are generated for this run in a temporary folder and deleted with it.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import { serve } from '@hono/node-server';
import { decodePaymentResponseHeader } from '@x402/core/http';
import { formatAmount } from './js/amounts.js';
import { Wallet } from './js/wallet.js';
import { readJson, writeJson } from './js/store.js';
import { Chain, TESTNET, XLM as token, address, amount, bytes, call, friendbot, settled, time } from './js/chain.js';
import { AgentKey, OwnerKey } from './js/keys.js';
import { Refused } from './js/refusals.js';
import { patiently, seconds } from './js/web.js';
import { NotPaid } from './x402/agent.js';
import { findFacilitator } from './x402/facilitator.js';
import { createService } from './x402/service.js';
import { insist } from './try/insist.js';

const XLM = 10_000_000n;
const PRICE = XLM / 4n;
const [QUASAR, ORDINARY] = ['./quasar.js', './try/ordinary.js'].map((path) => fileURLToPath(new URL(path, import.meta.url)));
const home = await mkdtemp(join(tmpdir(), 'quasar-demo-'));
process.once('exit', () => rmSync(home, { recursive: true, force: true }));
process.once('SIGINT', () => process.exit(130)); // Ctrl+C, which would leave the keys behind
const run = { network: 'testnet', startedAt: new Date().toISOString(), done: [], refused: [] };
const servers = [];

const did = (what, { hash }, steps = run.done) => {
  if (!hash) throw new Error(`${what}: no transaction`);
  steps.push({ what, hash, link: `${TESTNET.explorer}/tx/${hash}` });
  console.log(`  ${steps === run.ordinary?.paid ? '--' : 'ok'}  ${what}\n      ${TESTNET.explorer}/tx/${hash}`);
};
const didNot = ({ what, code, hash, message }) => {
  const link = `${TESTNET.explorer}/tx/${hash}`;
  run.refused.push({ what, code, hash, link });
  console.log(`  no  ${what}\n      ${message}\n      ${link}`);
};
/** The error of an attempt that has to end with this refusal. */
const refusal = async (what, code, attempt) => {
  const e = await attempt.then(() => undefined, (error) => error);
  if (!(e instanceof Refused) || e.code !== code) throw new Error(`${what}: expected ${code}, got ${e?.message ?? 'success'}`);
  return e;
};
/** Paying again is safe once it is certain that nothing was paid. */
const pay = async (attempt, tries = 3) => {
  try {
    return await attempt();
  } catch (e) {
    if (!(e instanceof NotPaid) || tries === 1) throw e;
    console.log(`      ${e.message}`);
    return pay(attempt, tries - 1);
  }
};
const keysOnDisk = async () => {
  const [owner, agent] = await Promise.all(['owner.json', 'agent.json'].map((f) => readJson(join(home, f))));
  return { owner: new OwnerKey(owner.seed), fees: Keypair.fromSecret(owner.feeSecret), agent: new AgentKey(agent.agentSecret) };
};
/** Waits until the network says what is expected. The server asked may be a little behind. */
const comes = async (expected, look) => {
  for (let i = 0; ; i++) {
    const seen = await look();
    if (seen === expected) return;
    if (i === 10) throw new Error(`expected ${expected}, but the network says ${seen}`);
    await seconds(1);
  }
};

// Approvals end by the network's clock, and the one on this computer may be wrong.
const networkTime = async () => Number((await patiently(() => new Chain().server.getLatestLedger())).closeTime);
const DAY = 86_400; // seconds

try {
  const midnight = DAY - ((await networkTime()) % DAY);
  if (midnight < 300) {
    console.log(`Limits a day begin afresh at midnight UTC, which would spoil this run. It starts after that, in ${midnight + 10} seconds`);
    await seconds(midnight + 10);
  }

  console.log('1. Open an account, which takes about half a minute');
  const wallet = await Wallet.create({ home });
  run.account = wallet.account;
  run.accountLink = `${TESTNET.explorer}/contract/${wallet.account}`;
  console.log(`      ${run.accountLink}`);

  console.log('2. A paid service, and what the agent may pay there');
  const [seller, ordinary, remembering] = [Keypair.random().publicKey(), Keypair.random(), Keypair.random()];
  const thieves = Array.from({ length: 6 }, () => new Chain({ payer: Keypair.random() })); // with accounts of their own, to pay network fees from
  await Promise.all([seller, ...[ordinary, remembering, ...thieves.map((thief) => thief.payer)].map((keys) => keys.publicKey())].map((account) => friendbot(account)));
  const { facilitator, name } = await findFacilitator({
    tell: (line) => {
      run.facilitator = `${name}, and this computer for what that one did not get done`;
      console.log(`      ${line}`);
    },
  });
  run.facilitator = name;
  console.log(`      0.25 XLM a request. Payments are settled by ${name}`);
  let onSale; // what happens, once, as soon as a service has the money
  const service = (more) => new Promise((ready) => {
    const app = createService({ payTo: seller, asset: token, amount: PRICE, facilitator, ...more });
    const answer = async (request, { outgoing }) => {
      const page = await app.fetch(request);
      if (page.ok) {
        onSale?.(decodePaymentResponseHeader(page.headers.get('PAYMENT-RESPONSE')).transaction, outgoing);
        onSale = undefined;
      }
      return page;
    };
    servers.push(serve({ fetch: answer, port: 0, hostname: '127.0.0.1' }, ({ port }) => ready(`http://127.0.0.1:${port}/fees`)));
  });
  const [url, forgetful] = await Promise.all([service(), service({ identifiers: false })]);

  const { owner, fees, agent } = await keysOnDisk();
  const by = (key) => ({ as: { account: wallet.account, key } });
  const paying = (to, units, key = agent) => ({ key, service: { token, to }, operation: call(token, 'transfer', address(wallet.account), address(to), amount(units)) });
  const managing = (key, method, ...args) => ({ key, operation: call(wallet.account, method, ...args) });
  const approval = (to, limit, until) => ['allow', address(token), address(to), amount(limit), amount(limit), time(until)];
  /** Quasar tries every payment before it sends it, so it sends none of these. A thief would not care, so then each is sent all the same. */
  const mustRefuse = async (...attempts) => {
    const refused = await Promise.all(attempts.map(async ([what, code, { operation, key, service }, first], i) => {
      const { message } = await refusal(what, code, first?.() ?? thieves[i].change(operation, by(key)));
      const { hash } = await refusal(what, code, insist(thieves[i], operation, by(key).as, service));
      return { what, code, message, hash };
    }));
    refused.forEach(didNot);
  };

  await mustRefuse(['Agent pays a service that was not approved', 'NotApproved', paying(seller, PRICE), () => wallet.fetch(url)]);
  did('Owner approves the service: 1.5 XLM a day, 0.5 a payment, for 30 days', await wallet.allow(url, '1.5', { perPayment: '0.5', days: '30' }));
  const soon = BigInt(await networkTime()) + 25n;
  did('Owner approves another address for 25 seconds', await new Chain({ payer: fees }).change(managing(owner, ...approval(fees.publicKey(), XLM, soon)).operation, by(owner)));
  console.log('      It runs out before step 7, where a thief tries it');

  const buy = async (what, attempt = () => wallet.fetch(url)) => {
    const { response, payment } = await pay(attempt);
    console.log(`      ${JSON.stringify(await response.json())}`);
    did(what, payment);
  };
  const left = async (account) => formatAmount(await thieves[0].read(token, 'balance', address(account)), 7);
  /**
   * Starts a program that asks for the page at this address, and kills it as soon as the service has the money if it is to `crash`.
   * Gives the payment that the page has come for, if any, what the program has `said`, and how it ended.
   */
  const runProgram = async ([file, ...args], env, page, crash) => {
    const program = spawn(process.execPath, [file, ...args, page], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let hash;
    onSale = (paid) => {
      hash = paid;
      if (crash) program.kill('SIGKILL');
    };
    const said = [];
    const listen = async (input) => {
      for await (const line of createInterface({ input })) {
        if (!line) continue;
        said.push(line);
        console.log(`      ${line}`);
      }
    };
    const [[code, killed]] = await Promise.all([once(program, 'close'), listen(program.stdout), listen(program.stderr)]);
    onSale = undefined;
    return { hash, said: said.join('\n'), code, killed };
  };
  /** The same, and once more if nothing was paid. */
  const programBuys = async (program, env, page, crash = false) => {
    for (let tries = 1; tries <= 3; tries++) {
      const { hash, code, killed } = await runProgram(program, env, page, crash);
      if (hash && (crash ? killed : code === 0)) return { hash };
      if (hash) throw new Error(crash ? 'the program was not killed' : 'the program paid and got no page');
    }
    throw new Error('the program that buys the page could not pay');
  };
  const agentProgram = [[QUASAR, 'pay'], { QUASAR_HOME: home }];
  const CRASHED = '      The service has the money, and the agent is killed before the page comes\n      It starts again and makes the same call';

  console.log('3. The agent pays for the page and crashes');
  const { hash: crashed } = await programBuys(...agentProgram, url, true);
  console.log(CRASHED);
  const again = await programBuys(...agentProgram, url);
  if (again.hash !== crashed) throw new Error('the next call paid again');
  did('Agent is killed after paying. Started again, it gets the page for the same payment', again);
  await comes('99.75', () => left(wallet.account));
  console.log('      Of 100 XLM in the account 99.75 are left: one page, one payment');

  console.log('4. The same crash without Quasar: an ordinary account and the official x402 client');
  const holder = (keys) => ({ account: keys.publicKey(), accountLink: `${TESTNET.explorer}/account/${keys.publicKey()}`, paid: [] });
  const ordinaryProgram = [[ORDINARY], { ACCOUNT_SECRET: ordinary.secret() }, url];
  run.ordinary = holder(ordinary);
  did('An ordinary account pays, and the program is killed before the page comes', await programBuys(...ordinaryProgram, true), run.ordinary.paid);
  console.log('      It starts again and makes the same call');
  did('The program pays a second time for the page', await programBuys(...ordinaryProgram), run.ordinary.paid);
  await comes('9999.5', () => left(run.ordinary.account));
  console.log('      Of 10000 XLM in the account 9999.5 are left: one page, two payments');
  console.log("      Another ordinary account and the same program, with Quasar's memory of payments added to it");
  const rememberingProgram = [[ORDINARY], { ACCOUNT_SECRET: remembering.secret(), MEMORY: join(home, 'remembering') }, url];
  run.remembering = holder(remembering);
  const { hash: before } = await programBuys(...rememberingProgram, true);
  console.log('      It is killed before the page comes, starts again and makes the same call');
  const after = await programBuys(...rememberingProgram);
  if (after.hash !== before) throw new Error('the program with a memory paid again');
  did('With the memory the program gets the page for the same payment', after, run.remembering.paid);
  await comes('9999.75', () => left(run.remembering.account));
  console.log('      Of 10000 XLM in this account 9999.75 are left: one page, one payment');

  console.log('5. The same crash at a service that cannot give a page again, as most cannot');
  const lost = await programBuys(...agentProgram, forgetful, true);
  console.log(CRASHED);
  const { said } = await runProgram(...agentProgram, forgetful);
  if (!said.includes(lost.hash)) throw new Error('the next call does not say where the money went');
  did('Agent is killed after paying a service that cannot give the page again. Started again, it is told so and pays nothing', lost);
  await comes('99.5', () => left(wallet.account));
  console.log('      Of 100 XLM 99.5 are left now: two services, one payment to each');

  console.log('6. The agent pays as usual, and once more while the connection breaks');
  await buy('Agent pays over x402');
  onSale = (_, connection) => {
    connection.destroy();
    console.log('      The service has the money, and the connection breaks before the page comes');
  };
  await buy('Agent pays, the connection breaks, and the page comes for the same payment');

  console.log('7. A thief with the agent key');
  // The network finds nothing wrong with either of these, as there is enough left today for one of them.
  const both = await Promise.all(thieves.slice(0, 2).map(async (thief) =>
    [thief, await thief.prepare(paying(seller, XLM / 2n).operation, { ...by(agent), source: thief.payer.publicKey() })]));
  const ends = await Promise.allSettled(both.map(([thief, { tx }]) => thief.submit(tx)));
  did('Agent key pays the service all that is left today', ends.find((e) => e.value)?.value ?? {});
  const twice = ['Agent key pays the same a second time at the same moment', 'OverDailyLimit'];
  const { message, hash } = await refusal(...twice, Promise.all(ends.map(({ reason, value }) => value ?? Promise.reject(reason))));
  didNot({ what: twice[0], code: twice[1], message, hash });
  while ((await networkTime()) < Number(soon) + 6) await seconds(1); // one ledger more: the next server asked may be behind
  await mustRefuse(
    ['Agent pays above the daily limit', 'OverDailyLimit', paying(seller, PRICE), () => wallet.fetch(url)],
    ['Agent key pays more than one payment may be', 'OverPaymentLimit', paying(seller, XLM)],
    ['Agent key sends money to a stranger', 'NotApproved', paying(Keypair.random().publicKey(), XLM)],
    ['Agent key raises its own limit', 'NotAPayment', managing(agent, ...approval(seller, 1000n * XLM, soon + 9999n))],
    ['Agent key replaces itself', 'NotAPayment', managing(agent, 'set_agent', bytes(new AgentKey().publicKey))],
    ['Agent key pays after the approval has run out', 'Expired', paying(fees.publicKey(), 1n)],
  );
  did('Owner replaces the agent key', await wallet.replaceAgentKey());

  console.log('8. The owner key, which is post-quantum');
  await buy('Owner pays over x402 with ML-DSA', () => wallet.payAsOwner(url, { agree: ({ price }) => price === '0.25' }));
  did('Owner replaces the owner key', await wallet.replaceOwnerKey());
  await mustRefuse(
    ['Replaced agent key pays', 'BadSignature', paying(seller, 1n)],
    ['Replaced owner key pays', 'BadSignature', paying(seller, XLM, owner)],
  );
  did('Owner sends 10 XLM out with the new key', await wallet.send(seller, '10'));

  // That much has left the account and nothing else.
  await comes('10, 0.25, 0.5, 0.25, 0.25, 0.25, 0.25', async () => (await wallet.history()).map((p) => p.amount).join(', '));

  for (const step of run.done) {
    const { resultXdr } = await settled(thieves[0].server, step.hash, Infinity, seconds);
    step.feeXlm = Number(resultXdr.feeCharged) / Number(XLM);
  }
  run.finishedAt = new Date().toISOString();
  await writeJson(fileURLToPath(new URL('./evidence/run.json', import.meta.url)), run);
  const [first, second, remembered] = [...run.ordinary.paid, ...run.remembering.paid].map(({ link }) => link);
  const [page, none] = [crashed, lost.hash].map((hash) => `${TESTNET.explorer}/tx/${hash}`);
  console.log(`
Everything went as expected. Written to evidence/run.json

A program is killed right after it has paid. Started again, it makes the same call. In all it has paid
  with Quasar                      0.25 XLM  ${page}
    and where no page comes again  0.25 XLM  ${none}
  with the official x402 client    0.25 XLM  ${first}
                                   0.25 XLM  ${second}
    and Quasar's memory in it      0.25 XLM  ${remembered}`);
} catch (e) {
  console.error(`\nThe demo stopped: ${e.message}`);
  process.exitCode = 1;
} finally {
  servers.forEach((server) => server.close());
}
