// A memory for an ordinary wallet: `fetch` for the official x402 client, which saves each Stellar payment to disk before it is sent.
// If a call has ended without the page, since the program was stopped or got an error instead, the next one for the page shows the
// service the same payment again. It pays only if the network has said that this one did not go through, or once the caller has been
// told where the money went. Two calls at once are two purchases.
import { decodePaymentSignatureHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { watched } from '../js/answers.js';
import { Chain } from '../js/chain.js';
import { LONGEST_BODY, leftBehind, nameOf, putDown } from '../js/payments.js';
import { NoAnswer, firstOf, unlessCalledOff } from '../js/web.js';
import { NotPaid, forget, named, pickUp } from './agent.js';
import { TESTNET_ID, landed, signedIn } from './scheme.js';

const HEADER = 'PAYMENT-SIGNATURE';
const LONGEST_WINDOW = 3600; // seconds that a service may have to take the money. Until they are over, nobody can say that it will not

/** The payment in a header, or undefined if it is none of a fixed price on Stellar testnet. What became of others nobody here could find out. */
function paymentIn(header) {
  try {
    const payment = decodePaymentSignatureHeader(header);
    const { scheme, network } = payment.accepted;
    signedIn(payment.payload.transaction); // throws if it cannot be read
    return scheme === 'exact' && network === TESTNET_ID ? payment : undefined;
  } catch {
    return undefined;
  }
}

/** The body of a request: a JSON text as such, since the next call may spell it in another way, and anything else in bytes. */
async function bodyOf(request) {
  const bytes = Buffer.from(await request.clone().arrayBuffer());
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    JSON.parse(text);
    return text;
  } catch {
    return bytes;
  }
}

/**
 * Wraps the `fetch` that the official client pays with: `wrapFetchWithPayment(withMemory(fetch, { folder }), client)`. The payments are
 * in `folder`/payments, each until somebody has read its page to the end, and every account needs a folder of its own.
 *
 * If an earlier payment went through and the service does not give the page for it, a call fails with an error that has its `hash`, and
 * the one after that pays again. If the network does not say what became of it, or the service does not work now, a call fails too, and
 * pays nothing.
 * Only payments on Stellar testnet are remembered. Others go through as they are.
 */
export function withMemory(fetch, { folder, chain = new Chain() }) {
  /** Sends a request with a new payment, which stays on disk until the page has come. */
  const pay = async (send, request, name, body, payment) => {
    const { maxTimeoutSeconds } = payment.accepted;
    if (!(maxTimeoutSeconds <= LONGEST_WINDOW)) {
      throw new NotPaid('this service may still take the money in an hour, and until then nobody could say what became of it. Nothing was paid');
    }
    const signature = encodePaymentSignatureHeader({ ...payment, extensions: named(payment.extensions) });
    request.headers.set(HEADER, signature);
    const { drop, leave } = await putDown(folder, name, { payment: signature, body: typeof body === 'string' && body.length <= LONGEST_BODY ? body : undefined });
    if (request.signal.aborted) {
      await drop();
      throw request.signal.reason;
    }
    const response = await send(request).catch((e) => {
      leave();
      throw e;
    });
    if (response.ok) return watched(response, drop, leave);
    leave(); // an error is not the page, and perhaps nobody reads it
    return response;
  };

  /**
   * The page for a payment that an earlier call has left, or undefined if that did not go through. If there is no page for it, the error
   * has a `hash`, and whoever passes that on takes the payment off the disk.
   */
  const pickedUp = async (send, request, { said, drop, leave }) => {
    const payment = paymentIn(said.payment);
    if (!payment) return void (await drop());
    const show = async (limit) => {
      const again = new Request(request.clone(), said.body && { body: said.body }); // letter by letter, as the service may compare
      again.headers.set(HEADER, said.payment);
      again.headers.delete('content-length'); // that of the other spelling
      return send(again, limit).catch((e) => Promise.reject(new NoAnswer(e.message, { cause: e })));
    };
    const { signal } = request;
    // Perhaps the service has never got it, or was out of order. It can be taken only once, however often it is shown.
    const shown = await show().catch(() => undefined);
    if (shown?.ok) return watched(shown, drop, leave);
    if (shown) forget(shown);
    const { server, pause } = chain;
    const network = { landed: ({ transaction }) => landed(server, transaction, { signal, pause, window: payment.accepted.maxTimeoutSeconds }) };
    const { hash, response, down } = await pickUp(network, payment, { at: said.at, show, ask: (limit) => send(request.clone(), limit), pause, signal });
    if (response) return watched(response, drop, leave);
    if (hash === null) return void (await drop());
    const before = `an earlier call at ${said.at} ended without the page`;
    if (!hash) throw new Error(`${before}, and the network does not say whether it has paid. Nothing was paid now, and the same call asks again`);
    const paid = `${before}, after it had paid, transaction ${hash}`;
    if (down) throw new Error(`${paid}. The service does not work now, or not in time. Nothing more was paid, and the same call later asks for the page again`);
    throw Object.assign(new Error(`${paid}. The service does not give the page for that. One more call pays again`), { hash });
  };

  return async (input, init) => {
    const request = new Request(input, init);
    const { signal = input.signal } = init ?? {};
    // With the caller's own signal, since Node.js forgets one that nothing but a `Request` listens to.
    const send = async (it, limit) => fetch(it, { signal: firstOf(signal, limit) });
    const body = await bodyOf(request);
    const name = await nameOf('', request.url, { method: request.method, body, type: request.headers.get('content-type') });
    const payment = paymentIn(request.headers.get(HEADER));
    if (payment) return pay(send, request, name, body, payment);
    let record;
    const earlier = async () => {
      for (record of request.headers.has(HEADER) ? [] : await leftBehind(folder, name)) {
        const page = await pickedUp(send, request, record);
        if (page) return page;
      }
      return undefined;
    };
    const page = await unlessCalledOff(signal, earlier()).catch(async (e) => {
      if (e.hash) await record.drop(); // only now, since whoever has called it off does not hear where the money went
      throw e;
    });
    return page ?? send(request);
  };
}
