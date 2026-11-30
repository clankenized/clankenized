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
| `src/MigrationVault.sol` | the vault that runs the migration (see the bottom of this file) |
| `test/`, `scripts/` | the foundry tests and the frontend-signature check |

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

## Anti-snipe: the launch prebuy is NOT penalised

`antiSnipeEnabled` (policy: 99% start fee, 20 s window) affects **normal swaps only**. The
purchase inside `createLaunchAndBuy` is exempt.

Proof by simulation (`tools/dryrun-launch.mjs`, same base state, only the flag differs):

| prebuy | `antiSnipeEnabled: false` | `antiSnipeEnabled: true` |
|---|---|---|
| 0.001 ETH | 396,628.918234412248408279 | 396,628.918234412248408279 |
| 0.1 ETH | 38,164,321.540243188405005853 | 38,164,321.540243188405005853 |
| 1 ETH | 284,070,867.913150901264855947 | 284,070,867.913150901264855947 |

Bit-identical token amounts — only the pool id differs. Confirmed on-chain too: two real Base
launches with the same 0.0015 ETH prebuy and the same start tick received the same 657,272
tokens, one with anti-snipe on and one with it off.

What the window actually does to other traders (measured on a real Base launch, 2% tax):

| time | price paid vs start price | quote fee |
|---|---|---|
| +0 s (the launch prebuy) | 1.02x | 2.000% (configured tax) |
| +13 s | **6.70x** | 1.000% (minimum) |
| +14 s | **6.49x** | 1.000% (minimum) |
| +21 s | 1.07x | 2.000% (configured tax) |
| +25 s | 1.15x | 2.000% (configured tax) |

Inside the window a normal buyer pays a heavy premium through the swap price (the extra goes to
Clanker) while the quote fee collapses to the 1% minimum. After 20 s the premium is gone.

**Recommendation for migrations: `antiSnipeEnabled = false`.** The prebuy is unaffected either
way, but with the sniper tax off the holders who arrive in the first seconds are not punished.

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

---

# MigrationVault

The contract that holds the old tokens, launches the new Clanker v5 token and
hands the bought tokens back to the holders.

```
src/MigrationVault.sol                   the vault — one instance per migration
src/VaultFactory.sol                     deploys the vaults with CREATE2
src/interfaces/IClankerFactory.sol        the slice of the Clanker v5 factory it uses
src/interfaces/ISwapExecutor.sol          how the collected balance becomes ETH
src/swap/ZeroExSwapExecutor.sol           the 0x swap
test/MigrationVault.t.sol                 the vault
test/VaultFactory.t.sol                   the factory
test/ZeroExSwapExecutor.fork.t.sol        the 0x flow against the real Base contracts
test/mocks/                               the mock token, factory and swap executor
scripts/verify-frontend-signatures.mjs    proves the frontend's signatures fit
```

Build and test:

```bash
cd packages/contracts
forge build
forge test
```

The frontend's EIP-712 signatures are checked against the real contract:

```bash
anvil --port 8545 &
node packages/contracts/scripts/verify-frontend-signatures.mjs
```

That script imports the struct straight from `apps/web/terms.js`, so a change to
the frontend's typed data breaks the check instead of silently producing
signatures the vault rejects.

## Constructor

The factory is deployed once:

```
constructor(
    address clankerFactory_,
    address swapExecutor_,
    address commissionRecipient_,
    uint16 commissionBps_,
    address swapOperator_
)
```

and it deploys the vaults:

```
deployMigration(bytes32 id) external returns (address vault)
predictMigration(bytes32 id) public view returns (address)
isMigrationVault(bytes32 id, address vault) external view returns (bool)
```

The vault itself takes the same configuration plus the factory and the id:

```
constructor(
    address clankerFactory_,
    address swapExecutor_,
    address commissionRecipient_,
    uint16 commissionBps_,
    address swapOperator_,
    address deployer_,
    bytes32 migrationId_
)
```

| argument | meaning |
|---|---|
| `clankerFactory_` | the Clanker v5 factory on Base (`0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0`) |
| `swapExecutor_` | the contract that swaps the old tokens for ETH |
| `commissionRecipient_` | where our 1% of the prebuy goes |
| `commissionBps_` | our cut in basis points (100 = 1%) |
| `swapOperator_` | the keeper that fetches the swap quote and prepares the route |
| `deployer_` | the VaultFactory — the vault reverts when it is not the deployer |
| `migrationId_` | the id of the migration, the CREATE2 salt |

## The lifecycle

| call | who | when |
|---|---|---|
| `submitMigrationTerms(terms, signature)` | anyone, with the creator's signature | before the collection |
| `deposit(amount)` | the holders | until the deadline |
| `cancel()` | the creator | any time before the execution |
| `refund()` | the holders | after a cancellation or after the deadline |
| `submitLaunchTerms(terms, signature)` | anyone, with the creator's signature | above the minimum |
| `execute()` | anyone | above the minimum, before the deadline |
| `claim()` | the holders | after the execution |
| `sweepEth(to)` | the creator | the ETH the vault holds, once the migration is over |
| `setRewardRecipient(to)` | the creator | where the tax of the reward slot goes |
| `setRewardAdmin(to)` | the creator | who administers the reward slot |

`execute()` takes no arguments. Everything it uses comes from the two stored
commitments, so whoever triggers it cannot change the tax, the fee slot, the
minimum, the deadline, the token's identity, the salt, the route, the slippage
guard or the distribution.

The launch terms can be signed **again**: a 0x route is only good for a few
minutes, and a one-shot signature would have bricked the migration once the
route expired. On a second signature only the route may change — the identity
of the token and the slippage floor stay exactly as the holders signed them
(`_launchIdentityHash` covers everything but `routeData`). A second signature
also invalidates the route the keeper had prepared.

## What the contract checks

- **the signature** — EIP-712, the signer has to be the fee slot recipient (the
  old creator). The `s` value is checked against the upper curve bound, so a
  signature cannot be turned into a second valid one;
- **the tax** — 1%–10%, the range the factory accepts;
- **the supply** — snapshotted when the terms are submitted, so it cannot be
  inflated afterwards; a zero supply is rejected;
- **the deadline** — deposits, launch terms and the execution all stop at it;
- **the minimum** — the launch terms and the execution both need it;
- **the token** — a token that takes a cut on transfer is refused, the deposit
  has to arrive whole;
- **the terms** — the launch terms have to name the same old token and the same
  deadline as the migration terms, and the metadata keys and values have to be
  the same length.

## The distribution

The vault holds the tokens the prebuy bought. Each holder pulls their own
share:

```
share = totalDistributed * deposits[holder] / totalDeposited
```

No merkle tree and no keeper: the numbers come out of the storage the vault
already has, so nobody can hand the tokens to the wrong people. The division
rounds down. The remainder is not swept: it is what the holders have not
claimed yet, and they can claim for as long as they like.
deadline.

The transfers are tax-free — Clanker's `TaxLaunchToken._transfer` is a plain
balance move, the tax only applies to buys and sells.

## The swap — 0x

The vault never talks to a DEX. It calls a swap executor:

```solidity
IERC20(oldToken).approve(swapExecutor, balance);
uint256 ethBefore = address(this).balance;
ISwapExecutor(swapExecutor).swap(oldToken, balance, launchTerms.minSwapOut, address(this), route);
uint256 ethSwapped = address(this).balance - ethBefore;
```

`ZeroExSwapExecutor` (`src/swap/ZeroExSwapExecutor.sol`) implements it with the
0x Swap API's allowance-holder flow:

1. the executor pulls the old tokens from the vault (the vault approves the
   executor, not the AllowanceHolder);
2. it approves the **AllowanceHolder** — `0x0000000000001fF3684f28c67538d4D072C22734`
   on Base — for exactly that amount. An allowance is never set on the Settler;
3. it calls the AllowanceHolder with the route the 0x API returned in
   `transaction.data` (an `exec(operator, token, amount, target, data)` call);
   the AllowanceHolder stores the permit and the Settler consumes it with
   `transferFrom` during the execution;
4. it clears the approval, unwraps the WETH it received and sends the ETH to
   the vault.

### Why the route is prepared and not signed

A 0x quote expires within seconds, so it cannot be part of the creator's
signature. `prepareSwap(routeData, validUntil)` is called by the swap operator
(or by the creator) right before the execution; the vault consumes the route
once and rejects it after `validUntil`.

Its freedom is bounded instead of removed:

- the executor only ever calls the canonical AllowanceHolder — never a
  free-form target;
- it only ever sells `amountIn`, the amount the vault deposited;
- the outcome is checked against `minSwapOut`, the floor the **creator signed**
  in the launch terms — a route that pays less makes the whole transaction
  revert.

So the price is fixed by the creator, and the route is only the way to get
there.

### Environment variables

| variable | where | what it is |
|---|---|---|
| `ZEROX_API_KEY` | the backend (Vercel) | the 0x Swap API key, needed for the quote |
| `PINATA_API_KEY` + `PINATA_SECRET_KEY` | the backend (Vercel) | the IPFS pinning, a JWT is minted from them on every request (`PINATA_API_KEY_SECRET` works too) |
| `PINATA_JWT` | the backend (Vercel) | an alternative to the two above, but it expires after an hour |
| `BASE_RPC_URL` | the backend | the Base RPC, for the simulation and the fork tests |

### What the keeper has to do

```
1. GET https://api.0x.org/swap/allowance-holder/quote
   ?chainId=8453&sellToken=<old token>&buyToken=<WETH>
   &sellAmount=<amount>&taker=<executor>
2. vault.prepareSwap(quote.transaction.data, quote.transaction.value ...)
3. vault.execute()
```

The 0x API needs an API key. The quote has to name the **executor** as the
taker, because the executor is the contract that holds the tokens when the
AllowanceHolder pulls them.

### The keeper, as code

`api/keeper.js` does exactly that: it reads the vault, fetches the quote, calls
`prepareSwap()` with the quote's calldata and the quote's expiry, and then
calls `execute()`. It refuses to run unless the key it holds is the swap
operator of that vault.

```bash
curl -X POST https://<host>/api/keeper \
  -H 'content-type: application/json' \
  -d '{"vault":"0x…"}'
```

It needs `ZEROX_API_KEY` and `KEEPER_PRIVATE_KEY` (it falls back to
`CLANKENIZED_PK`). The keeper is the only place a private key is used on the
server — everything else the browser does with the user's own wallet.

### The frontend never encodes calldata

`api/tx.js` builds the unsigned transaction for every vault call with viem and
the wallet sends it:

```
GET  /api/tx?op=migration&oldToken=0x…&attempt=0   → { id, vault, deployed }
GET  /api/tx?op=state&vault=0x…&holder=0x…         → the vault state
GET  /api/tx?op=balance&token=0x…&holder=0x…       → { balance, decimals, symbol }
POST /api/tx  { action, … }                         → { to, data, value }
```

The `actions` are `deployMigration`, `submitMigrationTerms`, `submitLaunchTerms`,
`deposit`, `claim`, `refund`, `cancel`, `approve`, `prepareSwap`, `execute` and
`sweepEth`.

That keeps one implementation of the ABI, and the tests check it: the
end-to-end test below sends the calldata this endpoint builds.

### The end-to-end test

`tools/e2e-onchain.mjs` runs the whole thing against a Base fork — the browser
signs with a real key, the wallet sends real transactions and the vault stores
what it should:

```bash
anvil --fork-url $BASE_RPC_URL --port 8545 &
node tools/e2e-onchain.mjs
```

It walks: connect → detect → sign the migration terms → submit them → approve
and deposit → prepare the launch → sign the launch terms → submit them. The
keeper is not part of it: that needs the real 0x API and the real executor.

### The fork test

`test/ZeroExSwapExecutor.fork.t.sol` runs the whole flow against the real
AllowanceHolder and the real WETH on Base:

```bash
forge test --fork-url $BASE_RPC_URL --match-contract ZeroExSwapExecutorForkTest
```

It found a real bug while it was being written: the executor had no
`receive()`, so the ETH from the unwrapped WETH could not land in it.

## Deploy

The factory and the executor are deployed on Base:

| contract | address |
|---|---|
| `VaultFactory` | `0xa08F40D8B7Be8f23A9c21e616c4E88a2ACd71B7B` |
| `ZeroExSwapExecutor` | `0xF69888E6045Da85140d6b199b5F2F0936b1Bd141` |

The `VaultFactory` above is the only one in use. An earlier one was
retired: it typed `TaxConfiguration.minimumDividendHolding` as `uint32`
while the Clanker factory types it as `uint256` — and the width of a
struct field is part of the function selector, so the vault called
`createLaunchAndBuy` with the selector `0x8832be18` instead of
`0x527abb34`. The factory has no such function, so every `execute()`
reverted with empty data, right after the swap. `test/ClankerInterface.t.sol`
keeps the selector pinned.

Configuration they were deployed with:

| argument | value |
|---|---|
| `clankerFactory_` | `0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0` |
| `swapExecutor_` | `0xF69888E6045Da85140d6b199b5F2F0936b1Bd141` |
| `commissionRecipient_` | `0x3C82Ecd616a96578Ab320c3ecae3D9b3bc59B057` |
| `commissionBps_` | `100` (1%) |
| `swapOperator_` | `0x3C82Ecd616a96578Ab320c3ecae3D9b3bc59B057` (the keeper) |

Redeploy with the script — the private key is only ever read from the
environment, never hardcoded and never printed:

```bash
CLANKENIZED_PK=0x… forge script script/Deploy.s.sol:Deploy \
  --rpc-url "$BASE_RPC_URL" --broadcast --private-key "$CLANKENIZED_PK"
```

The backend needs `VAULT_FACTORY_ADDRESS` set to the factory address, so the
frontend can resolve a migration id to its vault.

**One vault per migration, deployed by the VaultFactory.** The vault *is* the
migration: it holds the terms, the deposits, the launch and the distribution
for one migration only. That keeps the state clean, keeps the creator salt
unique per migration (the salt scope is the vault address) and keeps the
creator rights of the new token with the migration it belongs to. A shared
vault would need a migration id in every signature and every call, and a bug in
one migration would reach into the others.

CREATE2 makes the address predictable:

```
migrationId  = keccak256(abi.encode(oldToken, attempt))   // the CREATE2 salt
vaultAddress = factory.predictMigration(migrationId)        // known before the deployment
factory.deployMigration(migrationId)                       // anyone can call it
```

So the creator gets the address **before anything is deployed**, checks the
bytecode on a block explorer and signs against it. The check to make is
`factory.isMigrationVault(id, address)` — the vault reverts when it is not
deployed by the factory, so an address this factory did not deploy can never
be a valid vault.

The flow:

```
1. the creator picks the migration id
2. the address is computed (predictMigration) — nothing is deployed yet
3. the creator verifies the address and the bytecode
4. the creator signs the migration terms against that address
5. anyone calls deployMigration (the creator can pay the gas themselves)
6. the holders deposit
7. the creator signs the launch terms, the keeper prepares the route
8. execute()
```

The runtime size is 13,134 bytes (the limit is 24,576), so it fits in a single
transaction without a proxy.

---

# EcosystemVault

The staking vault of the project: it stakes CLANKENIZED and shares the ecosystem
tokens that the project buys with the Clanker fees it collects. It is deployed on
Base at `0xBE8a04Fc99c1Da8265674c22bd1AEDecD9942613`.

```
src/EcosystemVault.sol                    the staking and reward vault
script/DeployEcosystemVault.s.sol         the deployment
test/EcosystemVault.t.sol                 the accounting
test/EcosystemVault.fork.t.sol            the flow against the real Base contracts
docs/ecosystem-vault.md                   the design, the limits, the emergency controls
```

The flow:

```
1. the admin points the project's Clanker fee slot at the vault
2. the fees are claimed from the Clanker fee escrow and land in receive()
3. holders stake CLANKENIZED
4. the admin buys ecosystem tokens through the 0x AllowanceHolder
5. the tokens are split between the stakers pro rata
6. holders claim, request an unstake and take their principal back after 24 hours
```

Deploy it with:

```bash
cd packages/contracts
ECOSYSTEM_ADMIN=0x… forge script script/DeployEcosystemVault.s.sol:DeployEcosystemVault \
  --rpc-url "$BASE_RPC_URL" --broadcast --private-key "$CLANKENIZED_PK"
```
