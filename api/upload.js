/**
 * POST /api/upload  — pins an image (or the metadata JSON) to IPFS.
 *
 * Body (JSON, base64):
 *   { filename: "logo.png", contentType: "image/png", dataBase64: "iVBOR..." }
 * or
 *   { json: { name: "Token", ticker: "TKN", ... } }
 *
 * The body is JSON rather than multipart on purpose: this function has no
 * dependencies, and a Vercel Node function does not parse multipart for you.
 * Base64 costs ~33% size, so images are capped at 3 MB.
 *
 * Targets, in order of preference:
 *   PINATA_API_KEY + PINATA_SECRET_KEY -> api.pinata.cloud (a JWT is minted
 *                                          on the fly, it expires after 1 h)
 *   PINATA_JWT                         -> api.pinata.cloud (a ready-made JWT)
 *   IPFS_API_URL                       -> a self-hosted node, /api/v0/add?pin=true
 *
 * With none of them set the endpoint answers 501 and the UI keeps the local
 * preview and asks for a URI instead.
 */
import crypto from 'node:crypto';

const MAX_BYTES = 3 * 1024 * 1024;
const ALLOWED = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/svg+xml'];

function decodeBase64(value) {
  const raw = String(value || '');
  const clean = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
  return Buffer.from(clean, 'base64');
}

/**
 * Mint a Pinata JWT from the API key and the secret key.
 * The JWT is `HS256({"sub": <api key>, "iat": now, "exp": now + 1 h})` signed
 * with the secret key — the same thing Pinata's own dashboard generates, but
 * it is refreshed on every request instead of expiring in the environment.
 */
export function pinataJwt() {
  const list = pinataJwts();
  return list[0] || null;
}

/**
 * The JWTs to try, in order.
 *
 * The first one is the normal shape: the subject is the API key and the
 * signature is made with the secret. The second one covers a pair that was
 * pasted the wrong way round — Pinata then answers "signature is invalid",
 * which is otherwise hard to tell apart from a secret from another account.
 */
export function pinataJwts() {
  const ready = process.env.PINATA_JWT;
  if (ready) return [ready.trim()];

  // a pasted secret often carries a newline or a space — the signature would
  // not match and Pinata answers "signature is invalid"
  const key = String(process.env.PINATA_API_KEY || '').trim();
  // Pinata calls it "Secret Key"; both names are accepted
  const secret = String(process.env.PINATA_SECRET_KEY || process.env.PINATA_API_KEY_SECRET || '').trim();

  // Pinata hands out a ready-made JWT with every API key — that token IS the
  // bearer token, it must not be signed again. It is often pasted into the
  // secret field, so it is recognised by its shape.
  const tokens = [];
  if (isJwt(key)) tokens.push(key);
  if (isJwt(secret)) tokens.push(secret);
  if (tokens.length) return tokens;

  if (!key || !secret) return [];

  const now = Math.floor(Date.now() / 1000);
  const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const head = encode({ typ: 'JWT', alg: 'HS256' });
  const mint = (subject, signingKey) => {
    const body = encode({ sub: subject, iat: now, exp: now + 3600 });
    const signature = crypto.createHmac('sha256', signingKey).update(`${head}.${body}`).digest('base64url');
    return `${head}.${body}.${signature}`;
  };
  // the second one covers a pair that was pasted the wrong way round
  return [mint(key, secret), mint(secret, key)];
}

/** A JSON web token: three base64url parts. */
function isJwt(value) {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
}


/**
 * Turn a Pinata error into something the person setting the keys can act on.
 * "token signature is invalid" means the API key is known but the secret does
 * not belong to it — the usual cause is a secret from another account or a
 * key that was rotated.
 */
function pinataError(status, body) {
  let reason = '';
  try {
    reason = JSON.parse(body)?.error?.reason || '';
  } catch { /* not json */ }
  if (status === 401) {
    const error = new Error('the Pinata credentials are not accepted');
    error.hint = reason === 'INVALID_CREDENTIALS'
      ? 'the API key is valid but the secret does not match it — copy the "Secret Key" of that key in the Pinata dashboard (Developer → API Keys), without spaces'
      : 'check PINATA_API_KEY and PINATA_API_KEY_SECRET in the environment';
    error.detail = body.slice(0, 200);
    return error;
  }
  return new Error(`pinata: ${status} ${body.slice(0, 200)}`);
}

async function pinFileWithPinata({ filename, contentType, buffer }) {
  const jwts = pinataJwts();
  if (!jwts.length) return null;
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: contentType }), filename);
  form.append('network', 'public');
  let res;
  let body = '';
  let lastError = null;
  for (const jwt of jwts) {
    res = await fetch('https://api.pinata.cloud/pinning/pinFileToIPFS', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}` },
      body: form,
    });
    if (res.ok) break;
    body = await res.text();
    lastError = pinataError(res.status, body);
    // a credential problem will not get better with the next candidate
    if (res.status !== 401) break;
  }
  if (!res.ok) throw lastError;
  const json = await res.json();
  const cid = json.IpfsHash || json.cid;
  if (!cid) throw new Error('pinata: no cid in response');
  return { cid, uri: `ipfs://${cid}`, gateway: `${process.env.PINATA_GATEWAY || 'https://gateway.pinata.cloud/ipfs/'}${cid}` };
}

async function pinJsonWithPinata(payload) {
  const jwts = pinataJwts();
  if (!jwts.length) return null;
  let res;
  let body = '';
  let lastError = null;
  for (const jwt of jwts) {
    res = await fetch('https://api.pinata.cloud/pinning/pinJSONToIPFS', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinataContent: payload, network: 'public' }),
    });
    if (res.ok) break;
    body = await res.text();
    lastError = pinataError(res.status, body);
    if (res.status !== 401) break;
  }
  if (!res.ok) throw lastError;
  const json = await res.json();
  const cid = json.IpfsHash || json.cid;
  if (!cid) throw new Error('pinata: no cid in response');
  return { cid, uri: `ipfs://${cid}`, gateway: `${process.env.PINATA_GATEWAY || 'https://gateway.pinata.cloud/ipfs/'}${cid}` };
}

async function pinWithIpfsNode({ filename, contentType, buffer }) {
  const api = process.env.IPFS_API_URL;
  if (!api) return null;
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: contentType }), filename);
  const headers = {};
  if (process.env.IPFS_API_TOKEN) headers.Authorization = `Bearer ${process.env.IPFS_API_TOKEN}`;
  const res = await fetch(`${api.replace(/\/$/, '')}/api/v0/add?pin=true`, { method: 'POST', headers, body: form });
  if (!res.ok) throw new Error(`ipfs node: ${res.status} ${await res.text()}`);
  const json = await res.json();
  const cid = json.Hash || json.cid;
  if (!cid) throw new Error('ipfs node: no hash in response');
  return { cid, uri: `ipfs://${cid}`, gateway: `${process.env.IPFS_GATEWAY || 'https://ipfs.io/ipfs/'}${cid}` };
}

/** Pin a JSON document through the same self-hosted node. */
async function pinJsonWithIpfsNode(payload) {
  const api = process.env.IPFS_API_URL;
  if (!api) return null;
  const headers = {};
  if (process.env.IPFS_API_TOKEN) headers.Authorization = `Bearer ${process.env.IPFS_API_TOKEN}`;
  const res = await fetch(`${api.replace(/\/$/, '')}/api/v0/add?pin=true`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`ipfs node: ${res.status} ${await res.text()}`);
  const json = await res.json();
  const cid = json.Hash || json.cid;
  if (!cid) throw new Error('ipfs node: no hash in response');
  return { cid, uri: `ipfs://${cid}`, gateway: `${process.env.IPFS_GATEWAY || 'https://ipfs.io/ipfs/'}${cid}` };
}

/** Pin a JSON document to IPFS — used for the token metadata. */
export async function pinJson(payload) {
  return (await pinJsonWithPinata(payload)) || (await pinJsonWithIpfsNode(payload));
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POST only' });
    return;
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  const { filename, contentType, dataBase64, json } = body;

  // ── the metadata JSON ──
  if (json && typeof json === 'object') {
    try {
      const pinned = (await pinJsonWithPinata(json)) || (await pinJsonWithIpfsNode(json));
      if (!pinned) {
        res.status(501).json({
          error: 'no upload target configured',
          hint: 'set PINATA_API_KEY and PINATA_SECRET_KEY (or PINATA_API_KEY_SECRET, or PINATA_JWT) in the Vercel environment variables',
        });
        return;
      }
      res.status(200).json(pinned);
    } catch (error) {
      res.status(502).json({ error: String(error.message || error) });
    }
    return;
  }

  if (!dataBase64) {
    res.status(400).json({ error: 'dataBase64 or json is required' });
    return;
  }

  if (contentType && !ALLOWED.includes(contentType.toLowerCase())) {
    res.status(415).json({ error: `unsupported image type: ${contentType}` });
    return;
  }

  const buffer = decodeBase64(dataBase64);
  if (!buffer.length) {
    res.status(400).json({ error: 'the file decoded to zero bytes' });
    return;
  }
  if (buffer.length > MAX_BYTES) {
    res.status(413).json({ error: `image is ${buffer.length} bytes, the limit is ${MAX_BYTES}` });
    return;
  }

  const file = { filename: String(filename || 'image.png'), contentType: contentType || 'image/png', buffer };
  try {
    const pinned = (await pinFileWithPinata(file)) || (await pinWithIpfsNode(file));
    if (!pinned) {
      res.status(501).json({
        error: 'no upload target configured',
        hint: 'set PINATA_API_KEY and PINATA_SECRET_KEY (or PINATA_API_KEY_SECRET, or PINATA_JWT) in the Vercel environment variables, or paste an existing IPFS/arweave URI instead',
      });
      return;
    }
    res.status(200).json(pinned);
  } catch (error) {
    res.status(502).json({ error: String(error.message || error), hint: error.hint });
  }
}
