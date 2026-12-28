// The wallet's files. The owner key and the agent key live in separate files on purpose: an agent
// process needs only agent.json, so the owner file can sit on another disk or machine.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { OwnerKey } from './keys.js';
import { seconds } from './web.js';

export class WrongPassword extends Error {}

/** What Windows says of a file that another program has open. Elsewhere such a file is no different from others. */
const IN_USE = process.platform === 'win32' ? ['EPERM', 'EACCES', 'EBUSY'] : [];

/** Does something to a file, on Windows again and again for so many `seconds` while another program holds it. That lasts a moment. */
async function whenFree(work, patience) {
  for (let left = patience; ; left -= 0.05) {
    try {
      return await work();
    } catch (e) {
      if (left <= 0 || !IN_USE.includes(e.code)) throw e;
    }
    await seconds(0.05);
  }
}

export async function readJson(file) {
  try {
    return JSON.parse(await whenFree(() => readFile(file, 'utf8'), 0.5));
  } catch (e) {
    if (e.code === 'ENOENT') return undefined;
    throw new Error(`cannot read ${file}: ${e.message}`, { cause: e });
  }
}

/** Replaces the file in one step, so a crash leaves either the old keys or the new ones. */
export async function writeJson(file, data) {
  await mkdir(dirname(file), { recursive: true });
  const draft = `${file}.${randomUUID()}`; // the panel and the command line may be saving at the same time
  try {
    await writeFile(draft, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flush: true });
    await whenFree(() => rename(draft, file), 5);
  } catch (e) {
    await rm(draft, { force: true });
    throw e;
  }
}

/** Another program, one that looks for viruses for example, can hold a file for a moment. Node tries again only with `recursive`. */
export const remove = (file) => rm(file, { force: true, recursive: true, maxRetries: 5 });

const PATIENCE = 10_000; // milliseconds. No command needs its turn for that long

/** Runs `work`, which reads this file and writes it again, while no other command does the same to it. */
export async function alone(file, work) {
  const turn = `${file}.turn`; // a folder, because only one program can make it
  await mkdir(dirname(file), { recursive: true });
  for (const end = performance.now() + PATIENCE; ; await seconds(0.02)) { // Date.now() can be set back meanwhile
    try {
      await mkdir(turn);
      break;
    } catch (e) {
      if (![...IN_USE, 'EEXIST'].includes(e.code)) throw e;
      if (performance.now() > end) break; // whoever made it was stopped half way
    }
  }
  try {
    return await work();
  } finally {
    await rm(turn, { recursive: true, force: true });
  }
}

// Deliberately slow and memory-hungry (128 MB, about half a second), so that guessing is too.
const keyFrom = (password, salt) => promisify(scrypt)(password.normalize('NFKC'), salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 });

/** Saves the owner's secrets. With `password` they are encrypted (AES-256-GCM), and only `account` stays readable. */
export async function writeOwner(file, { password, account, ...secrets }) {
  if (!password) return writeJson(file, { account, ...secrets });
  const [salt, iv] = [randomBytes(16), randomBytes(12)];
  const cipher = createCipheriv('aes-256-gcm', await keyFrom(password, salt), iv).setAAD(Buffer.from(account ?? ''));
  const data = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()]);
  const locked = Object.fromEntries(Object.entries({ salt, iv, tag: cipher.getAuthTag(), data }).map(([k, v]) => [k, v.toString('base64')]));
  return writeJson(file, { account, locked });
}

/** The owner's secrets, together with the password when the file has one. `ask` is called only then. */
export async function readOwner(file, ask) {
  const saved = await readJson(file);
  if (!saved?.locked) return saved;
  const { account, locked } = saved;
  const { salt, iv, tag, data } = Object.fromEntries(Object.entries(locked).map(([k, v]) => [k, Buffer.from(v, 'base64')]));
  const password = await ask();
  const decipher = createDecipheriv('aes-256-gcm', await keyFrom(password, salt), iv, { authTagLength: 16 }).setAAD(Buffer.from(account ?? '')).setAuthTag(tag);
  try {
    const secrets = JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'));
    return { ...(account && { account }), ...secrets, password };
  } catch {
    throw new WrongPassword(`wrong password for ${file}, or the file is damaged`);
  }
}

/** The key in the owner file that matches the key the account holds on chain. */
export function currentOwner(file, onChainKey) {
  for (const seed of [file.seed, file.nextSeed, ...(file.oldSeeds ?? [])]) {
    const key = seed && new OwnerKey(seed);
    if (key?.matches(onChainKey)) return key;
  }
  throw new Error('this owner key does not control the account');
}

/**
 * The key a rotation should install. While an earlier rotation is unfinished this is the same key
 * again: that transaction may still land, and its key must not be lost from the file by then.
 */
export function nextOwner(file, current) {
  const unfinished = file.nextSeed && file.nextSeed !== current.seed;
  return unfinished ? new OwnerKey(file.nextSeed) : new OwnerKey();
}
