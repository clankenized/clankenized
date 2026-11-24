# Migration flow — contract-level notes

Everything here was verified against Base mainnet (chain 8453) on 2026-11-21 with direct
`eth_call`, `getLogs`, bytecode inspection and `eth_call` simulations of `createLaunchAndBuy`.

## The vault

`packages/contracts/src/MigrationVault.sol` holds the old tokens, is the creator of the new
token and pays out the distribution.

- the old tokens are deposited with `deposit()` — a token that takes a cut on transfer is
  refused, the deposit has to arrive whole;
- the swap is delegated to a `swapExecutor` contract, so the vault never talks to a DEX and the
  route (aggregator or a direct Uniswap v4 / Aerodrome router) stays a deployment decision;
- `execute()` swaps the whole balance in one swap, takes our 1% and calls `createLaunchAndBuy`.
  Only the keeper and the old creator may call it — the creator decides when it runs
  with the prebuy — the same call the dry-run tool simulates;
- the bought tokens stay in the vault and every holder pulls their share:
  `share = totalDistributed * deposit / totalDeposited`.

## The two commitments

The vault stores two EIP-712 commitments and `execute()` takes no free parameters:

- **MigrationTerms** (signed before the collection): `taxBps`, the fee slot, `minSupplyBps`,
  `collectionDeadline`. Locked early so the creator cannot raise the tax after seeing the pot.
- **LaunchTerms** (signed just before the launch): `tokenName`, `tokenSymbol`, `tokenContractURI`,
  `metadataEditable`, `metadataKeys/Values`, `creatorSalt`, `quoteToken`, `antiSnipeEnabled`,
  `collectionDeadline`.

See `docs/creator-terms.md` for the field lists and the reasoning.

## The launch transaction

```
factory.createLaunchAndBuy(launchParams, launchBuyParams) payable
  launchParams:
    creator                  -> the vault (deployer)
    feeSlots[]               -> { recipient: OLD_CREATOR, admin: OLD_ADMIN,
                                  relativeWeightBps: 10000, isCreator: false }
    tokenName / tokenSymbol  -> decided by the old creator at launch time (LaunchTerms)
    tokenContractURI         -> the new metadata JSON URI, may be empty
    creatorSalt              -> mined locally so the token address ends with "cccc"
    quoteToken               -> address(0) for native ETH, or USDC
    expectedConfigVersion    -> read live from configVersion()
    deadline                 -> short, the tx is re-prepared if the config moves
    metadataEditable         -> true
    taxConfiguration         -> { buyTaxRate, sellTaxRate, creatorAllocationShare,
                                  burnAllocationShare, dividendAllocationShare,
                                  integratorAllocationShare, minimumDividendHolding }
    creatorFeeRecipient      -> OLD_CREATOR
    integratorFeeRecipient   -> address(0) when the integrator share is 0
    antiSnipeEnabled         -> false  (the launch prebuy is exempt from the sniper tax
                                either way, but leaving it off spares the first traders)
  launchBuyParams:
    fundingToken             -> address(0) (native) or the ERC-20 quote
    amountIn                 -> the prebuy
    minAmountOut             -> guard against a moved price
    routeData                -> encoded swap route for the launch buy (one hop, the launch pool)
    minPrebuyRate            -> the floor of the launch buy, in token wei per wei of ETH
```

`msg.value` must equal `nativeLaunchFee() + amountIn`. On Base `nativeLaunchFee()` is currently 0.

## Fee-slot rules (validated by simulation)

| fee slot shape | result |
|---|---|
| `{recipient: OLD_CREATOR, admin: OLD_ADMIN, relativeWeightBps: 10000, isCreator: false}` | valid |
| no fee slots at all | valid |
| `isCreator: true` with `recipient != admin` | revert `InvalidFeeSlots()` (0x377dd4e6) |
| `isCreator: true` with `recipient = admin = deployer` | valid |

An external creator therefore **cannot** be the creator slot: use a reward slot
(`isCreator: false`). The creator slot is managed by the factory and follows the creator rights.
Slots are limited to 7 and the weights must total 10 000 bps.

The tax split is a separate set of knobs that must total 100%:
`creatorAllocationShare` (split across the slots by weight), `burnAllocationShare`,
`dividendAllocationShare`, `integratorAllocationShare` (paid to `integratorFeeRecipient`).

## Tax policy on Base (configVersion 26)

- buy / sell bounds: 1% – 10%
- protocol share: `clamp(tax × 10%, 0.5%, 1%)` — a 1% tax still costs the creator 0.5%
- anti-snipe: `startTotalFeeRate` 99%, window 20 s, per launch
- `launchSupply` 1 000 000 000, `nativeLaunchFee` 0, `tickSpacing` 200, one single-sided band
- the quote start tick is **dynamic** (a price updater moves it) — read `quoteConfig()` at
  execution time, never cache it

## Liquidity

The hook enables `beforeAddLiquidity` and `beforeRemoveLiquidity`, and no Uniswap v4
PositionManager is deployed on Base (`0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e` holds 0 bytes of
code). Pool liquidity can therefore never be added or removed: the launch seeding is the only
liquidity event and it is locked forever.

## Anti-snipe behaviour

The anti-snipe window (99% starting fee, 20 s) applies to normal swaps only — the purchase inside
`createLaunchAndBuy` is exempt. Simulations with the flag on and off return bit-identical token
amounts for the same prebuy.

Inside the window a normal trader pays a large premium through the swap price (measured 6.5-6.7x
the pool start price) while the quote fee drops to the 1% minimum; the premium goes to Clanker.
After the window, trades are back to the configured tax and roughly the start price.

Launch with `antiSnipeEnabled = false`: the prebuy is the same either way, and migrated holders
who want to sell in the first seconds are not punished.

## Risks to handle in the vault

- **Honeypot / fee-on-transfer tokens** — reject before accepting deposits.
- **Bonding curves** — the token must be graduated into a real pool first.
- **Slippage** — one aggregate swap into a thin pool gets a bad average price; show the price
  impact before executing and split the swap if the amount is a large share of pool depth.
- **Salt reuse** — the SDK mines a fresh salt on every preparation, so a retry after an uncertain
  send produces a *different* token. Check the deployer nonce before retrying.
- **Stale config** — `expectedConfigVersion` and `deadline` make an old transaction revert
  (`StaleConfig`). Re-prepare the transaction right before sending it.
