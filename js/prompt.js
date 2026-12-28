// Asking for the owner key's password without showing it.
import { createInterface } from 'node:readline/promises';

async function ask(question) {
  const line = createInterface({ input: process.stdin, terminal: true }); // without an `output` nothing that is typed is shown
  line.on('SIGINT', () => process.exit(130));
  process.stderr.write(question);
  try {
    return await line.question('');
  } finally {
    line.close();
    process.stderr.write('\n');
  }
}

/** A question that only "y" or "yes" says yes to. */
export async function agrees(question) {
  const line = createInterface({ input: process.stdin, output: process.stderr });
  line.on('SIGINT', () => process.exit(130));
  const gone = new Promise((done) => line.on('close', () => done(''))); // Ctrl+D
  const answer = await Promise.race([line.question(`${question} (y/n) `), gone]);
  line.close();
  return /^y(es)?$/i.test(answer.trim());
}

/** The password of a locked owner key: from QUASAR_PASSWORD, or typed in. */
export async function askPassword() {
  if (process.env.QUASAR_PASSWORD) return process.env.QUASAR_PASSWORD;
  if (!process.stdin.isTTY) throw new Error('the owner key is locked: run this in a terminal, or set QUASAR_PASSWORD');
  return ask('Password of the owner key: ');
}

const SHORTEST = 8; // characters
/** Whoever has the file can try passwords as fast as this computer lets them. */
export const isShort = (password) => [...password].length < SHORTEST;

/** A password to lock the owner key with, typed twice. */
export async function newPassword() {
  for (let wrong; ; process.stderr.write(`${wrong}\n`)) {
    const password = await ask(`New password for the owner key, at least ${SHORTEST} characters: `);
    if (isShort(password)) wrong = 'That is too short';
    else if ((await ask('The same password again: ')) === password) return password;
    else wrong = 'These two are different';
  }
}
