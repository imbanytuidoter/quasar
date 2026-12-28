// The two keys, checked against an independent verifier and against the contract's own source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Address, Keypair, StrKey, scValToNative } from '@stellar/stellar-sdk';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { AS_NEW_OWNER, AS_OWNER, AgentKey, OwnerKey } from '../js/keys.js';
import { PROBLEMS } from '../js/refusals.js';
import { contract } from './helpers.js';

const account = contract(1);
const payload = new Uint8Array(32).fill(7);

test('the owner signs a payload for one purpose only', () => {
  const key = new OwnerKey();
  const [kind, signature] = scValToNative(key.sign(payload));
  assert.equal(kind, 'Owner');
  assert.ok(ml_dsa65.verify(signature, payload, key.publicKey, { context: AS_OWNER }));
  assert.ok(!ml_dsa65.verify(signature, payload, key.publicKey, { context: AS_NEW_OWNER }));
});

test('a new owner key accepts one account', () => {
  const key = new OwnerKey();
  const context = AS_NEW_OWNER;
  const name = (a) => new Address(a).toScVal().toXDR();
  assert.ok(ml_dsa65.verify(key.accept(account), name(account), key.publicKey, { context }));
  assert.ok(!ml_dsa65.verify(key.accept(account), name(contract(2)), key.publicKey, { context }));
});

test('the agent signs with Ed25519', () => {
  const key = new AgentKey();
  const [kind, signature] = scValToNative(key.sign(payload));
  assert.equal(kind, 'Agent');
  assert.ok(Keypair.fromRawEd25519Seed(StrKey.decodeEd25519SecretSeed(key.secret)).verify(payload, signature));
});

test('a key comes back from what is saved', () => {
  const [owner, agent] = [new OwnerKey(), new AgentKey()];
  assert.deepEqual(new OwnerKey(owner.seed).publicKey, owner.publicKey);
  assert.deepEqual(new AgentKey(agent.secret).publicKey, agent.publicKey);
  assert.match(owner.seed, /^[0-9a-f]{64}$/);
  assert.throws(() => new OwnerKey('abcd'), /32 bytes/);
});

test('the client and the contract agree on contexts and refusals', async () => {
  const source = await readFile(new URL('../contracts/account/src/lib.rs', import.meta.url), 'utf8');
  const context = (name) => new RegExp(`${name}: &\\[u8\\] = b"([^"]+)"`).exec(source)[1];
  assert.equal(Buffer.from(AS_OWNER).toString(), context('AS_OWNER'));
  assert.equal(Buffer.from(AS_NEW_OWNER).toString(), context('AS_NEW_OWNER'));
  const codes = [...source.matchAll(/^ {4}(\w+) = (1\d\d),$/gm)].map(([, name, code]) => [Number(code), name]);
  assert.equal(codes.length, 7);
  for (const [code, name] of codes) assert.equal(PROBLEMS[code]?.name, name);
});
