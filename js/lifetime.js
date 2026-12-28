// Stellar storage is rented. An account is several records: itself, the contract code, one for each approved
// service and, kept by every token, one for the money in it. When the rent of a record runs out it is archived,
// and the next transaction that needs it pays to bring it back. A token also has each payment extend the record
// of the money to 30 days. All of that goes into the network fee, which facilitators pay, but only up to a limit.
// Above it they refuse the payment, and that is what we call asleep. So the owner has to pay the rent in time.
import { Contract, Operation, SorobanDataBuilder, StrKey, xdr } from '@stellar/stellar-sdk';
import { address } from './chain.js';
import { patiently } from './web.js';

export const DAY_LEDGERS = 17_280;
const LEDGER_SECONDS = 5;
const RENEW_LEDGERS = 30 * DAY_LEDGERS; // as long as the contract's own owner calls keep it, see lib.rs
const MONEY_LEDGERS = 60 * DAY_LEDGERS; // while more than 29 days are left, payments pay no rent for the money
const AHEAD_LEDGERS = 25 * DAY_LEDGERS; // with fewer left, they may have to pay more of it than facilitators do
export const MOST_FEE = 50_000; // stroops for one payment, unless a facilitator is set up otherwise

/** A record that a contract keeps under this key. */
const record = (contract, key) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: address(contract).address, key, durability: xdr.ContractDataDurability.persistent,
}));

/** Where our contract keeps an approval: `Slot::Service(Service { token, payee })` in lib.rs. */
export function approvalKey(account, { token, to }) {
  const field = (name, value) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val: address(value) });
  return record(account, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Service'), xdr.ScVal.scvMap([field('payee', to), field('token', token)])]));
}

/** Where Stellar's own token contract keeps what an account has, and the usual ones after it. */
const balanceKey = (account, token) => record(token, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Balance'), address(account)]));

/**
 * How many ledgers the account has left, and each of the approvals together with the money for it: 0 if rent is
 * due already, undefined if there is no such approval. `own`, `money` and `archived` are for `renewal`.
 */
export async function lifetime(server, account, services, tokens) {
  /** The records under these keys. An archived one is still there. One that is not was never made, or taken away. */
  const read = async (...keys) => {
    const { entries, latestLedger } = await patiently(() => server.getLedgerEntries(...keys));
    const seen = new Map(entries.map(({ key, val, liveUntilLedgerSeq = 0 }) =>
      [key.toXDR('base64'), { key, val, left: Math.max(0, liveUntilLedgerSeq - latestLedger) }]));
    return keys.map((key) => seen.get(key.toXDR('base64')));
  };
  const [self, ...rest] = await read(
    new Contract(account).getFootprint(), ...services.map((s) => approvalKey(account, s)), ...tokens.map((t) => balanceKey(account, t)),
  );
  if (!self) return { ledgersLeft: 0, approvals: [], own: [], money: [], archived: [] };
  const { wasmHash: hash } = self.val.contractData.val.instance.executable;
  const [code] = await read(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash })));
  const [approvals, money] = [rest.slice(0, services.length), rest.slice(services.length)];
  const moneyLeft = (token) => Math.max(0, (money[tokens.indexOf(token)]?.left ?? Infinity) - AHEAD_LEDGERS);
  const own = [self, code, ...approvals];
  const keys = (records, which) => records.filter((r) => r && which(r)).map((r) => r.key);
  return {
    ledgersLeft: Math.min(self.left, code.left),
    approvals: services.map(({ token }, i) => approvals[i] && Math.min(approvals[i].left, moneyLeft(token))),
    own: keys(own, () => true),
    money: keys(money, (r) => r.left < RENEW_LEDGERS + AHEAD_LEDGERS),
    archived: keys([...own, ...money], (r) => r.left === 0),
  };
}

/**
 * Whether the balance of `payee` in a token is still to be opened, or brought back, by whoever pays there next. That
 * costs more than facilitators pay. Only contracts keep a balance this way.
 */
export async function unopened(server, payee, token) {
  if (!StrKey.isValidContract(payee)) return false;
  const { entries: [found], latestLedger } = await patiently(() => server.getLedgerEntries(balanceKey(payee, token)));
  return !(found?.liveUntilLedgerSeq > latestLedger);
}

/** When that is, going by the usual pace of the network. */
export const lastDay = (ledgersLeft) => new Date(Date.now() + ledgersLeft * LEDGER_SECONDS * 1000).toISOString().slice(0, 10);

/** What to submit to pay the rent for 30 days from now: archived records first have to be restored. */
export function renewal({ own, money, archived }) {
  const extend = (keys, extendTo) => ({ operation: Operation.extendFootprintTtl({ extendTo }), touches: new SorobanDataBuilder().setReadOnly(keys).build() });
  const steps = [];
  if (archived.length) steps.push({ operation: Operation.restoreFootprint(), touches: new SorobanDataBuilder().setReadWrite(archived).build() });
  if (own.length) steps.push(extend(own, RENEW_LEDGERS));
  if (money.length) steps.push(extend(money, MONEY_LEDGERS));
  return steps;
}

/**
 * Whether facilitators would refuse a payment because of the rent that is due, going by what the network would
 * charge for looking at the approval and at the money. The payment needs the same records and costs about 3,000
 * stroops more than both.
 */
export const asleep = (...answers) => answers.reduce((sum, answer) => sum + (answer?.fee ?? 0), 0) > MOST_FEE - 5_000;
