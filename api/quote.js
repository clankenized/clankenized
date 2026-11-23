/**
 * The quote for the holders' swap.
 *
 * The old tokens are sold for ETH in one swap inside the migration, so the
 * creator needs to know what the collected balance is worth before signing
 * the launch terms — that number becomes the slippage floor (`minSwapOut`).
 *
 * The taker is resolved server-side: the route has to name the swap
 * executor, otherwise it cannot be executed.
 *
 * GET /api/quote?token=0x…&amount=123.45
 *      → { sellToken, sellAmount, buyAmount, buyAmountEth, price, taker }
 */
import { createPublicClient, http, isAddress } from 'viem';
import { base } from 'viem/chains';
import { formatEther } from 'viem';
import { fetchQuote, buyAmountOf, sellAmountOf, targetOf, ALLOWANCE_HOLDER } from './zeroex.js';

const RPC = process.env.BASE_RPC_URL || process.env.RPC || 'https://base-rpc.publicnode.com';
const client = createPublicClient({ chain: base, transport: http(RPC) });

const FACTORY_ABI = [
  { type: 'function', name: 'swapExecutor', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
];

const factoryAddress = () => String(process.env.VAULT_FACTORY_ADDRESS || '').trim();

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'GET only' });
    return;
  }

  const query = req.query || {};
  const token = String(query.token || '').trim();
  if (!isAddress(token)) {
    res.status(400).json({ error: 'token must be an address' });
    return;
  }

  let amount;
  try {
    amount = BigInt(query.amount || 0);
  } catch {
    res.status(400).json({ error: 'amount must be a whole number of token units' });
    return;
  }
  if (amount <= 0n) {
    res.status(400).json({ error: 'amount must be greater than zero' });
    return;
  }

  const factory = factoryAddress();
  if (!isAddress(factory)) {
    res.status(501).json({
      error: 'no vault factory configured',
      hint: 'set VAULT_FACTORY_ADDRESS in the environment',
    });
    return;
  }

  try {
    // the taker is the swap executor — the route pulls the tokens from it
    const taker = await client.readContract({
      address: factory, abi: FACTORY_ABI, functionName: 'swapExecutor',
    });

    const quote = await fetchQuote({ sellToken: token, sellAmount: amount, taker });
    const buyAmount = buyAmountOf(quote);

    res.status(200).json({
      sellToken: token,
      sellAmount: amount.toString(),
      buyAmount: buyAmount.toString(),
      buyAmountEth: formatEther(buyAmount),
      // what the route sells — it has to match the balance of the vault
      quoteSellAmount: sellAmountOf(quote).toString(),
      target: targetOf(quote),
      allowanceHolder: ALLOWANCE_HOLDER,
      taker,
      price: quote.price || null,
      estimatedPriceImpact: quote.estimatedPriceImpact || null,
    });
  } catch (error) {
    res.status(error?.status || 502).json({
      error: String(error?.shortMessage || error?.message || error),
      hint: error?.hint,
      detail: error?.detail,
    });
  }
}
