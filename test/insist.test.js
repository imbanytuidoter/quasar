// Sending what the network has said no to, against a network that answers from a script.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Contract, SorobanDataBuilder, buildAuthorizationEntryPreimage, hash as sha256, xdr } from '@stellar/stellar-sdk';
import { TESTNET, address, amount, call } from '../js/chain.js';
import { AgentKey } from '../js/keys.js';
import { approvalKey } from '../js/lifetime.js';
import { Refused } from '../js/refusals.js';
import { insist } from '../try/insist.js';
import { contract, offline } from './helpers.js';

const [account, token, to] = [contract(1), contract(2), contract(3)];
const self = new Contract(account).getFootprint();
const names = (keys) => keys.map((key) => key.toXDR('base64'));

/** Sends `operation` with this key. The network has written down that it reads `reads` and changes `changes`. */
async function sending(operation, key, service, { reads = [], changes = [] } = {}) {
  const { NotApproved } = JSON.parse(await readFile(new URL('fixtures/refusals.json', import.meta.url)));
  const unsigned = (await offline().prepare(operation, { as: { account, key: new AgentKey() } })).tx.operations[0].auth;
  const chain = offline({ transactionData: new SorobanDataBuilder().setFootprint(reads, changes), result: { auth: unsigned, retval: xdr.ScVal.scvVoid() } });
  const { getLedgerEntries } = chain.server;
  const code = { contractData: { val: { instance: { executable: { wasmHash: Buffer.alloc(32, 9) } } } } };
  Object.assign(chain.server, {
    getLedgerEntries: async (...keys) => (keys[0].type === 'account' ? getLedgerEntries(...keys) : { latestLedger: 1000, entries: keys.map((k) => ({ key: k, val: code, liveUntilLedgerSeq: 2000 })) }),
    sendTransaction: async (tx) => (chain.sent = tx, { status: 'PENDING' }),
    getTransaction: async () => ({ status: 'FAILED', diagnosticEventsXdr: NotApproved.events.map((e) => xdr.DiagnosticEvent.fromXDR(e, 'base64')) }),
  });
  const refusal = await insist(chain, operation, { account, key }, service).then(() => assert.fail('it went through'), (e) => e);
  const { resources, resourceFee } = chain.sent.toEnvelope().value.tx.ext.value;
  const { footprint } = resources;
  return { refusal, tx: chain.sent, reads: names(footprint.readOnly), changes: names(footprint.readWrite), resources, resourceFee };
}

test('a payment that the account refuses is sent all the same, and the refusal has a transaction', async () => {
  const [key, money] = [new AgentKey(), new Contract(token).getFootprint()];
  const payment = call(token, 'transfer', address(account), address(to), amount(5n));
  const { refusal, tx, reads, changes, resources, resourceFee } = await sending(payment, key, { token, to }, { changes: [money] });
  assert.ok(refusal instanceof Refused);
  assert.deepEqual([refusal.code, refusal.hash], ['NotApproved', Buffer.from(tx.hash()).toString('hex')]);
  const [entry] = tx.operations[0].auth;
  const payload = sha256(buildAuthorizationEntryPreimage(entry, entry.credentials.addressV2.signatureExpirationLedger, TESTNET.passphrase).toXDR());
  assert.equal(entry.credentials.addressV2.signature.toXDR('base64'), key.sign(payload).toXDR('base64'), 'with the key that the thief has');
  // A transaction may touch only what it names. Without these it would fail for that, and not because the account refuses it.
  assert.deepEqual(changes, names([money]));
  assert.deepEqual([reads.length, reads.includes(names([self])[0]), reads.includes(names([approvalKey(account, { token, to })])[0])], [3, true, true], 'the account, its code and the approval');
  assert.ok(Number(tx.fee) > Number(resourceFee) && resourceFee > 0n);
  // On 28 December 2026 five full ledgers in a row had no room for 50,000 bytes, and then the network forgets a transaction.
  assert.deepEqual([resources.diskReadBytes, resources.writeBytes], [5_000, 5_000]);
});

// The network does not take a transaction that names the same thing twice.
test('a call of the account itself names the account once', async () => {
  const { reads, changes } = await sending(call(account, 'set_agent', xdr.ScVal.scvVoid()), new AgentKey(), undefined, { changes: [self] });
  assert.deepEqual([reads.length, changes], [1, names([self])]);
});
