// Why a payment was refused, in words an agent or its owner can act on.
import { plain } from './content.js';

/** Error codes: ours from 101, as in lib.rs, the rest from Stellar's token contract. */
export const PROBLEMS = {
  101: { name: 'NoAgent', means: 'the owner has taken the agent key away' },
  102: { name: 'NotAPayment', means: 'the agent key can only pay' },
  103: { name: 'NotApproved', means: 'the owner has not approved this service' },
  104: { name: 'Expired', means: "the owner's approval of this service has run out" },
  105: { name: 'OverPaymentLimit', means: 'this is more than the owner allows in one payment to this service' },
  106: { name: 'OverDailyLimit', means: "this would go over today's limit for this service, which starts again at 00:00 UTC" },
  107: { name: 'BadLimit', means: 'a limit has to be above zero, one payment within the daily limit, and the end in the future' },
  10: { name: 'NotEnoughMoney', means: 'not enough money in the account' },
  13: { name: 'NoTrustline', means: 'the recipient cannot receive this token' },
  14: { name: 'NewAccount', means: 'the recipient has no account yet, and this is too little to open one' },
};
export const BAD_SIGNATURE = { name: 'BadSignature', means: 'the key does not match the account' };
/** Rent is due, more than facilitators pay, see lifetime.js. */
export const ASLEEP = { name: 'Asleep', means: 'something this payment needs is asleep, and the owner has to renew the account to wake it' };
/** The service is paid at the address of a contract that has no balance yet, or an archived one, see lifetime.js. */
export const UNOPENED = { name: 'Unopened', means: 'the first payment to this service costs more than facilitators pay, so the owner has to send it any amount first' };
/** An account that was there before has gone with the rest of testnet. */
const NO_CONTRACT = { name: 'NoContract', means: 'there is no such contract on testnet, which is wiped a few times a year' };
/** Those that go away when the owner approves the service or gives it higher limits. */
export const NEEDS_LIMITS = ['NotApproved', 'Expired', 'OverPaymentLimit', 'OverDailyLimit'];

function problemIn(events) {
  for (const { event } of events) {
    const error = event.body.v0.topics[1]?.error;
    if (error?.type === 'sceContract') return PROBLEMS[error.contractCode];
    if (error?.type === 'sceCrypto') return BAD_SIGNATURE;
    if (error?.type === 'sceStorage' && error.code.name === 'scecMissingValue') return NO_CONTRACT;
  }
}

/** Means the network has said no, and nothing was paid. */
export class Refused extends Error {
  /**
   * @param {string} report what the network said
   * @param {object[]} events its diagnostic events. When an account refuses, the report says only
   *   that authorization failed, and the reason is in the first of the error events.
   * @param {{name: string, means: string}} problem the reason, where it is known without them
   */
  constructor(report, events = [], problem = problemIn(events)) {
    const says = plain(report.split('\n')[0]);
    super(problem ? `refused: ${problem.means} (${problem.name})` : `refused by the network: ${says}`);
    this.problem = problem ?? { name: 'Unknown', means: says };
    this.code = this.problem.name;
  }
}
