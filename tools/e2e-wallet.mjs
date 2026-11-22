/**
 * The wallet of the end-to-end test — a tiny server that signs typed data and
 * sends transactions with viem, so the browser can drive the real contracts.
 *
 *   node tools/e2e-wallet.mjs
 *
 *   POST /sign       {domain, types, primaryType, message}  → { signature }
 *   POST /sign       { tx: {from, to, data, value} }        → { hash }
 *   GET  /receipt?hash=0x…                                 → { receipt }
 *   GET  /block                                            → { blockNumber }
 */
import http from 'node:http';
import { createPublicClient, createWalletClient, http as rpcHttp } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';
const PORT = Number(process.env.PORT || 8919);
const KEY = process.env.WALLET_KEY;

if (!KEY) {
  console.error('WALLET_KEY is required');
  process.exit(1);
}

const account = privateKeyToAccount(KEY);
const chain = {
  id: 8453,
  name: 'base-fork',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
};

const publicClient = createPublicClient({ chain, transport: rpcHttp(RPC) });
const walletClient = createWalletClient({ chain, transport: rpcHttp(RPC), account });

const readBody = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
  });
});

// viem returns bigints — JSON.stringify chokes on them
const stringify = (payload) => JSON.stringify(payload, (key, value) => (
  typeof value === 'bigint' ? value.toString() : value
));

const json = (res, code, payload) => {
  if (res.headersSent) {
    try { res.end(); } catch { /* the client is gone */ }
    return;
  }
  try {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(stringify(payload));
  } catch {
    /* the client hung up mid-response */
  }
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (url.pathname === '/health') {
        json(res, 200, { ok: true, account: account.address });
        return;
      }

      if (url.pathname === '/sign' && req.method === 'POST') {
        const body = await readBody(req);
        if (body.tx) {
          const hash = await walletClient.sendTransaction({
            account,
            chain,
            to: body.tx.to,
            data: body.tx.data,
            value: BigInt(body.tx.value || 0),
          });
          json(res, 200, { hash });
          return;
        }
        const signature = await account.signTypedData({
          domain: body.domain,
          types: body.types,
          primaryType: body.primaryType,
          message: body.message,
        });
        json(res, 200, { signature });
        return;
      }

      if (url.pathname === '/receipt') {
        const hash = url.searchParams.get('hash');
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        json(res, 200, {
          receipt: {
            status: receipt.status,
            transactionHash: receipt.transactionHash,
            blockNumber: receipt.blockNumber,
            gasUsed: receipt.gasUsed,
            from: receipt.from,
            to: receipt.to,
          },
        });
        return;
      }

      if (url.pathname === '/block') {
        const blockNumber = await publicClient.getBlockNumber();
        json(res, 200, { blockNumber: '0x' + blockNumber.toString(16) });
        return;
      }

      json(res, 404, { error: 'not found' });
    } catch (error) {
      json(res, 500, { error: String(error.shortMessage || error.message || error) });
    }
  })
  .listen(PORT, () => console.log(`e2e wallet → http://127.0.0.1:${PORT} (${account.address})`));
