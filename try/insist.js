// Quasar never sends a payment that would be refused, because the network tries each one first. A thief with the agent key
// need not care: here such a payment is sent all the same. It fails on the ledger too, and everybody can look it up there.
import { Operation, SorobanDataBuilder, TransactionBuilder, authorizeEntry } from '@stellar/stellar-sdk';
import { TESTNET } from '../js/chain.js';
import { approvalKey, lifetime } from '../js/lifetime.js';

const VALID = 60; // ledgers
/** More than any of these calls takes: what has not been tried has no measure of its own. */
const ROOM = [60_000_000, 50_000, 50_000]; // instructions, bytes read and bytes written
const FEE = 20_000_000; // stroops at most. What is left over comes back

/**
 * Sends a call authorized with `key` without asking whether the account would allow it. The payer of `chain` pays the network
 * fee. `service` is who gets the money, if it is a payment. Always throws: `Refused` with the hash, unless something else went wrong.
 */
export async function insist(chain, operation, { account, key }, service) {
  const { tx: draft, ledger } = await chain.prepare(operation, { source: chain.payer.publicKey() }); // writes down who would have to authorize it
  const { func, auth: [entry] } = draft.operations[0];
  const signer = async (_preimage, payload) => ({ signatureScVal: key.sign(payload) });
  const signed = await authorizeEntry(entry, signer, ledger + VALID, TESTNET.passphrase);

  // A transaction may touch only what it names, and what the account looks at to refuse it is not named yet.
  const data = new SorobanDataBuilder(draft.toEnvelope().value.tx.ext.value);
  const named = new Set([...data.getReadOnly(), ...data.getReadWrite()].map((k) => k.toXDR('base64')));
  const { own } = await lifetime(chain.server, account, [], []);
  const more = [...own, ...(service ? [approvalKey(account, service)] : [])].filter((k) => !named.has(k.toXDR('base64')));
  const sorobanData = data.appendFootprint(more, []).setResources(...ROOM).setResourceFee(FEE).build();
  const tx = TransactionBuilder.cloneFrom(draft, { sorobanData }).clearOperations().addOperation(Operation.invokeHostFunction({ func, auth: [signed] })).build();
  await chain.submit(tx);
  throw new Error('the account has allowed it');
}
