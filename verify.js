#!/usr/bin/env node
// `npm run verify`: compares the run in evidence/run.json with Stellar's public ledger, in a few seconds. Needs no key and sends nothing.
import { readFile } from 'node:fs/promises';
import { Chain } from './js/chain.js';
import { check } from './try/ledger.js';
import { accountsOf } from './x402/facilitator.js';

const at = (path) => new URL(path, import.meta.url);

try {
  const run = JSON.parse(await readFile(at('evidence/run.json'), 'utf8'));
  const facilitators = await accountsOf();
  if (!facilitators.length) console.log('x402.org does not say now which accounts are its own, so who submitted a payment is not told.');
  const found = await check(run, { chain: new Chain(), wasm: await readFile(at('wasm/quasar_account.wasm')), facilitators });
  console.log(`The run of ${run.startedAt.slice(0, 16).replace('T', ' ')} UTC, as it stands on Stellar testnet\n${run.accountLink}\n`);
  for (const { what, ok, seen } of found) console.log(`  ${ok ? 'ok' : 'NO'}  ${what}\n      ${seen}`);
  const good = found.filter(({ ok }) => ok).length;
  console.log(`\n${good} of ${found.length} are as recorded.`);
  if (good < found.length) throw new Error('testnet is wiped a few times a year. `npm run demo` makes a run of your own');
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
