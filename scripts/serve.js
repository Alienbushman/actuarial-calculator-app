// A static server for dist/, in the standard library only.
//
//   node scripts/serve.js [port]
//
// Exists so "does it work over HTTP" can be answered without Docker and
// without a dependency. The page also opens fine by double-clicking
// dist/index.html — that it works identically both ways is the property the
// single-file build exists to guarantee, so it is worth checking both.

import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = resolve(ROOT, 'dist/index.html');
const port = Number(process.argv[2] || 8123);

if (!existsSync(DIST)) {
  process.stderr.write('dist/index.html does not exist yet — run `node scripts/build.js` first.\n');
  process.exit(1);
}

const server = createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok\n');
    return;
  }
  // Every path serves the app. Scenario state lives in the URL hash, which
  // never reaches the server, so there are no real routes to distinguish.
  // Re-read on each request so an edit-and-rebuild shows up on refresh.
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(readFileSync(DIST));
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`serving dist/index.html at http://127.0.0.1:${port}/\n`);
});
