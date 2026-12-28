// `npm run try`: builds the page that Quasar can be tried on, and shows it on this computer. The folder with it, try/site, works the
// same on any web server.
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { buildSite } from './build.js';

const site = fileURLToPath(new URL('site', import.meta.url));
const port = Number(process.argv[2] ?? 8404);

await buildSite(site);
const app = new Hono().use(serveStatic({ root: site }));
serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, (at) => console.log(`Try Quasar in your browser: http://127.0.0.1:${at.port}\nStop with Ctrl+C`))
  .on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `port ${port} is busy, close what is using it` : e.message);
    process.exitCode = 1;
  });
