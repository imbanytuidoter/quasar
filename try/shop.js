// The shop is on the page itself. Programs reach it with `fetch`, as they would reach any other.
export const SHOP = 'https://shop.test'; // such names belong to nobody

/**
 * Has `fetch` take what is meant for the shop to `shop(address, headers)`, which gives `{ status, headers, body }`, so that it can be
 * in another thread. Everything else goes out, and a lost connection has a `cause`, as in Node.js: the product tells it by that.
 */
export function reach(shop) {
  const outside = globalThis.fetch;
  globalThis.fetch = async (address, init) => {
    if (new URL(address).origin !== SHOP) {
      return outside(address, init).catch((e) => Promise.reject(e instanceof TypeError ? new TypeError(e.message, { cause: e }) : e));
    }
    const { status, headers, body } = await shop(String(address), [...new Headers(init?.headers)]);
    return new Response(body, { status, headers });
  };
}
