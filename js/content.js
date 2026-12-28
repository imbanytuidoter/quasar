// What strangers send, in a form an agent or its owner can be shown. A page may call a text an image, send
// a file no agent can read, or never end, and a name may hide what is written next to it.

const LONGEST_LINE = 200; // characters
const MAX_TEXT = 100_000; // characters
const MAX_IMAGE = 3_000_000; // bytes, 4 MB on the way to the model; the strictest take no more than 5
const IMAGES = { 'image/png': /^\x89PNG\r\n/, 'image/jpeg': /^\xff\xd8\xff/, 'image/gif': /^GIF8/, 'image/webp': /^RIFF.{4}WEBP/s };

/** Somebody else's words as one line without control characters: some of them turn the text around them or hide it. */
export function plain(text = '', longest = LONGEST_LINE) {
  const line = [...String(text).replace(/[\p{C}\s]+/gu, ' ').trim()];
  return line.length > longest ? `${line.slice(0, longest - 1).join('')}\u2026` : line.join('');
}

/** Somebody else's page for a terminal: without the characters that move the cursor, or hide what is written next. */
export const visible = (text) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

/**
 * The address of a page in the one way it is spelled here, or undefined if this is none. No space or line break is left in it,
 * no name to log in with, which stands in front and may look like the address of another page, and nothing after a `#`, which no
 * service gets to know.
 */
export function pageOf(text) {
  const { protocol, username, password, href } = URL.canParse(text) ? new URL(text) : {};
  return /^https?:$/.test(protocol) && !username && !password ? href.split('#')[0] : undefined;
}

/** An address for a command the owner may copy, or undefined if a shell could find another command in it. */
export const asArgument = (address) => (/^[\w:/.?=&~+,@-]+$/.test(address) ? `"${address}"` : undefined);

/** The body of an answer, up to a little more than an agent could use, for a page may never end. If it `broke` off, why. */
async function read(response) {
  const parts = [];
  let size = 0;
  let broke;
  try {
    for await (const part of response.body ?? []) {
      parts.push(part);
      size += part.length;
      if (size > MAX_IMAGE) break;
    }
  } catch (e) {
    broke = e.message;
  }
  return { bytes: Buffer.concat(parts), broke };
}

/** The status of an answer and its body: a text as it is, an image as MCP wants it. It is not `whole` if the answer broke off. */
export async function contentOf(response) {
  const status = `HTTP ${response.status}`;
  const kind = response.headers.get('content-type') ?? 'unknown content';
  const { bytes, broke } = await read(response);
  const whole = !broke;
  const end = whole ? '' : `\n(the answer broke off: ${broke})`;
  const start = bytes.toString('latin1', 0, 12);
  const mimeType = Object.keys(IMAGES).find((type) => IMAGES[type].test(start));
  if (mimeType && whole && bytes.length <= MAX_IMAGE) return { whole, content: [status, { type: 'image', data: bytes.toString('base64'), mimeType }] };
  try {
    const text = new TextDecoder('utf-8', { fatal: !kind.startsWith('text/') }).decode(bytes, { stream: true });
    return { whole, content: [`${status}\n${text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT).toWellFormed()}\n(cut)` : text}${end}`] };
  } catch {
    return { whole, content: [`${status}\n${plain(kind)}: this tool shows only text, and images of up to 3 MB${end}`] };
  }
}
