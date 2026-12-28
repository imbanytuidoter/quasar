// The owner's panel: a page on this computer for setting the agent's limits without the command line.
//
// It can sign with the owner key, so it answers only to whoever saw the link in the terminal: the
// link carries a secret, new on every start, that each request has to repeat. The secret is after
// the # of the link, a part browsers never send anywhere.
import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { WrongPassword } from './store.js';

const FONT = '@fontsource-variable/golos-text/files/golos-text-latin-wght-normal.woff2';
const page = (name) => fileURLToPath(new URL(`../panel/${name}`, import.meta.url));
const FILES = new Map([
  ['/', [page('index.html'), 'text/html; charset=utf-8']],
  ['/panel.css', [page('panel.css'), 'text/css; charset=utf-8']],
  ['/panel.js', [page('panel.js'), 'text/javascript; charset=utf-8']],
  ['/amounts.js', [page('../js/amounts.js'), 'text/javascript; charset=utf-8']],
  ['/wire.webp', [page('wire.webp'), 'image/webp']],
  ['/icon.png', [page('icon.png'), 'image/png']],
  ['/logo.svg', [page('logo.svg'), 'image/svg+xml']],
  ['/birds.webp', [page('birds.webp'), 'image/webp']],
  ['/flight.webp', [page('flight.webp'), 'image/webp']],
  ['/golos.woff2', [fileURLToPath(import.meta.resolve(FONT)), 'font/woff2']],
]);
const HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; " +
    "form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

class NoPassword extends Error {}

function same(a = '', b) {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * @param {object} options
 * @param {(askPassword: () => Promise<string>) => Promise<import('./wallet.js').Wallet>} options.open
 * @param {string} options.secret what every request has to know
 * @param {string} options.host where the panel is served, `127.0.0.1:<port>`
 * @param {object} options.connect the settings that connect an agent to this account
 */
export function createPanel({ open, secret, host, connect }) {
  /** The wallet as `password` opens it. Without one it can be looked at. */
  const opened = (password) => open(async () => password || Promise.reject(new NoPassword('the owner key is locked')));

  let previous = Promise.resolve();
  /** One owner call at a time: they share the fee payer's turn on the network and the wallet's file. */
  const inTurn = (work) => {
    const mine = previous.then(work);
    previous = mine.catch(() => {});
    return mine;
  };
  const change = (act) => async (c) => {
    const body = await c.req.json();
    return c.json(await inTurn(async () => act(await opened(body.password), body)));
  };

  return new Hono()
    // A web site can point its own name at 127.0.0.1, but it cannot hide that name from this check.
    .use(async (c, next) => {
      if (c.req.header('host') !== host) return c.text('not here', 403);
      await next();
      for (const [name, value] of Object.entries(HEADERS)) c.header(name, value);
    })
    .use('/api/*', async (c, next) => (same(c.req.header('authorization'), `Bearer ${secret}`) ? next() : c.json({ error: 'open the link from the terminal' }, 401)))
    .use('/api/*', bodyLimit({ maxSize: 10_000, onError: (c) => c.json({ error: 'this is too long' }, 413) }))
    .get('/api/account', async (c) => {
      const wallet = await opened();
      const [status, ownerKey] = await Promise.all([wallet.status(), wallet.ownerKey()]);
      return c.json({ ...status, ownerKey, connect });
    })
    // On their own, as they take the network server longer than all the rest, and some servers cannot list them at all.
    .get('/api/payments', async (c) => c.json(await (await opened()).history(Number(c.req.query('ledger')) || undefined)))
    .post('/api/price', async (c) => c.json(await (await opened()).price((await c.req.json()).url)))
    .post('/api/dismiss', async (c) => {
      await (await opened()).dismiss((await c.req.json()).page);
      return c.json({});
    })
    .post('/api/allow', change((wallet, { target, perDay, token, perPayment, days, keepEnd, payee }) =>
      wallet.allow(target, perDay, { token, perPayment, days, keepEnd, payee })))
    .post('/api/block', change((wallet, { to, token }) => wallet.block(to, token)))
    .post('/api/agent-key/replace', change((wallet) => wallet.replaceAgentKey()))
    .post('/api/agent-key/remove', change((wallet) => wallet.removeAgentKey()))
    .post('/api/renew', change((wallet) => wallet.renew()))
    .get('*', async (c) => {
      const file = FILES.get(c.req.path);
      if (!file) return c.notFound();
      return c.body(await readFile(file[0]), 200, { 'Content-Type': file[1] });
    })
    .onError((e, c) => {
      if (e instanceof NoPassword) return c.json({ error: e.message, password: 'needed' }, 403);
      if (e instanceof WrongPassword) return c.json({ error: 'wrong password', password: 'wrong' }, 403);
      return c.json({ error: e.message }, 400);
    });
}
