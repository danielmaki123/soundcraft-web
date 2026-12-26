import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.wav': 'audio/wav',
  '.mid': 'audio/midi',
};

/** Tiny static server for the built site. It is only for tests; production is served by Vercel. */
export async function startSite(siteDir) {
  const root = path.resolve(siteDir);
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      let route = decodeURIComponent(url.pathname);
      if (route === '/') route = '/index.html';
      const file = path.resolve(root, '.' + route);
      if (file !== root && !file.startsWith(rootWithSep)) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('forbidden');
        return;
      }
      let info;
      try { info = await stat(file); } catch { info = null; }
      if (!info || !info.isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const body = await readFile(file);
      const headers = {
        'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'content-length': body.length,
        'cache-control': path.basename(file) === 'index.html' ? 'no-store' : 'no-cache',
        'x-content-type-options': 'nosniff',
      };
      res.writeHead(200, headers);
      if (req.method === 'HEAD') res.end();
      else res.end(body);
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String(error));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    server,
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
