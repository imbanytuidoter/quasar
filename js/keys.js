// The account's two keys. Each signs what the network asks an account to authorize, and answers in
// the shape the contract expects: the `Signature` enum of contracts/account/src/lib.rs.
import { Address, Keypair, xdr } from '@stellar/stellar-sdk';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

/** FIPS 204 context strings, the same as in lib.rs. A test compares them. */
export const AS_OWNER = new TextEncoder().encode('quasar: owner signs');
export const AS_NEW_OWNER = new TextEncoder().encode('quasar: new owner accepts');

const answer = (kind, signature) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(kind), xdr.ScVal.scvBytes(signature)]);

/** The owner's post-quantum key, ML-DSA-65. Its `seed`, 64 hex digits, is all there is to save. */
export class OwnerKey {
  #secret;

  constructor(seed = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')) {
    const raw = Uint8Array.from(Buffer.from(seed, 'hex'));
    if (raw.length !== 32) throw new Error('an owner key is 32 bytes long');
    const { publicKey, secretKey } = ml_dsa65.keygen(raw);
    this.seed = seed;
    this.publicKey = publicKey;
    this.#secret = secretKey;
  }

  sign(payload) {
    return answer('Owner', ml_dsa65.sign(payload, this.#secret, { context: AS_OWNER }));
  }

  /** The signature `set_owner` wants from the key that is about to take the account over. */
  accept(account) {
    return ml_dsa65.sign(new Address(account).toScVal().toXDR(), this.#secret, { context: AS_NEW_OWNER });
  }

  matches(publicKey) {
    return Buffer.compare(this.publicKey, publicKey) === 0;
  }
}

/** The agent's everyday key, Ed25519. */
export class AgentKey {
  #pair;

  constructor(secret = Keypair.random().secret()) {
    this.#pair = Keypair.fromSecret(secret);
    this.secret = secret;
    this.publicKey = this.#pair.rawPublicKey();
  }

  sign(payload) {
    return answer('Agent', this.#pair.sign(payload));
  }

  matches(publicKey) {
    return Boolean(publicKey) && Buffer.compare(this.publicKey, publicKey) === 0;
  }
}
