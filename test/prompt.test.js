// The password as a person types it: a question on the screen, a line, the next question.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const PROMPT = JSON.stringify(new URL('../js/prompt.js', import.meta.url));

/** Types a line whenever one is asked for, or nothing more, and gives what the function made of them, what was on the screen, and how the program ended. */
async function type(what, lines, { terminal = true, password = '' } = {}) {
  const code = `import { ${what} } from ${PROMPT}; process.stdin.isTTY = ${terminal}; console.log(await ${what}().catch((e) => e.message));`;
  const program = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, QUASAR_PASSWORD: password }, timeout: 30_000 });
  const seen = { answer: '', screen: '' };
  program.stdout.on('data', (d) => (seen.answer += d));
  program.stderr.on('data', (d) => {
    seen.screen += d;
    if (!/[:)] $/.test(seen.screen)) return;
    if (lines.length) program.stdin.write(`${lines.shift()}\n`);
    else program.stdin.end();
  });
  const [exit] = await once(program, 'close');
  return { ...seen, exit };
}

// An agent on this computer can read the file, and try as many passwords as it likes.
test('a new password has eight characters or more, is typed twice alike and never shown', async () => {
  const [first, again] = ['New password for the owner key, at least 8 characters: \n', 'The same password again: \n'];
  const [alike, short, different] = await Promise.all([
    ['hunter22', 'hunter22'], ['', 'hunter2', 'hunter22', 'hunter22'], ['hunter22', 'hunter23', 'hunter22', 'hunter22'],
  ].map((lines) => type('newPassword', lines)));
  assert.deepEqual(alike, { answer: 'hunter22\n', screen: `${first}${again}`, exit: 0 });
  assert.deepEqual(short, { answer: 'hunter22\n', screen: `${`${first}That is too short\n`.repeat(2)}${first}${again}`, exit: 0 });
  assert.deepEqual(different, { answer: 'hunter22\n', screen: `${first}${again}These two are different\n${first}${again}`, exit: 0 });
});

test('the password of a locked key is typed, or comes from the environment', async () => {
  const [typed, given, neither] = await Promise.all([
    type('askPassword', ['hunter2']), type('askPassword', [], { terminal: false, password: 'hunter2' }), type('askPassword', [], { terminal: false }),
  ]);
  assert.deepEqual(typed, { answer: 'hunter2\n', screen: 'Password of the owner key: \n', exit: 0 });
  assert.deepEqual(given, { answer: 'hunter2\n', screen: '', exit: 0 });
  assert.equal(neither.answer, 'the owner key is locked: run this in a terminal, or set QUASAR_PASSWORD\n');
});

// The owner key pays without a limit, so whatever else is typed there has to leave the money where it is.
test('only y or yes is a yes', async () => {
  const answers = ['y', ' YES ', 'n', '', 'okay', 'yesterday'].map((line) => [line]);
  const said = await Promise.all([...answers, []].map((lines) => type('agrees', lines)));
  assert.deepEqual(said.map(({ answer }) => answer.trim()), ['true', 'true', 'false', 'false', 'false', 'false', 'false']);
});

test('Ctrl+C at the question ends the program', async () => {
  assert.deepEqual(await type('askPassword', ['\x03']), { answer: '', screen: 'Password of the owner key: ', exit: 130 });
});
