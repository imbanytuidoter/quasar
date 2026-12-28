// Buys a page as it is done without Quasar: with the official x402 client, from an ordinary account that has one key.
// `npm run demo` kills this program right after it has paid, and starts it again. Given a folder in MEMORY, it has Quasar's memory of
// payments, and nothing else of Quasar.
import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import { withMemory } from '../x402/memory.js';

const NETWORK = 'stellar:testnet';
const [, , url] = process.argv;
const { ACCOUNT_SECRET, MEMORY } = process.env;
const signer = createEd25519Signer(ACCOUNT_SECRET, NETWORK);

// As they come, its spend controls let it pay in dollars only, and the price here is in XLM.
const client = new x402Client().setSpendControls(false).register(NETWORK, new ExactStellarScheme(signer));
const page = await wrapFetchWithPayment(MEMORY ? withMemory(fetch, { folder: MEMORY }) : fetch, client)(url);
if (!page.ok) throw new Error(`HTTP ${page.status}`);
console.log(await page.text());
