// The files on disk: replaced in one step, and the owner's opened by its password only.
import test from 'node:test';
import assert from 'node:assert/strict';
import files, { mkdir, open, readFile, readdir, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { OwnerKey } from '../js/keys.js';
import { alone, currentOwner, nextOwner, readJson, readOwner, writeJson, writeOwner } from '../js/store.js';
import { folder } from './helpers.js';

/** Does this in a time of its own, in which every pause is over at once. Date.now() does not go along, as a clock can be set. */
async function hurried(t, work) {
  let time = 0;
  const { mock: now } = t.mock.method(performance, 'now', () => time);
  const { mock: pause } = t.mock.method(globalThis, 'setTimeout', (done, ms) => (time += ms, setImmediate(done)));
  try {
    return await work();
  } finally {
    now.restore();
    pause.restore();
  }
}

test('a saved file reads back and leaves nothing else behind', async (t) => {
  const dir = await folder(t);
  const file = join(dir, 'nested', 'agent.json');
  assert.equal(await readJson(file), undefined);
  await writeJson(file, { a: 1 });
  await writeJson(file, { a: 2 });
  assert.deepEqual(await readJson(file), { a: 2 });
  assert.deepEqual(await readdir(join(dir, 'nested')), ['agent.json']);
  assert.match(await readFile(file, 'utf8'), /\n$/);
});

// Windows refuses to replace a file while an agent, or an antivirus, has it open.
test('a file that somebody is reading at that moment is replaced all the same', async (t) => {
  const file = join(await folder(t), 'agent.json');
  await writeJson(file, { a: 1 });
  const reader = await open(file);
  const saved = writeJson(file, { a: 2 });
  await setTimeout(100);
  await reader.close();
  await saved;
  assert.deepEqual(await readJson(file), { a: 2 });
});

test('a file that another program holds is read when it lets go, where that can happen', async (t) => {
  const file = join(await folder(t), 'agent.json');
  await writeJson(file, { a: 1 });
  let held = 3;
  const { readFile } = files;
  t.mock.method(files, 'readFile', async (...what) => {
    if (held-- > 0) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return readFile(...what);
  });
  syncBuiltinESMExports();
  const seen = await readJson(file).catch((e) => e.message);
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.deepEqual(seen, process.platform === 'win32' ? { a: 1 } : `cannot read ${file}: EBUSY: resource busy or locked`);
});

test('what cannot be saved is an error, and what was there stays', async (t) => {
  const dir = await folder(t);
  const file = join(dir, 'agent.json');
  await mkdir(join(file, 'in the way'), { recursive: true });
  await assert.rejects(hurried(t, () => writeJson(file, { a: 1 })), /agent\.json/); // Windows says the same of a file in use, so there it takes five seconds
  assert.deepEqual(await readdir(dir), ['agent.json']);
  assert.deepEqual(await readdir(file), ['in the way']);
});

// What it could still write may be a part of a key.
test('a full disk changes nothing, and no half of a file is left behind', async (t) => {
  const dir = await folder(t);
  const file = join(dir, 'owner.json');
  await writeJson(file, { a: 1 });
  const { writeFile } = files;
  t.mock.method(files, 'writeFile', async (draft, text, options) => {
    await writeFile(draft, text.slice(0, 5), options);
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  });
  syncBuiltinESMExports();
  await assert.rejects(writeJson(file, { a: 2 }), /no space left/);
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.deepEqual([await readdir(dir), await readJson(file)], [['owner.json'], { a: 1 }]);
});

test('programs that save at the same time never mix their files up', async (t) => {
  const dir = await folder(t);
  const file = join(dir, 'agent.json');
  const versions = Array.from({ length: 12 }, (_, n) => ({ n, text: 'x'.repeat(n * 3000) }));
  await Promise.all(versions.map((v) => writeJson(file, v)));
  const left = await readJson(file);
  assert.deepEqual(left, versions[left.n]);
  assert.deepEqual(await readdir(dir), ['agent.json']);
});

test('programs that change the same file take turns, and one that was stopped half way does not hold up the rest', async (t) => {
  const dir = await folder(t);
  const file = join(dir, 'agent.json');
  await writeJson(file, { n: 0 });
  const add = () => alone(file, async () => writeJson(file, { n: (await readJson(file)).n + 1 }));
  await Promise.all(Array.from({ length: 8 }, add));
  assert.deepEqual(await readJson(file), { n: 8 });
  await assert.rejects(alone(file, async () => { throw new Error('disk full'); }), /disk full/);
  assert.deepEqual(await readdir(dir), ['agent.json'], 'the turn is given back');
  await assert.rejects(alone(join(dir, 'x'.repeat(300)), () => assert.fail('it had no turn')), { syscall: 'mkdir' });
  await mkdir(`${file}.turn`);
  assert.equal(await hurried(t, () => alone(file, async () => performance.now())), 10_020, 'milliseconds until its turn is taken over');
  assert.deepEqual(await readdir(dir), ['agent.json']);
});

// A rotation can be cut off between the transaction and the file, so both seeds are on disk while
// it runs and the chain says which one is in force.
test('after an interrupted rotation the key on chain decides which seed is current', () => {
  const [old, next] = [new OwnerKey(), new OwnerKey()];
  const file = { seed: old.seed, nextSeed: next.seed };
  assert.deepEqual(currentOwner(file, old.publicKey).seed, old.seed);
  assert.deepEqual(currentOwner(file, next.publicKey).seed, next.seed);
  assert.throws(() => currentOwner(file, new OwnerKey().publicKey), /does not control/);
  // One from before that. It is needed if a server said twice that the network has a new key, and it was not so.
  const oldest = new OwnerKey();
  assert.deepEqual(currentOwner({ ...file, oldSeeds: [new OwnerKey().seed, oldest.seed] }, oldest.publicKey).seed, oldest.seed);
});

// The first rotation may still land after the second one starts. If the second made up another key,
// the key that lands would be on no disk and the account would be lost.
test('a second attempt at a rotation installs the same key as the first', () => {
  const [old, next] = [new OwnerKey(), new OwnerKey()];
  const file = { seed: old.seed, nextSeed: next.seed };
  assert.deepEqual(nextOwner(file, old).seed, next.seed);
  // The first attempt did land: this is a new rotation and needs a new key.
  assert.notDeepEqual(nextOwner(file, next).seed, next.seed);
  assert.notDeepEqual(nextOwner({ seed: file.seed }, old).seed, old.seed);
});

// The owner file

const secrets = { account: 'CACCOUNT', seed: 'ab'.repeat(32), feeSecret: 'SFEESECRET' };
const never = async () => assert.fail('asked for a password');
const ownerFile = async (t) => join(await folder(t), 'owner.json');

test('a locked owner file gives nothing away and opens with its password', async (t) => {
  const file = await ownerFile(t);
  await writeOwner(file, { ...secrets, password: 'correct horse' });
  const text = await readFile(file, 'utf8');
  for (const secret of [secrets.seed, secrets.feeSecret, 'correct horse']) assert.ok(!text.includes(secret));
  assert.equal(JSON.parse(text).account, 'CACCOUNT');
  assert.deepEqual(await readOwner(file, async () => 'correct horse'), { ...secrets, password: 'correct horse' });
  await assert.rejects(readOwner(file, async () => 'wrong'), /wrong password/);
});

test('a changed file is refused, whatever the password', async (t) => {
  const file = await ownerFile(t);
  await writeOwner(file, { ...secrets, password: 'pw' });
  const data = await readJson(file);
  await writeJson(file, { ...data, account: 'CSOMEONE' });
  await assert.rejects(readOwner(file, async () => 'pw'), /wrong password|damaged/);
});

test('the same password never gives the same file twice', async (t) => {
  const file = await ownerFile(t);
  await writeOwner(file, { ...secrets, password: 'pw' });
  const first = await readJson(file);
  await writeOwner(file, { ...secrets, password: 'pw' });
  const second = await readJson(file);
  assert.notEqual(first.locked.data, second.locked.data);
  assert.notEqual(first.locked.salt, second.locked.salt);
});

// Changing how the key is made from the password would lock every owner out for good.
test('a file locked by an earlier version opens, however the password is typed', async (t) => {
  const file = await ownerFile(t);
  await writeJson(file, { account: 'CACCOUNT', locked: {
    salt: 'iPTaHr5Ye7QXD7Odrc8QgA==', iv: 'lfEPTlLYQ9y8pAgY', tag: '7y2w/eB/0Lu2FhG0yNumAQ==',
    data: 'bfHRqw+vk+WxgpBVfudaYFjAskidw8yEV9biYlPIYj/UPyYBZgw10MrTq5aBYQ07lb62U0uMz9rL0y8RQugE3JuGePDN6o8GJqXUSETK4pHSxmYlyMzNkJfpf7Q3CqWLeQj5Aw==',
  } });
  for (const password of ['p\u00e4ssword', 'pa\u0308ssword']) assert.deepEqual(await readOwner(file, async () => password), { ...secrets, password });
});

test('nobody else on this computer can read the keys', { skip: process.platform === 'win32' && 'Windows has other means' }, async (t) => {
  const file = await ownerFile(t);
  await writeOwner(file, secrets);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('an owner file without a password opens without asking', async (t) => {
  const file = await ownerFile(t);
  assert.equal(await readOwner(file, never), undefined);
  await writeOwner(file, secrets);
  assert.deepEqual(await readOwner(file, never), secrets);
});
