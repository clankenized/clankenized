/**
 * The keeper — the job that runs the migration once the money is in the vault.
 *
 * A 0x quote expires within seconds, so the route cannot be part of the
 * creator's signature. Instead the keeper fetches the quote right before the
 * execution and hands it to the vault with `prepareSwap()`. The vault only
 * accepts a route that pays at least the `minSwapOut` the creator signed, and
 * the executor only ever calls the canonical AllowanceHolder.
 *
 * POST /api/keeper  { vault }
 *      → { quote, prepare: {hash}, execute: {hash}, newToken, poolId }
 *
 * Environment:
 *   ZEROX_API_KEY       the 0x Swap API key
 *   KEEPER_PRIVATE_KEY  the swap operator key (falls back to CLANKENIZED_PK)
 */
import {
  createPublicClient, createWalletClient, http, isAddress, isHex,
  encodeFunctionData, formatEther, zeroAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { VAULT_ABI } from './tx.js';

const RPC = process.env.BASE_RPC_URL || process.env.RPC || 'https://base-rpc.publicnode.com';
const ZEROX_KEY = process.env.ZEROX_API_KEY || '';
const KEEPER_KEY = process.env.KEEPER_PRIVATE_KEY || process.env.CLANKENIZED_PK || '';
const WETH = '0x4200000000000000000000000000000000000006';
const ALLOWANCE_HOLDER = '0x0000000000001fF3684f28c67538d4D072C22734';

const publicClient = createPublicClient({ chain: base, transport: http(RPC) });

/** The 0x Swap API quote for the allowance-holder flow. */
async function fetchQuote({ sellToken, sellAmount, taker }) {
  const params = new URLSearchParams({
    chainId: '8453',
    sellToken,
    buyToken: WETH,
    sellAmount: sellAmount.toString(),
    taker,
  });
  const res = await fetch(`https://api.0x.org/swap/allowance-holder/quote?${params.toString()}`, {
    headers: {
      '0x-api-key': ZEROX_KEY,
      '0x-version': 'v2',
      accept: 'application/json',
    },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(json.reason || json.message || `the 0x API answered ${res.status}`);
    error.status = 502;
    error.detail = json;
    throw error;
  }
  return json;
}

/**
 * The calldata of a quote.
 *
 * The 0x API v2 nests it under `transaction` — the older shape had it at the
 * top level, so both are read.
 */
function routeOf(quote) {
  return quote?.transaction?.data || quote?.data || null;
}

/** The ETH value the route needs. */
function valueOf(quote) {
  const value = quote?.transaction?.value ?? quote?.value ?? 0;
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POST only' });
    return;
  }

  const vault = String(req.body?.vault || '').trim();

  // a quote on its own — handy to check the 0x key without a migration
  if (req.body?.quote) {
    if (!ZEROX_KEY) {
      res.status(501).json({ error: 'no 0x API key', hint: 'set ZEROX_API_KEY in the environment' });
      return;
    }
    try {
      const quote = await fetchQuote({
        sellToken: String(req.body.quote.sellToken || ''),
        sellAmount: BigInt(req.body.quote.sellAmount || 0),
        taker: String(req.body.quote.taker || ''),
      });
      res.status(200).json({ quote });
    } catch (error) {
      res.status(error?.status || 502).json({ error: String(error.shortMessage || error.message || error), detail: error?.detail });
    }
    return;
  }

  if (!isAddress(vault)) {
    res.status(400).json({ error: 'vault must be an address' });
    return;
  }
  if (!ZEROX_KEY) {
    res.status(501).json({ error: 'no 0x API key', hint: 'set ZEROX_API_KEY in the environment' });
    return;
  }
  if (!KEEPER_KEY) {
    res.status(501).json({ error: 'no keeper key', hint: 'set KEEPER_PRIVATE_KEY in the environment' });
    return;
  }

  const read = (functionName, args) =>
    publicClient.readContract({ address: vault, abi: VAULT_ABI, functionName, args: args || [] });

  try {
    const [migrationTermsSet, launchTermsSet, executed, cancelled, oldToken, executor, operator] = await Promise.all([
      read('migrationTermsSet'),
      read('launchTermsSet'),
      read('executed'),
      read('cancelled'),
      read('migrationTerms').then((t) => t[0]),
      read('swapExecutor'),
      read('swapOperator'),
    ]);

    if (!migrationTermsSet) {
      res.status(409).json({ error: 'the migration terms are not on chain yet' });
      return;
    }
    if (!launchTermsSet) {
      res.status(409).json({ error: 'the launch terms are not on chain yet' });
      return;
    }
    if (executed) {
      res.status(409).json({ error: 'the migration already ran' });
      return;
    }
    if (cancelled) {
      res.status(409).json({ error: 'the migration was cancelled' });
      return;
    }

    const account = privateKeyToAccount(KEEPER_KEY.startsWith('0x') ? KEEPER_KEY : `0x${KEEPER_KEY}`);
    if (operator.toLowerCase() !== account.address.toLowerCase()) {
      res.status(403).json({
        error: 'the keeper key is not the swap operator of this vault',
        detail: { operator, keeper: account.address },
      });
      return;
    }

    const balance = await publicClient.readContract({
      address: oldToken, abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'uint256' }] }],
      functionName: 'balanceOf', args: [vault],
    });
    if (balance === 0n) {
      res.status(409).json({ error: 'the vault holds no tokens to swap' });
      return;
    }

    // 1. the quote — it expires in seconds, so it is fetched right here
    const quote = await fetchQuote({ sellToken: oldToken, sellAmount: balance, taker: executor });
    const routeData = routeOf(quote);
    if (!isHex(routeData || '')) {
      res.status(502).json({ error: 'the 0x quote came back without calldata', detail: quote });
      return;
    }

    // the route has to call the AllowanceHolder — that is the only address the
    // executor is allowed to call
    const target = quote?.transaction?.to || quote?.to;
    if (target && target.toLowerCase() !== ALLOWANCE_HOLDER.toLowerCase()) {
      res.status(502).json({ error: 'the 0x quote does not call the AllowanceHolder', target });
      return;
    }

    // the quote has no expiry field: the permit inside it carries its own, so
    // the window stays short — the route is consumed within seconds
    const now = Math.floor(Date.now() / 1000);
    const validUntil = now + 300;

    const walletClient = createWalletClient({ account, chain: base, transport: http(RPC) });

    // 2. the vault takes the route
    const prepareHash = await walletClient.writeContract({
      address: vault,
      abi: VAULT_ABI,
      functionName: 'prepareSwap',
      args: [routeData, BigInt(validUntil)],
    });
    await publicClient.waitForTransactionReceipt({ hash: prepareHash });

    // 3. and the migration runs
    const executeHash = await walletClient.writeContract({
      address: vault,
      abi: VAULT_ABI,
      functionName: 'execute',
      args: [],
      value: valueOf(quote),
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: executeHash });

    const [newToken, poolId, totalDistributed] = await Promise.all([
      read('newToken'),
      read('poolId'),
      read('totalDistributed'),
    ]);

    res.status(200).json({
      vault,
      keeper: account.address,
      quote: {
        price: quote.price,
        guaranteedPrice: quote.guaranteedPrice,
        estimatedPriceImpact: quote.estimatedPriceImpact,
        allowanceTarget: quote.allowanceTarget,
        expiry: quote.expiry,
        validUntil,
      },
      prepare: { hash: prepareHash },
      execute: { hash: executeHash, gasUsed: receipt.gasUsed.toString() },
      newToken,
      poolId,
      totalDistributed: totalDistributed.toString(),
      ethOut: formatEther(BigInt(quote.buyAmount || 0)),
    });
  } catch (error) {
    res.status(error?.status || 500).json({
      error: String(error?.shortMessage || error?.message || error),
      detail: error?.detail,
    });
  }
}
