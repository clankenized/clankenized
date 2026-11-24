/**
 * GET /api/prepare — prepares a Clanker v5 launch off-chain.
 *
 * Given the final token identity, it mines the salt (so the token address
 * ends in "cccc"), predicts the token address and pool id, and simulates the
 * whole launch with `eth_call` so the creator sees the real numbers before
 * anything is signed.
 *
 * Query:
 *   name, symbol, uri, metaEditable, meta (JSON array of [key, value] pairs),
 *   taxBps, feeRecipient, collected (ETH, decimal string),
 *   deadline (unix seconds), vault (the creator = the vault address)
 *
 * The salt is mined with the vault as the creator, because the salt scope
 * includes the creator address. Until the vault is deployed, `vault` is a
 * placeholder and the result is provisional.
 */
import {
  createPublicClient, http, encodeAbiParameters,
  decodeFunctionResult, formatUnits, zeroAddress, isAddress,
} from 'viem';
import { base } from 'viem/chains';
import { TAX_ADDRESSES, TaxRWAERC20LaunchpadFactory_abi as FAB, mineTaxSalt } from 'clanker-sdk/v5';
import { pinJson } from './upload.js';

const RPC = process.env.BASE_RPC_URL || process.env.RPC || 'https://base-rpc.publicnode.com';
const A = TAX_ADDRESSES[8453];
const client = createPublicClient({ chain: base, transport: http(RPC) });

const PLACEHOLDER_VAULT = '0x1111111111111111111111111111111111111111';
const COMMISSION_BPS = 100n;          // our cut: 1% of the gross prebuy
const PERCENTAGE_SCALE = 100000000n;  // factory share scale
const TAX_SCALE = 1000000n;           // factory tax rate scale (1e6 = 1%)

const ROUTE = [{ type: 'tuple[]', components: [
  { name: 'swapType', type: 'uint8' }, { name: 'tokenIn', type: 'address' },
  { name: 'tokenOut', type: 'address' }, { name: 'poolAddress', type: 'address' },
  { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' },
  { name: 'hooks', type: 'address' }, { name: 'hookData', type: 'bytes' }] }];

/* ── the salt cache ─────────────────────────────────────────────────────── */

/* Mining the salt takes seconds, and the preflight calls this endpoint on
 * every move of the slider. The salt only depends on the vault and the
 * identity of the token, so it is cached under that key. */
const saltCache = new Map();
const SALT_CACHE_MAX = 50;

async function minedSalt({ vault, draft, tokenDeployer, initCodeHash }) {
  // the init code hash covers everything the salt depends on — the creator,
  // the name, the metadata, the fee slots — so it is the safe key
  const key = `${vault}|${tokenDeployer}|${initCodeHash}`;
  const hit = saltCache.get(key);
  if (hit) return hit;

  const mined = await mineTaxSalt({ caller: vault, creatorSalt: draft.creatorSalt, tokenDeployer, initCodeHash });
  if (saltCache.size >= SALT_CACHE_MAX) {
    saltCache.delete(saltCache.keys().next().value);
  }
  saltCache.set(key, mined);
  return mined;
}

const asAddress = (v, fallback) => (isAddress(v) ? v : fallback);
const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'GET only' });
    return;
  }

  const q = req.query || {};
  const tokenName = String(q.name || '').trim();
  const tokenSymbol = String(q.symbol || '').trim();
  if (!tokenName || !tokenSymbol) {
    res.status(400).json({ error: 'name and symbol are required' });
    return;
  }

  const vault = asAddress(String(q.vault || ''), PLACEHOLDER_VAULT);
  const taxBps = BigInt(Math.round(num(q.taxBps, 150)));
  const feeRecipient = asAddress(String(q.feeRecipient || ''), zeroAddress);
  if (feeRecipient === zeroAddress) {
    // the factory needs a creator fee recipient — the old creator
    res.status(400).json({ error: 'the old creator address is unknown — read it from the token first' });
    return;
  }
  const collectedEth = num(q.collected, 0);
  const deadline = BigInt(Math.round(num(q.deadline, Math.floor(Date.now() / 1000) + 1200)));
  // q.meta is a JSON array of [key, value] pairs — kept as pairs so the two
  // arrays can never drift apart (the factory rejects a mismatch).
  let entries = [];
  try {
    const parsed = JSON.parse(String(q.meta || '[]'));
    if (Array.isArray(parsed)) entries = parsed.filter((p) => Array.isArray(p) && String(p[0] || '').trim());
  } catch { entries = []; }
  const metaKeys = entries.map((p) => String(p[0]).trim());
  const metaValues = entries.map((p) => String(p[1] ?? '').trim());
  const metaEditable = String(q.metaEditable ?? 'true') === 'true';
  const imageUri = String(q.imageUri || '').trim();
  const description = String(q.description || '').trim();
  // The slippage guard for the old-token -> ETH swap. It has to be a real
  // number: the creator signs it into the launch terms and the vault refuses
  // any swap below it. A floor of zero would leave the holders' money without
  // any protection, so it is refused here.
  // The preflight is the exception: it only looks at the numbers, it never
  // launches, and at that point nothing is collected yet — so there is no
  // quote to derive a floor from. The vault enforces the floor on chain, so
  // a preview without one can never become a launch.
  const preview = String(q.preview || '') === '1';
  const minSwapOut = BigInt(Math.round(num(q.minSwapOut, 0)));
  if (!preview && minSwapOut <= 0n) {
    res.status(400).json({
      error: 'the slippage floor is missing',
      hint: 'ask /api/quote what the collected balance is worth and send minSwapOut',
    });
    return;
  }

  const taxConfiguration = {
    buyTaxRate: taxBps * (TAX_SCALE / 100n),   // bps -> 1e-6 scale
    sellTaxRate: taxBps * (TAX_SCALE / 100n),
    creatorAllocationShare: PERCENTAGE_SCALE,  // the whole tax goes to the creator slot
    burnAllocationShare: 0n,
    dividendAllocationShare: 0n,
    integratorAllocationShare: 0n,
    minimumDividendHolding: 0n,
  };

  // The vault administers the slot — the same way the vault builds it, so
  // the simulation is the launch that really happens.
  const feeSlots = feeRecipient === zeroAddress ? [] : [
    { recipient: feeRecipient, admin: vault, relativeWeightBps: 10000n, isCreator: false },
  ];

  // the metadata JSON is pinned here, once the name and symbol are final —
  // this is the second pin of the full Clanker parity (image + metadata)
  let tokenContractURI = String(q.uri || '').trim();
  if (!tokenContractURI && imageUri) {
    try {
      const metadata = {
        name: tokenName,
        ticker: tokenSymbol,
        description,
        image: imageUri,
        content: { mime: 'image/png', uri: imageUri },
      };
      const pinned = await pinJson(metadata);
      tokenContractURI = pinned ? pinned.uri : '';
    } catch (error) {
      // the token can still launch without a metadata URI
      console.warn('[clankenized] could not pin the metadata json:', error.message);
    }
  }

  try {
    const configVersion = await client.readContract({ address: A.factory, abi: FAB, functionName: 'configVersion' });
    const tokenDeployer = await client.readContract({ address: A.factory, abi: FAB, functionName: 'tokenDeployer' });

    const draft = {
      creator: vault,
      feeSlots,
      tokenName,
      tokenSymbol,
      tokenContractURI,
      creatorSalt: '0x' + '11'.repeat(32),
      quoteToken: zeroAddress,
      expectedConfigVersion: configVersion,
      deadline,
      metadataEditable: metaEditable,
      metadataKeys: metaKeys,
      metadataValues: metaValues,
      taxConfiguration,
      creatorFeeRecipient: feeRecipient,
      integratorFeeRecipient: zeroAddress,
      antiSnipeEnabled: false,
    };

    // 1. mine the salt so the token address ends in "cccc"
    const initCodeHash = await client.readContract({
      address: A.factory, abi: FAB, functionName: 'launchTokenInitCodeHash', args: [draft],
    });
    const mined = await minedSalt({ vault, draft, tokenDeployer, initCodeHash });

    // 2. simulate the launch
    const gross = BigInt(Math.round(collectedEth * 1e18));
    const commission = (gross * COMMISSION_BPS) / 10000n;
    const amountIn = gross - commission;

    const routeData = encodeAbiParameters(ROUTE, [[
      { swapType: 2, tokenIn: zeroAddress, tokenOut: mined.token, poolAddress: zeroAddress,
        fee: 0, tickSpacing: 200, hooks: A.hook, hookData: '0x' },
    ]]);

    const launchParams = { ...draft, creatorSalt: mined.creatorSalt };

    let simulation = null;
    let error = null;
    if (amountIn > 0n) {
      const result = await client.simulateContract({
        address: A.factory, abi: FAB, functionName: 'createLaunchAndBuy',
        args: [launchParams, { fundingToken: zeroAddress, amountIn, minAmountOut: 1n, routeData }],
        value: amountIn, account: vault,
        // The vault holds the swap proceeds when the migration really runs.
        // In the preview it has nothing yet, and the node refuses a call
        // from an account that cannot pay for the value it sends — so the
        // balance is overridden for the simulation only.
        stateOverride: [{ address: vault, balance: amountIn + 10n ** 18n }],
      });
      // viem already decodes the return value for us
      const decoded = result.result
        ?? decodeFunctionResult({ abi: FAB, functionName: 'createLaunchAndBuy', data: result.data });
      simulation = { token: decoded[0], poolId: decoded[1], tokens: decoded[2] };
    } else {
      error = 'collected is zero — nothing to prebuy';
    }

    // 3. the live quote start tick (the price moves over time)
    const quote = await client.readContract({ address: A.factory, abi: FAB, functionName: 'quoteConfig', args: [zeroAddress] });
    const startTick = Number(quote[2]);
    const startPrice = Math.pow(1.0001, startTick);

    const tokens = simulation ? BigInt(simulation.tokens) : 0n;
    const fair = amountIn > 0n ? Number(amountIn) / startPrice : 0;
    const avg = tokens > 0n ? Number(amountIn) / Number(tokens) : 0;
    const vsStart = startPrice > 0 ? (avg / startPrice - 1) * 100 : 0;
    const keep = fair > 0 ? (Number(tokens) / fair) * 100 : 0;

    // The rate of the prebuy — new token wei per wei of ETH, scaled by 1e18.
    // It is what the creator signs as the floor of the launch buy: the vault
    // refuses a launch that buys less than this.
    const prebuyRate = amountIn > 0n ? (tokens * 10n ** 18n) / amountIn : 0n;

    res.status(200).json({
      preview,
      provisional: vault === PLACEHOLDER_VAULT,
      vault,
      creatorSalt: mined.creatorSalt,
      tokenContractURI,
      routeData,
      minSwapOut: minSwapOut.toString(),
      token: mined.token,
      poolId: simulation ? simulation.poolId : null,
      collectedEth: collectedEth.toFixed(6),
      commissionEth: formatUnits(commission, 18),
      prebuyEth: formatUnits(amountIn, 18),
      tokensBought: tokens.toString(),
      tokensBoughtFormatted: tokens > 0n ? Number(formatUnits(tokens, 18)).toLocaleString('en-US', { maximumFractionDigits: 0 }) : '0',
      prebuyRate: prebuyRate.toString(),
      prebuyRatePerEth: prebuyRate > 0n ? Number(formatUnits(prebuyRate, 18)).toLocaleString('en-US', { maximumFractionDigits: 0 }) : '0',
      avgPriceEth: avg,
      startPriceEth: startPrice,
      vsStartPricePct: Number(vsStart.toFixed(2)),
      holdersKeepPct: Number(keep.toFixed(1)),
      quoteStartTick: startTick,
      taxBps: Number(taxBps),
      // a 200 carries no error field at all
      ...(error ? { error } : {}),
    });
  } catch (error) {
    let reason = null;
    try { reason = error.walk ? error.walk() : null; } catch { /* not a ContractFunctionRevertedError */ }
    const revertData = error?.cause?.data ?? error?.data ?? error?.cause?.cause?.data ?? null;
    res.status(502).json({
      error: String(error.shortMessage || error.message || error),
      reason,
      revertData: revertData ? String(revertData).slice(0, 120) : null,
    });
  }
}
