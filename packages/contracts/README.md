# Clanker v5 on Base — verified contract pack + launch dry-run

Contract ABIs extracted from `clanker-sdk@5.1.0` (v5 ABI set) and every policy value below was
verified against Base mainnet on 2026-11-20/21 by direct `eth_call`, `getLogs`, bytecode
inspection and a real `eth_call` simulation of `createLaunchAndBuy`.

## Layout
| path | what |
|---|---|
| `abi/TaxRWAERC20LaunchpadFactory.json` | v5 factory (`createLaunch`, `createLaunchAndBuy`, `taxPolicy`, `quoteConfig`, …) |
| `abi/TaxLaunchHook.json` | v5 Uniswap v4 hook (fees, anti-snipe, liquidity lock, launch buy) |
| `abi/TaxLaunchToken.json` | v5 token (metadata, creator rights) |
| `abi/TaxLaunchValidation.json` | launch validation (tax policy / slot checks) |
| `abi/FeeEscrow.json` | reward escrow (`claimRewards({token, rewardRecipient})`) |
| `abi/TaxDividend.json` | holder dividend contract |
| `addresses.base.json` | all relevant Base addresses |
| `tools/dryrun-launch.mjs` | eth_call simulation of a full launch + prebuy |

```bash
npm install
node tools/dryrun-launch.mjs 0.001,0.01,0.05,0.1
```

## Verified policy values (Base, configVersion 26)
- tax bounds: buy/sell **1% – 10%**
- protocol fee = `clamp(tax × 10%, 0.5%, 1%)` → a 1% tax still costs the creator 0.5%
- anti-snipe: `startTotalFeeRate` **99%**, window **20 s**, per launch (`antiSnipeEnabled`)
- `launchSupply` 1,000,000,000 · `nativeLaunchFee` 0 · `tickSpacing` 200 · 1 band, single-sided
- every v5 token address must end with `cccc` (`TOKEN_ADDRESS_SUFFIX` = 52428)
- quote start ticks are **dynamic** (a price updater moves them): ETH was at tick 199200 on
  2026-11-20 and at ~198105 by 2026-11-21 → always read `quoteConfig()` at execution time

## Fee-slot rules (validated by simulation)
| fee slot shape | result |
|---|---|
| `{recipient: OLD_CREATOR, admin: OLD_ADMIN, relativeWeightBps: 10000, isCreator: false}` | **valid** |
| no fee slots at all | **valid** |
| `isCreator: true` with `recipient ≠ admin` | revert `InvalidFeeSlots()` (0x377dd4e6) |
| `isCreator: true` with `recipient = admin = creator` | **valid** |

So the old creator **cannot** be the creator slot unless they are also the deployer. To pay the
old creator and let their admin manage it, use a **reward slot**:
`{recipient: OLD_CREATOR, admin: OLD_ADMIN, relativeWeightBps: 10000, isCreator: false}` plus
`creatorFeeRecipient = OLD_CREATOR`.

Tax split knobs (must total 100%): `creatorAllocationShare` (split across slots by weight),
`burnAllocationShare`, `dividendAllocationShare`, `integratorAllocationShare`
(→ `integratorFeeRecipient`).

## Single prebuy at launch — measured impact (1% tax, anti-snipe off)
`createLaunchAndBuy` is **exempt from the anti-snipe premium**: it executes at the pool start
price plus the configured tax only. Normal swaps inside the first 20 s instead pay a heavy
premium (observed ~18× the start price), so seeding inside the launch transaction is the
cheapest possible entry.

Numbers below include the 1% service commission taken off the gross amount, so they are what
holders actually receive.

| gross (ETH) | commission 1% | prebuy | tokens received | vs start price | holders keep |
|---|---|---|---|---|---|
| 0.01 | 0.0001 | 0.0099 | 3,952,181 | +1.41% | 98.6% |
| 0.1 | 0.001 | 0.099 | 38,164,321 | +5.02% | 95.2% |
| 0.5 | 0.005 | 0.495 | 165,549,300 | +21.05% | 82.6% |
| 1 | 0.01 | 0.99 | 284,070,867 | +41.09% | 70.9% |
| 4 | 0.04 | 3.96 | 613,473,566 (61% of supply) | +161% | 38.3% |

Effect of the creator-chosen tax rate on a 0.1 ETH prebuy:

| tax | tokens received |
|---|---|
| 1% | 38,164,321 |
| 3% | 37,422,177 |
| 5% | 36,678,887 |
| 10% | 34,815,630 |

## Gas
Base base fee is 0.005 gwei, so a 3–5M gas launch transaction costs 0.000015–0.000025 ETH — a 1%
commission on even a 0.01 ETH migration covers it several times over.

## Liquidity
`beforeAddLiquidity` and `beforeRemoveLiquidity` are both enabled on the hook and **no Uniswap
v4 PositionManager is deployed on Base** (`0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e` has 0
bytes of code), so pool liquidity cannot be added or removed after launch — the launch seeding
is the only liquidity event, and it is locked forever.
