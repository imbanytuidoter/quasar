// The answers of services: whether somebody has read one to its end, and how it is kept on disk for the next call.

const LONGEST_KEPT = 4_000_000; // bytes of a page that is kept for the next call. More than any model takes

/** An answer with this body that looks like another one, or like what `written` has made of it. */
const answer = (body, { status, headers, url, redirected, statusText }) => Object.defineProperties(
  new Response(body, { status, headers }), Object.fromEntries(Object.entries({ url, redirected, statusText }).map(([name, value]) => [name, { value }])),
);
/** An answer as it is kept in a file. */
export const written = ({ status, headers, url, redirected, statusText }, bytes) => ({ status, statusText, url, redirected, headers: [...headers], body: bytes && bytes.toString('base64') });
export const asItCame = (page) => answer(page.body === null ? null : Buffer.from(page.body, 'base64'), page);

/**
 * The same answer, which calls `ended` when somebody has read it to its end, before they learn of that, or else `broke`. `ended` gets
 * the bytes, null if there is no body, and undefined if they are too many to keep.
 */
export async function watched(response, ended, broke) {
  if (!response.body || response.status > 599) { // none with such a number can be made here
    await ended(null);
    return response;
  }
  let [parts, size] = [[], 0];
  const { readable, writable } = new TransformStream({
    transform(part, reader) {
      size += part.length;
      if (size > LONGEST_KEPT) parts = [];
      else parts.push(Buffer.from(part)); // a copy, as the reader may do with it whatever they like
      reader.enqueue(part);
    },
    flush: () => ended(size > LONGEST_KEPT ? undefined : Buffer.concat(parts)),
  });
  response.body.pipeTo(writable).catch(broke);
  return answer(readable, response);
}
