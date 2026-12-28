// A browser without a window for the tests of the panel's page. It is spoken to over the DevTools protocol
// through a pipe: no package, no open port, and when the tests end or crash the browser goes with them.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const PROGRAMS = {
  win32: ['BraveSoftware/Brave-Browser/Application/brave.exe', 'Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe', 'Chromium/Application/chrome.exe'],
  darwin: ['Brave Browser', 'Google Chrome', 'Microsoft Edge', 'Chromium'].map((name) => `${name}.app/Contents/MacOS/${name}`),
}[process.platform] ?? ['brave-browser', 'google-chrome', 'google-chrome-stable', 'microsoft-edge', 'chromium', 'chromium-browser'];
const PLACES = {
  win32: [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA],
  darwin: ['/Applications', join(homedir(), 'Applications')],
}[process.platform] ?? process.env.PATH.split(delimiter);

/** The first of these that is on this computer, or the one that BROWSER_PATH names. */
const program = process.env.BROWSER_PATH || PROGRAMS.flatMap((name) => PLACES.filter(Boolean).map((place) => join(place, name))).find((file) => existsSync(file));

const FLAGS = [
  '--headless=new', '--remote-debugging-pipe', '--no-first-run', '--disable-extensions',
  '--no-sandbox', // the only page it opens is ours, and in a container the sandbox would not start
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', // a new browser loads a lot for itself, and these tests need no network
];

const PATIENCE = 30_000; // milliseconds. The computer may have a lot else to do

/** A browser, or undefined if there is none here, or it does not start. */
export async function openBrowser() {
  if (!program) return undefined;
  const profile = await mkdtemp(join(tmpdir(), 'quasar-browser-'));
  const run = spawn(program, [...FLAGS, `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const [, , , commands, answers] = run.stdio;
  const gone = new Promise((done) => run.on('error', done).on('exit', done));
  const waiting = new Map();
  let rest = '';
  let last = 0;
  commands.on('error', () => {}); // it is gone, and `gone` says so
  answers.setEncoding('utf8').on('data', (part) => {
    const messages = (rest + part).split('\0');
    rest = messages.pop();
    for (const message of messages) {
      const { id, result, error } = JSON.parse(message);
      waiting.get(id)?.(error ? Promise.reject(new Error(error.message)) : result);
      waiting.delete(id);
    }
  });
  const lost = gone.then(() => Promise.reject(new Error('the browser is gone'))); // or a test would wait for ever
  lost.catch(() => {});
  const send = (method, params = {}, sessionId) => Promise.race([lost, new Promise((done) => {
    waiting.set(++last, done);
    commands.write(`${JSON.stringify({ id: last, method, params, sessionId })}\0`);
  })]);
  const close = async () => {
    commands.end();
    run.kill();
    await gone;
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {}); // it may still be writing there
  };
  const started = await Promise.race([send('Browser.getVersion'), gone.then(() => undefined), new Promise((late) => setTimeout(late, PATIENCE).unref())]);
  if (!started) return close();
  return { page: (url, size) => openPage(send, url, size), close };
}

async function openPage(send, url, { width = 1280, height = 900 } = {}) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const tell = (method, params) => send(method, params, sessionId);
  await tell('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  await tell('Page.navigate', { url });
  /** Runs a function in the page and gives what it returns. */
  const look = async (what, ...args) => {
    const { result, exceptionDetails } = await tell('Runtime.evaluate', { expression: `(${what})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true, userGesture: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  /** The same again and again, until there is something to give. */
  const until = async (what, ...args) => {
    for (const end = Date.now() + PATIENCE; Date.now() < end; await new Promise((next) => setTimeout(next, 30))) {
      const seen = await look(what, ...args).catch(() => undefined); // the page may still be on its way
      if (seen) return seen;
    }
    throw new Error(`the page never showed this: ${what} ${JSON.stringify(args)}\nIt says: ${await look(() => document.body.innerText)}`);
  };
  return {
    look,
    until,
    /** Presses the button with these words, inside of `where`, as soon as it is there. */
    press: (words, where = 'body') => until((words, where) => {
      const button = [...document.querySelectorAll(`${where} button`)].find((b) => b.textContent === words && b.checkVisibility() && !b.disabled);
      button?.click();
      return Boolean(button);
    }, words, where),
    /** Types these values into the fields with these ids. */
    fill: (values) => look((values) => {
      for (const [id, value] of Object.entries(values)) {
        const field = document.getElementById(id);
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }, values),
  };
}
