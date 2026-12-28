// What an agent uses: `fetch` that pays when a page asks for it.
import { StrKey } from '@stellar/stellar-sdk';
import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, decodePaymentSignatureHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { hashIn, isAddress } from '../js/chain.js';
import { plain } from '../js/content.js';
import { NoAnswer, firstOf, inTrouble, patiently, request, seconds, unlessCalledOff } from '../js/web.js';
import { TESTNET_ID, signedIn } from './scheme.js';

/** The payment did not happen and no longer can, so asking again cannot pay twice. */
export class NotPaid extends Error {}

const ANSWER_WITHIN = 30_000; // milliseconds, to say what a page costs, or to begin with one that is paid for already
const AT_WORK = 60_000; // milliseconds after a payment in which the service may still be making the page
const UNTIL_MADE = [1, 2, 3, 4, 5, 5, 5]; // seconds between the questions for the page during that time
const WORKS_WITHIN = 10_000; // milliseconds, to show that it works at all
const GOOD_FOR = 40_000; // milliseconds that a service has for the page, if it takes the money afterwards. Then the signature runs out
const MOST_OFFERS = 10; // of one page. The network is asked several things about each

/** Whether a Quasar account can take an offer. It comes from a stranger, so it may be anything. */
function canTake(o) {
  const seconds = o?.maxTimeoutSeconds ?? 1;
  return o?.scheme === 'exact' && o.network === TESTNET_ID && StrKey.isValidContract(o.asset) && isAddress(o.payTo) &&
    typeof o.amount === 'string' && /^[1-9]\d{0,37}$/.test(o.amount) &&
    typeof seconds === 'number' && seconds > 0 && ['authorization', 'upfront'].includes(flow(o)) && plainly(o);
}

/** Whether the whole sum goes to one address, by the token's own `transfer`. No other way is known for Stellar. */
const plainly = ({ extra }) => (extra?.assetTransferMethod ?? 'default') === 'default' && !extra?.splits?.length;

/** When the service takes the money: once the page has worked, or `upfront`. */
const flow = (o) => o.extra?.paymentFlow ?? 'authorization';

/** Closes the connection of an answer whose body nobody will read. It may never end. */
export const forget = (response) => void response.body?.cancel().catch(() => {});

/**
 * What the page asks for, and which of its offers can be taken, the ones that take the money upfront last.
 * All of it is in a header, so nobody waits for the page. It has to come from the site that was asked: the owner sees that address, and
 * would approve whoever is paid as a service there.
 */
function readOffers(url, response) {
  forget(response);
  if (response.redirected && new URL(response.url).host !== new URL(url).host) {
    throw new Error(`${url} leads to another site, which asks for the payment. Ask for the address there: ${response.url}`);
  }
  let terms;
  try {
    terms = decodePaymentRequiredHeader(response.headers.get('PAYMENT-REQUIRED'));
  } catch {
    // no header, or nothing that can be read
  }
  if (terms?.x402Version !== 2 || !Array.isArray(terms.accepts)) throw new Error(`${url} asks for a payment, but not in a way x402 version 2 describes`);
  const offers = terms.accepts.filter(canTake).sort((a, b) => (flow(a) === 'upfront') - (flow(b) === 'upfront'));
  if (!offers.length) throw new Error(`${url} has no offer that can be paid on ${TESTNET_ID}`);
  return { terms, offers: offers.slice(0, MOST_OFFERS) };
}

const NAMES = 'payment-identifier'; // the extension of x402 by which a service knows a payment it has seen

/** What a page says of extensions goes back to it. Where payments have names, this one gets its own. */
export function named(extensions) {
  const names = extensions?.[NAMES];
  if (typeof names?.info !== 'object') return extensions;
  return { ...extensions, [NAMES]: { ...names, info: { id: `pay_${crypto.randomUUID()}`, ...names.info } } };
}

/** The service's own account of how the payment went, if it gave one. It has a `hash` only if the money was taken. */
function readReceipt(response) {
  try {
    const { success, errorReason, transaction } = decodePaymentResponseHeader(response.headers.get('PAYMENT-RESPONSE'));
    return { success, errorReason, hash: success ? hashIn(transaction) : null };
  } catch {
    return null;
  }
}

/** The offers on a paid page that a Quasar account can take, without paying. `method` is how the page will be asked for, if that is known. */
export async function readTerms(url, method) {
  const signal = AbortSignal.timeout(ANSWER_WITHIN);
  let how = method ?? 'GET';
  let response = await request(url, { method: how, signal });
  if (!method && [404, 405].includes(response.status)) {
    forget(response);
    how = 'POST'; // there may be nothing to GET
    response = await request(url, { method: how, signal });
  }
  const { status } = response;
  if (status >= 500) throw new Error(`${url} does not work right now (${how}: HTTP ${status}). Try again in a minute`);
  if (status !== 402) throw new Error(`${url} did not ask for a payment (${how}: HTTP ${status})`);
  return readOffers(url, response).offers;
}

/**
 * `fetch` that answers HTTP 402 with a payment made by `scheme`. The request is sent twice, so the body
 * cannot be a stream. Resolves to the response and a receipt: `payment` is null when the page was free,
 * and `payment.hash` is null when the service gave no receipt. Then `payment.landed()` asks the network,
 * as this does by itself when there is no page to return: it finds the transaction, or null once the
 * signature has expired, which takes about a minute, or undefined if the network does not say.
 * A service that knows payments by name is asked again with the same one if the page was lost on the way.
 * It pays at most once per call, and not at all once `init.signal` has called it off. If the payment has been sent by then, it still has
 * a few seconds to learn from the network what became of it.
 * `choose` picks one of the offers on the page, the first one by default, and `sending` gets the signed payment before the service does.
 */
export function paidFetch(scheme, { choose = async (offers) => offers[0], sending = async () => {}, pause = seconds } = {}) {
  // The spending rules are in the account's contract, where this process cannot change them.
  const client = new x402Client().setSpendControls(false).register(TESTNET_ID, scheme);
  return async (url, init = {}) => {
    const first = await request(url, init);
    if (first.status !== 402) return { response: first, payment: null };

    const { terms, offers } = readOffers(url, first);
    const calledOff = () => new NotPaid(`called off before the payment was sent, no money left the account (${init.signal.reason})`);
    const offer = await unlessCalledOff(init.signal, choose(offers), calledOff);
    const { payTo, asset, amount } = offer;
    const extensions = named(terms.extensions);
    const payload = await unlessCalledOff(init.signal, client.createPaymentPayload({ ...terms, extensions, accepts: [offer] }), calledOff);
    const landed = () => scheme.landed(payload.payload, init.signal);
    const signature = encodePaymentSignatureHeader(payload);
    const paying = withPayment(init, signature);
    await sending(signature);
    if (init.signal?.aborted) throw calledOff();
    const sentAt = Date.now();
    const bought = (response, hash = readReceipt(response)?.hash ?? null) => ({ response, payment: { to: payTo, token: asset, amount: BigInt(amount), hash, landed } });
    const show = (signal) => request(url, { ...paying, signal });
    const again = async () => (extensions?.[NAMES] ? askAgain(show, { sentAt, pause, signal: init.signal }) : undefined);
    /** No page came, and the service does not say what became of the money. The network does. */
    const inDoubt = async (what) => {
      const slow = Date.now() - sentAt > GOOD_FOR;
      const hash = await landed();
      const page = hash && (await again());
      if (page) return bought(page, hash);
      throw noPage(what, hash, slow);
    };
    let response;
    try {
      response = await fetch(url, paying);
    } catch (e) {
      return inDoubt(`lost the connection after sending the payment (${e.message})`);
    }

    const receipt = readReceipt(response);
    const no = response.ok ? null // here is the page, whatever is said of the money
      : receipt && !receipt.success ? `did not confirm the payment (${inWords(receipt.errorReason)})`
      : response.status === 402 ? `did not accept the payment (${inWords(refusal(response))})`
      : null;
    if (no) {
      forget(response);
      return inDoubt(`the service ${no}`); // the signed payment is good until it expires, whatever the service says
    }
    // An error may come from something in between, with the page behind it.
    const page = inTrouble(response.status) && (await again());
    if (!page) return bought(response);
    forget(response);
    return bought(page);
  };
}

/** What `sending` got, in parts: how much goes `to` whom, and the `payload` for the scheme. Undefined if it is no payment. */
export function readPayment(signature) {
  try {
    const { payload, extensions } = decodePaymentSignatureHeader(signature);
    return { ...signedIn(payload.transaction), payload, extensions };
  } catch {
    return undefined;
  }
}

/**
 * What became of a payment that an earlier call has sent, `at` that time: `hash` as `landed` has it, and `response` if the service gives
 * the page for it now. `show` sends the request with that payment once more, and `ask` without any, each until a signal ends it. The
 * service is `down` if it does not even ask for the money then: it has not refused, and may still have the page. Once `signal` fires, it
 * is not asked.
 */
export async function pickUp(scheme, { payload, extensions }, { at, show, ask, pause, signal }) {
  const hash = await scheme.landed(payload, signal);
  if (!hash || !extensions?.[NAMES]) return { hash };
  const response = await askAgain(show, { sentAt: Date.parse(at), pause, signal });
  if (response) return { hash, response };
  const price = await ask(firstOf(signal, AbortSignal.timeout(WORKS_WITHIN))).catch(() => undefined);
  if (price) forget(price);
  return { hash, down: price?.status !== 402 };
}

/** The same request with a payment. Its bytes are counted anew, since the body may be that of an earlier call. */
export function withPayment(init, signature) {
  const headers = new Headers(init.headers);
  headers.set('PAYMENT-SIGNATURE', signature);
  headers.delete('content-length');
  return { ...init, headers };
}

/** The page for a payment that the service got at `sentAt`, or undefined. A signature pays only once, however often it is shown. */
async function askAgain(show, { sentAt, pause = seconds, signal }) {
  const [limit, tooLate] = [AbortSignal.timeout(ANSWER_WITHIN), new AbortController()];
  const stop = () => tooLate.abort(limit.reason);
  limit.addEventListener('abort', stop);
  const over = firstOf(signal, tooLate.signal);
  const ask = async () => {
    over.throwIfAborted();
    const response = await show(over);
    if (response.ok) return response;
    forget(response);
    throw new NoAnswer(`HTTP ${response.status}`); // it may still be busy with the first one
  };
  try {
    return await unlessCalledOff(over, patiently(ask, pause, Date.now() - sentAt < AT_WORK ? UNTIL_MADE : undefined));
  } catch {
    return undefined;
  } finally {
    limit.removeEventListener('abort', stop); // to its end a page may take longer, as long as the buyer waits
  }
}

/** The error for a payment without a page. If the money has gone, its `hash` says where. */
function noPage(what, hash, slow) {
  if (hash) return Object.assign(new Error(`${what}. The money did leave the account, transaction ${hash}. The same call once more pays nothing: it asks whether the service gives the page for this payment`), { hash });
  const but = slow ? `, but a page that takes longer than about ${GOOD_FOR / 1000} seconds cannot be bought` : '';
  if (hash === null) return new NotPaid(`${what}. The network did not take it either: no money left the account, it is safe to try again${but}`);
  return new Error(`${what}. It may have gone through. The same call again asks the network first, and pays only if it has not`);
}

function refusal(response) {
  try {
    return decodePaymentRequiredHeader(response.headers.get('PAYMENT-REQUIRED')).error;
  } catch {
    return undefined;
  }
}

/** The service's reason in one line, without the HTML of an error page, and in quotes, or it could go on in our name. What is no text is no reason. */
function inWords(reason) {
  const words = typeof reason === 'string' && plain(reason.split('<')[0]).replace(/:$/, '').replaceAll('"', "'");
  return words ? `"${words}"` : 'no reason given';
}
