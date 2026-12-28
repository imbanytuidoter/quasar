import test from 'node:test';
import assert from 'node:assert/strict';
import { formatAmount, parseAmount, someOf } from '../js/amounts.js';

test('parses decimals into the token\'s smallest unit', () => {
  assert.equal(parseAmount('0.5', 7), 5_000_000n);
  assert.equal(parseAmount('12', 7), 120_000_000n);
  assert.equal(parseAmount('0.0000001', 7), 1n);
  assert.equal(parseAmount('3', 0), 3n);
});
test('refuses what it would have to guess or round', () => {
  for (const bad of ['', '-1', '1e3', '1,5', '.5', '0.00000001', 'abc', undefined]) {
    assert.throws(() => parseAmount(bad, 7), /amount/, String(bad));
  }
});
test('an amount to send or allow is above zero and no more than a contract can count', () => {
  const most = 2n ** 127n - 1n;
  assert.deepEqual([someOf('0.0000001', 7), someOf(`${most}`, 0)], [1n, most]);
  assert.throws(() => someOf('0.00', 7), /above zero/);
  assert.throws(() => someOf(`${most + 1n}`, 0), /more than a contract can count/);
});
test('formats without trailing zeros', () => {
  assert.equal(formatAmount(5_000_000n, 7), '0.5');
  assert.equal(formatAmount(120_000_000n, 7), '12');
  assert.equal(formatAmount(1n, 7), '0.0000001');
  assert.equal(formatAmount(0n, 7), '0');
});
