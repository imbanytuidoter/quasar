// What strangers send, shown to the owner. How an agent gets a page is in mcp.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { asArgument, contentOf, pageOf, plain, visible } from '../js/content.js';

// `status` prints a command for every request, and the address in it is chosen by an agent somebody may have misled.
test('an address gets into a command to copy only if no shell can find another command in it', () => {
  assert.equal(asArgument('http://127.0.0.1:8402/fees'), '"http://127.0.0.1:8402/fees"');
  assert.equal(asArgument('https://shop.test/v1/weather?city=Kyiv&units=metric'), '"https://shop.test/v1/weather?city=Kyiv&units=metric"');
  for (const part of ['$(calc)', '`calc`', ';calc', '|calc', '"calc', "'calc", '%PATH%', '!calc', '\\calc', ' calc', '\ncalc', '\u201dcalc']) {
    assert.equal(asArgument(`http://shop.test/?a=${part}`), undefined, part);
  }
});

// Everything before the @ is a name to log in with, and it can look like the address of somebody else.
test('an address that begins with the name of a user is no page', () => {
  assert.equal(pageOf('http://shop.test/a'), 'http://shop.test/a');
  for (const place of ['#', '#prices', '#a#b']) assert.equal(pageOf(`http://shop.test/a${place}`), 'http://shop.test/a', 'no service gets to know that');
  for (const user of ['weather.test', ':word', 'weather.test:80']) assert.equal(pageOf(`http://${user}@evil.test/a`), undefined, user);
  assert.equal(pageOf('http://shop.test/@evil.test'), 'http://shop.test/@evil.test');
});

test('a long line is cut, and one that just fits is not', () => {
  assert.equal(plain('x'.repeat(200)), 'x'.repeat(200));
  assert.equal(plain('x'.repeat(201)), `${'x'.repeat(199)}\u2026`);
});

test('every kind of image an agent can take is known by its first bytes', async () => {
  const kinds = { 'image/png': '\x89PNG\r\n\x1a\n', 'image/jpeg': '\xff\xd8\xff\xe0', 'image/gif': 'GIF89a', 'image/webp': 'RIFF\x0a\0\0\0WEBPVP8 ' };
  for (const [mimeType, start] of Object.entries(kinds)) {
    const image = Buffer.from(start, 'latin1');
    assert.deepEqual(await contentOf(new Response(image)), { whole: true, content: ['HTTP 200', { type: 'image', data: image.toString('base64'), mimeType }] });
  }
});

test('an answer may have no body, say nothing of its kind, or end in the middle of a letter', async () => {
  const text = Buffer.from('{"price":"5 \u20b4'); // three bytes, the last letter
  const contentIn = async (...answer) => (await contentOf(new Response(...answer))).content;
  assert.deepEqual(await contentIn(null, { status: 204 }), ['HTTP 204\n']);
  assert.deepEqual(await contentIn(text), ['HTTP 200\n{"price":"5 \u20b4']);
  assert.deepEqual(await contentIn(text.subarray(0, -1), { headers: { 'content-type': 'application/json' } }), ['HTTP 200\n{"price":"5 ']);
  const [long] = await contentIn(Buffer.from([0xff]), { headers: { 'content-type': `application/${'x'.repeat(2000)}` } });
  assert.match(long, /^HTTP 200\napplication\/x{187}\u2026: this tool shows only text/, 'what it calls itself is no page either');
});

test('a page in a terminal cannot move the cursor or hide what is written after it', () => {
  assert.equal(visible('a\x1b[8mb\r\n\tc\x07\x9b2J \x7fї 👩‍🌾'), 'a[8mb\n\tc2J ї 👩‍🌾');
});
