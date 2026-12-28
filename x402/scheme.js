// The x402 "exact" scheme for a Quasar account.
//
// It replaces the client half of @x402/stellar, which signs the authorization that the network server
// returns. Here `Chain.prepare` writes it, so the server cannot change whom is paid, how much or in which
// token. Everything around it is stock. The payload is the one every x402 service on Stellar expects,
// and a stock facilitator verifies it, pays the network fee and submits it.
import { Address, TransactionBuilder, scValToNative, xdr } from '@stellar/stellar-sdk';
import { Chain, MOST_EVENTS, TESTNET, address, amount as units, call, hashIn, isContract, leaving, meaning } from '../js/chain.js';
import { MOST_FEE, unopened } from '../js/lifetime.js';
import { ASLEEP, Refused, UNOPENED } from '../js/refusals.js';
import { firstOf, seconds, unlessCalledOff } from '../js/web.js';

export const TESTNET_ID = 'stellar:testnet';
const SLOW_LEDGER = 6; // seconds. It is about 5 as a rule, but the network is not always that fast
const LONGEST_WINDOW = 60; // a signed payment can be cashed until it expires, and until then nobody can say it was not
const GIVE_UP = 75_000; // milliseconds: by then a signature has expired, unless the network stands still
const LAST_LOOK = 5_000; // milliseconds after that, or after whoever asks has stopped waiting, for what is still to be asked

/** How many ledgers a payment signature stays valid, given the service's `maxTimeoutSeconds`. */
export const validLedgers = (window = LONGEST_WINDOW) => Math.max(2, Math.ceil(Math.min(window, LONGEST_WINDOW) / SLOW_LEDGER));

/** What was signed as a payment: how much of which token goes to whom, and what the network will know it by. Throws if it is none. */
export function signedIn(payment) {
  const [auth] = TransactionBuilder.fromXDR(payment, TESTNET.passphrase).operations[0].auth;
  const { contractAddress, args: [from, to, amount] } = auth.rootInvocation.function.contractFn;
  const token = Address.fromScAddress(contractAddress).toString();
  if (!isContract(token) || to.type !== 'scvAddress' || amount.type !== 'scvI128') throw new Error('this is no payment');
  const { address: before, addressV2 = before } = auth.credentials; // wallets may still sign the kind that was in use before CAP-71
  const { address: payer, nonce, signatureExpirationLedger: validUntil } = addressV2;
  return { token, from, to: scValToNative(to), amount: scValToNative(amount), payer, nonce, validUntil };
}

/**
 * The transaction in which a `payment` was made, null once its signature has expired without one, or
 * undefined if the network does not say. It is asked until `until` or until `signal` fires, and once in any case.
 * The hash is unknown here: the facilitator puts what was signed into a transaction of its own. What else is in that
 * one proves nothing, so this looks for the record that a signature leaves in the ledger when it is used, and only
 * then: the payer and the nonce.
 * `window` is for how many seconds the payment was good, if another wallet has signed it for more than a minute.
 * `price` is for a seller, and only that sum counts then, paid to its address: the payer may have used the nonce for something else.
 */
export async function landed(server, payment, { until = Infinity, signal, pause = seconds, window = 0, price } = {}) {
  const { token, from, payer, nonce, validUntil } = signedIn(payment);
  // From before it was signed, even for a server that is a little behind, until it could no longer be used. The end is not included.
  // No ledger takes less than a second.
  const [startLedger, endLedger] = [validUntil - Math.max(validLedgers(), window) - 5, validUntil + 1];
  const filters = [{ type: 'contract', contractIds: [price?.asset ?? token], topics: leaving(from, price && address(price.payTo)) }];
  const record = Buffer.concat([payer, xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce }))].map((v) => v.toXDR()));
  const others = new Set(); // transactions in which something else was paid
  const end = Math.min(until, Date.now() + GIVE_UP);
  const over = firstOf(signal, AbortSignal.timeout(Math.max(0, end - Date.now())));
  let last;
  /** The answer of the server, or an error if the time is over and LAST_LOOK has passed since the first question after that. */
  const inTime = (answer) => unlessCalledOff(over, answer).catch((e) => {
    if (!over.aborted) throw e;
    last ??= AbortSignal.timeout(LAST_LOOK);
    return unlessCalledOff(last, answer);
  });
  const look = async () => {
    const { events, latestLedger } = await inTime(server.getEvents({ startLedger, endLedger, filters, limit: MOST_EVENTS }));
    for (const { txHash, value } of events) {
      if (others.has(txHash) || (price && meaning(value) !== BigInt(price.amount))) continue;
      const { resultMetaXdr } = await inTime(server.getTransaction(txHash));
      if (!resultMetaXdr) return undefined; // this server is a little behind the one that told of it
      if (Buffer.from(resultMetaXdr.toXDR()).includes(record)) return hashIn(txHash) ?? undefined;
      others.add(txHash);
    }
    return latestLedger >= validUntil ? null : undefined;
  };
  for (;;) {
    const hash = await look().catch(() => undefined); // trouble may pass, and the payment can still happen meanwhile
    if (hash !== undefined || over.aborted || Date.now() >= end) return hash;
    await unlessCalledOff(over, pause(2)).catch(() => {}); // after this it looks once more
  }
}

export class QuasarExactScheme {
  /**
   * @param {{account: string, key: object}} payer the account, and an `AgentKey` or an `OwnerKey` of it
   * @param {number} until when the buyer stops waiting for the page, in milliseconds. Money that leaves later would buy nothing
   */
  constructor(payer, chain = new Chain(), until = Infinity) {
    this.scheme = 'exact';
    this.payer = payer;
    this.chain = chain;
    this.until = until;
  }

  async createPaymentPayload(x402Version, { network, payTo, asset, amount, maxTimeoutSeconds }) {
    if (network !== TESTNET_ID) throw new Error(`unsupported network ${network}`);
    const left = Math.floor((this.until - Date.now()) / 1000 / SLOW_LEDGER); // ledgers
    if (left < 2) throw new Error('too little time is left to pay, and nothing was paid');
    const transfer = call(asset, 'transfer', address(this.payer.account), address(payTo), units(BigInt(amount)));
    const { tx } = await this.chain.prepare(transfer, { as: this.payer, ledgers: Math.min(validLedgers(maxTimeoutSeconds), left) });
    if (Number(tx.fee) > MOST_FEE) {
      const why = (await unopened(this.chain.server, payTo, asset)) ? UNOPENED : ASLEEP;
      throw new Refused(`the network fee would be ${tx.fee} stroops`, [], why);
    }
    return { x402Version, payload: { transaction: tx.toXDR() } };
  }

  /** What became of a payment made here, given its payload. See `landed` above. */
  landed({ transaction }, signal) {
    return landed(this.chain.server, transaction, { until: this.until, signal });
  }
}
