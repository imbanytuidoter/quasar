// What a visitor sees: the buttons of the agent and those of a thief, and what comes of them. The panel beside them is the real one.
const EXPLORER = 'https://stellar.expert/explorer/testnet/tx';
const ATTEMPTS = ['send', 'overpay', 'raise', 'replace', 'spend'];
/** The button that makes sense next, by what has happened last. After a request it is the turn of the owner, in the panel. */
const NEXT = { opened: 'die', killed: 'again', found: 'rob', paid: 'die', refused: 'ask', asked: undefined, approved: 'buy', dismissed: 'rob' };

const $ = (id) => document.getElementById(id);
const tried = new Set(); // attempts of the thief
let last = 'opened';

function paragraph(className, ...children) {
  const p = document.createElement('p');
  p.className = className;
  p.append(...children);
  return p;
}
const link = (hash, text) => Object.assign(document.createElement('a'), { href: `${EXPLORER}/${hash}`, target: '_blank', rel: 'noopener', textContent: text });

const LONG = /https:\S+\/tx\/([0-9a-f]{64})|\b[GC][A-Z2-7]{55}\b/g;
/** A text of the product with links for the addresses of transactions, and with accounts cut short. */
function* readable(text) {
  let from = 0;
  for (const { 0: long, 1: hash, index } of text.matchAll(LONG)) {
    yield text.slice(from, index);
    yield hash ? link(hash, `transaction ${hash.slice(0, 8)}`) : `${long.slice(0, 6)}...${long.slice(-4)}`;
    from = index + long.length;
  }
  yield text.slice(from);
}

/** What the agent is told. What counts in it is the payment, if there is one, or else how it begins. */
function answer({ told }, main = Math.max(0, told.findIndex((part) => part.includes('/tx/')))) {
  return [paragraph('', 'The agent is told:'), ...told.map((part, n) => paragraph(n === main ? 'main' : '', ...readable(part)))];
}

const resultOf = (id) => $(id).parentElement.querySelector('.said');
const forget = (...ids) => ids.forEach((id) => resultOf(id).replaceChildren());

/** Lets the button stand out that makes sense next. Two are there only when they do: to start an agent that was killed, and to ask after a refusal. */
function suggest() {
  for (const [id, after] of [['again', 'killed'], ['ask', 'refused']]) $(id).parentElement.hidden = last !== after && !resultOf(id).hasChildNodes();
  if (last !== 'killed') $('again').disabled = true; // it would buy the page once more
  const next = [NEXT[last], ATTEMPTS.find((name) => !tried.has(name))];
  for (const button of $('side').querySelectorAll('button')) button.classList.toggle('quiet', !next.includes(button.id));
  $('waiting').textContent = last === 'asked' ? ' (1)' : '';
}

/** Has a button do its `work`, and puts what comes of it under the button. The others beside it wait. */
function press(id, work) {
  const button = $(id);
  const { textContent: label } = button;
  const section = button.closest('section');
  const beside = section.querySelectorAll('button');
  button.addEventListener('click', async () => {
    beside.forEach((b) => (b.disabled = true));
    button.textContent = button.dataset.doing;
    forget(id);
    resultOf(id).append(...await work().catch((e) => [paragraph('error', e.message)]));
    button.textContent = label;
    beside.forEach((b) => (b.disabled = false));
    suggest();
    const next = section.querySelector('button:not(.quiet)');
    if ([document.body, button].includes(document.activeElement)) (button.disabled ? next : button)?.focus({ preventScroll: true }); // it was lost with the button at rest
    for (const place of [next, button.parentElement]) place?.scrollIntoView({ block: 'nearest' });
    $('panel').contentDocument.dispatchEvent(new Event('visibilitychange')); // the panel looks at the account when its owner comes back to it
  });
}

/** After an attempt to buy. Only the owner can help with some refusals, and then the agent is told how to ask. */
function bought(outcome) {
  const says = (words) => outcome.told.some((part) => part.includes(words));
  if (!outcome.refused) last = ['killed', 'found'].includes(last) ? 'found' : 'paid';
  else if (says('ask_owner')) last = 'refused';
  if (outcome.refused || !says('Nothing was paid now')) return answer(outcome);
  return [paragraph('main', 'The page is here, and nothing was paid for it a second time.'), ...answer(outcome, -1)];
}

function wire(world) {
  press('buy', async () => bought(await world.buy()));
  press('ask', async () => {
    const outcome = await world.ask();
    if (!outcome.waiting) return answer(outcome);
    last = 'asked';
    const panel = Object.assign(document.createElement('label'), { htmlFor: 'see-panel', textContent: 'your panel' });
    const told = outcome.told.map((part) => part.replace(/ with this command: .*/, '')); // the panel is right here
    return [paragraph('main', 'Now raise the daily limit in ', panel, ', for example to 1 XLM.'), ...answer({ told }, -1)];
  });
  press('die', async () => {
    forget('again');
    const outcome = await world.buyAndDie();
    if (outcome) return bought(outcome);
    last = 'killed';
    return [paragraph('main', 'The shop has the money, and the agent is gone without the page.')];
  });
  press('again', async () => bought(await world.buy()));
  $('rob').addEventListener('click', () => document.querySelector('[value=thief]').click());

  $('key').textContent = world.thief.secret;
  suggest();
  for (const name of ATTEMPTS) {
    press(name, async () => {
      const { allowed, hash, paid, why } = await world.thief.attempt(name);
      tried.add(name);
      const what = allowed ? `Paid ${paid} XLM to the shop, as the limits allow.` : `${why}.`;
      return [paragraph('main', `${what} `, link(hash, allowed ? 'See the transaction' : 'See the failed transaction'))];
    });
  }

  /** What the owner decides in the panel ends a refusal or a request. It starts no agent, and changes nothing else here. */
  const decide = (as) => {
    if (!['refused', 'asked'].includes(last)) return;
    last = as;
    forget('buy', 'die', 'ask');
  };
  const decided = {
    '/api/allow': () => decide('approved'),
    '/api/dismiss': () => decide('dismissed'),
    '/api/agent-key/replace': () => (tried.clear(), forget(...ATTEMPTS)),
    '/api/agent-key/remove': () => (tried.clear(), forget(...ATTEMPTS)),
  };
  globalThis.askPanel = async (path, init) => {
    const response = await world.panel.ask(path, init);
    if (response.ok && decided[path]) {
      decided[path]();
      suggest();
    }
    return response;
  };
  $('panel').src = `panel/index.html#${world.panel.secret}`;
}

/** Makes the page work. `open` opens the world behind it, and tells of its steps. */
export function show(open) {
  const [button, step] = [$('open'), $('step')];
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      wire(await open((what) => (step.textContent = what)));
      $('start').hidden = true;
      $('world').hidden = false;
    } catch (e) {
      step.textContent = e.message;
      button.textContent = 'Try again';
      button.disabled = false;
    }
  });
  step.textContent = '';
  button.disabled = false;
}
