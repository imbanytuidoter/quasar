// A Quasar account together with its keys on disk: everything the command line and the agent server do.
//
//   agent.json      account id, agent key, approved services, tokens used
//   requests/       what the agent asks the owner to approve, a file for each page
//   payments/       payments on their way, a file for each. With `keep` the page is put there too
//   owner.json      the ML-DSA seed and the key that pays network fees for owner calls, encrypted if
//                   the owner set a password. An agent process never reads it.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { MOST_DECIMALS, formatAmount, parseAmount, someOf } from './amounts.js';
import { asItCame, watched, written } from './answers.js';
import {
  Chain, MOST_EVENTS, PAYER, TESTNET, XLM as XLM_TOKEN, address, amount as units, bytes, call, friendbot, hashIn, isAddress, isContract, leaving,
  meaning, nothing, time,
} from './chain.js';
import { pageOf, plain } from './content.js';
import { AgentKey, OwnerKey } from './keys.js';
import { DAY_LEDGERS, asleep, lastDay, lifetime, renewal, unopened } from './lifetime.js';
import { LONGEST_BODY, leftBehind, nameOf, putDown, turn, unfinished } from './payments.js';
import { ASLEEP, BAD_SIGNATURE, NEEDS_LIMITS, PROBLEMS, Refused, UNOPENED } from './refusals.js';
import { LONGEST_PAGE, closeRequests, leaveRequest, openRequests } from './requests.js';
import { alone, currentOwner, nextOwner, readJson, readOwner, writeJson, writeOwner } from './store.js';
import { NoAnswer, firstOf, patiently, request, unlessCalledOff } from './web.js';
import { QuasarExactScheme } from '../x402/scheme.js';
import { NotPaid, paidFetch, pickUp, readPayment, readTerms, withPayment } from '../x402/agent.js';

const WASM = new URL('../wasm/quasar_account.wasm', import.meta.url);
const XLM = { token: XLM_TOKEN, symbol: 'XLM', decimals: 7 };
const USDC = { token: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA', symbol: 'USDC', decimals: 7 }; // Circle's
export const FIRST_DEPOSIT = parseAmount('100', XLM.decimals);
const LONGEST_SYMBOL = 12; // characters, as in Stellar's own assets
const TWICE = 'another init was running at the same time, look at what it made with: node quasar status';
const FILTER = 5; // contracts in one filter, and filters in one question
const LEAST_TIME = 15_000; // milliseconds that it takes to buy a page
const NAMED_WITHIN = 3_000; // milliseconds for the network to say what a token is called, when nothing else is waited for

/** Where the keys are kept: next to the program, but not in a folder that npm empties. */
export function homeOf(module) {
  const here = fileURLToPath(new URL('..', module));
  return join(here.split(sep).includes('node_modules') ? homedir() : here, '.quasar');
}
export const HOME = process.env.QUASAR_HOME || homeOf(import.meta.url);
const now = () => Math.floor(Date.now() / 1000);
const same = (a, b) => a.to === b.to && a.token === b.token;
const short = (address) => `${address.slice(0, 6)}...${address.slice(-4)}`;
/** An amount, if this is one: anybody can publish a contract that calls itself a token, and it may answer anything. */
const amountIn = (answer) => (typeof answer === 'bigint' && answer >= 0n ? answer : undefined);
class NoToken extends Error {}
const ended = ({ until }) => Boolean(until) && Number(until) <= now();
/** Whether these limits, up to this end, give no more than the approval does already. */
const noMore = ([perPayment, perDay], end, { per_payment, per_day, until }) => perPayment <= per_payment && perDay <= per_day && (!until || (end !== null && end <= until));
const minute = (unix) => `${new Date(Number(unix) * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** When an approval ends, in Unix time: in so many `days`, when the present one does, if that is still `keepEnd`, or never (null). */
export function endOf({ days, keepEnd }, present, from = now()) {
  if (keepEnd) {
    if (!present) throw new Error('the service is no longer approved, choose when the new approval ends');
    if (minute(present.until) !== keepEnd) throw new Error(`the approval does not end on ${keepEnd} any more. Look at it again, or choose another end`);
    return present.until;
  }
  if (days === undefined) return null;
  if (!/^[1-9]\d{0,4}$/.test(days)) throw new Error(`not a number of days: ${days}`);
  return BigInt(from + days * 86_400);
}

const builtIn = (token) => [XLM, USDC].find((t) => t.token === token);
/** The address of a token that is known by its name here, or whatever was given. */
export const tokenNamed = (name) => [XLM, USDC].find((t) => t.symbol === name)?.token ?? name;

/** Every token the account has dealt in, and the two it may be sent at any time. They outlive the approvals: the money is still there. */
const tokensOf = ({ tokens, services }) => [...new Set([XLM.token, USDC.token, ...tokens, ...services.map((s) => s.token)])];
const withToken = (data, token) => ({ ...data, tokens: [...new Set([...data.tokens, token])] });
const withService = (data, { url, to, token }) => ({
  ...withToken(data, token), services: [...data.services.filter((s) => !same(s, { to, token })), { url, to, token }],
});

/** What agent.json says, or undefined without one. The agent's side can write it too, so what is no address there is passed over. */
async function readAgent(home) {
  const file = join(home, 'agent.json');
  const damaged = (why) => new Error(`${why}. Move it away, then the owner key brings the account back: node quasar init, with --owner-key <file> if that is somewhere else`);
  const data = await readJson(file).catch((e) => Promise.reject(e.cause instanceof SyntaxError ? damaged(e.message) : e));
  if (data === undefined) return undefined;
  const { account, agentSecret, nextAgentSecret, services, tokens } = data ?? {};
  if (!isContract(account)) throw damaged(`no account in ${file}`);
  const list = (value) => (Array.isArray(value) ? value : []);
  const secret = (value) => (StrKey.isValidEd25519SecretSeed(value) ? value : undefined);
  return {
    account,
    agentSecret: secret(agentSecret),
    nextAgentSecret: secret(nextAgentSecret),
    services: list(services).filter((s) => isAddress(s?.to) && isContract(s.token)).map(({ url, to, token }) => ({ url: pageOf(url), to, token })),
    tokens: list(tokens).filter(isContract),
  };
}

/** Submits the steps of a renewal one after another, and tells how the last one went. */
async function submit(chain, steps) {
  let last;
  for (const { operation, touches } of steps) last = await chain.change(operation, { touches });
  return last;
}

export class Wallet {
  #home;
  #agentFile;
  #ownerFile;
  #data;
  #askPassword;

  constructor({ home, ownerFile, data, askPassword }) {
    this.#home = home;
    this.#agentFile = join(home, 'agent.json');
    this.#ownerFile = ownerFile ?? join(home, 'owner.json');
    this.#data = data;
    this.#askPassword = askPassword ?? (() => Promise.reject(new Error('the owner key is locked with a password')));
    this.chain = new Chain();
  }

  get account() {
    return this.#data.account;
  }

  /** `askPassword` is called when an owner call needs a locked owner key. */
  static async open({ home = HOME, ownerFile, askPassword } = {}) {
    const data = await readAgent(home);
    if (!data) throw new Error(`no account in ${home} yet, run: node quasar init`);
    return new Wallet({ home, ownerFile, data, askPassword });
  }

  /**
   * New keys, a new account on testnet and 100 test XLM in it. The owner key is locked if `newPassword` gives a password.
   * An owner key that has an account already gets that one back, without an agent key.
   */
  static async create({ home = HOME, ownerFile, onStep = () => {}, askPassword, newPassword } = {}) {
    if (await readAgent(home)) throw new Error(`there is already an account in ${home}`);
    const wallet = new Wallet({ home, ownerFile, askPassword });
    const { account: before } = (await readJson(wallet.#ownerFile)) ?? {};
    if (before) {
      await wallet.#begin({ account: before });
      onStep('This owner key has an account already, and here it is again. For a new one choose another file with --owner-key');
      onStep('The agent needs a new key: node quasar agent-key replace');
      onStep('What was approved before still is, but the list here does not show it until the agent pays it or you approve it again. You can block it all the same');
      return wallet;
    }
    // Saved before anything is deployed, and reused if an earlier attempt stopped half way.
    let owner = await readOwner(wallet.#ownerFile, wallet.#askPassword);
    if (!owner) {
      owner = { seed: new OwnerKey().seed, feeSecret: Keypair.random().secret(), password: await newPassword?.() };
      await alone(wallet.#ownerFile, async () => {
        if (await readJson(wallet.#ownerFile)) throw new Error(TWICE);
        await writeOwner(wallet.#ownerFile, owner);
      });
    }
    const fees = Keypair.fromSecret(owner.feeSecret);
    const chain = wallet.chain.paidBy(fees);
    const agent = new AgentKey();

    onStep('Getting test XLM for network fees');
    await friendbot(fees.publicKey());
    onStep('Creating the account');
    const account = await chain.create(await readFile(WASM), bytes(new OwnerKey(owner.seed).publicKey), bytes(agent.publicKey));
    onStep('Putting 100 test XLM in it');
    await chain.change(call(XLM.token, 'transfer', address(fees.publicKey()), address(account), units(FIRST_DEPOSIT)), { as: PAYER });
    // Only a finished account is saved, so that after a failure `init` can simply be run again.
    await wallet.#begin({ account, agentSecret: agent.secret });
    await writeOwner(wallet.#ownerFile, { ...owner, account });
    await wallet.#payAhead(chain, XLM.token).catch(() => {}); // or the first approval does it
    return wallet;
  }

  // Agent: reads and pays with agent.json alone.

  /**
   * As of one ledger: balances, how long the account stays active, and for every approval its limits
   * and what is left today. Only what the contract approves is listed, whatever agent.json says.
   * `activeUntil` is the day when the first thing still in use falls asleep, null if the account already has.
   * A service that is `asleep` alone cannot be paid either until the owner renews the account.
   * `anotherKeyCanPay` if the account has an agent key, but not the one in agent.json.
   */
  async status() {
    const { account, services } = this.#data;
    const ids = tokensOf(this.#data);
    const [tokens, { ledger, answers }, life, requests, lost] = await Promise.all([
      this.#tokens(),
      this.chain.readAll([
        [account, 'agent'],
        ...ids.map((id) => [id, 'balance', address(account)]),
        ...services.map((s) => [account, 'allowance', address(s.token), address(s.to)]),
      ]),
      lifetime(this.chain.server, account, services, ids),
      openRequests(this.#home),
      this.#unfinished(),
    ]);
    const [agentKey, ...rest] = answers;
    if (!agentKey) {
      throw new Error(`account ${account} is not on testnet, which is wiped a few times a year. For a new one move ${this.#home} away and run: node quasar init`);
    }
    const approvals = rest.slice(ids.length);
    const money = new Map(ids.map((id, i) => [id, rest[i]]));
    const approved = services
      .map((service, i) => ({ service, approval: approvals[i], left: life.approvals[i] }))
      .filter(({ approval }) => approval?.value)
      .map(({ service, approval, left }) => {
        const over = ended(approval.value);
        return { ...service, ...tokens.get(service.token), ...approval.value, left, ended: over, asleep: !over && asleep(approval, money.get(service.token)) };
      });
    const inForce = approved.filter((s) => !s.ended && !s.asleep);
    const inUse = (token) => token === XLM.token || approved.some((s) => s.token === token);
    const agentCanPay = Boolean(this.#knownAs(agentKey.value));
    return {
      network: 'Stellar testnet', account, explorer: `${TESTNET.explorer}/contract/${account}`, ledger,
      agentCanPay, anotherKeyCanPay: Boolean(agentKey.value) && !agentCanPay,
      activeUntil: life.ledgersLeft ? lastDay(Math.min(life.ledgersLeft, ...inForce.map((s) => s.left ?? Infinity))) : null,
      balances: [...tokens.values()]
        .map(({ symbol, token, decimals }) => ({ symbol, token, amount: formatAmount(amountIn(money.get(token)?.value) ?? 0n, decimals) }))
        .filter(({ token, amount }) => amount !== '0' || inUse(token)),
      services: approved.map((s) => ({
        service: s.url ?? s.to, to: s.to, token: s.token, symbol: s.symbol,
        perPayment: formatAmount(s.per_payment, s.decimals), perDay: formatAmount(s.per_day, s.decimals), leftToday: formatAmount(s.left_today, s.decimals),
        until: s.until ? minute(s.until) : null, ended: s.ended, asleep: s.asleep,
      })),
      // No limit in the contract holds this: it is only the sum of those above.
      perDayInAll: [...tokens.values()]
        .map(({ symbol, token, decimals }) => ({ symbol, amount: formatAmount(approved.filter((s) => s.token === token && !s.ended).reduce((sum, s) => sum + s.per_day, 0n), decimals) }))
        .filter(({ amount }) => amount !== '0'),
      requests,
      unfinished: lost,
    };
  }

  /** The last calls of the last 30 hours that ended after their payment was signed and before anybody had the page. */
  async #unfinished() {
    const all = await Promise.all((await unfinished(this.#home, this.account)).map(async ({ payment, at, url: page, method, body }) => {
      const { to, token, amount } = readPayment(payment) ?? {};
      if (!to) return undefined;
      const { symbol, decimals } = await this.#tokenNow(token);
      return { page, method, ...(body && { body }), amount: formatAmount(amount, decimals), symbol, to, at: minute(Date.parse(at) / 1000) };
    }));
    return all.filter(Boolean);
  }

  /**
   * `fetch` that pays with the agent key when the page asks, and not after `until`, when whoever called stops waiting.
   * If nobody reads the page to its end, because it breaks off, an error comes instead, `init.signal` calls it off or the program is
   * stopped, the next call for the same page gets what this one has paid for. Then nothing is paid, and `payment.earlier` says when it
   * was. If the service does not give the page for that, this call ends with an error that says so, and the one after it pays.
   * With `init.keep` reading is not enough. A page of up to 4 MB is then kept on disk too, until the caller says `payment.done()`, or
   * leaves it to the next call with `payment.done(false)`. Whoever gives the page to somebody that may not hear it says
   * `payment.answered()`: if this program ends within a minute, the next one can have it once more, and learns from
   * `payment.answeredAt` when that was. The error about an earlier payment has all this too.
   * `init.onPaying` is called when the payment is about to be sent. From then on calling it off saves no money. It gets a function that
   * tells other programs that nobody waits for the page any more, so that a call for it can have it. `init.onEarlier` is called when the
   * network is asked about an earlier payment, which can take a minute.
   */
  async fetch(url, init) {
    const payer = { account: this.account };
    const beforePaying = async ({ payTo: to, asset: token }) => {
      payer.key = (await this.#agentKey()) ?? new AgentKey(); // not before, as what an earlier call has paid for needs none
      // What was approved before `init` brought the account back is not on the list, and the owner has to see who can be paid.
      if (this.#data.services.some((s) => same(s, { to, token })) || !(await this.#approval(token, to)).value) return;
      await this.#save((data) => withService(data, { url: pageOf(url), to, token }));
    };
    return this.#pay(payer, url, init, (offers) => this.choose(offers), beforePaying);
  }

  /**
   * The same with the owner's post-quantum key, past every limit. What the page asks for is shown to `agree` as
   * `{price, symbol, to, token}`, and only if that says yes anything is signed. It is paid in `token`, or else in any there is enough of.
   */
  async payAsOwner(url, { token, agree, ...init } = {}) {
    const { as } = await this.#owner();
    const choose = async (offers) => {
      const fitting = offers.filter((o) => o.asset === (token ?? o.asset));
      if (fitting.length) return this.#pick(fitting, (o) => o.enough);
      const { asks, option } = await this.#otherwise(url, offers);
      throw new Error(`${asks}. Nothing was paid. To pay in that token add: ${option}`);
    };
    const beforePaying = async ({ amount, payTo: to, asset }, { symbol, decimals }) => {
      if (!(await agree({ price: formatAmount(BigInt(amount), decimals), symbol, to, token: asset }))) throw new Error('Nothing was paid');
      await this.#save((data) => withToken(data, asset));
    };
    return this.#pay(as, url, init, choose, beforePaying);
  }

  /**
   * `choose` picks one of the page's offers. `beforePaying` gets that one and its token before anything is signed: to put the token on
   * the list, as `history` would not show payments in it otherwise, and nothing is paid if it throws.
   */
  async #pay(payer, url, { until, signal, keep, onPaying, onEarlier, ...init } = {}, choose, beforePaying) {
    const scheme = new QuasarExactScheme(payer, this.chain, until);
    const name = await nameOf(this.account, url, init);
    const unpaid = (e) => Promise.reject(new NotPaid(`nothing was paid: ${e.message}`));
    const tooLate = () => until - Date.now() <= LEAST_TIME;
    const over = firstOf(signal, until && AbortSignal.timeout(Math.max(0, until - Date.now())));
    let sent;
    const leaveSent = () => sent?.leave(); // to the next call, even if it takes this one longer to find out what became of it
    over.addEventListener('abort', leaveSent, { once: true });
    const settled = () => over.removeEventListener('abort', leaveSent); // or all calls with one signal would stay in memory as long as that
    /** What whoever wants to `keep` a payment says when they are done with it. `more` is what the next call has to know then. */
    const ends = ({ said, drop, leave, answered }, more) => ({
      done: async (heard = true) => (heard ? drop() : leave()),
      answered: () => answered(more),
      answeredAt: said.answered && Date.parse(said.answered),
    });
    const given = async ({ response, payment }, record) => {
      const ended = async (bytes) => {
        settled();
        if (!keep) return record.drop();
        if (bytes !== undefined && !record.said.page) await record.add({ page: written(response, bytes), hash: payment.hash });
      };
      const broke = () => {
        settled();
        record.leave();
      };
      if (!response.ok) broke(); // an error is not the page, and perhaps nobody reads it
      return { response: response.ok ? await watched(response, ended, broke) : response, payment: { ...payment, ...ends(record) } };
    };
    const sending = async (payment) => {
      const { method = 'GET', body } = init;
      const asked = { url: pageOf(url), method: method.toUpperCase(), body: typeof body === 'string' && body.length <= LONGEST_BODY ? body : undefined };
      sent = await putDown(this.#home, name, { payment, account: this.account, ...asked }).catch(unpaid);
      onPaying?.(() => sent.add({ alone: true }));
    };
    let endTurn;
    let t; // read before paying: after it nothing may stand between the buyer and what has been paid for
    const chosen = async (offers) => {
      const offer = await choose(offers);
      t = await this.#token(offer.asset);
      await beforePaying(offer, t);
      const inTime = !tooLate();
      endTurn = await turn(over);
      if (inTime && tooLate()) throw new NotPaid('other payments came first, and that took the time of this call. Nothing was paid, make the same call again');
      return offer;
    };
    try {
      const inTime = !tooLate();
      for (const record of await unlessCalledOff(over, leftBehind(this.#home, name)).catch(unpaid)) {
        if (!record.said.page && !record.said.hash) onEarlier?.();
        const page = await this.#earlier(scheme, record, url, init, over).catch(async (e) => {
          // Where the money went is as good as the page, once it is heard. Who has called it off does not hear it.
          if (e.hash && !keep && !signal?.aborted) await record.drop();
          throw Object.assign(e, keep && e.hash && ends(record, { hash: e.hash }));
        });
        if (page) return await given(page, record);
      }
      if (inTime && tooLate()) throw new NotPaid('an earlier call for the same page came first, and that took the time of this one. Nothing was paid, make the same call again');
      const { response, payment } = await paidFetch(scheme, { choose: chosen, sending })(url, { ...init, signal: over });
      if (payment) return await given({ response, payment: { ...payment, amount: formatAmount(payment.amount, t.decimals), symbol: t.symbol } }, sent);
      settled();
      return { response, payment };
    } catch (e) {
      settled();
      if (e instanceof NotPaid) await sent?.drop();
      else leaveSent();
      throw e;
    } finally {
      endTurn?.();
    }
  }

  /** The page that an earlier call has paid for and nobody has got. Undefined if it has not paid. Until that is known, nothing more is paid. */
  async #earlier(scheme, { said, drop }, url, init, signal) {
    const payment = readPayment(said.payment);
    if (!payment) return void (await drop());
    const { to, token, amount, payload } = payment;
    const asked = withPayment({ ...init, ...(said.body && { body: said.body }) }, said.payment); // letter by letter, as the service may compare
    const [show, ask] = [asked, init].map((it) => (signal) => request(url, { ...it, signal }));
    const known = hashIn(said.hash);
    const { response, hash, down } = said.page || known
      ? { response: said.page && asItCame(said.page), hash: known }
      : await pickUp(scheme, payment, { at: said.at, show, ask, signal });
    if (hash === null && !response) return void (await drop());
    const { symbol, decimals } = await this.#tokenNow(token, AbortSignal.timeout(NAMED_WITHIN));
    const [sum, earlier] = [formatAmount(amount, decimals), minute(Date.parse(said.at) / 1000)];
    if (response) return { response, payment: { to, token, amount: sum, symbol, hash, earlier, landed: async () => hash ?? scheme.landed(payload, signal) } };
    const before = `an earlier call at ${earlier} ended without the page`;
    if (!hash) throw new Error(`${before}, and the network does not say whether it has paid ${sum} ${symbol} to ${to}. Nothing was paid now, and the same call asks again`);
    const paid = `${before}, after it had paid ${sum} ${symbol} to ${to}, transaction ${hash}`;
    if (down) throw new Error(`${paid}. The service does not work now, or not in time. Nothing more was paid, and the same call later asks for the page again`);
    throw Object.assign(new Error(`${paid}. The service does not give the page for that. One more call pays again`), { hash });
  }

  /** What a page costs and whether the agent could pay it now. Nothing is signed or paid. */
  async price(url, method) {
    return this.judge(await this.choose(await this.#terms(url, method)));
  }

  /** Asks the owner to approve a page, or higher limits for it. Changes nothing. `asked` is false if the agent may pay already. */
  async ask(url, reason, method) {
    const { canPay, code, reason: means, price, symbol, to, token } = await this.price(url, method);
    if (canPay) return { asked: false };
    const page = pageOf(url);
    if (page.length > LONGEST_PAGE) throw new Error(`this address is too long for the owner to read: ${page.length} characters, and ${LONGEST_PAGE} at most`);
    const problem = NEEDS_LIMITS.includes(code) ? undefined : means;
    await leaveRequest(this.#home, { page, reason, price, symbol, to, token, problem, method });
    return { asked: true, problem };
  }

  /** The offers on a page. How it has to be asked is known to an agent that has left a request for it. */
  async #terms(url, method) {
    const request = (await openRequests(this.#home)).find((r) => r.page === pageOf(url));
    return readTerms(url, method ?? request?.method);
  }

  /** What the token says to this payment, or null if it would do it. It does not know the rules of our contract. */
  #refusal({ payTo, asset, amount }) {
    const transfer = this.chain.read(asset, 'transfer', address(this.account), address(payTo), units(BigInt(amount)));
    return transfer.then(() => null, (e) => {
      if (e instanceof Refused) return e.problem;
      throw e;
    });
  }

  /** An offer under the rules of our contract and of the token, read ahead of time. When paying, both decide again. */
  async #weigh(offer) {
    const { payTo, asset, amount } = offer;
    const [t, agentKey, approval, money, first, refusal] = await Promise.all([
      this.#token(asset), this.chain.read(this.account, 'agent'), this.#approval(asset, payTo),
      this.chain.look(asset, 'balance', address(this.account)), unopened(this.chain.server, payTo, asset), this.#refusal(offer),
    ]);
    const [price, allowance] = [BigInt(amount), approval.value];
    const problem = !agentKey ? PROBLEMS[101]
      : !this.#knownAs(agentKey) ? BAD_SIGNATURE
      : !allowance ? PROBLEMS[103]
      : ended(allowance) ? PROBLEMS[104]
      : price > allowance.per_payment ? PROBLEMS[105]
      : price > allowance.left_today ? PROBLEMS[106]
      : asleep(approval, money) ? ASLEEP
      : refusal ?? (first ? UNOPENED : null);
    return { t, price, allowance, problem, enough: price <= (amountIn(money.value) ?? 0n) };
  }

  /** Whether the agent could pay an offer now, and if not, why. */
  async judge(offer) {
    const { t, price, allowance, problem } = await this.#weigh(offer);
    const terms = { price: formatAmount(price, t.decimals), symbol: t.symbol, to: offer.payTo, token: offer.asset };
    return problem
      ? { ...terms, canPay: false, code: problem.name, reason: problem.means }
      : { ...terms, canPay: true, leftToday: formatAmount(allowance.left_today, t.decimals) };
  }

  /** Which offer of a service to take: one the agent can pay now, or else an approved one, or else one there is money for. */
  choose(offers) {
    return this.#pick(offers, (o) => !o.problem, (o) => o.allowance, (o) => o.enough);
  }

  /** The first offer to fit the first of these wishes, or the second, and so on. */
  async #pick(offers, ...wishes) {
    if (offers.length === 1) return offers[0];
    const seen = await Promise.all(offers.map((o) => this.#weigh(o).catch((e) => {
      if (e instanceof NoAnswer) throw e;
      return null; // an offer in something that is no token
    })));
    for (const fits of wishes) {
      const i = seen.findIndex((o) => o && fits(o));
      if (i >= 0) return offers[i];
    }
    return offers[0];
  }

  /** Transfers out of the account over the day up to this ledger, or up to now, newest first. */
  async history(ledger) {
    const last = ledger ?? (await patiently(() => this.chain.server.getLatestLedger())).sequence;
    const tokens = await this.#tokens();
    const ids = [...tokens.keys()];
    const filters = Array.from({ length: Math.min(FILTER, Math.ceil(ids.length / FILTER)) }, (_, i) => ({
      type: 'contract', contractIds: ids.slice(i * FILTER, (i + 1) * FILTER), topics: leaving(address(this.account)),
    }));
    const found = [];
    // A server may remember less than a day, and what it forgets next may be gone before the question gets there.
    const { oldestLedger = 0 } = await this.chain.server.getHealth().catch(() => ({}));
    let page = { startLedger: Math.min(last, Math.max(last - DAY_LEDGERS, oldestLedger + 10)) };
    for (let i = 0; i < 20; i++) {
      const { events, cursor } = await patiently(() => this.chain.server.getEvents({ ...page, filters, limit: MOST_EVENTS }));
      found.push(...events.filter((e) => e.ledger <= last));
      // The cursor of a scanned range starts with its ledger in the top 32 bits.
      if (!cursor || (events.length < MOST_EVENTS && Number(BigInt(cursor.split('-')[0]) >> 32n) >= last)) break;
      page = { cursor };
    }
    return found.reverse().flatMap((e) => {
      const t = tokens.get(e.contractId.toString());
      const [value, payee] = [e.value, e.topic[2]].map(meaning);
      const amount = amountIn(value?.amount ?? value);
      const to = typeof payee === 'string' && payee.split(':').at(-1); // burnt: "CODE:ISSUER"
      if (amount === undefined || !isAddress(to)) return []; // not a payment, whatever the token calls it
      return { at: e.ledgerClosedAt, to, symbol: t.symbol, hash: e.txHash, amount: formatAmount(amount, t.decimals) };
    });
  }

  // Owner: every call below is signed with the ML-DSA key.

  /**
   * Approve a service: its address, or a paid page to read the address from. `perDay` is the daily
   * limit, in XLM unless `token` is another one, `perPayment` the limit of one payment, the same by
   * default, and after `days` it runs out.
   * With `payee`, only that address is approved, whatever the page says by now, and with `keepEnd` as well, until its
   * present approval ends. That has to be when the owner has seen it end, in the words of `status`.
   */
  async allow(target, perDay, { token = XLM.token, perPayment = perDay, days, keepEnd, payee } = {}) {
    const { decimals } = await this.#token(token);
    const limits = [perPayment, perDay].map((n) => someOf(n, decimals));
    if (limits[0] > limits[1]) throw new Error('one payment cannot be above the daily limit');
    const present = payee && (await this.#approval(token, payee)).value;
    const end = endOf({ days, keepEnd }, present);
    // To give less is possible at any time, whatever has become of the page.
    const service = await this.#service(present && noMore(limits, end, present) ? payee : target, token, payee);
    if (service.price && limits[0] < parseAmount(service.price, service.decimals)) {
      throw new Error(`${target} asks for ${service.price} ${service.symbol}, so with a limit of ${perPayment} a payment the agent could never pay it`);
    }
    const owner = await this.#owner();
    // On the list first and on the network second: whatever goes wrong in between, no approval is hidden from the owner.
    await this.#save((data) => withService(data, service));
    const tx = await this.#manage(owner, 'allow', address(service.token), address(service.to), ...limits.map(units), time(end));
    // The network has it now, and whatever goes wrong from here on, it must not look as if it had not.
    await Promise.allSettled([
      closeRequests(this.#home, (r) => r.page === service.url || same(r, service)),
      this.#payAhead(owner.chain, service.token),
    ]);
    return { ...service, ...tx };
  }

  /** Takes the agent's request for this page off the list without approving anything. */
  dismiss(page) {
    return closeRequests(this.#home, (r) => r.page === page);
  }

  /** Take a service's approval away. */
  async block(target, token) {
    const page = pageOf(target);
    const known = this.#data.services.filter((s) => (page ? s.url === page : s.to === target) && (!token || s.token === token));
    const services = known.length ? known : [await this.#service(target, token)];
    const [owner, tokens] = [await this.#owner(), await this.#tokens()];
    const done = [];
    for (const s of services) {
      done.push({ ...s, ...tokens.get(s.token), ...(await this.#manage(owner, 'block', address(s.token), address(s.to))) });
      // Blocked it is, whatever goes wrong from here on. It may stay on the list, as `status` shows only what the network
      // approves, and it has to if the owner has approved it again meanwhile in another window.
      const remove = (data) => ({ ...data, services: data.services.filter((o) => !same(o, s)) });
      await this.#approval(s.token, s.to).then(({ value }) => value || this.#save(remove)).catch(() => {});
    }
    return done;
  }

  /** Send money anywhere, with no limit. */
  async send(to, amount, token = XLM.token) {
    if (!isAddress(to)) throw new Error(`not a Stellar address: ${to}`);
    const t = await this.#token(token);
    const transfer = call(token, 'transfer', address(this.account), address(to), units(someOf(amount, t.decimals)));
    const { chain, as } = await this.#owner();
    await this.#save((data) => withToken(data, token)); // first, or a payment that nobody heard back from would not be in `history`
    const { hash } = await chain.change(transfer, { as });
    return { hash, symbol: t.symbol };
  }

  /** Give the agent a new key; the previous one stops working at once. */
  async replaceAgentKey() {
    const [owner, before, next] = [await this.#owner(), await this.#agentKey(), new AgentKey()];
    // Both are on disk until the network has the new one: a command can end at any moment.
    await this.#save((data) => ({ ...data, agentSecret: before?.secret, nextAgentSecret: next.secret }));
    const tx = await this.#manage(owner, 'set_agent', bytes(next.publicKey));
    await this.#save((data) => ({ ...data, agentSecret: next.secret, nextAgentSecret: undefined })).catch(() => {});
    return tx;
  }

  /** Leave the account with no agent key: only the owner can pay. */
  async removeAgentKey() {
    return this.#manage(await this.#owner(), 'set_agent', nothing);
  }

  /**
   * Replace the owner key itself. No key is ever thrown away: that the network has a new one is the word of one server,
   * and whenever a key is needed, the account says which of them counts.
   */
  async replaceOwnerKey() {
    const owner = await this.#owner();
    const { file, as: { key } } = owner;
    const next = nextOwner(file, key);
    await this.#saveOwner(file.password, (saved) => {
      if (saved.seed !== file.seed || saved.nextSeed !== file.nextSeed) throw new Error('another command is replacing the owner key, try again');
      const old = [saved.seed, saved.nextSeed, ...(saved.oldSeeds ?? [])].filter((s) => s && s !== key.seed && s !== next.seed);
      return { ...saved, seed: key.seed, nextSeed: next.seed, ...(old.length && { oldSeeds: old }) };
    });
    return this.#manage(owner, 'set_owner', bytes(next.publicKey), bytes(next.accept(this.account)));
  }

  /** Whether the owner key is here: `open`, `locked` with a password, or `missing`. */
  async ownerKey() {
    const file = this.#ours(await readJson(this.#ownerFile));
    return !file ? 'missing' : file.locked ? 'locked' : 'open';
  }

  /** Lock the owner key with a password, change the password, or take it off with an empty one. */
  async setOwnerPassword(newPassword) {
    const { password: old } = await this.#unlocked();
    const password = await newPassword();
    await this.#saveOwner(old, (saved) => ({ ...saved, password }));
    return { locked: Boolean(password) };
  }

  /** Pay the storage rent of the account, its money and every approval, so that all of it is active for 30 days. */
  async renew() {
    const { chain } = await this.#owner();
    const life = () => lifetime(this.chain.server, this.account, this.#data.services, tokensOf(this.#data));
    const { hash } = await submit(chain, renewal(await life()));
    return { hash, activeUntil: lastDay((await life()).ledgersLeft) };
  }

  /** Pay the rent of the money in one token, so that payments need not for 30 days. The contract's own calls see to the rest. */
  async #payAhead(chain, token) {
    const { money, archived } = await lifetime(this.chain.server, this.account, [], [token]);
    await submit(chain, renewal({ own: [], money, archived }));
  }

  /** The owner's file, unless it is of another account. Which one this is comes from agent.json, and the agent's side can write that. */
  #ours(file) {
    if (file?.account && file.account !== this.account) throw new Error(`${this.#ownerFile} is the owner key of another account, ${file.account}`);
    return file;
  }

  async #unlocked() {
    const file = this.#ours(await readOwner(this.#ownerFile, this.#askPassword));
    if (!file) throw new Error(`the owner key is not at ${this.#ownerFile}. If it is somewhere else, start with --owner-key <file>`);
    return file;
  }

  async #owner() {
    const file = await this.#unlocked();
    const key = currentOwner(file, await this.chain.read(this.account, 'owner'));
    return { file, chain: this.chain.paidBy(Keypair.fromSecret(file.feeSecret)), as: { account: this.account, key } };
  }

  /** The agent keys in agent.json: one, or two after a replacement that was cut short. */
  get #agentKeys() {
    return [this.#data.agentSecret, this.#data.nextAgentSecret].filter(Boolean).map((secret) => new AgentKey(secret));
  }

  /** The one of them that the account knows by its public key, if it knows any. */
  #knownAs(onChain) {
    return this.#agentKeys.find((key) => key.matches(onChain));
  }

  /** The key the agent pays with. Only between two of them the account has to be asked. */
  async #agentKey() {
    const keys = this.#agentKeys;
    return (keys.length > 1 && this.#knownAs(await this.chain.read(this.account, 'agent'))) || keys[0];
  }

  /** Calls one of the account's own functions, which only its owner may. */
  async #manage({ chain, as }, method, ...args) {
    const { hash } = await chain.change(call(this.account, method, ...args), { as });
    return { hash };
  }

  /** The approval of a service as the contract has it, or null, with the fee of looking at it. */
  #approval(token, to) {
    return this.chain.look(this.account, 'allowance', address(token), address(to));
  }

  /** Who is paid at a page is asked there every time: a name on the list may have been changed by the agent's side. */
  async #service(target, token, payee) {
    const page = pageOf(target);
    if (page) {
      const offers = await this.#terms(page).catch((e) => {
        throw payee ? new Error(`${e.message}. Limits can also be set for its address alone: ${payee}`) : e;
      });
      const offer = token ? offers.find((o) => o.asset === token && o.payTo === (payee ?? o.payTo)) : await this.choose(offers);
      if (!offer) {
        const { asks, option } = await this.#otherwise(target, offers, payee);
        throw new Error(`${asks}. Nothing was approved${payee ? '' : `. For limits in that token add: ${option}`}`); // in the panel there are no options
      }
      const t = await this.#token(offer.asset);
      return { url: page, to: offer.payTo, price: formatAmount(BigInt(offer.amount), t.decimals), ...t };
    }
    if (!isAddress(target)) throw new Error(`not a web address or a Stellar address: ${target}`);
    const service = { to: target, ...(await this.#token(token ?? XLM.token)) };
    return { ...this.#data.services.find((s) => same(s, service)), ...service };
  }

  /** What a page asks for when that is not what the owner had in mind, and the option for a command to take it. */
  async #otherwise(url, offers, payee) {
    const { price, symbol, to, token } = await this.judge(await this.choose(offers));
    return { asks: `${url} asks for ${price} ${symbol}, paid to ${payee && payee !== to ? 'another address, ' : ''}${to}`, option: `--token ${builtIn(token)?.symbol ?? token}` };
  }

  /** The name of a token and its decimals, as the network has them: with those in agent.json the agent's side could make an approval larger. */
  async #token(token) {
    if (builtIn(token)) return builtIn(token);
    const [symbol, decimals] = await Promise.all([this.chain.read(token, 'symbol'), this.chain.read(token, 'decimals')]);
    const counts = Number.isInteger(decimals) && decimals >= 0 && decimals <= MOST_DECIMALS;
    if (typeof symbol !== 'string' || !counts) throw new NoToken(`${token} is not a token`);
    // Any contract can call itself USDC, so the ends of its address go with the name.
    return { token, symbol: `${plain(symbol, LONGEST_SYMBOL)} (${short(token)})`, decimals };
  }

  /** The same for one that the account has used already. If nobody says what it is called, or not before `over`, it has nothing but its address. */
  #tokenNow(token, over) {
    return unlessCalledOff(over, this.#token(token)).catch((e) => {
      if (over || e instanceof NoToken || e instanceof Refused) return { token, symbol: short(token), decimals: 0 };
      throw e;
    });
  }

  /** All tokens of the account by their addresses. */
  async #tokens() {
    const known = await Promise.all(tokensOf(this.#data).map((token) => this.#tokenNow(token)));
    return new Map(known.map((t) => [t.token, t]));
  }

  /** The first agent.json of an account here. */
  #begin(data) {
    return this.#save((saved) => {
      if (saved) throw new Error(TWICE);
      return { ...data, services: [], tokens: [] };
    });
  }

  /** Changes agent.json as it is by now: another program may have saved something since this one read it. */
  #save(change) {
    return alone(this.#agentFile, async () => {
      this.#data = change((await readAgent(this.#home)) ?? this.#data);
      await writeJson(this.#agentFile, this.#data);
    });
  }

  /** The same for the owner's file, given the password it had. */
  #saveOwner(password, change) {
    return alone(this.#ownerFile, async () => writeOwner(this.#ownerFile, change(await readOwner(this.#ownerFile, async () => password ?? ''))));
  }
}
