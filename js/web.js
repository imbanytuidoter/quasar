// Asking servers: saying which one did not answer, asking again when that may help, and not waiting for ever.
import { pageOf } from './content.js';

export const seconds = (n) => new Promise((done) => setTimeout(done, n * 1000));

/** There was no answer: nobody is there, the connection broke, or it took too long. */
export class NoAnswer extends Error {
  name = 'NoAnswer';
}

/** `fetch` that says who did not answer. */
export async function request(url, init) {
  if (!pageOf(url)) throw new Error(`not a web address: ${url}`);
  try {
    init?.signal?.throwIfAborted(); // with a form Node.js 24.14 would fail then, where nobody can catch it
    return await fetch(url, init);
  } catch (e) {
    if (e.name !== 'TimeoutError' && !e.cause) throw e; // nobody was asked: something is wrong with the request itself
    const why = e.name === 'TimeoutError' ? 'it does not answer' : (e.cause.code ?? e.cause.message);
    throw new NoAnswer(`${url} cannot be reached: ${why}`, { cause: e });
  }
}

const noop = () => {};
/** Fires with the first of these signals. Node.js before 22.16 may forget a time limit that only AbortSignal.any listens to, so `noop` does too. */
export function firstOf(...signals) {
  const all = signals.filter(Boolean);
  for (const signal of all) signal.addEventListener('abort', noop); // one for all, or a signal that lives on would gather them
  return AbortSignal.any(all);
}

/** What `work` brings, whatever that is waiting for, or the error that `why` makes if `signal` fires first. */
export async function unlessCalledOff(signal, work, why = () => signal.reason) {
  const { promise: calledOff, reject } = Promise.withResolvers();
  const stop = () => reject(why());
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop);
  try {
    return await Promise.race([calledOff, work]);
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

/** Whether it may go better next time. A server in trouble answers with 500 and up, a busy one with 408 or 429. */
export const inTrouble = (status) => [408, 429].includes(status) || status >= 500;

/** Repeats a question that a busy server or a lost connection left without an answer. Not for a payment that can still be taken. */
export async function patiently(ask, pause = seconds, waits = [1, 2, 3, 4]) {
  for (const wait of waits) {
    try {
      return await ask();
    } catch (e) {
      if (!(e instanceof NoAnswer) && !inTrouble(e.response?.status)) throw e;
    }
    await pause(wait);
  }
  return ask();
}
