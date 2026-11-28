/**
 * Local dev server: serves the static UI and mounts the /api/inspect endpoint,
 * so the frontend behaves the same way it does on Vercel.
 *
 *   node tools/dev-server.mjs        # http://localhost:8899
 *
 * No dependencies.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import inspectHandler from '../api/inspect.js';
import uploadHandler from '../api/upload.js';
import prepareHandler from '../api/prepare.js';
import vaultHandler from '../api/vault.js';
import txHandler from '../api/tx.js';
import keeperHandler from '../api/keeper.js';
import migrationsHandler from '../api/migrations.js';
import quoteHandler from '../api/quote.js';
import contractsHandler from '../api/contracts.js';

const API_ROUTES = {
  '/api/inspect': inspectHandler,
  '/api/upload': uploadHandler,
  '/api/prepare': prepareHandler,
  '/api/vault': vaultHandler,
  '/api/tx': txHandler,
  '/api/keeper': keeperHandler,
  '/api/migrations': migrationsHandler,
  '/api/quote': quoteHandler,
  '/api/contracts': contractsHandler,
};

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'web');
const PORT = process.env.PORT || 8899;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    const apiHandler = API_ROUTES[url.pathname];
    if (apiHandler) {
      res.setHeader = res.setHeader.bind(res);
      res.status = (code) => {
        res.statusCode = code;
        return res;
      };
      res.json = (payload) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(payload));
        return res;
      };
      try {
        const body = req.method === 'POST' ? await readBody(req) : undefined;
        await apiHandler({ query: Object.fromEntries(url.searchParams), method: req.method, body }, res);
      } catch (error) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(error.message) }));
      }
      return;
    }

    let file = path.join(ROOT, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!file.startsWith(ROOT)) {
      res.statusCode = 403;
      res.end('forbidden');
      return;
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(ROOT, 'index.html');
    res.setHeader('content-type', TYPES[path.extname(file)] || 'application/octet-stream');
    fs.createReadStream(file).pipe(res);
  })
  .listen(PORT, () => console.log(`Clankenized dev server → http://localhost:${PORT}`));
