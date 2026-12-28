// The page that Quasar can be tried on, as a visitor sees it, in a browser without a window. What is behind it answers as the test says.
// Where there is no browser these tests are skipped.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdaptorServer } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { buildSite } from '../try/build.js';
import { openBrowser } from './browser.js';
import { SELLER, at, folder } from './helpers.js';

const site = await mkdtemp(join(tmpdir(), 'quasar-site-'));
after(() => rm(site, { recursive: true, force: true }));
const browser = await openBrowser();
after(() => browser?.close());
if (browser) await buildSite(site, fileURLToPath(new URL('fixtures/world.js', import.meta.url)));
const watch = (name, look) => test(name, { skip: !browser && 'there is no browser here' }, look);

/** The page, and what comes `next` of each call. */
async function visit(t, size) {
  const view = await browser.page(await at(t, createAdaptorServer({ fetch: new Hono().use(serveStatic({ root: site })).fetch })), size);
  await view.until(() => globalThis.prepare);
  return { ...view, next: (name, ...answers) => view.look((name, answers) => globalThis.prepare(name, ...answers), name, answers) };
}
/** The same, once the account is open. */
async function opened(t, size) {
  const view = await visit(t, size);
  await view.next('open', {});
  await view.press('Open an account');
  await view.until(() => document.getElementById('panel').contentDocument.body?.dataset.state === 'open');
  return view;
}
const HASH = 'ab12cd34'.repeat(8);
const TX = `https://stellar.expert/explorer/testnet/tx/${HASH}`;
const OVER_LIMIT = { refused: true, told: ["refused: this would go over today's limit for this service (OverDailyLimit)", 'Only the owner can change this. Leave a request with ask_owner.'] };
const PAID = { refused: false, told: ['HTTP 200\n<b>the page</b>', `Paid 0.25 XLM to ${SELLER}: ${TX}`, 'Another call pays again.'] };
const FOUND = { refused: false, told: [PAID.told[0], `${PAID.told[1]}\nAn earlier call did that at 2026-12-26 13:45 UTC, and ended without the page. Nothing was paid now.`] };
/** The buttons that stand out, of those that can be seen. */
const wanted = () => [...document.querySelectorAll('#side button:not(.quiet)')].filter((b) => b.checkVisibility()).map((b) => b.textContent);
const seen = (id) => document.getElementById(id).checkVisibility();
const under = (id) => document.getElementById(id).parentElement.querySelector('.said').innerText;
const links = (id) => [...document.getElementById(id).parentElement.querySelectorAll('.said a')].map((a) => [a.textContent, a.href]);

watch('the account is opened by a press, and by another one if that has failed', async (t) => {
  const view = await visit(t);
  await view.next('open', { error: 'the network cannot be reached', after: 'fail' }, {});
  await view.press('Open an account');
  await view.until(() => document.getElementById('step').textContent === 'Creating the account' && document.getElementById('open').disabled);
  await view.look(() => globalThis.fail());
  await view.until(() => document.getElementById('step').textContent === 'the network cannot be reached');
  await view.press('Try again');
  await view.until(() => document.getElementById('world').checkVisibility() && !document.getElementById('start').checkVisibility());
});

watch('without its code the page says after a while what it needs, and with it nothing', async (t) => {
  const saysAt = (time) => {
    const step = document.getElementById('step');
    for (const words of step.getAnimations({ subtree: true })) words.currentTime = time;
    return step.innerText;
  };
  const file = await browser.page(new URL('../try/index.html', import.meta.url).href);
  await file.until(() => document.getElementById('step') && document.readyState === 'complete');
  assert.equal(await file.look(saysAt, 3_000), '');
  assert.match(await file.look(saysAt, 5_000), /needs JavaScript and a web server[^]*npm run try/);
  const view = await visit(t);
  assert.equal(await view.look(saysAt, 5_000), '');
});

watch('the real page runs, and nothing in it is refused by its own security policy', async (t) => {
  const real = await folder(t);
  await buildSite(real);
  const page = await readFile(join(real, 'index.html'), 'utf8');
  await writeFile(join(real, 'index.html'), page.replace('<script', '<script src="listen.js"></script><script'));
  await writeFile(join(real, 'listen.js'), "refused = []; document.addEventListener('securitypolicyviolation', (e) => refused.push(`${e.effectiveDirective} ${e.blockedURI}`));");
  const view = await browser.page(await at(t, createAdaptorServer({ fetch: new Hono().use(serveStatic({ root: real })).fetch })));
  await view.until(() => document.getElementById('open')?.disabled === false);
  for (const host of ['soroban-testnet', 'friendbot', 'horizon-testnet']) assert.ok(page.includes(` https://${host}.stellar.org`), `it has to ask ${host}`);
  const answer = await view.look(() => new Promise((answers, fails) => {
    const agent = new Worker('js/agent.js', { type: 'module' });
    agent.onerror = () => fails(new Error('the program of the agent does not start'));
    agent.onmessage = ({ data }) => answers(data);
    agent.postMessage({ id: 1, name: 'mcp', args: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] });
  }));
  assert.match(JSON.stringify(answer), /"result":\{\}/, 'the agent answers');
  assert.deepEqual(await view.look(() => globalThis.refused), []);
});

/** The buttons that stand out once the page has got `value` from what `button` asks for. */
async function leadsTo(view, button, name, value) {
  await view.next(name, { value });
  await view.press(button);
  await view.until(() => !document.getElementById('buy').disabled);
  return view.look(wanted);
}
/** The owner decides something in the panel. */
const decides = (view, what) => view.look((what) => document.getElementById('panel').contentWindow.fetch(`/api/${what}`, { method: 'POST', headers: {} }).then(() => {}), what);

watch('the button that stands out leads through the story: a crash after the payment, the page all the same, a thief', async (t) => {
  const view = await opened(t);
  assert.deepEqual(await view.look(wanted), ['Buy the page and kill the agent']);
  assert.deepEqual([await view.look(seen, 'again'), await view.look(seen, 'ask')], [false, false], 'no agent has died yet, and there is nothing to ask for');
  await decides(view, 'allow');
  assert.deepEqual(await view.look(wanted), ['Buy the page and kill the agent'], 'other limits change nothing in it');
  assert.deepEqual(await leadsTo(view, 'Buy the page and kill the agent', 'buyAndDie', undefined), ['Start the agent again']);
  assert.match(await view.look(under, 'die'), /The shop has the money/);
  const unknown = 'an earlier call at 2026-12-26 13:45 UTC ended without the page, and the network does not say whether it has paid 0.25 XLM. Nothing was paid now, and the same call asks again';
  assert.deepEqual(await leadsTo(view, 'Start the agent again', 'buy', { refused: true, told: [unknown] }), ['Start the agent again'], 'no owner can help with that');
  assert.match(await view.look(under, 'again'), /^The agent is told:/, 'no page has come');
  await view.look(() => document.getElementById('again').focus());
  assert.deepEqual(await leadsTo(view, 'Start the agent again', 'buy', FOUND), ['Now rob the agent']);
  assert.deepEqual(await view.look(() => [document.getElementById('again').disabled, document.activeElement.id]), [true, 'rob'], 'nobody has been killed since');
  assert.match(await view.look(under, 'again'), /^The page is here, and nothing was paid for it a second time\.[^]*Paid 0\.25 XLM/);
  await view.press('Now rob the agent');
  assert.deepEqual(await view.look(wanted), ['Send yourself 50 XLM']);
});

watch('what the limits do not allow leads to the owner, who has the last word', async (t) => {
  const view = await opened(t);
  const waits = { refused: false, waiting: true, told: ['Your request is waiting. Tell the owner to open the panel with this command: node "/quasar.js" panel', 'There the owner decides.'] };
  for (const [button, name] of [['Buy the page', 'buy'], ['Buy the page and kill the agent', 'buyAndDie']]) {
    assert.deepEqual(await leadsTo(view, button, name, OVER_LIMIT), ['Ask the owner for more']);
    assert.deepEqual(await leadsTo(view, 'Ask the owner for more', 'ask', waits), [], 'it is the turn of the owner');
    assert.match(await view.look(under, 'ask'), /^Now raise the daily limit in your panel, for example to 1 XLM\.[^]*Your request is waiting\. Tell the owner to open the panel\s+There the owner decides\.$/, 'nobody has to type a command here');
    await decides(view, 'allow');
    assert.deepEqual(await view.look(wanted), ['Buy the page']);
    assert.deepEqual(await Promise.all(['buy', 'die', 'ask'].map((id) => view.look(under, id))), ['', '', ''], 'that is over');
    assert.equal(await view.look(seen, 'ask'), false);
    assert.deepEqual(await leadsTo(view, 'Buy the page', 'buy', PAID), ['Buy the page and kill the agent']);
  }
  await leadsTo(view, 'Buy the page', 'buy', OVER_LIMIT);
  await leadsTo(view, 'Ask the owner for more', 'ask', waits);
  await decides(view, 'dismiss');
  assert.deepEqual(await view.look(wanted), ['Now rob the agent'], 'the agent can buy nothing more, a thief can still try');
});

watch('an agent can die as often as one likes, and whichever button brings the page, the story goes on', async (t) => {
  const view = await opened(t);
  const press = async (...asked) => [await leadsTo(view, ...asked), await view.look(seen, 'again')];
  assert.deepEqual(await press('Buy the page', 'buy', PAID), [['Buy the page and kill the agent'], false]);
  assert.deepEqual(await press('Buy the page and kill the agent', 'buyAndDie', undefined), [['Start the agent again'], true]);
  await decides(view, 'allow');
  assert.deepEqual([await view.look(wanted), await view.look(seen, 'again')], [['Start the agent again'], true], 'other limits do not bring it back');
  assert.match(await view.look(under, 'die'), /The shop has the money/);
  assert.deepEqual(await press('Buy the page', 'buy', FOUND), [['Now rob the agent'], false], 'this starts it as well');
  assert.match(await view.look(under, 'buy'), /^The page is here, and nothing was paid for it a second time/);
  await press('Buy the page and kill the agent', 'buyAndDie', undefined);
  assert.deepEqual(await press('Start the agent again', 'buy', FOUND), [['Now rob the agent'], true]);
  assert.deepEqual(await press('Buy the page and kill the agent', 'buyAndDie', undefined), [['Start the agent again'], true]);
  assert.equal(await view.look(under, 'again'), '', 'that was about the one before');
  // The first payment may have failed after all. Then the page is paid for now, and that is said as it is.
  await press('Start the agent again', 'buy', PAID);
  assert.match(await view.look(under, 'again'), /^The agent is told:/);
});

watch('what the agent is told is there word for word, with a link to the transaction', async (t) => {
  const view = await opened(t);
  await view.next('buy', { value: PAID });
  await view.press('Buy the page');
  await view.until(links, 'buy').then(() => view.until((id) => document.getElementById(id).parentElement.querySelector('.said a'), 'buy'));
  assert.deepEqual(await view.look(links, 'buy'), [['transaction ab12cd34', TX]]);
  const text = await view.look(under, 'buy');
  for (const part of ['HTTP 200\n<b>the page</b>', `Paid 0.25 XLM to ${SELLER.slice(0, 6)}...${SELLER.slice(-4)}: transaction ab12cd34`, 'Another call pays again.']) assert.ok(text.includes(part), text);
});

watch('a thief sees the transaction of each attempt, and trouble on the way is no refusal', async (t) => {
  const view = await opened(t);
  await view.press('Now rob the agent');
  assert.equal(await view.look(() => document.getElementById('key').innerText), 'SAGENTKEY');
  const attempt = async (button, id, answer) => {
    await view.next(id, answer);
    await view.press(button);
    return view.until(under, id);
  };
  assert.match(await attempt('Send yourself 50 XLM', 'send', { value: { allowed: false, hash: HASH, why: 'refused: not approved' } }), /^refused: not approved\. See the failed transaction$/i);
  assert.deepEqual(await view.look(links, 'send'), [['See the failed transaction', TX]]);
  assert.match(await attempt('Pay the shop 5 XLM at once', 'overpay', { value: { allowed: true, hash: HASH, paid: '5' } }), /^Paid 5 XLM to the shop/);
  assert.equal(await attempt('Raise the limit to 1,000 XLM', 'raise', { error: 'the network cannot be reached' }), 'the network cannot be reached');
  assert.deepEqual(await view.look(wanted), ['Raise the limit to 1,000 XLM'], 'it has not been tried yet');
  await decides(view, 'agent-key/replace');
  assert.deepEqual([await view.look(wanted), await view.look(under, 'send')], [['Send yourself 50 XLM'], ''], 'with a new key it all begins again');
});

watch('an answer and the button that makes sense next are both in sight', async (t) => {
  const view = await opened(t, { width: 1000, height: 560 });
  await leadsTo(view, 'Buy the page and kill the agent', 'buyAndDie', undefined);
  await view.next('buy', { value: FOUND });
  await view.press('Start the agent again');
  const [answer, next] = await view.until(() => {
    const [link, rob] = [document.querySelector('.said a'), document.getElementById('rob')];
    return link && !rob.disabled && [link, rob].map((e) => [e.getBoundingClientRect().top, e.getBoundingClientRect().bottom]);
  });
  assert.ok(answer[0] >= 0 && next[1] < 561, `${answer} ${next}`);
});

watch('nothing else can be pressed while one of them is at work', async (t) => {
  const view = await opened(t);
  await leadsTo(view, 'Buy the page and kill the agent', 'buyAndDie', undefined);
  await view.next('buy', { value: PAID, after: 'go' });
  await view.press('Buy the page');
  await view.until(() => document.getElementById('buy').textContent === 'Buying');
  const ready = () => view.look(() => [...document.querySelectorAll('#agent button')].filter((b) => !b.disabled).map((b) => b.id));
  assert.deepEqual(await ready(), []);
  await decides(view, 'allow');
  assert.deepEqual(await ready(), [], 'whatever the owner does meanwhile');
  await view.look(() => globalThis.go());
  await view.until(() => document.getElementById('buy').textContent === 'Buy the page' && !document.getElementById('ask').disabled);
});

watch('the panel is the real one, without what it says of a terminal, and it asks this page', async (t) => {
  const view = await opened(t);
  const seen = await view.look(() => {
    const { contentDocument: panel } = document.getElementById('panel');
    return { text: panel.body.innerText, asked: globalThis.asked[0] };
  });
  assert.match(seen.text, /100\s*XLM[^]*Services your agent may pay[^]*Agent key/);
  assert.doesNotMatch(seen.text, /terminal|node quasar|MCP/);
  assert.deepEqual(seen.asked, ['/api/account', 'Bearer SECRET']);
});

watch('the panel shows at once what the agent has done', async (t) => {
  const view = await opened(t);
  const looks = () => globalThis.asked.filter(([path]) => path === '/api/account').length;
  const before = await view.look(looks);
  await view.next('buy', { value: PAID });
  const pressed = Date.now();
  await view.press('Buy the page');
  await view.until((before) => globalThis.asked.filter(([path]) => path === '/api/account').length > before, before);
  assert.ok(Date.now() - pressed < 2000, 'by itself it looks every six seconds');
});

watch('on a phone the panel has a place of its own, and shows from afar that a request waits', async (t) => {
  const view = await opened(t, { width: 390, height: 844 });
  const panel = () => document.getElementById('panel').checkVisibility();
  assert.equal(await view.look(panel), false);
  await leadsTo(view, 'Buy the page', 'buy', OVER_LIMIT);
  await view.next('ask', { value: { refused: false, waiting: true, told: ['Your request is waiting'] } });
  await view.press('Ask the owner for more');
  const label = await view.until(() => [...document.querySelectorAll('#who label')].map((l) => l.innerText).find((words) => words.includes('(1)')));
  assert.equal(label, 'Your panel (1)');
  await view.look(() => document.querySelector('.said label').click());
  assert.equal(await view.look(panel), true, 'the text under the button leads there as well');
  assert.equal(await view.look(() => document.documentElement.scrollWidth), 390);
});
