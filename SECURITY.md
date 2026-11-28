# Security policy

## The short version

This code is **not audited**. Read it, run it, break it — that is the point of
the repository being public. If you find something wrong, please tell us.

## What is in scope

| Component | Where |
|---|---|
| `MigrationVault` — holds the deposits, swaps them, launches the new token, distributes it | `packages/contracts/src/MigrationVault.sol` |
| `VaultFactory` — one vault per migration, deployed with CREATE2 | `packages/contracts/src/VaultFactory.sol` |
| `ZeroExSwapExecutor` — sells the collected tokens for ETH | `packages/contracts/src/swap/ZeroExSwapExecutor.sol` |
| the API (`api/`) — prepares quotes, verifies signatures, writes the migration record | `api/` |
| the keeper — signs the two transactions that run a migration | `api/keeper.js` |

Out of scope: the Clanker v5 factory and its hook, Uniswap v4, the 0x API,
IPFS/Pinata and the RPC provider. Those are somebody else's code.

## Reporting a vulnerability

Use **GitHub's private reporting** on this repository: *Security ▸ Advisories
▸ Report a vulnerability*. That opens a private thread with the maintainers —
no need to put anything in public first.

You can also mail **clankenizedworld@gmail.com**. Please include:

- what you found and how to reproduce it (a fork test is ideal — `packages/contracts/test/`
  runs against a Base fork),
- the address of the vault or the migration id,
- whether the funds are at risk, and how much.

We aim to answer within a few days. There is no bug bounty — this project
does not pay for reports.

## What the design assumes

- **The old creator signs the economics.** The tax rate, the fee slot, the
  minimum share of the old supply, the deadline, the identity of the new
  token, the slippage floor and the prebuy floor are all EIP-712 commitments.
  `execute()` takes no parameters and reads nothing but those commitments, so
  whoever triggers it cannot change any of them.
- **The keeper cannot steal.** It may prepare the swap route and trigger
  `execute()`, nothing else. If the keeper key leaks, an attacker can run a
  migration the creator already signed — they cannot change its terms, and
  they cannot touch a vault they were not given. Rotating the keeper means
  deploying a new factory (`swapOperator` is immutable) and updating
  `KEEPER_PRIVATE_KEY`.
- **Our cut is 1% of the gross prebuy**, taken on chain before the launch and
  sent to the commission recipient of the factory. Both the commission
  recipient and the commission rate are immutable in the factory and in every
  vault.
- **The vault holds the money**, one vault per migration, so a bug in one
  migration cannot reach the deposits of another one.
- **Nothing is swapped before `execute()`.** A migration that never runs
  leaves every holder whole — the refund is a plain transfer back.

## Audits

None so far. There is no audit report to point at, and nobody should read
this code as if there were one.

What *is* checked, automatically, on every push:

- the contracts are compiled and the whole test suite runs
  (`packages/contracts`, `forge test`),
- the selector of the Clanker call is pinned (`ClankerInterface.t.sol`) — a
  wrong struct width there changes the selector and breaks every launch
  silently, which is exactly what happened once,
- the launch is simulated against a real fork of Base
  (`ClankerLaunch.fork.t.sol`).

## Verifying what runs on chain

The bytecode of the deployed factory is byte-identical to a build of this
repository:

```sh
node tools/compare-code.mjs <address of a local build>
```

The contracts are small enough to read in one sitting. If something does not
add up, that is worth telling us about.
