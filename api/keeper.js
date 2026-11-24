/**
 * The keeper — the job that runs the migration once the money is in the vault.
 *
 * A 0x quote expires within seconds, so the route cannot be part of the
 * creator's signature. Instead the keeper fetches the quote right before the
 * execution and hands it to the vault with `prepareSwap()`. The vault only
 * accepts a route that pays at least the `minSwapOut` the creator signed, and
 * the executor only ever calls the canonical AllowanceHolder.
 *
 * The keeper holds a key, so it is careful about what it signs:
 *
 *   - the vault has to be a vault of the configured VaultFactory — the
 *     keeper never talks to a contract it does not recognise;
 *   - every on-chain precondition is checked *before* a transaction is sent,
 *     so a doomed attempt costs no gas;
 *   - the quote has to meet the creator-signed slippage floor and has to sell
 *     exactly the deposited amount — a donation to the vault is nobody's
 *     money and may never change the quote;
 *   - the attempts are rate limited, per vault and per caller.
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
  formatEther, zeroAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { VAULT_ABI } from './tx.js';
import {
  fetchQuote, routeOf, valueOf, targetOf, buyAmountOf, sellAmountOf,
  blockingIssues, quoteWarnings, ALLOWANCE_HOLDER,
} from './zeroex.js';

const RPC = process.env.BASE_RPC_URL || process.env.RPC || 'https://base-rpc.publicnode.com';
const ZEROX_KEY = process.env.ZEROX_API_KEY || '';
const KEEPER_KEY = process.env.KEEPER_PRIVATE_KEY || process.env.CLANKENIZED_PK || '';

const publicClient = createPublicClient({ chain: base, transport: http(RPC) });

const FACTORY_ABI = [
  { type: 'function', name: 'swapExecutor', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'swapOperator', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'isMigrationVault', stateMutability: 'view', inputs: [
    { name: 'id', type: 'bytes32' },
    { name: 'vault', type: 'address' },
  ], outputs: [{ type: 'bool' }] },
];

/* ── the rate limit ─────────────────────────────────────────────────────── */

/* The limits are per lambda instance — they are a brake, not a wall. The real
 * protection is that a doomed attempt never reaches the chain. */
const VAULT_COOLDOWN_MS = 90_000;
const VAULT_MAX_ATTEMPTS = 6;
const IP_WINDOW_MS = 10 * 60_000;
const IP_MAX_ATTEMPTS = 12;

const attempts = new Map();   // vault -> { last, count }
const callers = new Map();   // ip -> { first, count }

function vaultAllowed(vault) {
  const now = Date.now();
  const seen = attempts.get(vault);
  if (!seen) return { ok: true };
  if (now - seen.last < VAULT_COOLDOWN_MS) {
    return { ok: false, wait: Math.ceil((VAULT_COOLDOWN_MS - (now - seen.last)) / 1000) };
  }
  if (seen.count >= VAULT_MAX_ATTEMPTS) {
    return { ok: false, reason: 'this migration used up its attempts' };
  }
  return { ok: true };
}

function noteVault(vault) {
  const seen = attempts.get(vault);
  attempts.set(vault, { last: Date.now(), count: seen ? seen.count + 1 : 1 });
}

function callerAllowed(ip) {
  const now = Date.now();
  const seen = callers.get(ip);
  if (!seen || now - seen.first > IP_WINDOW_MS) return true;
  return seen.count < IP_MAX_ATTEMPTS;
}

function noteCaller(ip) {
  const now = Date.now();
  const seen = callers.get(ip);
  if (!seen || now - seen.first > IP_WINDOW_MS) callers.set(ip, { first: now, count: 1 });
  else seen.count += 1;
}

const callerIp = (req) => String(req.headers?.['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();

/* ── the handler ────────────────────────────────────────────────────────── */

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

  const factory = String(process.env.VAULT_FACTORY_ADDRESS || '').trim();
  if (!isAddress(factory)) {
    res.status(501).json({ error: 'no vault factory configured', hint: 'set VAULT_FACTORY_ADDRESS in the environment' });
    return;
  }

  const ip = callerIp(req);
  if (!callerAllowed(ip)) {
    res.status(429).json({ error: 'too many attempts — try again in a few minutes' });
    return;
  }
  const allowed = vaultAllowed(vault);
  if (!allowed.ok) {
    res.status(429).json({
      error: allowed.reason || `the last attempt was moments ago — wait ${allowed.wait} seconds`,
    });
    return;
  }

  const read = (functionName, args) =>
    publicClient.readContract({ address: vault, abi: VAULT_ABI, functionName, args: args || [] });

  try {
    const account = privateKeyToAccount(KEEPER_KEY.startsWith('0x') ? KEEPER_KEY : `0x${KEEPER_KEY}`);

    // an address without code is not a vault
    const code = await publicClient.getCode({ address: vault });
    if (!code || code === '0x') {
      res.status(400).json({ error: 'that address has no contract on Base' });
      return;
    }

    /* 1. the vault has to be a vault of our factory — the keeper never signs
          a transaction for a contract it cannot place. */
    let migrationId;
    try {
      migrationId = await read('migrationId');
    } catch {
      res.status(403).json({ error: 'that contract is not a migration vault' });
      return;
    }
    const [vaultOperator, factoryOperator, isVault] = await Promise.all([
      read('swapOperator'),
      publicClient.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'swapOperator' }),
      publicClient.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'isMigrationVault', args: [migrationId, vault] }),
    ]);

    if (!isVault) {
      res.status(403).json({ error: 'that address is not a migration vault of this factory' });
      return;
    }
    if (factoryOperator.toLowerCase() !== account.address.toLowerCase()) {
      res.status(403).json({ error: 'the keeper key is not the swap operator of this factory' });
      return;
    }
    if (vaultOperator.toLowerCase() !== account.address.toLowerCase()) {
      res.status(403).json({ error: 'the keeper key is not the swap operator of this vault' });
      return;
    }

    /* 2. every precondition, before a single transaction is sent */
    const [migrationTermsSet, launchTermsSet, executed, cancelled, oldToken, executor, depositStatus, launchTerms] = await Promise.all([
      read('migrationTermsSet'),
      read('launchTermsSet'),
      read('executed'),
      read('cancelled'),
      read('migrationTerms').then((t) => t[0]),
      read('swapExecutor'),
      read('depositStatus'),
      read('launchTermsView'),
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
    const [deposited, required, minimumMet, deadline] = depositStatus;
    if (!minimumMet || deposited < required) {
      res.status(409).json({ error: 'the minimum is not collected yet', deposited: deposited.toString(), required: required.toString() });
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    if (BigInt(now) > BigInt(deadline)) {
      res.status(409).json({ error: 'the collection window has closed' });
      return;
    }

    // the slippage floor the creator signed — without it the swap has no
    // protection at all, so the keeper refuses to run
    const minSwapOut = BigInt(launchTerms[9]);
    if (minSwapOut <= 0n) {
      res.status(409).json({
        error: 'the launch terms carry no slippage floor — the creator has to sign them again',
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

    // Only the deposited amount is swapped. Anything else the vault holds is
    // a donation — it is nobody's money, and quoting the whole balance would
    // make the quote depend on a donation that may arrive at any time.
    if (deposited === 0n) {
      res.status(409).json({ error: 'nothing was deposited' });
      return;
    }
    if (deposited > balance) {
      res.status(409).json({ error: 'the vault holds less than was deposited' });
      return;
    }

    /* 3. the quote — it expires in seconds, so it is fetched right here */
    const quote = await fetchQuote({ sellToken: oldToken, sellAmount: deposited, taker: executor });
    const routeData = routeOf(quote);
    if (!isHex(routeData || '')) {
      res.status(502).json({ error: 'the 0x quote came back without calldata' });
      return;
    }

    const target = targetOf(quote);
    if (!target || target.toLowerCase() !== ALLOWANCE_HOLDER.toLowerCase()) {
      res.status(502).json({ error: 'the 0x quote does not call the AllowanceHolder', target });
      return;
    }
    const issues = blockingIssues(quote);
    if (issues.length) {
      res.status(502).json({
        error: 'the 0x API flagged the quote',
        issues: Object.fromEntries(issues),
      });
      return;
    }
    const warnings = quoteWarnings(quote);

    // the route has to sell exactly the deposited amount — a route that
    // sells less would leave tokens behind
    const quotedSell = sellAmountOf(quote);
    if (quotedSell !== 0n && quotedSell !== deposited) {
      res.status(502).json({
        error: 'the quote does not sell the whole deposit',
        quoted: quotedSell.toString(),
        deposited: deposited.toString(),
      });
      return;
    }

    // and it has to pay at least the floor the creator signed
    const buyAmount = buyAmountOf(quote);
    if (buyAmount < minSwapOut) {
      res.status(409).json({
        error: 'the quote is below the slippage floor the creator signed',
        buyAmount: buyAmount.toString(),
        minSwapOut: minSwapOut.toString(),
      });
      return;
    }

    // the route has no expiry field: the permit inside it carries its own, so
    // the window stays short — the route is consumed within seconds
    const validUntil = now + 300;
    // The execution takes no value: the swap pays out what the route brings,
    // and that is what the holders' prebuy is computed from. A route that
    // wants ETH would shrink it.
    const value = valueOf(quote);
    if (value !== 0n) {
      res.status(502).json({ error: 'the quote wants ETH — the migration swaps for ETH, it does not pay with it' });
      return;
    }

    const walletClient = createWalletClient({ account, chain: base, transport: http(RPC) });

    /* 4. the vault takes the route */
    noteVault(vault);
    noteCaller(ip);
    const prepareHash = await walletClient.writeContract({
      address: vault,
      abi: VAULT_ABI,
      functionName: 'prepareSwap',
      args: [routeData, BigInt(validUntil)],
    });
    await publicClient.waitForTransactionReceipt({ hash: prepareHash, timeout: 60_000 });

    /* 5. and the migration runs */
    const executeHash = await walletClient.writeContract({
      address: vault,
      abi: VAULT_ABI,
      functionName: 'execute',
      args: [],
      value,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: executeHash, timeout: 120_000 });

    const [newToken, poolId, totalDistributed] = await Promise.all([
      read('newToken'),
      read('poolId'),
      read('totalDistributed'),
    ]);

    res.status(200).json({
      vault,
      keeper: account.address,
      quote: {
        buyAmount: buyAmount.toString(),
        buyAmountEth: formatEther(buyAmount),
        minSwapOut: minSwapOut.toString(),
        allowanceTarget: quote.allowanceTarget,
        validUntil,
        // the issues that did not block the swap — for the record
        warnings: Object.fromEntries(warnings),
      },
      prepare: { hash: prepareHash },
      execute: { hash: executeHash, gasUsed: receipt.gasUsed.toString() },
      newToken,
      poolId,
      totalDistributed: totalDistributed.toString(),
      ethOut: formatEther(buyAmount),
    });
  } catch (error) {
    res.status(error?.status || 500).json({
      error: String(error?.shortMessage || error?.message || error),
      detail: error?.detail,
    });
  }
}

export { zeroAddress };
