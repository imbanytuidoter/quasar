// What is behind the page: an account and its owner's panel, an agent, a shop with a facilitator, and a thief. All of it is the code of
// the product, except that the facilitator runs here too: the public one takes no calls from web pages.
import { Keypair } from '@stellar/stellar-sdk';
import { Chain, XLM, friendbot } from '../js/chain.js';
import { createPanel } from '../js/panel.js';
import { openRequests } from '../js/requests.js';
import { readJson } from '../js/store.js';
import { HOME, Wallet } from '../js/wallet.js';
import { ownFacilitator } from '../x402/facilitator.js';
import { createService } from '../x402/service.js';
import { connect } from './line.js';
import { disk } from './node.js';
import { SHOP, reach } from './shop.js';
import { createThief } from './thief.js';

const PRICE = 2_500_000n; // 0.25 XLM
const url = `${SHOP}/fees`;

/** Waits for all of these, also when one fails: what still runs would get in the way of the next try. */
async function all(...jobs) {
  const ends = await Promise.allSettled(jobs);
  const { reason } = ends.find((end) => end.status === 'rejected') ?? {};
  if (reason) throw reason;
  return ends.map((end) => end.value);
}

/** The program of the agent, started when it is needed. */
function createAgent(shop) {
  let running;
  const start = () => {
    const thread = new Worker(new URL('agent.js', import.meta.url), { type: 'module' });
    const broken = new Promise((_, failed) => {
      thread.onerror = () => failed(new Error('the program of the agent does not start in this browser'));
    });
    return { thread, broken, ask: connect(thread, { ...disk, shop }) };
  };
  return {
    /** Calls a tool over MCP, and gives what the agent is told, in parts, and whether that is a refusal. */
    async call(name, args) {
      running ??= start();
      const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
      const { result } = await Promise.race([running.ask('mcp', message), running.broken]);
      return { refused: Boolean(result.isError), told: result.content.map(({ text }) => text) };
    },
    kill() {
      running?.thread.terminate();
      running = undefined;
    },
  };
}

/** Opens an account on testnet, and a shop that its agent may buy from. `onStep` hears what is under way. */
export async function openWorld(onStep) {
  const seller = Keypair.random().publicKey();
  const [wallet, facilitator] = await all(Wallet.open().catch(() => Wallet.create({ onStep })), ownFacilitator(friendbot), friendbot(seller));

  const service = createService({ payTo: seller, asset: XLM, amount: PRICE, facilitator });
  let onSale; // what happens, once, as soon as the shop has been paid
  const shop = async (address, headers) => {
    const page = await service.fetch(new Request(address, { headers }));
    if (page.ok) onSale?.();
    return { status: page.status, headers: [...page.headers], body: await page.arrayBuffer() };
  };
  reach(shop);
  onStep('Approving the shop, with limits for the agent');
  await wallet.allow(url, '0.5', { perPayment: '0.25', days: '30' });
  const agent = createAgent(shop);

  const secret = crypto.randomUUID();
  const panel = createPanel({ open: (askPassword) => Wallet.open({ askPassword }), secret });

  const { agentSecret } = await readJson(`${HOME}/agent.json`);
  const payer = Keypair.random();
  const attempt = createThief({ chain: new Chain({ payer }), account: wallet.account, secret: agentSecret, shop: seller });
  let funded; // the thief's own account, which pays the network for each attempt
  return {
    buy: () => agent.call('paid_fetch', { url }),
    async ask() {
      const answer = await agent.call('ask_owner', { url, reason: 'To know what a transaction costs now' });
      return { ...answer, waiting: (await openRequests(HOME)).length > 0 };
    },
    /** Has the agent buy and kills it as soon as the shop has the money. Undefined then, or what the agent is told if it does not pay. */
    async buyAndDie() {
      agent.kill(); // the one that runs may still know the page from a minute ago
      const killed = new Promise((done) => {
        onSale = () => done(agent.kill());
      });
      return Promise.race([agent.call('paid_fetch', { url }), killed]).finally(() => (onSale = undefined));
    },
    panel: { secret, ask: (path, init) => panel.fetch(new Request(new URL(path, location.href), init)) },
    /** Somebody with a copy of the key that the agent has got first. */
    thief: {
      secret: agentSecret,
      async attempt(name) {
        await (funded ??= friendbot(payer.publicKey()).catch((e) => {
          funded = undefined;
          throw e;
        }));
        return attempt(name);
      },
    },
  };
}
