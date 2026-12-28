// The page that Quasar can be tried on, with nothing behind it but what a test has prepared: for each call, what comes next.
import { show } from '../../try/page.js';

const prepared = {};
globalThis.prepare = (name, ...answers) => void (prepared[name] ??= []).push(...answers);
const next = (name) => async () => {
  const { error, value, after } = prepared[name]?.shift() ?? { error: `nothing is prepared for ${name}` };
  if (after) await new Promise((done) => (globalThis[after] = done));
  if (error) throw new Error(error);
  return value;
};

const XLM = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const account = {
  account: XLM, explorer: 'https://stellar.expert', ledger: 1, ownerKey: 'open', agentCanPay: true, activeUntil: '2027-01-25', services: [], requests: [], unfinished: [], perDayInAll: [],
  balances: [{ symbol: 'XLM', token: XLM, amount: '100' }],
};
globalThis.asked = []; // of the panel
const panel = {
  secret: 'SECRET',
  async ask(path, { headers } = {}) {
    globalThis.asked.push([path, headers.authorization]);
    return Response.json(path === '/api/account' ? account : path.startsWith('/api/payments') ? [] : { hash: 'a'.repeat(64) });
  },
};

show(async (onStep) => {
  onStep('Creating the account');
  await next('open')();
  return { buy: next('buy'), ask: next('ask'), buyAndDie: next('buyAndDie'), panel, thief: { secret: 'SAGENTKEY', attempt: (name) => next(name)() } };
});
