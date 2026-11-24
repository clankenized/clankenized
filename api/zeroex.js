/**
 * The 0x Swap API.
 *
 * One place that talks to 0x, so the keeper and the quote endpoint always
 * read the same response shape.
 */
import { zeroAddress } from 'viem';

export const WETH = '0x4200000000000000000000000000000000000006';
/** The 0x AllowanceHolder on Base — the only address the route may call. */
export const ALLOWANCE_HOLDER = '0x0000000000001fF3684f28c67538d4D072C22734';
/** The chain 0x knows Base as. */
export const CHAIN_ID = '8453';

const ZEROX_KEY = () => String(process.env.ZEROX_API_KEY || '').trim();

/**
 * The quote for selling `sellAmount` of `sellToken` for ETH.
 *
 * The taker has to be the swap executor: the route pulls the tokens from the
 * executor, so any other taker produces a route the executor cannot run.
 */
export async function fetchQuote({ sellToken, sellAmount, taker }) {
  const key = ZEROX_KEY();
  if (!key) {
    const error = new Error('no 0x API key');
    error.status = 501;
    error.hint = 'set ZEROX_API_KEY in the environment';
    throw error;
  }

  const params = new URLSearchParams({
    chainId: CHAIN_ID,
    sellToken,
    buyToken: WETH,
    sellAmount: sellAmount.toString(),
    taker,
  });

  const res = await fetch(`https://api.0x.org/swap/allowance-holder/quote?${params.toString()}`, {
    headers: {
      '0x-api-key': key,
      '0x-version': 'v2',
      accept: 'application/json',
    },
    signal: AbortSignal.timeout(20_000),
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
export function routeOf(quote) {
  return quote?.transaction?.data || quote?.data || null;
}

/** The ETH value the route needs. */
export function valueOf(quote) {
  const value = quote?.transaction?.value ?? quote?.value ?? 0;
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

/** The address the route calls — it has to be the AllowanceHolder. */
export function targetOf(quote) {
  return quote?.transaction?.to || quote?.to || null;
}

/** The amount of WETH the route buys. */
export function buyAmountOf(quote) {
  try {
    return BigInt(quote?.buyAmount ?? quote?.buyAmountFormatted ?? 0);
  } catch {
    return 0n;
  }
}

/** The amount of the sold token the route sells. */
export function sellAmountOf(quote) {
  try {
    return BigInt(quote?.sellAmount ?? 0);
  } catch {
    return 0n;
  }
}

/**
 * The problems the 0x API found with the quote.
 *
 * The balance and the allowance issues are expected here: the executor holds
 * no tokens at quote time (it pulls them from the vault during the swap) and
 * approves the AllowanceHolder only then.
 *
 * `simulationIncomplete` is a warning for the same reason — the simulation
 * cannot reproduce a trade whose taker holds nothing yet. The vault enforces
 * the floor on chain, so a route that does not work reverts the transaction
 * instead of losing money.
 *
 * Only a real problem blocks the swap: a route through a source we do not
 * trust (`invalidSourcesPassed`) or any unknown issue with a value.
 */
export function blockingIssues(quote) {
  const issues = quote?.issues;
  if (!issues || typeof issues !== 'object') return [];
  const ignored = new Set(['balance', 'allowance', 'simulationIncomplete']);
  const blocking = [];
  for (const [key, value] of Object.entries(issues)) {
    if (ignored.has(key)) continue;
    // false, null and an empty list mean "no problem"
    if (value === false || value === null || value === undefined) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    blocking.push([key, value]);
  }
  return blocking;
}

/** The issues that are worth knowing about but do not block the swap. */
export function quoteWarnings(quote) {
  const issues = quote?.issues;
  if (!issues || typeof issues !== 'object') return [];
  const warnings = [];
  if (issues.simulationIncomplete) {
    warnings.push(['simulationIncomplete', issues.simulationIncomplete]);
  }
  return warnings;
}

/** Whether the quote is good enough to send on chain. */
export function isUsableQuote(quote) {
  const target = targetOf(quote);
  if (!target || target.toLowerCase() !== ALLOWANCE_HOLDER.toLowerCase()) return false;
  if (blockingIssues(quote).length > 0) return false;
  return buyAmountOf(quote) > 0n;
}

export { zeroAddress };
