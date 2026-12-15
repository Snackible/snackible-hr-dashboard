'use strict';
/* Local dev server (not used on Vercel, which runs api/index.js; named dev-server.js so Vercel does not mistake it for the app).
   npm run dev  ->  embedded Postgres kept in data/local, no setup needed.
   Or set DATABASE_URL to any Postgres and run: node dev-server.js */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
process.env.DATABASE_URL ||= 'pglite://./data/local'; // local default: embedded Postgres, no setup
if (/^pglite:\/\/\.\/data\//.test(process.env.DATABASE_URL)) fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true }); // the embedded database needs its folder to exist
const { handler } = require('./lib/app');

const PORT = +process.env.PORT || 3000, HOST = process.env.HOST || '127.0.0.1', PUB = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.css': 'text/css', '.js': 'text/javascript' };

http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (pathname.startsWith('/api/')) return handler(req, res);
  const file = path.resolve(PUB, pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, ''));
  if (!file.startsWith(PUB + path.sep)) { res.writeHead(404); return res.end('Not found'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' }); res.end(buf);
  });
}).listen(PORT, HOST, () => console.log(`Snackible HR running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`));
