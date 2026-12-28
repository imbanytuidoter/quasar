// What the product takes from Node.js, for the page that it can be tried on. The files are in the memory of the page and go with it.
import { hash } from '@stellar/stellar-sdk';

const failure = (code, path) => Object.assign(new Error(`${code}: ${path}`), { code });

/** A disk with the functions of `node:fs/promises` that the product needs, as far as it needs them. */
export function memory() {
  const files = new Map(); // by their paths. A folder has no `text`
  const found = (path) => {
    if (!files.has(path)) throw failure('ENOENT', path);
    return files.get(path);
  };
  const inside = (folder) => [...files.keys()].filter((path) => path.startsWith(`${folder}/`));
  return {
    async mkdir(path, { recursive } = {}) {
      if (files.has(path) && !recursive) throw failure('EEXIST', path);
      if (!files.has(path)) files.set(path, { at: Date.now() });
    },
    readFile: async (path) => found(path).text,
    writeFile: async (path, text) => void files.set(path, { text, at: Date.now() }),
    async rename(from, to) {
      files.set(to, found(from));
      files.delete(from);
    },
    rm: async (path) => void [path, ...inside(path)].forEach((name) => files.delete(name)),
    async readdir(path) {
      found(path);
      return inside(path).map((name) => name.slice(path.length + 1)).filter((name) => !name.includes('/'));
    },
    stat: async (path) => ({ mtimeMs: found(path).at }),
    async utimes(path, _read, changed) {
      found(path).at = Number(changed);
    },
  };
}

export const disk = memory();
let there;
/** Has the files kept by whoever answers this `ask`. The agent runs in a thread of its own, and what it writes has to outlive that. */
export const keepThere = (ask) => (there = ask);

const onDisk = (name) => (...args) => (there ? there(name, ...args) : disk[name](...args));
export const [mkdir, writeFile, rename, rm, readdir, stat, utimes] = ['mkdir', 'writeFile', 'rename', 'rm', 'readdir', 'stat', 'utimes'].map(onDisk);
/** A file of the product itself is asked for by its address. */
export const readFile = async (path) => (path instanceof URL ? Buffer.from(await (await fetch(path)).arrayBuffer()) : onDisk('readFile')(path));
export const utimesSync = (...args) => void utimes(...args).catch(() => {});

export const sep = '/';
export const join = (...parts) => parts.join('/').replace(/\/{2,}/g, '/');
export const resolve = join;
export const dirname = (path) => path.slice(0, path.lastIndexOf('/'));
export const homedir = () => '/';
export const fileURLToPath = (url) => new URL(url, 'file:///').pathname;

export const randomUUID = () => crypto.randomUUID();
export const timingSafeEqual = (a, b) => Buffer.compare(a, b) === 0; // nobody outside of the page can measure it
export function createHash() {
  const parts = [];
  const it = {
    update(part) {
      parts.push(Buffer.from(part));
      return it;
    },
    digest: (how) => Buffer.from(hash(Buffer.concat(parts))).toString(how),
  };
  return it;
}

export const promisify = (work) => work;
/** Hono's, which makes a request out of a stream. Not every browser can, and only this page asks the panel. */
export const bodyLimit = () => (_context, next) => next();
const none = () => {
  throw new Error('a password for the owner key works on your computer, not in the browser');
};
export { none as scrypt, none as createCipheriv, none as createDecipheriv, none as randomBytes };
