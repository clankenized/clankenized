# Clankenized

Migrate a token from any launchpad or liquidity pool into a **new Clanker v5 token on Base**.

Clanker v5 has no `migrate()` function — every v5 token is a fresh contract with a fresh Uniswap v4
pool. So a migration is built from three on-chain facts:

1. **v5 locks pool liquidity.** The hook enables `beforeAddLiquidity` / `beforeRemoveLiquidity`, and
   no Uniswap v4 PositionManager is deployed on Base, so liquidity can never be added or removed
   after launch. The launch seeding is the only liquidity event, and it is locked forever.
2. **The launch buy is exempt from the anti-snipe premium.** The policy starts at a 99% fee for
   20 seconds, but the purchase inside `createLaunchAndBuy` executes at the pool start price plus
   the configured tax only. Normal swaps inside that window pay a heavy premium.
3. **One swap means one average price.** Collecting every holder's old tokens and swapping them in
   a single transaction gives every holder the same average price.

## Flow

```
1. Holders approve the vault (Permit2 / ERC-20 approve)
2. Vault pulls every old token
3. Vault swaps all of them once  ->  ETH (or USDC)
4. Vault calls createLaunchAndBuy with a single prebuy inside the launch transaction
     fee slot  -> old creator, admin = old admin
     tax       -> chosen by the old creator (1-10%, frozen at launch)
5. Vault distributes the new tokens pro-rata (merkle claim)
```

Our cut is **1% of the gross prebuy**, and we pay the launch gas. Base gas is 0.005 gwei, so a
launch costs ~0.00002 ETH.

## Layout

| path | what |
|---|---|
| `apps/web/` | frontend prototype (static, no build step) — open `apps/web/index.html` |
| `packages/contracts/` | verified Clanker v5 ABIs + Base address registry + policy notes |
| `tools/dryrun-launch.mjs` | `eth_call` simulation of a full launch — no gas spent |
| `docs/` | flow notes and the measured prebuy impact curve |

## Dry-run harness

`tools/dryrun-launch.mjs` simulates `createLaunchAndBuy` against Base mainnet with `eth_call`.
Nothing is deployed and no gas is spent, but it returns the exact token address, the pool id and
the number of tokens the prebuy buys — the pre-flight check the backend should run before any
transaction is signed.

```bash
npm install
node tools/dryrun-launch.mjs 0.01,0.1,0.5,1
```

Env: `CALLER`, `OLD_CREATOR`, `OLD_ADMIN`, `OUR_REV`, `TAX_BPS`, `CREATOR_SHARE`, `INTEG_SHARE`,
`COMMISSION_BPS`, `SLOT_MODE`, `RPC`. See the header comment in the file.

### Measured prebuy impact (1% tax, anti-snipe off, ETH quote)

| gross (ETH) | commission 1% | prebuy | tokens received | vs start price | holders keep |
|---|---|---|---|---|---|
| 0.01 | 0.0001 | 0.0099 | 3,952,181 | +1.41% | 98.6% |
| 0.1 | 0.001 | 0.099 | 38,164,321 | +5.02% | 95.2% |
| 0.5 | 0.005 | 0.495 | 165,549,300 | +21.05% | 82.6% |
| 1 | 0.01 | 0.99 | 284,070,867 | +41.09% | 70.9% |
| 4 | 0.04 | 3.96 | 613,473,566 (61% of supply) | +161% | 38.3% |

## Status

Frontend is a prototype with mock chain data; the numbers come from real simulations. Not built
yet: the `MigrationVault` contract, the backend (pool discovery, aggregator swap, job state) and
the wallet integration.

## Verified Clanker v5 facts (Base, 2026-11-21)

See `packages/contracts/README.md` for the full list, including the fee-slot rules and the
revert reasons that encode them.
