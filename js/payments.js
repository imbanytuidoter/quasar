// Payments on their way. Each is on disk from before it is sent until whoever asked for the page has it, and a page that has come is
// kept beside it. A program can be stopped in between. Then the next call for the same page finds the payment here, and gets the page
// or asks the network what became of the money, instead of paying a second time.
import { createHash, randomUUID } from 'node:crypto';
import { utimesSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pageOf } from './content.js';
import { LONGEST_PAGE } from './requests.js';
import { readJson, remove, writeJson } from './store.js';
import { seconds } from './web.js';

const KEPT = 108_000_000; // milliseconds: 30 hours, as a job that runs every night asks again after a day and some seconds
const ONCE_MORE = 60_000; // milliseconds, in which the same call may come from an agent that has not heard the answer
const BEAT = 500; // milliseconds from one sign of life to the next
const SILENCE = 3000; // milliseconds without one say that nobody is there
export const LONGEST_BODY = 10_000; // characters of a request that are kept with its payment, to ask the service for the very same
const LONGEST_TURN = 12_000; // milliseconds that a payment holds up the one after it. As a rule it takes half of that
const MOST_LISTED = 10; // calls without their page that the owner sees. Any program of the agent can write down more
const folder = (home) => join(home, 'payments');
/**
 * The calls that this program is at work on, by their files. As long as they are, it changes the time of the file, which is how
 * others know. The number of a program would not tell them: once it has been stopped, another one may get the same.
 */
const beats = new Map();

let line = Promise.resolve(); // until the payments before the next one are over
/**
 * Waits for the turn of a payment, and gives a function that ends it. Facilitators like the one at x402.org submit everything from one
 * account, and of two payments that come at the same moment they get one done. Whoever `signal` has called off needs no turn.
 */
export async function turn(signal) {
  const before = line;
  const { promise: ended, resolve: end } = Promise.withResolvers();
  line = before.then(() => ended);
  if (signal.aborted) end();
  signal.addEventListener('abort', end);
  await Promise.race([before, ended]);
  signal.removeEventListener('abort', end); // what has been sent is on its way, whoever waits for it
  setTimeout(end, LONGEST_TURN).unref();
  return end;
}

/** A JSON text in one spelling: a model that asks the same again may put the spaces, or the parts of an object, elsewhere. */
function spelled(text) {
  const inOrder = (_name, value, { source }) => {
    if (typeof value === 'number') return JSON.rawJSON(source); // digit by digit: two long ones can be the same number to JavaScript
    const isObject = value && typeof value === 'object' && !Array.isArray(value);
    return isObject ? Object.fromEntries(Object.keys(value).sort().map((name) => [name, value[name]])) : value;
  };
  try {
    return JSON.stringify(JSON.parse(text, inOrder));
  } catch {
    return text; // it is no JSON
  }
}

/**
 * Calls for the same thing have the same name, whatever is in their headers: an agent that tries again may write others.
 * `type` says what the body is, if it does not say so itself.
 */
export async function nameOf(account, url, { method = 'GET', body, type } = {}) {
  const asked = JSON.stringify([account, String(method).toUpperCase(), pageOf(url) ?? String(url)]);
  const sent = new Response(typeof body === 'string' && body.length <= LONGEST_BODY ? spelled(body) : body);
  const bytes = Buffer.from(await sent.arrayBuffer());
  const [, line] = /boundary=(.+)/.exec(type ?? sent.headers.get('content-type')) ?? []; // between the parts of a form, another one every time
  const same = line ? Buffer.from(bytes.toString('latin1').replaceAll(line, ''), 'latin1') : bytes;
  return createHash('sha256').update(asked).update(same).digest('hex');
}

/** Gives a file this time, at once: a sign of life that waits for its turn could come after the file has been left. */
const touch = (file, time) => {
  try {
    utimesSync(file, time, time);
  } catch {} // it is gone, or another program holds it
};
const beat = (file) => beats.has(file) || beats.set(file, setInterval(() => touch(file, new Date()), BEAT).unref());
/** When the last sign of life came: 0 if the file has been left to the next call, and undefined if it is gone. */
const signOf = (file) => stat(file).then((s) => s.mtimeMs, () => undefined);

const PAYMENT = /^[0-9a-f]{64}-[0-9a-f-]{36}\.json$/;
const DRAFT = /^[0-9a-f]{64}-[0-9a-f-]{36}\.json\.[0-9a-f-]{36}$/; // what `writeJson` had begun when its program was stopped
/** Files of our own. There may be others: the folder can be a link, even to where the owner key is, and those are not ours to clear away. */
const filesIn = async (home, kind = PAYMENT) => {
  const names = await readdir(folder(home)).catch((e) => (e.code === 'ENOENT' ? [] : Promise.reject(e)));
  return names.filter((name) => kind.test(name)).map((name) => join(folder(home), name));
};

/** What a file says, or undefined if no call can use it any more. */
async function read(file) {
  const said = await readJson(file).catch((e) => (e.cause instanceof SyntaxError ? undefined : Promise.reject(e)));
  const since = (time) => Date.now() - Date.parse(time);
  return since(said?.at) < KEPT && !(since(said.answered) > ONCE_MORE) ? said : undefined;
}

/**
 * What can be done with a file, and what it `said` when it was read. From the start it has:
 * - `at`, the time. After 30 hours the payment is forgotten.
 * - `payment`, what was signed. As long as there is nothing else to go by, the next call asks the network and the service about it.
 * - `body`, to ask the service for the very same, and `account`, `url` and `method`, for the owner to see which call it was.
 *
 * Added later, if it comes to that:
 * - `page`, once it has come. The next call gets it from here.
 * - `hash`, the transaction in which the money has left. With no `page` beside it there is none, and the next call is told so.
 * - `answered`, when somebody was given one of these and may not have heard. The next call gets it once more within a minute.
 * - `alone`: nobody waits for this purchase any more. The next call waits until it is over, and gets what it brings.
 *
 * The time of the file is the sign of life of the program that is at work on it, and 0 once it is left to the next call.
 */
function record(file, said) {
  let { answered } = said ?? {};
  let written = Promise.resolve();
  const stop = () => {
    clearInterval(beats.get(file));
    return beats.delete(file);
  };
  /** Adds to what the file says. If that fails, the next call has to ask the network, as it would have without. */
  const add = (more) => (written = written.then(async () => {
    const before = await readJson(file);
    if (before) await writeJson(file, { ...before, ...more }); // or another call has dropped it
    if (!beats.has(file)) touch(file, 0);
  }).catch(() => {}));
  /** Leaves it to the next call, which need not wait for a sign of life. */
  const leave = () => {
    if (stop()) touch(file, 0);
  };
  /** Takes it off the disk, as nobody needs it any more. If that fails, nobody has to wait for it at least. */
  const drop = () => written.then(() => remove(file)).then(() => void stop(), () => void add({ alone: false }));
  return {
    said, add, leave, drop,
    /**
     * Somebody has been given it, and may not have heard. As long as this program runs it is for nobody else, and if it is left within
     * a minute, the next call gets it once more. That is enough.
     */
    async answered(more) {
      if (answered) return drop();
      answered = new Date().toISOString();
      beat(file);
      await add({ ...more, answered, alone: false });
      setTimeout(drop, ONCE_MORE).unref();
    },
  };
}

/** Puts down a signed payment that is about to be sent, with whatever else is `said` of the call. */
export async function putDown(home, name, said) {
  const file = join(folder(home), `${name}-${randomUUID()}.json`);
  await writeJson(file, { at: new Date().toISOString(), ...said });
  beat(file);
  return record(file, said);
}

/** Waits for a sign of life from the program that is at work on a file. There is none if it has been stopped, or has left the file. */
async function nextSign(file) {
  const [last, since] = [await signOf(file), performance.now()]; // Date.now() can be set back meanwhile
  while (last && performance.now() - since < SILENCE) {
    await seconds(0.2);
    const sign = await signOf(file);
    if (sign !== last) return sign;
  }
  return undefined;
}

/**
 * Whether somebody who wants this for themself is at work on it. If its program is at work for nobody, as it goes on when the agent
 * is gone, this waits until that is over: the next one who asks is the one it is for.
 */
async function taken(file) {
  if (beats.has(file)) return true;
  while (await nextSign(file)) if (!(await readJson(file).catch(() => undefined))?.alone) return true;
  return false;
}

/** What earlier calls for the same thing have left behind. Whatever no call can use any more is cleared away. */
export async function leftBehind(home, name) {
  for (const draft of await filesIn(home, DRAFT)) if (Date.now() - (await signOf(draft)) > ONCE_MORE) await remove(draft).catch(() => {});
  const found = await Promise.all((await filesIn(home)).map(async (file) => {
    const ours = file.startsWith(join(folder(home), name));
    if (ours && (await taken(file))) return undefined;
    const said = ours ? await read(file) : await read(file).catch(() => true); // what others left cannot be read now, and need not be
    if (!said) await record(file).drop();
    return ours && said ? record(file, said) : undefined;
  }));
  return found.filter(Boolean);
}

/** Whether a file names a call as `putDown` does. Any program of the agent can write one, and the owner would read whatever it says. */
const namesACall = ({ url, method }) => Boolean(url) && pageOf(url) === url && url.length <= LONGEST_PAGE && /^[A-Z-]{1,20}$/.test(method);

/** What the last calls of an account say that have ended without anybody getting the page, newest first. */
export async function unfinished(home, account) {
  const all = await Promise.all((await filesIn(home).catch(() => [])).map(async (file) => {
    const perhaps = Date.now() - (await signOf(file)) < SILENCE;
    if (beats.has(file) || (perhaps && (await nextSign(file)))) return undefined; // somebody is at work on it
    const said = await read(file).catch(() => undefined);
    return said?.account === account && !said.answered && namesACall(said) ? said : undefined;
  }));
  return all.filter(Boolean).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, MOST_LISTED);
}
