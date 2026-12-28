// The owner's panel in the browser. What it knows about services comes from strangers' pages, so
// everything is put on the page as text and never as markup.
import { MOST_DECIMALS, formatAmount, parseAmount } from './amounts.js';

const $ = (id) => document.getElementById(id);
const EXPLORER = 'https://stellar.expert/explorer/testnet';
const REFRESH_SECONDS = 6;
const HIDDEN_SECONDS = 60; // while the owner looks at something else
const FIRST_PAYMENTS = 8;

const TITLE = document.title;
const secret = location.hash.slice(1);
addEventListener('hashchange', () => location.reload()); // a panel that was started again has a new link that differs in nothing else
let password; // of the owner key, until the page is closed
let account; // with its services
let payments; // of the last day, once they have been read
let unread; // why they cannot be read now
let showAll = false;
let over; // why nothing more can be done on this page

// Talking to the program that opened this page

class Problem extends Error {
  constructor({ error, password }, status) {
    super(error || `HTTP ${status}`);
    this.password = password;
  }
}

/** Nobody is asked anything any more and the password is forgotten: at this address another program may answer next. */
function end(title, advice) {
  over = new Problem({ error: `${title}. ${advice}` });
  password = undefined;
  $('ask').close();
  close(title, advice);
  throw over;
}

function close(title, advice) {
  document.title = TITLE;
  document.body.dataset.state = 'closed';
  $('balance').textContent = title;
  $('today').textContent = advice;
}

async function ask(path, body, signal) {
  if (over) throw over;
  const headers = { authorization: `Bearer ${secret}`, 'content-type': 'application/json' };
  const response = await fetch(`/api/${path}`, { headers, signal, ...(body && { method: 'POST', body: JSON.stringify(body) }) }).catch((e) => {
    if (signal?.aborted) throw e;
    end('The panel is not running', 'Start it again: node quasar panel. If it still runs, reload this page');
  });
  if (response.status === 401) end('This link is out of date', 'Open the one that node quasar panel printed last');
  if (!response.ok) throw new Problem(await response.json().catch(() => ({})), response.status);
  return response.json();
}

/** An owner call. Asks for the password when the key is locked; undefined if the owner thinks better of it. */
async function sign(path, body = {}) {
  for (let hint = ''; ; ) {
    if (account.ownerKey === 'locked' && !password && !(password = await askPassword(hint))) return undefined;
    const tried = password;
    try {
      return await ask(path, { ...body, password: tried });
    } catch (e) {
      if (!e.password) throw e;
      hint = e.password === 'wrong' ? 'That is not the password' : '';
      if (password === tried) password = undefined; // or the right one has been typed meanwhile, for another call
      account.ownerKey = 'locked';
    }
  }
}

let question; // one at a time: whatever else needs the password waits for the same answer
const askPassword = (hint) => (question ??= showQuestion(hint).finally(() => (question = undefined)));

function showQuestion(hint) {
  const dialog = $('ask');
  $('password').value = '';
  $('ask-error').textContent = hint;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((done) => {
    dialog.addEventListener('close', () => {
      done(dialog.returnValue === 'ok' ? $('password').value : undefined);
      $('password').value = '';
    }, { once: true });
  });
}
$('ask-cancel').addEventListener('click', () => $('ask').close());

const pressed = new Map(); // the buttons at work, with what each said before

/** Runs an owner call from a button: shows that it is under way, then what came of it. */
async function press(button, doing, work, failed = say) {
  const mine = { label: pressed.get(button)?.label ?? button.textContent };
  pressed.set(button, mine);
  button.disabled = true;
  button.textContent = doing;
  try {
    return await work();
  } catch (e) {
    failed(e.message);
  } finally {
    // Pressed again meanwhile, it is still at work.
    if (pressed.get(button) === mine) {
      pressed.delete(button);
      button.disabled = false;
      button.textContent = mine.label;
    }
  }
}

let noteTimer;
function say(text, hash) {
  const note = $('note');
  const link = note.querySelector('a');
  note.querySelector('span').textContent = text;
  link.hidden = !hash;
  if (hash) link.href = `${EXPLORER}/tx/${hash}`;
  note.hidden = false;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => (note.hidden = true), 12_000);
}

// Words

const short = (address) => `${address.slice(0, 6)}...${address.slice(-4)}`;
const nameOf = ({ service }) => (URL.canParse(service) ? service.replace(/^https?:\/\//, '').replace(/\/$/, '') : short(service));
/** With the address, which is what counts: the name comes from a file that the agent's side can write. */
const fullNameOf = (s) => (s.service === s.to ? nameOf(s) : `${nameOf(s)} (${short(s.to)})`);
const keyOf = ({ to, token }) => `${to} ${token}`;
const day = (when) => new Date(when).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).replaceAll(' ', '\u00a0');
const time = (when) => new Date(when).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const moment = (utc) => new Date(`${utc.replace(' UTC', '').replace(' ', 'T')}Z`);

/** What the agent could still spend today, by token: what the limits leave, or the balance if there is less. */
function spendable({ balances, services }) {
  return balances
    .map(({ symbol, token, amount }) => {
      const left = services.filter((s) => s.token === token && open(s)).reduce((sum, s) => sum + parseAmount(s.leftToday, MOST_DECIMALS), 0n);
      const money = parseAmount(amount, MOST_DECIMALS);
      return { symbol, amount: left < money ? left : money };
    })
    .filter(({ amount }) => amount > 0n)
    .map(({ symbol, amount }) => `${formatAmount(amount, MOST_DECIMALS)}\u00a0${symbol}`)
    .join(' and ');
}

// The account

const open = (s) => account.activeUntil && (account.agentCanPay || account.anotherKeyCanPay) && !s.ended && !s.asleep;

function show() {
  if (over) return;
  const { balances, services, perDayInAll, requests, unfinished, agentCanPay, anotherKeyCanPay, activeUntil } = account;
  document.title = `${requests.length ? `(${requests.length}) ` : ''}${TITLE}`;
  $('explorer').textContent = `${short(account.account)} on testnet`;
  $('explorer').href = account.explorer;
  $('balance').textContent = balances.map((b) => `${b.amount}\u00a0${b.symbol}`).join(', ');

  const amounts = spendable(account);
  const who = anotherKeyCanPay ? 'A key that is not here' : 'Your agent';
  const on = agentCanPay || anotherKeyCanPay;
  // An account that `init` has brought back may have approved services that are not on the list.
  $('today').textContent = !activeUntil ? 'The account is asleep and the agent cannot pay' : !on ? 'Your agent cannot pay now'
    : amounts ? `${who} may spend ${amounts} more today` : services.length ? `${who} has nothing left to spend on the services below` : 'Approve a service, and your agent can pay it';

  $('key-state').textContent = anotherKeyCanPay ? 'The account has a key that is not the one here. Whoever has it can pay.'
    : agentCanPay ? 'The key is on. Replace it if it may have been copied.' : 'The agent has no working key and cannot pay.';
  if (!$('replace-key').disabled) $('replace-key').textContent = on ? 'Replace' : 'Turn on';
  $('remove-key').hidden = !on;
  const wake = services.some((s) => s.asleep) ? ' Extend it to wake the services that are asleep.' : '';
  $('active').textContent = activeUntil ? `Active until ${day(activeUntil)}.${wake}` : 'Asleep. Extend it to wake it up.';
  $('unlocked').hidden = account.ownerKey !== 'open';
  $('no-services').hidden = services.length > 0;
  $('in-all').hidden = services.length < 2 || !perDayInAll.length;
  $('in-all').textContent = `Together: ${perDayInAll.map((a) => `${a.amount}\u00a0${a.symbol}`).join(' and ')} a day`;
  showRequests(requests);
  showUnfinished(unfinished);
  showServices(services);
  const spent = balances.filter((b) => b.amount === '0').map((b) => b.token);
  showBirds(services.filter((s) => open(s) && s.leftToday !== '0' && !spent.includes(s.token)).map(keyOf));
  document.body.dataset.state = 'open';
}

function element(tag, className, ...children) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  e.append(...children);
  return e;
}

let moved = -Infinity; // when something came or went by itself, and what is below it got another place
/** A click that was on its way then would hit the button of something else. A key goes to the button it was meant for. */
addEventListener('click', (event) => {
  if (!event.detail || performance.now() - moved > 500) return;
  event.preventDefault();
  event.stopPropagation();
}, true);

/** Makes `rows` those of `wanted`, by key: `add` puts a new one on the page. What is there already stays, with the button that the owner is at. */
function settle(rows, wanted, add) {
  for (const [key, { item }] of rows) {
    if (wanted.has(key)) continue;
    item.remove();
    rows.delete(key);
    moved = performance.now();
  }
  for (const [key, what] of wanted) {
    if (rows.has(key)) continue;
    rows.set(key, add(what, key));
    moved = performance.now();
  }
}

// What the agent has asked for. The price is read again from the page before the owner approves anything.

const requestRows = new Map();
/** The newest comes first, and is on top. */
const showRequests = (requests) => settle(requestRows, new Map(requests.map((r) => [JSON.stringify(r), r]).reverse()), (r) => {
  const row = newRequest(r);
  $('requests').prepend(row.item);
  return row;
});

function newRequest(r) {
  const [limits, dismiss] = [element('button', '', 'Set limits'), element('button', 'quiet', 'Dismiss')];
  limits.type = dismiss.type = 'button';
  limits.addEventListener('click', () => answer(r));
  dismiss.addEventListener('click', () => press(dismiss, 'Dismissing', async () => {
    await ask('dismiss', { page: r.page });
    // It goes before the network has been asked again, and does not come back with a look that began earlier.
    account.requests = account.requests.filter(({ page }) => page !== r.page);
    showRequests(account.requests);
    shown = looks + 1;
    await refresh();
  }));
  const price = element('p', 'rules', `${r.price} ${r.symbol} a request`);
  if (r.problem) price.append(`. Not possible when it asked: ${r.problem}`);
  const text = element('div', '', element('p', 'name', `Your agent asks to pay ${nameOf({ service: r.page })}`), price);
  if (r.reason) text.append(element('q', '', r.reason));
  return { item: element('li', '', text, element('div', 'actions', limits, dismiss)) };
}

/** Who is paid there and how much is the page's own word, as if the owner had typed its address. The request may say anything. */
function answer({ page }) {
  openForm();
  $('target').value = page;
  $('approve').requestSubmit();
}

// Payments that brought no page. There is nothing for the owner to do: the agent's next call for the page takes care of it.

const unfinishedRows = new Map();
/** Two programs may have paid the same at the same time, so each has its number. */
const showUnfinished = (sent) => settle(unfinishedRows, new Map(sent.map((s, n) => [`${n} ${JSON.stringify(s)}`, s])), ({ page, amount, symbol, to, at }) => {
  const day = moment(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }); // where the owner is, like the time
  const sum = `${amount} ${symbol} to ${short(to)}, signed on ${day} at ${time(moment(at))}. When your agent asks for this page again, it looks for this payment before it pays anything.`;
  const item = element('li', '', element('div', '', element('p', 'name', `No page yet from ${nameOf({ service: page })}`), element('p', 'rules', sum)));
  $('unfinished').append(item);
  return { item };
});

const serviceRows = new Map();
function showServices(services) {
  settle(serviceRows, new Map(services.map((s) => [keyOf(s), s])), (_, key) => {
    const row = newService(key);
    $('services').append(row.item);
    return row;
  });
  for (const s of services) {
    const { name, payee, rules, left } = serviceRows.get(keyOf(s));
    name.textContent = nameOf(s);
    name.title = s.service;
    payee.textContent = `Paid to ${short(s.to)}`;
    payee.title = s.to;
    payee.hidden = s.service === s.to;
    const stopped = s.ended ? 'Ended' : s.asleep ? 'Asleep' : '';
    const until = s.until ? `, ${s.ended ? 'ended' : 'until'} ${day(moment(s.until))}` : '';
    rules.textContent = `${s.perDay} ${s.symbol} a day, ${s.perPayment} a payment${until}`;
    left.replaceChildren(...(stopped ? [stopped] : [`${s.leftToday} ${s.symbol}`, element('small', '', 'left today')]));
    left.classList.toggle('none', Boolean(stopped) || s.leftToday === '0');
  }
}

function newService(key) {
  const [name, payee, rules, left] = [element('p', 'name'), element('p', 'rules'), element('p', 'rules'), element('p', 'left')];
  const [change, block] = [element('button', 'quiet', 'Change'), element('button', 'quiet stop', 'Block')];
  change.type = block.type = 'button';
  const item = element('li', '', element('div', '', name, payee, rules), left, element('div', 'actions', change, block));
  const service = () => account.services.find((s) => keyOf(s) === key);
  change.addEventListener('click', () => openForm(service()));
  block.addEventListener('click', () => press(block, 'Blocking', async () => {
    const blocked = service();
    item.classList.add('leaving');
    try {
      const done = await sign('block', { to: blocked.to, token: blocked.token });
      if (done) await finished(`${fullNameOf(blocked)} is blocked.`, done[0].hash);
    } finally {
      item.classList.remove('leaving');
    }
  }));
  return { item, name, payee, rules, left };
}

let paymentsShown;
function showPayments() {
  const { services } = account;
  const known = payments ?? [];
  // Drawn again only when something is new, or the link under the owner's finger would vanish.
  const news = JSON.stringify([known, unread, showAll, services.map((s) => [s.to, s.service])]);
  if (news === paymentsShown) return;
  paymentsShown = news;
  const seen = showAll ? known : known.slice(0, FIRST_PAYMENTS);
  const names = new Map(services.filter((s) => s.service !== s.to).map((s) => [s.to, nameOf(s)]));
  $('payments').replaceChildren(...seen.map((p) => {
    const amount = element('a', '', `${p.amount} ${p.symbol}`);
    Object.assign(amount, { href: `${EXPLORER}/tx/${p.hash}`, target: '_blank', rel: 'noopener' });
    const payee = names.has(p.to) ? [element('b', '', `${names.get(p.to)} `), `(${short(p.to)})`] : [short(p.to)];
    return element('li', '', element('time', '', time(p.at)), element('span', '', ...payee), amount);
  }));
  $('no-payments').textContent = unread ? `${known.length ? 'Newer ones' : 'They'} cannot be read now: ${unread}` : 'None yet.';
  $('no-payments').hidden = known.length > 0 && !unread;
  $('all-payments').hidden = known.length <= seen.length;
  $('all-payments').textContent = `Show all ${known.length}`;
}
$('all-payments').addEventListener('click', () => {
  showAll = true;
  showPayments();
});

// The birds: one on the wire for every service the agent may pay now, seven at most

const spots = [...document.querySelectorAll('.bird')];
const FROM_THE_MIDDLE = [3, 2, 4, 1, 5, 0, 6];
const sitting = new Map(); // service -> its place on the wire
const calm = matchMedia('(prefers-reduced-motion: reduce)');
let firstLook = true;

function showBirds(keys) {
  for (const [key, spot] of sitting) {
    if (keys.includes(key)) continue;
    sitting.delete(key);
    spots[spot].classList.remove('here');
    fly(spots[spot], [[0, 0, 0], [9, -5, -14], [34, -22, -12], [78, -34, -4]]);
  }
  for (const key of keys) {
    if (sitting.has(key)) continue;
    const spot = FROM_THE_MIDDLE.find((n) => ![...sitting.values()].includes(n));
    if (spot === undefined) break;
    sitting.set(key, spot);
    const land = () => sitting.get(key) === spot && spots[spot].classList.add('here');
    if (firstLook) land();
    else fly(spots[spot], [[-74, -36, 8], [-30, -19, 12], [-8, -4, 6], [0, 0, -8]]).then(land);
  }
  firstLook = false;
}

/** Along these points, in hundredths of the picture's width from the bird's place, and tilted so many degrees. */
async function fly(place, points) {
  if (calm.matches) return;
  const bird = element('i', 'flight');
  const wire = place.parentElement;
  bird.style.left = `${(place.offsetLeft / wire.offsetWidth) * 100}%`;
  bird.style.top = `${(place.offsetTop / wire.offsetHeight) * 100}%`;
  wire.append(bird);
  const unit = wire.offsetWidth / 100;
  const arriving = points.at(-1)[0] === 0;
  const steps = points.map(([x, y, tilt]) => ({ transform: `translate(${x * unit}px, ${y * unit}px) rotate(${tilt}deg)` }));
  await bird.animate(steps, { duration: 1700, easing: arriving ? 'cubic-bezier(.2, .6, .3, 1)' : 'cubic-bezier(.5, 0, .8, .5)' }).finished;
  bird.remove();
}

// Approving a service, or changing the limits of one

let draft; // what the form is about: {target, payee, token, symbol, until}
let visit = new AbortController(); // of the owner to the form, until it turns to something else

/** What the form was asking is not wanted any more. An approval on its way goes on. */
function turn() {
  visit.abort();
  visit = new AbortController();
}

/** Offers to leave the end of an approval as it is. */
function offerToKeep(service) {
  $('days').querySelector('[value=keep]')?.remove();
  if (!service?.until || service.ended) return;
  const keep = new Option(`on ${day(moment(service.until))}`, 'keep');
  $('days').prepend(keep);
}

/** For a service that is approved already, with its present limits, or for any other. `target` is what the owner has typed for it, and `price` what that page asks. */
function openForm(service, target = service?.service, price) {
  turn();
  $('note').hidden = true; // or it would lie over the buttons
  $('approve').reset();
  offerToKeep(service);
  $('approve-error').textContent = '';
  $('approve').hidden = false;
  document.querySelector('.ask').hidden = Boolean(service);
  $('target').disabled = Boolean(service);
  $('approve-title').textContent = service ? `New limits for ${nameOf({ service: target })}` : 'Let the agent pay a new service';
  if (service) {
    const { to, token, symbol, until } = service;
    const [asks, perDay, perPayment, left] = [price ?? '0', service.perDay, service.perPayment, service.leftToday].map((sum) => parseAmount(sum, MOST_DECIMALS));
    const spent = asks > left && !service.ended ? perDay - left : 0n; // new limits do not change what counts as paid today
    const words = [`${price ? `${price} ${symbol} a request, paid` : 'Paid'} to ${to}`];
    if (service.service !== to && nameOf(service) !== nameOf({ service: target })) words.push(`That address is approved already, for ${nameOf(service)}`, 'These limits replace the present ones');
    if (spent) words.push(`The agent has spent ${formatAmount(spent, MOST_DECIMALS)} ${symbol} of the limit today`);
    setLimits({ target, payee: to, token, symbol, until }, `${words.join('. ')}${words.length > 1 ? '.' : ''}`);
    const enough = (limit, needed) => formatAmount(limit > needed ? limit : needed, MOST_DECIMALS);
    $('per-day').value = enough(perDay, spent + asks);
    $('per-payment').value = enough(perPayment, asks);
    $('days').value = !service.until ? '' : service.ended ? '30' : 'keep';
  } else {
    setLimits(null);
  }
}

function setLimits(next, offer) {
  draft = next;
  document.querySelector('.limits').hidden = !draft;
  $('submit').hidden = !draft;
  $('check').hidden = Boolean(draft);
  for (const id of ['per-day', 'per-payment']) $(id).required = Boolean(draft);
  if (draft) {
    $('offer').textContent = offer;
    $('offer').hidden = !offer;
    document.querySelectorAll('.unit').forEach((u) => (u.textContent = draft.symbol));
  }
  $(draft ? 'per-day' : 'target').focus();
  $('approve').scrollIntoView({ block: 'nearest' }); // the form has just grown
}

$('add').addEventListener('click', () => openForm());
$('cancel').addEventListener('click', () => {
  turn();
  $('approve').hidden = true;
});
$('target').addEventListener('input', () => {
  turn();
  if (draft) setLimits(null);
});

$('approve').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (draft && $('submit').disabled) return; // Enter gets here even while the approval is on its way
  $('approve-error').textContent = '';
  const { signal } = visit;
  const here = (message) => ($('approve-error').textContent = message);
  if (draft) return press($('submit'), 'Approving', approve, (message) => (signal.aborted ? say : here)(message));
  return press($('check'), 'Checking', check, (message) => signal.aborted || here(message));
});

async function check() {
  const target = $('target').value.trim();
  const isAddress = /^[GC][A-Z2-7]{55}$/.test(target);
  if (!isAddress && !(/^https?:\/\//.test(target) && URL.canParse(target))) throw new Error('Enter a web address that starts with http, or a Stellar address');
  const xlm = account.balances.find((b) => b.symbol === 'XLM');
  const { price, symbol, to, token } = isAddress ? { ...xlm, to: target } : await ask('price', { url: target }, visit.signal);
  const approved = account.services.find((s) => s.to === to && s.token === token);
  if (approved) return openForm(approved, target, price);
  setLimits({ target, payee: to, token, symbol }, isAddress ? 'Payments in XLM to this address.' : `${price} ${symbol} a request, paid to ${to}`);
  if (price) $('per-payment').value = price;
}

async function approve() {
  const { target, payee, token, symbol, until } = draft;
  const { signal } = visit;
  const end = $('days').value;
  const limits = { perDay: $('per-day').value.trim(), perPayment: $('per-payment').value.trim(), ...(end === 'keep' ? { keepEnd: until } : { days: end || undefined }) };
  $('cancel').disabled = true; // the network cannot be told to forget it
  const done = await sign('allow', { target, payee, token, ...limits }).finally(() => ($('cancel').disabled = false));
  if (!done) return;
  await finished(`The agent may pay ${nameOf({ service: target })} up to ${limits.perDay} ${symbol} a day.`, done.hash);
  if (!signal.aborted) $('approve').hidden = true;
}

// The two keys and the rent

const button = (id, doing, path, text) => $(id).addEventListener('click', () => press($(id), doing, async () => {
  const done = await sign(path);
  if (done) await finished(text, done.hash);
}).then(show));
button('replace-key', 'Replacing', 'agent-key/replace', 'The agent has a new key. The old one no longer works.');
button('remove-key', 'Turning off', 'agent-key/remove', 'The agent can no longer pay.');
button('renew', 'Extending', 'renew', 'The account is active for 30 days from now.');

const copy = (id, what, text, otherwise) => $(id).addEventListener('click', () => navigator.clipboard.writeText(what()).then(
  () => say(text),
  () => say(`The browser does not let this page copy. ${otherwise}`),
));
copy('copy', () => JSON.stringify(account.connect, null, 2), 'Copied. Paste into the MCP settings of your agent.', 'The settings are also in: node quasar mcp');
copy('copy-address', () => account.account, 'Copied. Whatever is sent there is in your account.', 'The address is also in: node quasar status');

/** Says what has been done once the page shows it too, or its old limits would be there to be changed again. */
async function finished(text, hash) {
  const late = new Promise((done) => setTimeout(done, 5000)); // it is done all the same, and the page goes on looking
  await Promise.race([refresh().catch(() => {}), late]);
  say(text, hash);
}

// Keeping up with the network

let looks = 0;
let shown = 0; // which of them is on the page
let seenAt; // when the network was asked last
async function refresh() {
  const mine = ++looks;
  seenAt = Date.now();
  const seen = await ask('account');
  if (mine < shown) return; // a later one is there already
  shown = mine;
  account = seen;
  show();
  if (payments) showPayments(); // by the names of the services as they are now
  listing ??= list().finally(() => (listing = undefined));
}

let listing; // one at a time: a server that cannot list payments takes a minute to say so
async function list() {
  try {
    payments = await ask(`payments?ledger=${account.ledger}`);
    unread = undefined;
  } catch (e) {
    unread = e.message;
  }
  if (!over) showPayments();
}

let next; // time to look
async function follow() {
  try {
    if (!document.hidden || !account || Date.now() - seenAt > HIDDEN_SECONDS * 1000) await refresh();
  } catch (e) {
    if (over) return;
    if (account) say(e.message);
    else close('The account cannot be read', e.message);
  }
  clearTimeout(next); // of another round, which has ended meanwhile
  next = setTimeout(follow, REFRESH_SECONDS * 1000);
}
follow();
document.addEventListener('visibilitychange', follow); // the owner has come back
