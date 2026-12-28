// The facilitator checks the payments a service receives, pays their network fees and submits them.
// A public one does it for everybody, all from one account, so it gets only one of two payments done that
// come at the same time. What it does not get done, the same official code does on this computer.
import { Keypair } from '@stellar/stellar-sdk';
import { x402Facilitator } from '@x402/core/facilitator';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/facilitator';
import { BID, Chain, friendbot } from '../js/chain.js';
import { MOST_FEE } from '../js/lifetime.js';
import { TESTNET_ID, landed } from './scheme.js';

const PUBLIC = 'https://www.x402.org/facilitator';
const ANSWER_WITHIN = 15_000; // milliseconds
const REMEMBERED = 3_600_000; // milliseconds, much longer than a signature lives

/**
 * One on this computer, with `many` keys of its own for the fees. A key gets one payment into a ledger. This one offers more for a
 * place there than the least: a full ledger has none for that.
 */
export async function ownFacilitator(fund, many = 1) {
  const keys = Array.from({ length: many }, () => Keypair.random());
  await Promise.all(keys.map((k) => fund(k.publicKey())));
  const signers = keys.map((k) => createEd25519Signer(k.secret(), TESTNET_ID));
  const fees = { inclusionFeeStroops: BID, maxTransactionFeeStroops: BID + MOST_FEE };
  return new x402Facilitator().register(TESTNET_ID, new ExactStellarScheme(signers, fees));
}

/** What a facilitator says of a transaction it has sent is an answer, also when it comes with an HTTP error. */
const sent = ({ transaction, errorReason, errorMessage, network }) =>
  (transaction ? { success: false, transaction, errorReason, errorMessage, network } : null);

/** An answer, unless it is an error or takes too long. */
const soon = (answer) => Promise.race([answer, new Promise((late) => setTimeout(late, ANSWER_WITHIN).unref())]).catch(() => null);

/** The accounts that a hosted facilitator says it submits payments from. */
export const accountsOf = async (url = PUBLIC) => (await soon(new HTTPFacilitatorClient({ url }).getSupported()))?.signers['stellar:*'] ?? [];

/** The public facilitator if it works right now, or else one here, together with its `name`. `tell` hears when it needs help. */
export async function findFacilitator({ url = PUBLIC, fund = friendbot, tell, server = new Chain().server }) {
  const hosted = new HTTPFacilitatorClient({ url });
  let own;
  const here = () => (own ??= ownFacilitator(fund).catch((e) => {
    own = undefined; // the next payment asks again
    throw e;
  }));
  const supported = await soon(hosted.getSupported());
  if (!supported?.kinds.some((k) => k.network === TESTNET_ID && k.scheme === 'exact')) return { facilitator: await here(), name: 'this computer' };

  // One signature pays once, whoever submits it, so a second try cannot take the money twice. The first may only be slow,
  // and once it has gone through, the second is refused. So what the first one says in the end still counts.
  const orHere = (what, done) => async (...payment) => {
    const there = hosted[what](...payment).catch(sent);
    const answer = await soon(there);
    if (answer?.[done] || answer?.errorReason === 'settlement_pending') return answer; // the kit asks the same one again
    tell(`${url} did not ${what} this payment, so this computer does`);
    const ours = here().then((facilitator) => facilitator[what](...payment));
    if ((await ours.catch(() => null))?.[done]) return ours;
    const late = await soon(there);
    return late?.[done] || late?.transaction ? late : ours;
  };
  // Both may miss a payment that was made: the first one gives up while the network is slow, and then the second one comes too late.
  // So the ledger has the last word. A transaction buys one page, or the same payment shown twice at once would buy two.
  const bought = new Set();
  const settle = async (payload, requirements) => {
    const said = orHere('settle', 'success')(payload, requirements);
    const answer = await said.catch(() => null);
    const transaction = answer?.success ? answer.transaction
      : await landed(server, payload.payload.transaction, { until: Date.now() + ANSWER_WITHIN, price: requirements }).catch(() => null);
    if (!transaction) return said;
    const { network } = requirements;
    if (bought.has(transaction)) return { success: false, errorReason: 'duplicate_settlement', transaction, network };
    bought.add(transaction);
    setTimeout(() => bought.delete(transaction), REMEMBERED).unref();
    if (answer?.success) return answer;
    tell('It had been settled after all, the ledger shows');
    return { success: true, transaction, network };
  };
  return { facilitator: { getSupported: async () => supported, verify: orHere('verify', 'isValid'), settle }, name: url };
}
