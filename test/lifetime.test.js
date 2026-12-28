// Stellar archives storage nobody pays for. An account works while its own record and its code are there,
// and a service can be paid while the record of its approval is, and the one with the money.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Keypair } from '@stellar/stellar-sdk';
import { asleep, lastDay, lifetime, renewal } from '../js/lifetime.js';
import { contract, renting } from './helpers.js';

const DAY = 17_280; // ledgers
const [account, usd, eur] = [contract(1), contract(2), contract(4)];
const budgets = [{ token: usd, to: Keypair.random().publicKey() }, { token: eur, to: contract(3) }];

/**
 * What becomes of an account in ledger 1000, given how many days its records have left: itself, two approvals,
 * the money in both tokens, the code. 0 for an archived one, undefined for one that is not there.
 */
const look = (...days) => lifetime(renting(1000, ...days.map((d) => d && 1000 + d * DAY)), account, budgets, [usd, eur]);
const left = async (...days) => {
  const { ledgersLeft, approvals } = await look(...days);
  return [ledgersLeft, ...approvals].map((n) => n && n / DAY);
};

test('the account lives as long as its own record and its code', async () => {
  assert.deepEqual(await left(4, 2, 3, 60, 60, 8), [4, 2, 3]);
  assert.deepEqual(await left(8, 2, 3, 60, 60, 4), [4, 2, 3]);
  assert.deepEqual(await left(0, 2, 3, 60, 60, 4), [0, 2, 3]);
  assert.deepEqual(await left(4, 2, 3, 60, 60, 0), [0, 2, 3]);
});

// The contract's own tests write down what it and the token store, and under which keys.
test('an approval and the money are looked for where the contracts keep them', async () => {
  const { ledger } = JSON.parse(await readFile(new URL('../contracts/account/test_snapshots/test/a_payment_emits_the_token_event_only.1.json', import.meta.url)));
  const kept = ledger.ledger_entries.map((e) => e.entry.data.contract_data).filter((d) => d?.key.vec).map(({ contract, key, durability }) => ({ contract, key, durability }));
  const [{ contract: self, key: { vec: [, { map: [payee, { val: { address: token } }] }] } }] = kept;
  const { own, money } = await lifetime(renting(1, 9, 9, 9, 9), self, [{ to: payee.val.address, token }], [token]);
  assert.deepEqual([own.at(-1), ...money].map((key) => key.toJSON().contract_data), kept.slice(0, 2));
});

// The oldest approval runs out first, often after it has ended anyway.
test('an approval that has run out sleeps alone', async () => {
  assert.deepEqual(await left(4, 0, 3, 60, 60, 8), [4, 0, 3]);
});

// The list on disk can name a service whose approval never got to the network.
test('an approval that is not there says nothing about the account', async () => {
  assert.deepEqual(await left(4, undefined, 3, 60, 60, 8), [4, undefined, 3]);
});

// A token pays for the record of a balance up to 30 days ahead, at the expense of whoever moves the money.
test('money has to be paid for well ahead of the payments', async () => {
  assert.deepEqual(await left(20, 20, 20, 30, 60, 20), [20, 5, 20]);
  assert.deepEqual(await left(20, 20, 20, 24, undefined, 20), [20, 0, 20]);
});

test('an account that is not there has nothing left', async () => {
  assert.deepEqual(await look(undefined, 2, 3, 60, 60), { ledgersLeft: 0, approvals: [], own: [], money: [], archived: [] });
});

/** What a renewal does, step by step: how many records it is about, and for how many days ahead it pays. */
async function steps(...days) {
  return renewal(await look(...days)).map(({ operation, touches }) => {
    const { readOnly, readWrite } = touches.resources.footprint;
    const { type, extendFootprintTtlOp } = operation.body;
    return type === 'restoreFootprint' ? ['restore', readWrite.length] : ['extend', readOnly.length, extendFootprintTtlOp.extendTo / DAY];
  });
}

test('renewing pays for 30 days of everything, and for the money that much ahead', async () => {
  assert.deepEqual(await steps(4, 2, 3, 30, 30, 8), [['extend', 4, 30], ['extend', 2, 60]]);
  assert.deepEqual(await steps(4, 2, 3, 60, undefined, 8), [['extend', 4, 30]], 'nothing to pay for where there is enough, or no money');
  assert.deepEqual(await steps(4, 2, undefined, 30, 59, 8), [['extend', 3, 30], ['extend', 1, 60]]);
  assert.deepEqual(await steps(0, 0, 3, 0, 60, 0), [['restore', 4], ['extend', 4, 30], ['extend', 1, 60]], 'archived records have to be brought back first');
});

// These fees are from testnet: 7,524 for an approval and 6,610 for a balance whose rent is paid, 16,905 for the payment.
test('something is asleep when facilitators would not pay the rent that is due', () => {
  assert.equal(asleep({ fee: 7_524 }, { fee: 6_610 }), false);
  assert.equal(asleep({ fee: 7_524 }, { fee: 22_585 }), false, 'four days without a payment');
  assert.equal(asleep({ fee: 7_524 }, { fee: 39_450 }), true, 'nine days');
  assert.equal(asleep({ fee: 7_524 }, { fee: 117_593 }), true, 'an archived balance');
  assert.equal(asleep({ fee: 71_874 }, { fee: 6_610 }), true, 'an archived approval');
  assert.equal(asleep({ fee: 7_524 }, undefined), false, 'a token that does not answer');
  assert.equal(asleep({ fee: 71_874 }, undefined), true, 'nor does it change what the approval needs');
});

test('the day an account falls asleep goes by the pace of the network', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-25T12:00:00Z') });
  assert.equal(lastDay(30 * DAY), '2027-01-24');
});
