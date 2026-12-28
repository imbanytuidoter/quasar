// Talking to Stellar: building a transaction, having the account authorize it, sending it, and
// finding out for certain what became of it.
import {
  Account, Address, Asset, BASE_FEE, Keypair, Networks, Operation, StrKey, TransactionBuilder, authorizeInvocation, hash as sha256,
  nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import { formatAmount } from './amounts.js';
import { plain } from './content.js';
import { Refused } from './refusals.js';
import { NoAnswer, patiently, request, seconds } from './web.js';

export const TESTNET = {
  rpcUrl: 'https://soroban-testnet.stellar.org',
  passphrase: Networks.TESTNET,
  friendbot: 'https://friendbot.stellar.org',
  explorer: 'https://stellar.expert/explorer/testnet',
};
export const XLM = Asset.native().contractId(TESTNET.passphrase);
export const MOST_EVENTS = 10_000; // in one answer of an RPC server, which by itself gives 100

export const isContract = (a) => StrKey.isValidContract(a);
/** An account can be a classic one (G...) or a contract (C...). */
export const isAddress = (a) => StrKey.isValidEd25519PublicKey(a) || isContract(a);
/** The name of a transaction, or null if this is none. */
export const hashIn = (text) => (/^[0-9a-f]{64}$/.test(text) ? text : null);

// Contract arguments
export const address = (a) => new Address(a).toScVal();
export const amount = (n) => nativeToScVal(n, { type: 'i128' });
export const bytes = (b) => xdr.ScVal.scvBytes(b);
export const time = (seconds) => nativeToScVal(seconds, { type: 'u64' }); // or null for none
export const nothing = xdr.ScVal.scvVoid();

export const call = (contract, method, ...args) => Operation.invokeContractFunction({ contract, function: method, args });

/** What a contract says, or undefined if it means nothing: anybody can publish a contract, and it may answer anything. */
export function meaning(value) {
  try {
    return scValToNative(value);
  } catch {
    return undefined;
  }
}

/** Which events tell of a token leaving this address, for `to` if it is given. What goes back to whoever issued the token is burnt, not transferred. */
export const leaving = (from, to = []) => ['transfer', 'burn'].map((name) => [...[xdr.ScVal.scvSymbol(name), from].concat(to).map((v) => v.toXDR('base64')), '**']);

const SEND_WITHIN = 120; // seconds, before a transaction is called off

/**
 * The final state of a transaction that was sent. Until the network's own clock passes `deadline` a
 * missing transaction can still happen, so only then is it called off. Telling people to try again
 * any earlier could make them pay twice. It gives up when nobody answers, or the network stands still.
 */
export async function settled(server, hash, deadline, pause) {
  for (let silent = 0, left = 2 * SEND_WITHIN; silent < 30 && left > 0; left--, await pause(1)) {
    const seen = await server.getTransaction(hash).catch(() => null);
    if (!seen) {
      silent++;
      continue;
    }
    silent = 0;
    if (seen.status !== 'NOT_FOUND') return seen;
    if (Number(seen.latestLedgerCloseTime) > deadline) throw new Refused(`transaction ${hash} did not go through, nothing has changed`);
  }
  throw new Error(`the network does not say what became of transaction ${hash}. It may still go through, look it up before trying again`);
}

/** What has to be authorized for this host function to run, written down without asking anybody. */
function invocationOf({ type, invokeContract, createContractV2 }) {
  const { SorobanAuthorizedFunction: Allowed } = xdr;
  const allowed = type === 'hostFunctionTypeInvokeContract'
    ? Allowed.sorobanAuthorizedFunctionTypeContractFn(invokeContract)
    : Allowed.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(createContractV2);
  return new xdr.SorobanAuthorizedInvocation({ function: allowed, subInvocations: [] });
}

/** The address of a contract that is made this way. */
function placeOf({ contractIdPreimage }) {
  const id = new xdr.HashIdPreimageContractId({ networkId: sha256(Buffer.from(TESTNET.passphrase)), contractIdPreimage });
  return StrKey.encodeContract(sha256(xdr.HashIdPreimage.envelopeTypeContractId(id).toXDR()));
}

// Transactions need a source even when nobody will send them from there: reading, and x402 payments,
// which the facilitator rebuilds with an account of its own. This one belongs to nobody.
const NOBODY = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
export const BID = 1_000_000; // stroops at most for a place in a ledger. The network takes what it needs, BASE_FEE unless there is a crowd
const DEAREST = 100_000_000; // stroops, 10 XLM. No change costs more than one, not even the first account on a network that has been wiped
const ANSWER_WITHIN = 20_000; // milliseconds
const SOON = 5_000; // for what is asked over and over, so that a server which has fallen silent costs little time
const WRONG_QUESTION = [-32600, -32601, -32602]; // JSON-RPC codes. The others tell of trouble on the server, which may pass

function connect(rpcUrl) {
  const { protocol, hostname, host } = URL.canParse(rpcUrl) ? new URL(rpcUrl) : {};
  const here = ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);
  if (protocol !== 'https:' && !here) throw new Error(`an RPC server on another computer has to be reached over https: ${rpcUrl}`);
  const server = new rpc.Server(rpcUrl, { timeout: ANSWER_WITHIN, allowHttp: here });
  server.httpClient.interceptors.request.use((question) => {
    const again = ['sendTransaction', 'getTransaction'].includes(question.data.method);
    return again ? { ...question, timeout: SOON } : question;
  });
  // Left to itself the library reports a lost connection as `fetch failed`, half an answer as a TypeError,
  // and what the server says is wrong as an object that is not even an Error.
  const understand = (answer) => {
    const { jsonrpc, error } = answer.data ?? {};
    if (!jsonrpc) throw new NoAnswer(`${host} does not answer like an RPC server`);
    if (error) throw new (WRONG_QUESTION.includes(error.code) ? Error : NoAnswer)(`${host}: ${plain(error.message)}`);
    return answer;
  };
  server.httpClient.interceptors.response.use(understand, (e) => {
    throw e.response ? e : new NoAnswer(`${host} cannot be reached`, { cause: e });
  });
  return server;
}

/** What the network says when it does not even take a transaction. */
const TURNED_DOWN = {
  txBadSeq: 'another command of yours was running at the same time, try again',
  txInsufficientBalance: 'the key that pays network fees has run out of XLM',
};

/** What a contract has answered, and the fee the network would charge for that in stroops, with any rent that is due. */
const answerOf = ({ result, tx }) => ({ value: meaning(result), fee: Number(tx.fee) });

/** Says that the fee payer itself, and not a smart account, authorizes the call. */
export const PAYER = Symbol('payer');

export class Chain {
  /** @param {{rpcUrl?: string, payer?: import('@stellar/stellar-sdk').Keypair}} [options] `payer` pays network fees; reading needs none */
  constructor({ rpcUrl = process.env.QUASAR_RPC_URL || TESTNET.rpcUrl, server = connect(rpcUrl), payer, pause = seconds } = {}) {
    this.server = server;
    this.payer = payer;
    this.pause = pause;
  }

  /** The same network, with this key paying the fees. */
  paidBy(payer) {
    return new Chain({ ...this, payer });
  }

  /** Asks a contract something. Costs nothing and changes nothing. */
  async read(...question) {
    return (await this.look(...question)).value;
  }

  /** The same, but the `value` comes with the `fee` it would cost to ask in a transaction. */
  async look(...question) {
    return answerOf(await this.prepare(call(...question)));
  }

  /**
   * Looks at several things at once, each `[contract, method, ...args]`, and has them all answered as
   * of one ledger: with a payment between two answers they would contradict each other. A question
   * that a contract refuses, or that nobody is there to answer, gets undefined.
   */
  async readAll(questions) {
    for (let tries = 1; ; tries++) {
      const seen = await Promise.all(questions.map((q) => this.prepare(call(...q)).catch((e) => {
        if (e instanceof Refused) return undefined;
        throw e;
      })));
      const ledgers = seen.filter(Boolean).map((s) => s.ledger);
      const ledger = Math.max(...ledgers);
      if (tries === 5 || ledgers.every((l) => l === ledger)) return { ledger, answers: seen.map((s) => s && answerOf(s)) };
    }
  }

  /**
   * Makes a transaction ready to send. The authorization is written here and not taken from the
   * server, so a dishonest one cannot change what is authorized, only for how long. The network then runs
   * the transaction without sending it, and what a contract would refuse throws `Refused` at this point.
   *
   * @param {object} operation
   * @param {object} [options]
   * @param {{account: string, key: {sign: Function}} | PAYER} [options.as] who authorizes it
   * @param {number} [options.ledgers] how long the authorization of a smart account is valid
   * @param {object} [options.touches] the storage a rent operation is about
   */
  async prepare(operation, { as, ledgers = 60, source = NOBODY, touches } = {}) {
    // What is meant to happen runs out of time by the clock of the network: the one on this computer may be wrong.
    const now = (as || source !== NOBODY) && (await this.#ask(() => this.server.getLatestLedger()));
    let ready = operation;
    if (as) {
      const { hostFunction } = operation.body.invokeHostFunctionOp;
      ready = Operation.invokeHostFunction({ func: hostFunction, auth: [await authorization(invocationOf(hostFunction), as, now.sequence + ledgers)] });
    }
    const [from, fee] = source === NOBODY ? [new Account(NOBODY, '0'), BASE_FEE] : [await this.#ask(() => this.#payingAccount(source)), String(BID)];
    const builder = new TransactionBuilder(from, { fee, networkPassphrase: TESTNET.passphrase }).addOperation(ready)
      .setTimebounds(0, now ? Number(now.closeTime) + SEND_WITHIN : 0);
    const draft = (touches ? builder.setSorobanData(touches) : builder).build();

    const trial = await this.#ask(async () => {
      const seen = await this.server.simulateTransaction(draft);
      // What contracts refuse is a HostError. Anything else went wrong on the server and says nothing about them.
      if (rpc.Api.isSimulationError(seen) && !seen.error.startsWith('HostError')) throw new NoAnswer(`the network cannot be asked now: ${plain(seen.error)}`);
      return seen;
    });
    if (rpc.Api.isSimulationError(trial)) throw new Refused(trial.error, trial.events);
    const tx = rpc.assembleTransaction(draft, trial).build();
    return { tx, ledger: trial.latestLedger, result: trial.result?.retval };
  }

  /** Sends an operation from the fee payer's account and waits until it is final. */
  async change(operation, { as, touches } = {}) {
    if (!this.payer) throw new Error('somebody has to pay the network fee');
    const { tx } = await this.prepare(operation, { as, touches, source: this.payer.publicKey() });
    if (tx.operations[0].auth?.length > (as ? 1 : 0)) throw new Error('the server asks for an authorization this call should not need');
    if (Number(tx.fee) > DEAREST) throw new Error(`the server asks for a network fee of ${formatAmount(tx.fee, 7)} XLM, far more than this can cost. Nothing was sent`);
    return this.submit(tx);
  }

  /** The second half of that: signs for the fee, sends, and waits. A transaction that fails has its hash in the error. */
  async submit(tx) {
    tx.sign(this.payer);
    await this.#send(tx);
    const hash = Buffer.from(tx.hash()).toString('hex');
    const end = await settled(this.server, hash, Number(tx.timeBounds.maxTime), this.pause);
    if (end.status !== 'SUCCESS') throw Object.assign(new Refused(`transaction ${hash} failed`, end.diagnosticEventsXdr), { hash });
    return { hash };
  }

  /**
   * Hands a signed transaction to the network, again if the network is busy or its answer gets lost.
   * That cannot pay twice: it stays the same transaction, and one transaction happens once at most.
   */
  async #send(tx) {
    let lost = false; // an answer, so the transaction may have arrived
    for (const wait of [1, 2, 4, 8, 0]) {
      const answer = await this.server.sendTransaction(tx).catch(() => null);
      lost ||= !answer;
      if (answer?.status === 'ERROR' && !lost) {
        const { type } = answer.errorResult.result;
        throw new Refused(TURNED_DOWN[type] ?? type);
      }
      if (answer && answer.status !== 'TRY_AGAIN_LATER') return;
      await this.pause(wait);
    }
    if (!lost) throw new Error('the network is too busy and nothing was sent, try again in a minute');
  }

  /**
   * Puts a contract on the network: its code, then one instance of it. Returns the new address. What code it runs and
   * where it is are worked out here: a dishonest server could name a contract of its own.
   */
  async create(wasm, ...constructorArgs) {
    await this.change(Operation.uploadContractWasm({ wasm }));
    const deployer = new Address(this.payer.publicKey());
    const creation = Operation.createCustomContract({ address: deployer, wasmHash: sha256(wasm), constructorArgs });
    await this.change(creation, { as: PAYER });
    return placeOf(creation.body.invokeHostFunctionOp.hostFunction.createContractV2);
  }

  /** The account that pays the fees, as it is now. The library has a question for this, but takes any trouble for a missing account. */
  async #payingAccount(id) {
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(id).xdrPublicKey() }));
    const { entries: [found] } = await this.server.getLedgerEntries(key);
    if (!found) throw new NoAnswer('the key that pays network fees has no account on testnet'); // yet: a server can be a little behind
    return new Account(id, String(found.val.account.seqNum));
  }

  #ask(question) {
    return patiently(question, this.pause);
  }
}

async function authorization(rootInvocation, as, validUntilLedgerSeq) {
  if (as === PAYER) {
    return new xdr.SorobanAuthorizationEntry({ rootInvocation, credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount() });
  }
  return authorizeInvocation({
    invocation: rootInvocation,
    publicKey: as.account,
    signer: async (_preimage, payload) => ({ signatureScVal: as.key.sign(payload) }),
    validUntilLedgerSeq,
    networkPassphrase: TESTNET.passphrase,
  });
}

/** Test XLM for a new account. Asking twice does no harm: it gives them once. */
export async function friendbot(publicKey, pause = seconds) {
  await patiently(async () => {
    const response = await request(`${TESTNET.friendbot}?addr=${publicKey}`, { signal: AbortSignal.timeout(ANSWER_WITHIN) });
    if (response.ok || response.status === 400) return; // 400: it has some already
    throw Object.assign(new Error(`no test XLM from friendbot (HTTP ${response.status})`), { response });
  }, pause);
}
