/**
 * GET /api/inspect?address=0x...
 *
 * Inspects a Base token for the Clankenized migration desk:
 *   - ERC-20 name / symbol / decimals / total supply
 *   - best pool (DexScreener): liquidity, 24h volume, quote token, DEX
 *   - Clanker v5 tokens: creator rights + the pool's fee slots (recipient / admin / weight)
 *   - Clanker v4 tokens: token admin
 *
 * No dependencies on purpose: plain fetch + hand-rolled ABI decoding, so the Vercel
 * function builds and runs without an install step.
 */

const RPC = process.env.BASE_RPC_URL || 'https://base-rpc.publicnode.com';
const DEXSCREENER = 'https://api.dexscreener.com';

const V5_FACTORY = '0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0';
const V5_HOOK = '0x5E320eA6278107968C119942E57d876c5F922AcC';

const SEL = {
  name: '0x06fdde03',
  symbol: '0x95d89b41',
  decimals: '0x313ce567',
  totalSupply: '0x18160ddd',
  tokenAdmin: '0xb7e1917c',        // Clanker v4 token
  isLaunchToken: '0xa5e7afc0',     // v5 factory
  creatorRights: '0x39b372a1',     // v5 factory
  poolFeeSlots: '0xa875616b',      // v5 hook
};

const ZERO = '0x0000000000000000000000000000000000000000';

/* ── rpc ─────────────────────────────────────────────────────────── */
async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || 'rpc error');
  return json.result;
}

async function ethCall(to, data) {
  try {
    return await rpc('eth_call', [{ to, data }, 'latest']);
  } catch {
    return null;
  }
}

/* ── decoding ───────────────────────────────────────────────────── */
const word = (hex, i) => hex.slice(2 + i * 64, 2 + (i + 1) * 64);
const toAddress = (w) => '0x' + w.slice(-40);
const toUint = (w) => BigInt('0x' + w);
const toBool = (w) => BigInt('0x' + w) !== 0n;

function decodeString(hex) {
  if (!hex || hex === '0x') return null;
  try {
    const offset = Number(BigInt('0x' + word(hex, 0)));
    const length = Number(BigInt('0x' + word(hex, offset / 32)));
    const raw = hex.slice(2 + offset * 2 + 64, 2 + offset * 2 + 64 + length * 2);
    return Buffer.from(raw, 'hex').toString('utf8');
  } catch {
    return null;
  }
}

/* creatorRights(address) -> (originalCreator, currentCreator, pendingCreator,
 *                              creatorFeeRecipient, poolId, metadataEditable) */
function decodeCreatorRights(hex) {
  if (!hex || hex.length < 2 + 64 * 6) return null;
  return {
    originalCreator: toAddress(word(hex, 0)),
    currentCreator: toAddress(word(hex, 1)),
    pendingCreator: toAddress(word(hex, 2)),
    creatorFeeRecipient: toAddress(word(hex, 3)),
    poolId: '0x' + word(hex, 4),
    metadataEditable: toBool(word(hex, 5)),
  };
}

/* poolFeeSlots(bytes32) -> [{ recipient, admin, weightBps, isCreator }] */
function decodeFeeSlots(hex) {
  if (!hex || hex === '0x') return [];
  try {
    const base = Number(BigInt('0x' + word(hex, 0))) / 32;
    const length = Number(BigInt('0x' + word(hex, base)));
    const slots = [];
    for (let i = 0; i < length; i++) {
      const at = base + 1 + i * 4;
      slots.push({
        recipient: toAddress(word(hex, at)),
        admin: toAddress(word(hex, at + 1)),
        weightBps: Number(BigInt('0x' + word(hex, at + 2))),
        isCreator: toBool(word(hex, at + 3)),
      });
    }
    return slots;
  } catch {
    return [];
  }
}

/* ── dexscreener ────────────────────────────────────────────────── */
async function bestPool(address) {
  const routes = [
    `${DEXSCREENER}/latest/dex/tokens/${address}`,
    `${DEXSCREENER}/token-pairs/v1/base/${address}`,
  ];
  let pairs = [];
  for (const url of routes) {
    try {
      const res = await fetch(url);
      const json = await res.json();
      const list = Array.isArray(json) ? json : json.pairs || [];
      if (list.length) { pairs = list; break; }
    } catch { /* try the next route */ }
  }
  try {
    pairs = pairs.filter((p) => p.liquidity && p.liquidity.usd > 0);
    if (!pairs.length) return null;
    pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
    const p = pairs[0];
    const isClankerV4 = String(p.dexId || '').toLowerCase().includes('clanker');
    return {
      dex: p.dexId,
      pairAddress: p.pairAddress,
      baseSymbol: p.baseToken?.symbol,
      quoteSymbol: p.quoteToken?.symbol,
      priceUsd: p.priceUsd,
      liquidityUsd: p.liquidity?.usd || 0,
      volume24h: p.volume?.h24 || 0,
      url: p.url,
      source: isClankerV4 ? `Clanker v4 — ${p.dexId} pool` : `${p.dexId} — ${p.quoteToken?.symbol || ''} pool`,
    };
  } catch {
    return null;
  }
}

/* ── handler ────────────────────────────────────────────────────── */
export default async function handler(req, res) {
  const address = String(req.query?.address || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    res.status(400).json({ error: 'address must be a 0x-prefixed 20-byte hex string' });
    return;
  }

  const [name, symbol, decimals, supply] = await Promise.all([
    ethCall(address, SEL.name),
    ethCall(address, SEL.symbol),
    ethCall(address, SEL.decimals),
    ethCall(address, SEL.totalSupply),
  ]);

  const pool = await bestPool(address);
  const result = {
    address,
    name: decodeString(name),
    symbol: decodeString(symbol),
    decimals: decimals ? Number(BigInt('0x' + word(decimals, 0))) : null,
    totalSupply: supply && supply !== '0x' ? BigInt('0x' + word(supply, 0)).toString() : null,
    pool,
    clankerVersion: null,
    creator: null,
    admin: null,
    feeSlots: [],
    checks: {},
  };

  // Clanker v5 token?
  const isV5 = await ethCall(V5_FACTORY, SEL.isLaunchToken + address.slice(2).padStart(64, '0'));
  const isV5True = Boolean(isV5) && isV5 !== '0x' && BigInt('0x' + word(isV5, 0)) !== 0n;
  if (isV5True) {
    result.clankerVersion = 'v5';
    const rights = decodeCreatorRights(await ethCall(V5_FACTORY, SEL.creatorRights + address.slice(2).padStart(64, '0')));
    if (rights) {
      result.creator = rights.originalCreator;
      result.admin = rights.creatorFeeRecipient;
      result.poolId = rights.poolId;
      result.feeSlots = decodeFeeSlots(await ethCall(V5_HOOK, SEL.poolFeeSlots + rights.poolId.slice(2)));
      const slot = result.feeSlots.find((s) => s.isCreator) || result.feeSlots[0];
      if (slot) {
        result.creator = slot.recipient;
        result.admin = slot.admin;
      }
    }
  } else {
    // Clanker v4 token?
    const admin = await ethCall(address, SEL.tokenAdmin);
    if (admin && admin !== '0x' && admin.length >= 66 && BigInt('0x' + word(admin, 0)) !== 0n) {
      result.clankerVersion = 'v4';
      result.admin = toAddress(word(admin, 0));
      result.creator = result.admin;
    }
  }

  const liq = result.pool?.liquidityUsd || 0;
  result.checks = {
    hasPool: Boolean(result.pool),
    liquid: liq >= 1000,
    tradeable: Boolean(result.name || result.symbol),
    graduated: Boolean(result.pool),
    depth: liq >= 5000,
    clankerNative: Boolean(result.clankerVersion),
  };
  // any token with real liquidity can be migrated — being a Clanker token is not required
  result.eligible = ['hasPool', 'liquid', 'tradeable', 'graduated', 'depth'].every((k) => result.checks[k]);

  res.setHeader('cache-control', 's-maxage=60, stale-while-revalidate=300');
  res.status(200).json(result);
}
