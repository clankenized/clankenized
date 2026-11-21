/**
 * Clanker v5 launch dry-run on Base — simulates the full migration launch.
 *
 * Uses eth_call, so nothing is deployed and no gas is spent. It answers, before anything is
 * signed: what the new token address will be, how many tokens the prebuy buys, what the
 * average price is, and where the fee split lands.
 *
 * Usage:
 *   node tools/dryrun-launch.mjs 0.01,0.05,0.1
 *
 * Env:
 *   RPC                    default https://base-rpc.publicnode.com
 *   CALLER                 simulated deployer (must hold ETH: the call sends value)
 *   OLD_CREATOR            fee slot recipient of the migrated token (creator's choice of tax)
 *   OLD_ADMIN              fee slot admin (reward admin) of the migrated token
 *   OUR_REV                integrator fee recipient (0% by default — revenue is the 1% commission)
 *   SLOT_MODE              reward | none | custom            default reward
 *   SLOT_RECIPIENT / SLOT_ADMIN / SLOT_ISCREATOR            for SLOT_MODE=custom
 *   TAX_BPS                buy/sell tax in 1e8 scale         default 1000000 (= 1%)
 *   CREATOR_SHARE          creator allocation, 1e8 scale     default 100000000 (= 100%)
 *   INTEG_SHARE            integrator allocation, 1e8 scale default 0
 *   COMMISSION_BPS         our cut of the gross prebuy, 1e4 default 100 (= 1%)
 *   CREATOR_FEE_RECIPIENT  default OLD_CREATOR
 *
 * Notes on the protocol rules this harness encodes (verified on Base, 2026-11-21):
 *   - every v5 token address must end with "cccc" (salt is mined locally)
 *   - a fee slot with isCreator=true is only valid when recipient == admin == deployer,
 *     so an external creator must be a reward slot (isCreator=false)
 *   - the launch buy inside createLaunchAndBuy is exempt from the anti-snipe premium
 *   - the quote start tick moves over time (price updater), so it is read live here
 */
import {
  createPublicClient, http, encodeAbiParameters, encodeFunctionData,
  decodeFunctionResult, formatUnits, zeroAddress,
} from 'viem';
import { base } from 'viem/chains';
import { TAX_ADDRESSES, TaxRWAERC20LaunchpadFactory_abi as FAB, mineTaxSalt } from 'clanker-sdk/v5';

const RPC = process.env.RPC ?? 'https://base-rpc.publicnode.com';
const A = TAX_ADDRESSES[8453];
const c = createPublicClient({ chain: base, transport: http(RPC) });

const CALLER = process.env.CALLER ?? '0x1111111111111111111111111111111111111111';
const OLD_CREATOR = process.env.OLD_CREATOR ?? '0x5555555555555555555555555555555555555555';
const OLD_ADMIN = process.env.OLD_ADMIN ?? '0x6666666666666666666666666666666666666666';
const OUR_REV = process.env.OUR_REV ?? '0x7777777777777777777777777777777777777777';
const SLOT_MODE = process.env.SLOT_MODE ?? 'reward';
const SLOT_RECIPIENT = process.env.SLOT_RECIPIENT ?? OLD_CREATOR;
const SLOT_ADMIN = process.env.SLOT_ADMIN ?? OLD_ADMIN;
const SLOT_ISCREATOR = process.env.SLOT_ISCREATOR === 'true';
const TAX_BPS = BigInt(process.env.TAX_BPS ?? 1000000);
const CREATOR_SHARE = BigInt(process.env.CREATOR_SHARE ?? 100000000);
const INTEG_SHARE = BigInt(process.env.INTEG_SHARE ?? 0);
const COMMISSION_BPS = BigInt(process.env.COMMISSION_BPS ?? 100);
const CREATOR_FEE_RECIPIENT = process.env.CREATOR_FEE_RECIPIENT ?? OLD_CREATOR;
const ANTI_SNIPE = process.env.ANTI_SNIPE === 'true';

const ROUTE = [{ type: 'tuple[]', components: [
  { name: 'swapType', type: 'uint8' }, { name: 'tokenIn', type: 'address' },
  { name: 'tokenOut', type: 'address' }, { name: 'poolAddress', type: 'address' },
  { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' },
  { name: 'hooks', type: 'address' }, { name: 'hookData', type: 'bytes' }] }];
const hex = (n) => { let h = n.toString(16); if (h.length % 2) h = '0' + h; return '0x' + h; };

const feeSlots = SLOT_MODE === 'none' ? []
  : SLOT_MODE === 'custom' ? [{ recipient: SLOT_RECIPIENT, admin: SLOT_ADMIN, relativeWeightBps: 10000, isCreator: SLOT_ISCREATOR }]
  : [{ recipient: OLD_CREATOR, admin: OLD_ADMIN, relativeWeightBps: 10000, isCreator: false }];

const taxConfiguration = {
  buyTaxRate: TAX_BPS, sellTaxRate: TAX_BPS,
  creatorAllocationShare: CREATOR_SHARE, burnAllocationShare: 0n,
  dividendAllocationShare: 0n, integratorAllocationShare: INTEG_SHARE,
  minimumDividendHolding: 0n,
};

const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
const draft = {
  creator: CALLER, feeSlots,
  tokenName: 'Migrate Test', tokenSymbol: 'MGT', tokenContractURI: 'ipfs://Qm-test',
  creatorSalt: '0x' + '11'.repeat(32),
  quoteToken: zeroAddress, expectedConfigVersion: 0n, deadline, metadataEditable: true,
  metadataKeys: [], metadataValues: [], taxConfiguration,
  creatorFeeRecipient: CREATOR_FEE_RECIPIENT,
  integratorFeeRecipient: INTEG_SHARE === 0n ? zeroAddress : OUR_REV,
  antiSnipeEnabled: false,
};

draft.expectedConfigVersion = await c.readContract({ address: A.factory, abi: FAB, functionName: 'configVersion' });
const tokenDeployer = await c.readContract({ address: A.factory, abi: FAB, functionName: 'tokenDeployer' });
const initCodeHash = await c.readContract({ address: A.factory, abi: FAB, functionName: 'launchTokenInitCodeHash', args: [draft] });
const mined = await mineTaxSalt({ caller: CALLER, creatorSalt: draft.creatorSalt, tokenDeployer, initCodeHash });
const launchParams = { ...draft, creatorSalt: mined.creatorSalt };

// live quote start tick -> fair price of one token in wei
const quote = await c.readContract({ address: A.factory, abi: FAB, functionName: 'quoteConfig', args: [zeroAddress] });
const startTick = Number(quote[2]);
// quoteConfig returns the start tick in the inverse convention (negative on Base),
// so 1.0001^startTick is the price of one token in ETH.
const priceEthPerToken = Math.pow(1.0001, startTick);
const policy = await c.readContract({ address: A.factory, abi: FAB, functionName: 'taxPolicy' });
const minBuy = Number(policy.taxFeeBounds.minimumBuyTaxRate);
const maxBuy = Number(policy.taxFeeBounds.maximumBuyTaxRate);

console.log('deployer (vault)   :', CALLER);
console.log('fee slot           :', feeSlots.length ? JSON.stringify(feeSlots[0]) : '(none)');
console.log('creatorFeeRecipient:', CREATOR_FEE_RECIPIENT);
console.log(`tax                : ${Number(TAX_BPS) / 1e6}% (allowed ${minBuy / 1e6}% - ${maxBuy / 1e6}%) | creator share ${Number(CREATOR_SHARE) / 1e6}% | integrator share ${Number(INTEG_SHARE) / 1e6}%`);
console.log(`our commission     : ${Number(COMMISSION_BPS) / 1e2}% of the gross prebuy`);
console.log(`antiSnipeEnabled   : ${ANTI_SNIPE}`);
console.log(`quote start tick   : ${startTick} (start price ${priceEthPerToken.toExponential(4)} ETH/token)`);
console.log('predicted token    :', mined.token, mined.token.toLowerCase().endsWith('cccc') ? '(cccc OK)' : '(BAD)');
console.log('');

const AMOUNTS = (process.argv[2] ?? '0.001').split(',').map(Number);
for (const grossEth of AMOUNTS) {
  const gross = BigInt(Math.round(grossEth * 1e18));
  const commission = (gross * COMMISSION_BPS) / 10000n;
  const amountIn = gross - commission;
  const routeData = encodeAbiParameters(ROUTE, [[{ swapType: 2, tokenIn: zeroAddress, tokenOut: mined.token,
    poolAddress: zeroAddress, fee: 0, tickSpacing: 200, hooks: A.hook, hookData: '0x' }]]);
  const data = encodeFunctionData({ abi: FAB, functionName: 'createLaunchAndBuy',
    args: [launchParams, { fundingToken: zeroAddress, amountIn, minAmountOut: 1n, routeData }] });
  const body = { jsonrpc: '2.0', id: 1, method: 'eth_call',
    params: [{ from: CALLER, to: A.factory, data, value: hex(amountIn) }, 'latest'] };
  const r = await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
  if (r.error) { console.log(`gross ${grossEth} ETH -> REVERT ${JSON.stringify(r.error).slice(0, 220)}`); continue; }
  const d = decodeFunctionResult({ abi: FAB, functionName: 'createLaunchAndBuy', data: r.result });
  const tokens = Number(d[2]);
  const fair = Number(amountIn) / priceEthPerToken;   // tokens at the start price
  const avg = Number(amountIn) / tokens;                // ETH per token paid
  console.log(`gross ${String(grossEth).padEnd(7)} ETH | commission ${(Number(commission) / 1e18).toFixed(6)} | prebuy ${(Number(amountIn) / 1e18).toFixed(6)} ETH`);
  console.log(`   tokens ${formatUnits(d[2], 18).padStart(22)} | avg ${avg.toExponential(4)} ETH/token | vs start price ${((avg / priceEthPerToken - 1) * 100).toFixed(2)}% | holders keep ${(tokens / fair * 100).toFixed(1)}% of fair value`);
  console.log(`   pool ${d[1]}`);
}
