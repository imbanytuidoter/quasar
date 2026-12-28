// What the agent would like to pay for. It can only ask: the owner sees the requests in the panel and in
// `status`, and nothing changes until the owner approves something.
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pageOf, plain } from './content.js';
import { readJson, remove, writeJson } from './store.js';

const MOST = 5;
const DAY = 86_400_000;
export const LONGEST_PAGE = 2000; // characters of an address
export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']; // how a page may be asked for

const folder = (home) => join(home, 'requests');
/** Every page has a file of its own, so requests left and answered at the same moment do not undo one another. */
const file = (home, page) => join(folder(home), `${createHash('sha256').update(page).digest('hex')}.json`);

/** What a file asks for, if it is the file of its page. Any program of the agent can write one, so all of it becomes short plain lines. */
async function read(home, name) {
  const { page: said, method, ...rest } = await readJson(join(folder(home), name));
  const page = pageOf(said);
  if (!page || page.length > LONGEST_PAGE || file(home, page) !== join(folder(home), name)) return undefined;
  const lines = Object.entries(rest).map(([part, words]) => [part, plain(words ?? '')]);
  return { page, ...(METHODS.includes(method) && { method }), ...Object.fromEntries(lines) };
}

/** All requests, newest first. One that cannot be read, or has just been answered, is left out. */
async function all(home) {
  const names = await readdir(folder(home)).catch(() => []);
  const requests = await Promise.all(names.map((name) => read(home, name).catch(() => undefined)));
  return requests.filter(Boolean).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** The requests of the last day that have no answer yet, newest first. */
export async function openRequests(home) {
  return (await all(home)).filter((r) => Date.now() - Date.parse(r.at) < DAY).slice(0, MOST);
}

export async function leaveRequest(home, { page, reason, ...offer }) {
  await writeJson(file(home, page), { page, reason: plain(reason), ...offer, at: new Date().toISOString() });
  for (const old of (await all(home)).slice(MOST)) await remove(file(home, old.page));
}

/** Takes the requests off the list that have been `answered`. */
export async function closeRequests(home, answered) {
  for (const r of (await openRequests(home)).filter(answered)) await remove(file(home, r.page));
}
