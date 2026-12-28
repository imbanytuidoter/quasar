// A small paid service: current Stellar network fees, for a price, over x402. It is an ordinary
// seller built with the official x402 kit, and nothing in it knows about Quasar. A stock facilitator
// settles the payments, so the seller needs only an address to be paid at.
import { Hono } from 'hono';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import { PAYMENT_IDENTIFIER, declarePaymentIdentifierExtension, extractPaymentIdentifier } from '@x402/extensions/payment-identifier';
import { paymentMiddleware, x402ResourceServer } from '@x402/hono';
import { ExactStellarScheme } from '@x402/stellar/exact/server';
import { Chain } from '../js/chain.js';
import { patiently } from '../js/web.js';
import { TESTNET_ID } from './scheme.js';

const REMEMBERED = 3_600_000; // milliseconds that a paid page can be asked for again

/** What it takes to get a contract call into a ledger, live from the network's RPC server. The resources it uses cost extra. */
export async function networkFees({ server, pause } = new Chain()) {
  const { sorobanInclusionFee: f, latestLedger } = await patiently(() => server.getFeeStats(), pause);
  return {
    network: 'testnet', of: `contract calls in the last ${f.ledgerCount} ledgers`, ledger: latestLedger,
    unit: 'stroops', inclusionFee: { typical: f.p50, high: f.p90, max: f.max },
  };
}

/** The name a buyer gave its purchase, if any, and what it says it pays. If the payment makes no sense, the kit says so. */
function purchaseOf(header) {
  try {
    const payment = decodePaymentSignatureHeader(header);
    const { scheme, network, asset, amount, payTo } = payment.accepted;
    return { name: extractPaymentIdentifier(payment), terms: JSON.stringify([scheme, network, asset, amount, payTo]) };
  } catch {
    return {};
  }
}

/** Gives the same page for the same purchase, signed anew or not, in case the first answer was lost. The money is taken once. */
function remembering() {
  const sold = new Map(); // what was paid for, by the name of the purchase
  return async (c, next) => {
    const { name, terms } = purchaseOf(c.req.header('PAYMENT-SIGNATURE'));
    if (!name) return next();
    const known = sold.get(name);
    if (known) return known.terms === terms ? (await known.answer).clone() : c.json({ error: 'another purchase has this identifier' }, 409);
    const { promise: answer, resolve } = Promise.withResolvers(); // whoever asks before it is there waits for it
    sold.set(name, { terms, answer });
    await next();
    if (c.res.ok) setTimeout(() => sold.delete(name), REMEMBERED).unref();
    else sold.delete(name);
    resolve(c.res.clone());
  };
}

/** The seller. Without payment `identifiers` it is one like most today, that cannot give a page again. */
export function createService({ payTo, asset, amount, facilitator, report = () => networkFees(), identifiers = true }) {
  const kit = new x402ResourceServer(facilitator).register(TESTNET_ID, new ExactStellarScheme());
  const fees = {
    accepts: { scheme: 'exact', network: TESTNET_ID, payTo, price: { asset, amount: String(amount) }, maxTimeoutSeconds: 60 },
    description: 'Stellar network fees right now',
    mimeType: 'application/json',
    ...(identifiers && { extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension() } }),
  };
  return new Hono()
    .get('/', (c) => c.json({ paid: ['/fees'] }))
    .use('/fees', identifiers ? remembering() : (_c, next) => next())
    .use(paymentMiddleware({ 'GET /fees': fees }, kit))
    // The kit takes the money only after this answers, and not at all when it answers with an error.
    .get('/fees', async (c) => {
      try {
        return c.json(await report());
      } catch {
        return c.json({ error: 'no data right now, you were not charged' }, 502);
      }
    });
}
