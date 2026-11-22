/**
 * POST /api/upload  — pins an image and returns its IPFS URI.
 *
 * Body (JSON, base64):
 *   { filename: "logo.png", contentType: "image/png", dataBase64: "iVBOR..." }
 *
 * The body is JSON rather than multipart on purpose: this function has no
 * dependencies, and a Vercel Node function does not parse multipart for you.
 * Base64 costs ~33% size, so images are capped at 3 MB.
 *
 * Targets, in order of preference:
 *   PINATA_JWT            -> api.pinata.cloud
 *   IPFS_API_URL          -> a self-hosted node, /api/v0/add?pin=true
 *
 * With none of them set the endpoint answers 501 and the UI keeps the local
 * preview and asks for a URI instead.
 */

const MAX_BYTES = 3 * 1024 * 1024;
const ALLOWED = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/svg+xml'];

function decodeBase64(value) {
  const raw = String(value || '');
  const clean = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
  return Buffer.from(clean, 'base64');
}

async function pinWithPinata({ filename, contentType, buffer }) {
  const jwt = process.env.PINATA_JWT;
  if (!jwt) return null;
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: contentType }), filename);
  form.append('network', 'public');
  const res = await fetch('https://api.pinata.cloud/pinning/pinFileToIPFS', {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwt}` },
    body: form,
  });
  if (!res.ok) throw new Error(`pinata: ${res.status} ${await res.text()}`);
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

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POST only' });
    return;
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  const { filename, contentType, dataBase64 } = body;

  if (!dataBase64) {
    res.status(400).json({ error: 'dataBase64 is required' });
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
    const pinned = (await pinWithPinata(file)) || (await pinWithIpfsNode(file));
    if (!pinned) {
      res.status(501).json({
        error: 'no upload target configured',
        hint: 'set PINATA_JWT (or IPFS_API_URL) in the Vercel environment variables, or paste an existing IPFS/arweave URI instead',
      });
      return;
    }
    res.status(200).json(pinned);
  } catch (error) {
    res.status(502).json({ error: String(error.message || error) });
  }
}
