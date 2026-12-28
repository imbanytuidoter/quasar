// Puts the product into a web page: its code as it is, with stand-ins for the few parts of Node.js that it uses.
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FROM_NODE = ['crypto', 'fs', 'fs/promises', 'os', 'path', 'url', 'util', 'readline/promises'];
const FONT = fileURLToPath(import.meta.resolve('@fontsource-variable/golos-text/files/golos-text-latin-wght-normal.woff2'));
const PACKAGE = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//;

/** The licences of all packages that these files are from, after our own notices. */
async function licences(files) {
  const packages = new Set(files.map((file) => PACKAGE.exec(file.replaceAll(sep, '/'))?.[1]).filter(Boolean));
  const texts = [...packages].sort().map(async (folder) => {
    const at = resolve(ROOT, folder);
    const { name, version, license } = JSON.parse(await readFile(join(at, 'package.json'), 'utf8'));
    const file = (await readdir(at)).find((f) => /^licen[cs]e/i.test(f));
    return `${name} ${version}, ${license}\n\n${file ? await readFile(join(at, file), 'utf8') : ''}`;
  });
  return [await readFile(join(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8'), ...await Promise.all(texts)].join(`\n\n${'-'.repeat(80)}\n\n`);
}

/** Writes the whole site into this folder. `start` is the program of the page. */
export async function buildSite(folder, start = join(ROOT, 'try/start.js')) {
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const { metafile } = await build({
    absWorkingDir: ROOT,
    entryPoints: { start, agent: join(ROOT, 'try/agent.js') },
    outdir: join(folder, 'js'),
    bundle: true, splitting: true, format: 'esm', target: 'es2022', minify: true, metafile: true, logLevel: 'warning',
    alias: Object.fromEntries([...FROM_NODE.flatMap((name) => [name, `node:${name}`]), 'hono/body-limit'].map((name) => [name, join(ROOT, 'try/node.js')])),
    inject: [join(ROOT, 'try/globals.js')],
    external: ['@x402/extensions/bazaar'], // the middleware loads it only for shops that want to be listed there
    define: { 'import.meta.resolve': 'String', global: 'globalThis' },
  });
  const parts = {
    'try/index.html': 'index.html', 'try/try.css': 'try.css', wasm: 'wasm', panel: 'panel', 'js/amounts.js': 'panel/amounts.js',
    [FONT]: 'panel/golos.woff2',
  };
  for (const [from, to] of Object.entries(parts)) await cp(resolve(ROOT, from), join(folder, to), { recursive: true });
  await writeFile(join(folder, 'licences.txt'), await licences([FONT, ...Object.keys(metafile.inputs)]));
  // The panel stays as it is, but asks this page and not a server. What it says of a terminal and of the settings for one is left out.
  const panel = await readFile(join(folder, 'panel/index.html'), 'utf8');
  await writeFile(join(folder, 'panel/index.html'), panel.replace('<script', '<script src="ask.js"></script>\n<link rel="stylesheet" href="here.css">\n<script'));
  await writeFile(join(folder, 'panel/ask.js'), 'fetch = parent.askPanel;\n');
  await writeFile(join(folder, 'panel/here.css'), '#unlocked, section:has(> .actions > #copy) { display: none !important; }\n');
}
