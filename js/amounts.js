// Token amounts: people write "0.5", contracts count whole smallest units. No floats in between.

/** As many as fit in the number a contract counts in. With so many, amounts in any two tokens add up and compare without rounding. */
export const MOST_DECIMALS = 38;

/** "0.5" with 7 decimals -> 5000000n. Throws rather than rounding. */
export function parseAmount(text, decimals) {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) throw new Error(`not an amount: ${text}`);
  const fraction = m[2] ?? '';
  if (fraction.length > decimals) throw new Error(`amount ${text} has more than ${decimals} decimals`);
  return BigInt(m[1] + fraction.padEnd(decimals, '0'));
}

/** An amount that somebody wants to send or allow, so more than nothing and no more than a contract can count. */
export function someOf(text, decimals) {
  const units = parseAmount(text, decimals);
  if (units === 0n) throw new Error('an amount has to be above zero');
  if (units >= 2n ** 127n) throw new Error(`${text} is more than a contract can count`);
  return units;
}

/** 5000000n with 7 decimals -> "0.5". */
export function formatAmount(units, decimals) {
  const s = String(units).padStart(decimals + 1, '0');
  const cut = s.length - decimals;
  return `${s.slice(0, cut)}.${s.slice(cut)}`.replace(/\.?0*$/, '');
}
