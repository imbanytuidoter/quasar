// What Node.js has everywhere and browsers have not. The build puts these names in wherever the product uses them.
export { Buffer } from 'buffer';

export const process = { env: {}, platform: 'browser', execPath: 'node' };

// The x402 kit checks messages with Zod, which would try whether the page allows eval. It does not.
(globalThis.__zod_globalConfig ??= {}).jitless = true;

/** Timers are numbers in a browser, and nobody has to tell a page not to wait for them. */
const timer = (start) => (...args) => Object.assign(Object(start(...args)), { unref() { return this; } });
export const setTimeout = timer(globalThis.setTimeout);
export const setInterval = timer(globalThis.setInterval);

// Safari can read a stream, but not in a loop.
ReadableStream.prototype[Symbol.asyncIterator] ??= async function* parts() {
  const reader = this.getReader();
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) yield part.value;
  } finally {
    await reader.cancel();
  }
};
