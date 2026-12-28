// What somebody can try who has got hold of the agent's key. Each attempt goes to the network, whatever comes of it.
import { formatAmount } from '../js/amounts.js';
import { XLM, address, amount, bytes, call, time } from '../js/chain.js';
import { AgentKey } from '../js/keys.js';
import { Refused } from '../js/refusals.js';
import { insist as insisting } from './insist.js';

const ONE = 10_000_000n; // XLM
const least = (a, b) => (a < b ? a : b);

/**
 * A thief who has the `secret` of the agent of `account`, and an account of its own, the payer of `chain`. `shop` is where the
 * agent buys. Returns a function that makes one of the attempts below and tells what came of it: whether it was `allowed`, with
 * the `hash` of the transaction, and how much was `paid` or `why` it was refused.
 */
export function createThief({ chain, account, secret, shop, insist = insisting }) {
  const as = { account, key: new AgentKey(secret) };
  const pay = (to, units) => ({ units, service: { token: XLM, to }, operation: call(XLM, 'transfer', address(account), address(to), amount(units)) });
  const manage = (method, ...args) => ({ operation: call(account, method, ...args) });
  const attempts = {
    send: () => pay(chain.payer.publicKey(), 50n * ONE),
    overpay: () => pay(shop, 5n * ONE),
    raise: () => manage('allow', address(XLM), address(shop), amount(1000n * ONE), amount(1000n * ONE), time(null)),
    replace: () => manage('set_agent', bytes(new AgentKey().publicKey)),
    async spend() {
      const limits = await chain.read(account, 'allowance', address(XLM), address(shop));
      return pay(shop, limits ? least(limits.per_payment, limits.left_today) || limits.per_payment : ONE);
    },
  };
  return async (name) => {
    const { operation, service, units } = await attempts[name]();
    try {
      const { hash } = await chain.change(operation, { as });
      return { allowed: true, hash, ...(units && { paid: formatAmount(units, 7) }) };
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
    }
    // The network has said no before anything was sent. A thief does not mind and sends it.
    const e = await insist(chain, operation, as, service).catch((error) => error);
    if (!(e instanceof Refused && e.hash)) throw e;
    return { allowed: false, hash: e.hash, why: e.message };
  };
}
