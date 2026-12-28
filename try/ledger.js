// What Stellar's ledger says of a recorded run. It is read from Horizon, the public record of every transaction, so nothing
// that the demo has written down has to be believed.
import { createHash } from 'node:crypto';
import { Address, Contract, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { formatAmount, parseAmount } from '../js/amounts.js';
import { TESTNET, XLM, address, amount, call, meaning } from '../js/chain.js';
import { AgentKey } from '../js/keys.js';
import { Refused } from '../js/refusals.js';
import { FIRST_DEPOSIT } from '../js/wallet.js';
import { patiently, request } from '../js/web.js';

const HORIZON = 'https://horizon-testnet.stellar.org';
const KEYS = { Agent: 'agent key (Ed25519', Owner: 'owner key (ML-DSA-65' };
const FROM_FRIENDBOT = parseAmount('10000', 7);
const xlm = (units) => formatAmount(units, 7);
const [THROUGH, REFUSED] = ['invokeHostFunctionSuccess', 'invokeHostFunctionTrapped'];
const ENDS = { [THROUGH]: 'went through', [REFUSED]: 'refused by the contract' };

/** How the one call of a transaction ended. A facilitator wraps the transaction into one of its own, which pays the fee. */
function endOf({ result_xdr }) {
  const { result } = xdr.TransactionResult.fromXDR(result_xdr, 'base64');
  const { results: [{ tr }] } = result.innerResultPair?.result.result ?? result;
  return tr.invokeHostFunctionResult.type;
}

/** Which account has authorized the call, and with which of its keys. */
function signerOf({ envelope_xdr }) {
  const tx = TransactionBuilder.fromXDR(envelope_xdr, TESTNET.passphrase);
  const { address: account, signature } = (tx.innerTransaction ?? tx).operations[0].auth[0].credentials.addressV2;
  const [key, { length }] = meaning(signature);
  return { account: Address.fromScAddress(account).toString(), key: `${KEYS[key]}, ${length} bytes)` };
}

/** What an operation has moved out of `account`. */
const paidBy = (account, { asset_balance_changes: moves }) =>
  (moves ?? []).filter(({ from }) => from === account).map((move) => ({ to: move.to, units: parseAmount(move.amount, 7) }));

/**
 * Compares a recorded `run` with the ledger: what the page has cost with Quasar and without it, then the account and each step. In the
 * words for a step the key that has signed it comes first.
 * Gives a list of `what` was looked at, whether it is `ok`, and what was `seen`. `facilitators` are the accounts that x402.org submits
 * payments from.
 */
export async function check(run, { chain, wasm, facilitators, horizon = HORIZON }) {
  const hashes = [...run.done, ...run.refused, ...run.ordinary.paid, ...run.remembering.paid].map(({ hash }) => hash);
  if (new Set(hashes).size < hashes.length) throw new Error('two steps of this run name the same transaction');
  const ask = (path) => patiently(async () => {
    const response = await request(`${horizon}${path}`, { signal: AbortSignal.timeout(20_000) });
    if (response.ok) return response.json();
    if (response.status === 404) return undefined;
    throw Object.assign(new Error(`${horizon} answers with HTTP ${response.status}`), { response });
  });
  /** The one call of a transaction, and the transaction with it. Undefined if it is not on the ledger. */
  const callOf = async (hash) => (await ask(`/transactions/${hash}/operations?join=transactions`))?._embedded.records[0];
  const code = async () => {
    const { entries: [found] } = await patiently(() => chain.server.getLedgerEntries(new Contract(run.account).getFootprint()));
    const there = found && String(found.val.contractData.val.instance.executable.wasmHash);
    return {
      what: 'The account runs the code in wasm/quasar_account.wasm',
      ok: there === createHash('sha256').update(wasm).digest('hex'),
      seen: there ? `SHA-256 ${there}` : 'there is no such account on testnet',
    };
  };
  const stranger = async () => {
    const payment = call(XLM, 'transfer', address(run.account), address(run.account), amount(1n));
    const answer = await chain.prepare(payment, { as: { account: run.account, key: new AgentKey() } }).catch((e) => e);
    if (answer instanceof Error && !(answer instanceof Refused)) throw answer;
    return { what: 'Asked now, it refuses a key that it does not know', ok: answer.code === 'BadSignature', seen: answer.message ?? 'it does not' };
  };
  const step = async ({ what, hash }, wanted) => {
    const found = await callOf(hash);
    if (!found) return { what, ok: false, seen: `${hash} is not on testnet` };
    const { transaction: tx } = found;
    const [end, { account, key }] = [endOf(tx), signerOf(tx)];
    const [named = 'none'] = /agent|owner/i.exec(what) ?? [];
    const paid = paidBy(run.account, found).map(({ units }) => units);
    const seen = [
      ENDS[end] ?? `failed with ${end}`,
      `signed with the ${key}`,
      ...(account === run.account ? [] : [`of another account, ${account}`]),
      ...paid.map((units) => `paid ${xlm(units)} XLM`),
      ...(facilitators.includes(tx.fee_account) ? ['submitted by x402.org'] : []),
    ];
    return { what, ok: end === wanted && account === run.account && key.startsWith(named.toLowerCase()), seen: seen.join(', '), paid };
  };
  const money = async (steps) => {
    const left = await chain.read(XLM, 'balance', address(run.account));
    const spent = steps.flatMap(({ paid = [] }) => paid).reduce((sum, units) => sum + units, 0n);
    const seen = `${xlm(left)} XLM are left of the ${xlm(FIRST_DEPOSIT)} it was opened with, and the payments below add up to ${xlm(spent)}`;
    return { what: 'Nothing else has left the account, so no page was paid twice', ok: left >= FIRST_DEPOSIT - spent, seen };
  };
  /** The payments of an ordinary account in these steps, and how to tell of them. */
  const paidIn = async ({ account, paid }) => {
    const calls = await Promise.all(paid.map(({ hash }) => callOf(hash)));
    const payments = calls.flatMap((found) => (found ? paidBy(account, found) : []));
    return { payments, seen: `${account} paid ${payments.map(({ units }) => `${xlm(units)} XLM`).join(' and ') || 'nothing'}` };
  };
  const without = async (ordinary) => {
    const { payments, seen } = await paidIn(ordinary);
    const [first, second] = payments;
    const twice = payments.length === 2 && first.to === second.to && first.units === second.units;
    return { what: 'The same crash without Quasar: an ordinary account paid twice for one page', ok: twice, seen: twice ? `${seen} to one service` : seen };
  };
  const withMemory = async (remembering) => {
    const [{ payments, seen }, left] = await Promise.all([paidIn(remembering), chain.read(XLM, 'balance', address(remembering.account))]);
    return {
      what: "The same crash with nothing but Quasar's memory added: an ordinary account paid once",
      ok: payments.length === 1 && left >= FROM_FRIENDBOT - payments[0].units,
      seen: `${seen}, and ${xlm(left)} XLM are left of the ${xlm(FROM_FRIENDBOT)} it was opened with`,
    };
  };
  const steps = Promise.all([...run.done.map((s) => step(s, THROUGH)), ...run.refused.map((s) => step(s, REFUSED))]);
  const found = await Promise.all([steps.then(money), without(run.ordinary), withMemory(run.remembering), code(), stranger(), steps]);
  return found.flat().map(({ what, ok, seen }) => ({ what, ok, seen }));
}
