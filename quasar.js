#!/usr/bin/env node
// The command line: node quasar <command>
import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { Keypair } from '@stellar/stellar-sdk';
import { HOME as home, Wallet, tokenNamed } from './js/wallet.js';
import { serveStdio, settings } from './js/mcp.js';
import { asArgument, visible } from './js/content.js';
import { createPanel } from './js/panel.js';
import { agrees, askPassword, isShort, newPassword } from './js/prompt.js';
import { readJson, writeJson } from './js/store.js';
import { TESTNET, XLM, friendbot, isAddress, isContract } from './js/chain.js';
import { MOST_DECIMALS, parseAmount } from './js/amounts.js';
import { NEEDS_LIMITS } from './js/refusals.js';
import { findFacilitator } from './x402/facilitator.js';
import { createService } from './x402/service.js';

const HELP = `Quasar: a wallet for AI agents that remembers what it paid for. Stellar testnet only.

Owner
  node quasar init                         create the account, with 100 test XLM in it, or bring back that of an owner key
  node quasar panel                        approve, limit and block services in the browser, connect an agent
  node quasar allow <page|address> <n>     let the agent pay this service up to n a day
  node quasar block <page|address>         stop paying it
  node quasar send <address> <n>           send money anywhere
  node quasar pay <page> --as-owner        pay for a page with your own key, past every limit
  node quasar agent-key replace|remove     cut off the agent's current key
  node quasar owner-key replace            move to a new owner key
  node quasar owner-key password           lock the owner key with a password, or change it
  node quasar renew                        keep the account active for 30 days from now

Agent
  node quasar price <page>                 what a page costs, and whether the agent may pay it
  node quasar pay <page>                   request a page and pay if it asks, but not twice for one that got lost
  node quasar ask <page> <why>             ask the owner to approve a page or raise its limits
  node quasar mcp                          serve the account to an AI agent over MCP

Anyone
  node quasar status                       balance, limits, what is left today
  node quasar history                      payments over the last day
  node quasar service                      run a paid page on this computer to try it with

Options
  --max <n>            for allow: the most for one payment, the daily limit by default
                       for pay --as-owner: pay up to so much without asking you
  --days <n>           for allow: how long the approval lasts, until blocked by default
  --token <C...>       a token other than XLM, or USDC for Circle's (allow, block, send, pay --as-owner)
  --owner-key <file>   where the owner key is kept, for example on a USB drive
  --no-password        for init and owner-key password: leave the owner key unlocked
  --price <n>          for service: 0.1 XLM by default
  --port <n>           for service, 8402 by default, and for panel, 8403

Environment
  QUASAR_HOME          folder with the keys and the memory of payments, now ${home}
  QUASAR_RPC_URL       Stellar RPC server, ${TESTNET.rpcUrl} by default
  QUASAR_PASSWORD      password of the owner key, for scripts; you are asked for it otherwise`;

function readArguments(options) {
  try {
    return parseArgs({ allowPositionals: true, options });
  } catch (e) {
    console.error(`${e.message.split('. ')[0]}\nSee: node quasar --help`);
    process.exit(1);
  }
}
const { values: flags, positionals } = readArguments({
  token: { type: 'string' },
  max: { type: 'string' },
  days: { type: 'string' },
  'owner-key': { type: 'string' },
  port: { type: 'string' },
  price: { type: 'string' },
  'as-owner': { type: 'boolean' },
  'no-password': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
});
const [command, ...args] = positionals;
// Strangers have a part in much of what is printed: names of tokens, addresses of pages, reasons of the agent.
const say = (text) => console.log(visible(text));
const tell = (text) => console.error(visible(text)); // beside the output
const done = (what, { hash }) => say(`${what}\n${TESTNET.explorer}/tx/${hash}`);

const place = { ownerFile: flags['owner-key'], askPassword };
const ownerFile = place.ownerFile ?? join(home, 'owner.json');
const open = () => Wallet.open(place);
const connect = settings();
/** What follows a refusal that goes away with other limits. */
const orWith = (code) => (NEEDS_LIMITS.includes(code) ? '\nThe owner can change that in the panel, or with: node quasar allow <page> <n>' : '');
const UNLOCKED = 'The owner key has no password, so an agent that can run commands on this computer could raise its own limits, and send all the money away. Lock it with: node quasar owner-key password';

/** What follows the name of a command. */
const WORDS = {
  allow: ['page or address', 'amount per day'], block: ['page or address'], send: ['address', 'amount'],
  'agent-key': ['replace or remove'], 'owner-key': ['replace or password'],
  price: ['page'], pay: ['page'], ask: ['page', 'why'],
};
/** The options that only some commands have. */
const ONLY_FOR = {
  max: ['allow', 'pay --as-owner'], days: ['allow'], token: ['allow', 'block', 'send', 'pay --as-owner'],
  'as-owner': ['pay'], 'no-password': ['init', 'owner-key password'], price: ['service'], port: ['service', 'panel'],
};

/** Turns down what a command would pass over: a limit typed at the wrong one would look as if it held. */
function check() {
  const words = WORDS[command] ?? [];
  if (args.length !== words.length) throw new Error(`usage: ${['node quasar', command, ...words.map((w) => `<${w}>`)].join(' ')}`);
  const names = [command, `${command} ${args[0]}`, flags['as-owner'] && `${command} --as-owner`];
  const stray = Object.keys(flags).find((f) => ONLY_FOR[f]?.some((name) => names.includes(name)) === false);
  if (stray) throw new Error(`--${stray} is only for: ${ONLY_FOR[stray].join(', ')}`);
  flags.token &&= tokenNamed(flags.token);
  if (flags.token && !isContract(flags.token)) throw new Error(`not the address of a token: ${flags.token}`);
}

/** Serves an app to this computer only. */
async function listen(app, standardPort) {
  const port = Number(flags.port ?? standardPort);
  if (!(Number.isInteger(port) && port > 0 && port < 65536)) throw new Error(`not a port: ${flags.port}`);
  await new Promise((ready, failed) => {
    serve({ fetch: app(port).fetch, port, hostname: '127.0.0.1' }, ready).on('error', (e) =>
      failed(e.code === 'EADDRINUSE' ? new Error(`port ${port} is busy, pick another with --port`) : e));
  });
  return `http://127.0.0.1:${port}`;
}

async function* forTerminal(parts) {
  const text = new TextDecoder();
  for await (const part of parts) yield visible(text.decode(part, { stream: true }));
  yield '\n';
}

/**
 * Prints a page: into a file or another program as it came, and in a terminal as text. If the output breaks, the rest of a page that
 * is `paid` is read all the same, for half a minute at most: the next call can only have one that has come to its end.
 */
async function print({ body }, paid) {
  const page = body?.values({ preventCancel: paid }) ?? [];
  try {
    await pipeline(page, ...(process.stdout.isTTY ? [forTerminal] : []), process.stdout, { end: false });
  } catch (e) {
    if (paid) await body?.pipeTo(new WritableStream(), { signal: AbortSignal.timeout(30_000) }).catch(() => {});
    throw e;
  }
}

/** No limit holds the owner's key back, so --max has to, or else the person who sees the price. */
function asOwner(url) {
  if (!flags.max && !process.stdin.isTTY) throw new Error('run this in a terminal to see the price first, or say with --max <n> how much it may be');
  const most = flags.max && parseAmount(flags.max, MOST_DECIMALS);
  const agree = ({ price, symbol, to }) => {
    const asks = `${url} asks for ${price} ${symbol}, paid to ${to}`;
    if (!flags.max) return agrees(visible(`${asks}. Pay it with your own key?`));
    if (parseAmount(price, MOST_DECIMALS) > most) throw new Error(`${asks}, and your --max is ${flags.max}. Nothing was paid`);
    return true;
  };
  return { agree, token: flags.token ?? (flags.max && XLM) };
}

/** The password for a new owner key. Whoever wants none has to say so: any program here could take all the money then. */
async function firstPassword() {
  const { QUASAR_PASSWORD: given } = process.env;
  if (flags['no-password']) return '';
  if (given && isShort(given)) throw new Error('the password in QUASAR_PASSWORD is too short, 8 characters at least');
  if (!given && !process.stdin.isTTY) throw new Error('the owner key needs a password: run this in a terminal, set QUASAR_PASSWORD, or go without one with --no-password');
  return given || newPassword();
}

const commands = {
  async init() {
    const wallet = await Wallet.create({ ...place, onStep: say, newPassword: firstPassword });
    say(`\nYour account: ${wallet.account}`);
    say(`${TESTNET.explorer}/contract/${wallet.account}`);
    say(`\nThe owner key is in ${ownerFile}`);
    say('Keep a copy: without this key nobody can move the money. Keep it away from the agent, which needs only agent.json.');
    if ((await wallet.ownerKey()) === 'open') say(UNLOCKED);
    say(`\nNext, approve services and connect an agent: node quasar panel${flags['owner-key'] ? ` --owner-key "${ownerFile}"` : ''}`);
  },

  async status() {
    const wallet = await open();
    const s = await wallet.status();
    say(`${s.account}\n${s.explorer}\n`);
    s.balances.forEach((b) => say(`Balance  ${b.amount} ${b.symbol}`));
    say(s.activeUntil ? `Active   until ${s.activeUntil}, extend with: node quasar renew` : '\nThe account is asleep and the agent cannot pay. Wake it with: node quasar renew');
    if (s.anotherKeyCanPay) say('\nThe account has an agent key that is not the one here. Whoever has it can pay, within the limits. Turn it off with: node quasar agent-key remove');
    else if (!s.agentCanPay) say('\nThe agent has no working key and cannot pay. Give it one with: node quasar agent-key replace');
    if (!s.services.length) say('\nNo approved service is on the list here. Approve one with: node quasar allow <page> <n>');
    s.requests.forEach((r) => {
      say(`\nThe agent asks to pay ${r.page}, ${r.price} ${r.symbol} a request${r.reason && `: "${r.reason}"`}`);
      const page = isAddress(r.token) && asArgument(r.page); // or the command to copy could be another one
      const token = r.token === XLM ? '' : ` --token ${r.token}`;
      if (r.problem) say(`  Not possible when it asked: ${r.problem}`);
      say(page ? `  Approve with: node quasar allow ${page} <n> --max <n> --days <n>${token}` : '  Approve it in the panel: node quasar panel');
    });
    s.unfinished.forEach((r) => {
      say(`\nA payment of ${r.amount} ${r.symbol} to ${r.to} was signed at ${r.at}, and nobody got the page: ${r.method} ${r.page}`);
      const page = r.method === 'GET' && asArgument(r.page);
      say(`  The same call finds out what became of it before anything more is paid${page ? `: node quasar pay ${page}` : ''}`);
    });
    s.services.forEach((r) => {
      const end = r.until ? `, ${r.ended ? 'ended' : 'until'} ${r.until}` : '';
      say(`\n${r.service}${r.service === r.to ? '' : `\n  paid to ${r.to}`}`); // the name is from agent.json, and the address is what counts
      say(`  ${r.leftToday} of ${r.perDay} ${r.symbol} left today, up to ${r.perPayment} a payment${end}`);
      if (r.asleep && s.activeUntil) say('  Asleep, wake it with: node quasar renew');
    });
    if (s.services.length > 1 && s.perDayInAll.length) say(`\nAll together up to ${s.perDayInAll.map((a) => `${a.amount} ${a.symbol}`).join(' and ')} a day`);
    // It may be out of reach for whoever asks, and it should be if that is the agent.
    const ownerKey = await wallet.ownerKey().catch((e) => say(`\n${e.message}`));
    if (ownerKey === 'open') say(`\n${UNLOCKED}`);
  },

  async allow(target, perDay) {
    const r = await (await open()).allow(target, perDay, { token: flags.token, perPayment: flags.max, days: flags.days });
    // All of it, also what was not said: it takes the place of whatever was approved before.
    const time = flags.days ? `for ${flags.days} ${flags.days === '1' ? 'day' : 'days'}` : 'until you block it';
    const terms = `up to ${perDay} ${r.symbol} a day, ${flags.max ?? perDay} in one payment, ${time}`;
    done(`The agent may pay ${r.to} ${terms}${r.price ? `. It asks ${r.price} ${r.symbol} a request` : ''}`, r);
  },

  async block(target) {
    for (const r of await (await open()).block(target, flags.token)) done(`The agent can no longer pay ${r.to} in ${r.symbol}`, r);
  },

  async send(to, amount) {
    const r = await (await open()).send(to, amount, flags.token);
    done(`Sent ${amount} ${r.symbol} to ${to}`, r);
  },

  async price(url) {
    const r = await (await open()).price(url);
    say(`${r.price} ${r.symbol} to ${r.to}`);
    say(r.canPay ? `The agent may pay it: ${r.leftToday} ${r.symbol} left today` : `The agent cannot pay it: ${r.reason}${orWith(r.code)}`);
  },

  async pay(url) {
    const wallet = await open();
    const own = flags['as-owner'];
    const onEarlier = () => tell('An earlier call ended without this page. Asking the network what became of its payment, which can take a minute');
    const init = { onEarlier, keep: true }; // the page stays on disk until it has been printed
    const { response, payment } = await (own ? wallet.payAsOwner(url, { ...asOwner(url), ...init }) : wallet.fetch(url, init)).catch(async (e) => {
      await e.done?.(); // it says where the money went, and that is about to be printed
      throw e;
    });
    const wrong = (what) => {
      tell(what);
      process.exitCode = 1;
    };
    // The page alone goes to the output, so that it can be kept in a file.
    const broke = await print(response, Boolean(payment)).catch((e) => e);
    await payment?.done(!broke && response.ok);
    if (broke) wrong(`The answer broke off: ${broke.message}`);
    if (!response.ok) wrong(`The page answered HTTP ${response.status}`);
    if (!payment) return;
    if (!payment.hash) tell('\nThe service gave no receipt. Asking the network, which can take a minute');
    const hash = payment.hash ?? (await payment.landed());
    const how = payment.earlier ? `, by an earlier call at ${payment.earlier}${payment.answeredAt ? '' : ' that ended without the page'}. Nothing was paid now` : own ? ', signed with your post-quantum key' : '';
    if (hash) tell(`\nPaid ${payment.amount} ${payment.symbol} to ${payment.to}${how}\n${TESTNET.explorer}/tx/${hash}`);
    else if (hash === null) tell('\nThe service did not take the payment, no money left the account');
    else tell('\nThe network does not answer, so the payment may have gone through. Look later: node quasar history');
  },

  async ask(url, why) {
    const { asked } = await (await open()).ask(url, why);
    say(asked ? 'The owner will see the request in the panel and in: node quasar status' : 'No need to ask: the agent may pay for it now');
  },

  async history() {
    const rows = await (await open()).history();
    if (!rows.length) say('No payments in the last day.');
    rows.forEach((r) => say(`${r.at}  ${r.amount} ${r.symbol} to ${r.to}\n  ${TESTNET.explorer}/tx/${r.hash}`));
  },

  async 'agent-key'(what) {
    if (what === 'replace') done('The agent has a new key, the old one no longer works', await (await open()).replaceAgentKey());
    else if (what === 'remove') done('The agent can no longer pay', await (await open()).removeAgentKey());
    else throw new Error('usage: node quasar agent-key replace|remove');
  },

  async 'owner-key'(what) {
    if (what === 'replace') {
      done('The account has a new owner key, the old one no longer works', await (await open()).replaceOwnerKey());
      say(`Keep a new copy of ${ownerFile}: an older one cannot move the money`);
    } else if (what === 'password') {
      const none = flags['no-password'];
      if (!none && !process.stdin.isTTY) throw new Error('run this in a terminal, the new password has to be typed');
      const { locked } = await (await open()).setOwnerPassword(none ? () => '' : newPassword);
      say(locked ? 'The owner key is locked. Without this password nobody can use it, you included.' : UNLOCKED);
    } else throw new Error('usage: node quasar owner-key replace|password');
  },

  async renew() {
    const r = await (await open()).renew();
    done(`The account is active until ${r.activeUntil}`, r);
  },

  async panel() {
    await open();
    const secret = randomBytes(32).toString('base64url');
    const openWith = (ask) => Wallet.open({ ...place, askPassword: ask });
    const url = await listen((port) => createPanel({ open: openWith, secret, host: `127.0.0.1:${port}`, connect }), 8403);
    say(`Open this link in your browser. It gives control of the account, so keep it to yourself:\n${url}/#${secret}\nStop with Ctrl+C`);
  },

  async mcp() {
    await open(); // no account yet is a mistake to report now, not on the first payment
    if (process.stdin.isTTY) console.error(`An agent's program starts this command by itself. Add this to its MCP settings:\n\n${JSON.stringify(connect, null, 2)}\n\nStop with Ctrl+C`);
    await serveStdio(open);
  },

  async service() {
    const price = flags.price ?? '0.1';
    const amount = parseAmount(price, 7);
    if (!amount) throw new Error('a price has to be above zero');
    const file = join(home, 'service.json');
    let seller = await readJson(file);
    if (!seller) {
      say('Opening an account for the seller');
      const keys = Keypair.random();
      await friendbot(keys.publicKey());
      seller = { address: keys.publicKey(), secret: keys.secret() };
      await writeJson(file, seller);
    }
    const { facilitator, name } = await findFacilitator({ tell: say });
    const url = await listen(() => createService({ payTo: seller.address, asset: XLM, amount, facilitator }), 8402);
    say(`Selling Stellar fee data for ${price} XLM at ${url}/fees\nPayments are settled by ${name}\nStop with Ctrl+C`);
  },
};

if (!command || flags.help) say(HELP);
else if (!Object.hasOwn(commands, command)) {
  console.error(`unknown command: ${command}\n\n${HELP}`);
  process.exitCode = 1;
} else {
  try {
    check();
    await commands[command](...args);
  } catch (e) {
    tell(`${e.message}${orWith(e.code)}`);
    process.exitCode = 1;
  }
}
