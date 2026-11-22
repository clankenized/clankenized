# The creator's terms — what is signed, when, and what happens if it never runs

This is the contract-side spec. The frontend already produces the payload
(`apps/web/terms.js`); the contract has to consume exactly this.

## 1. Who signs what

The **old creator** — the wallet that holds the creator rights of the old token
(read from `creatorRights()` for Clanker v5, `tokenAdmin()` for v4, entered by
hand for anything else) — signs one EIP-712 struct that contains **everything**
the migration is allowed to do.

Why a signature and not an on-chain "creator config": the Clanker v5 factory is
**permissionless**. `createLaunchAndBuy(quoteToken, salt, deadline, launchParams,
launchBuyParams)` takes tax, fee slots, metadata and the prebuy amount as plain
arguments. If the vault let anyone call it with free parameters, an attacker
could launch with a 10% tax pointing at themselves, using the vault's collected
balance. The signed commitment removes that freedom: **anybody may trigger the
migration, nobody may change the terms.**

## 2. The commitment

```
domain = {
  name: "Clankenized", version: "1", chainId: 8453,
  verifyingContract: <MigrationVault>
}

MigrationTerms(
  oldToken            address,
  tokenName           string,
  tokenSymbol         string,
  tokenContractURI    string,
  metadataEditable    bool,
  metadataKeys        string[],
  metadataValues      string[],
  taxBps              uint16,     // 100..1000  (1%..10%)
  feeSlotRecipient    address,    // the old creator
  feeSlotAdmin        address,    // the old admin
  saltSeed            bytes32,
  quoteToken          address,    // 0x0 = native ETH
  antiSnipeEnabled    bool,       // false for migrations
  minCollected        uint128,    // wei of the quote token
  maxPrebuy           uint128,    // wei of the quote token
  collectionDeadline  uint64      // unix seconds
)
```

Field order is part of the typehash — `apps/web/terms.js` is the reference
implementation and must not be reordered.

### Where each field ends up

| field | goes into |
|---|---|
| `tokenName`, `tokenSymbol`, `tokenContractURI`, `metadataEditable`, `metadataKeys`, `metadataValues` | `LaunchParams` |
| `taxBps` | `LaunchParams.taxConfiguration` (buy = sell = taxBps, clamped by the factory to 1–10%) |
| `feeSlotRecipient`, `feeSlotAdmin` | `LaunchParams.feeSlots[0]` — `relativeWeightBps = 10000`, `isCreator = false` |
| `saltSeed` | mined into `LaunchParams.creatorSalt` (see below) |
| `quoteToken` | `LaunchParams.quoteToken` and `LaunchBuyParams.fundingToken` |
| `antiSnipeEnabled` | `LaunchParams.antiSnipeEnabled` |
| `minCollected`, `maxPrebuy`, `collectionDeadline` | vault-only parameters — they never reach the factory |
| `oldToken` | vault-only — the token being migrated |

### The salt

The factory requires the token address to end in `cccc`
(`InvalidTokenAddressSuffix`) and rejects a reused salt (`LaunchSaltUsed`). The
final salt therefore has to be **mined** for a given creator and init code.

The commitment stores a **`saltSeed`**, not the final salt. The vault derives
the final salt from the seed deterministically (mine until the derived address
ends in `cccc`) at execution time, so:

- the creator pins the address without having to know the init code, and
- the off-chain preflight can show the same address using the same algorithm
  (`tools/dryrun-launch.mjs` already does the mining).

## 3. Lifecycle

```
        submitTerms(signature)          deposit(oldToken, amount)
Collecting ◄──────────────────────┐          │
     │                            │          │
     │ execute()                  │          ▼
     │  - collected >= minCollected ?   Collecting
     │  - now <= collectionDeadline ?
     │  - now <= launchDeadline ?
     ▼
 Executing  ── swap → createLaunchAndBuy ──► Distributed
 (one tx, reverts as a whole)                    │
                                                │ claim(amount) per holder
```

### Execute

`execute()` may be called by **anyone**. It must:

1. `require(state == Collecting)`
2. `require(collectedValue >= minCollected)` — else `NotEnoughCollected()`
3. `require(now <= collectionDeadline)` — else `CollectionWindowClosed()`
4. `require(now <= launchDeadline)` — the factory's own `deadline` field
5. `require(commitment matches)` — tax, fee slots, metadata, salt seed, prebuy
   bounds, deadline
6. swap **the entire** old-token balance in **one** swap, with a minimum output
   that is committed by the creator (otherwise the swap route is attacker
   controlled)
7. keep `commission = 1% of gross` for us, pass the remaining 99% to
   `createLaunchAndBuy` as the launch buy
8. `require(prebuy >= minCollected - commission)` and `require(prebuy <= maxPrebuy)`
9. fix the merkle root of the distribution before handing out the new tokens

One swap for the whole balance is not an optimisation, it is the mechanism: one
swap means **one average price for every holder**. Splitting it would give the
first depositor a good price and the last one a bad price.

### The prebuy bound

The creator's `maxPrebuy` caps how much of the collected value goes into the
pool. Without it the executor could buy a huge amount with the holders' money
and dilute them — the token supply is fixed, so a bigger prebuy means the
holders' share of the pool is worth less.

### The window

`minCollected` and `collectionDeadline` are the creator's lever on how flexible
the collection is:

- **small minimum, short deadline** — fast migration, but the prebuy is small
  and the swap moves the pool price more (fewer tokens bought, more impact);
- **large minimum, long deadline** — a bigger, cleaner prebuy, but holders have
  to wait longer and more of them drop out.

The UI shows the live trade-off (`apps/web/app.js`, `renderTerms`).

## 4. Refund

Nothing is swapped before `execute()`, so the vault still holds the **old
tokens** in every failing path. A refund is therefore a plain transfer of the
old token back to the holder — not a swap back.

| trigger | what happens |
|---|---|
| `now > collectionDeadline` and `collected < minCollected` | refund window opens: every holder can call `claimRefund()` and gets their deposited amount back, minus the vault's gas |
| `now > collectionDeadline` and `collected >= minCollected` | the migration is still allowed during a grace window (`collectionDeadline + grace`), then it turns into a refund |
| `execute()` reverts (swap failure, launch failure) | the whole transaction reverts, the vault keeps the old tokens, holders can retry or refund |
| `execute()` succeeded | the new tokens are in the vault, the merkle root is fixed, holders claim the new token pro-rata |

The refund is proportional to what each holder deposited, minus the vault's
gas, so a failed migration costs the holders nothing but the gas.

**The deadline is the creator's to set, and so is the refund that follows it.**
Both live in the same signed commitment, so they cannot be changed after
signing, and they cannot be changed independently of each other.

## 5. What a third party can and cannot do

| attack | protection |
|---|---|
| launch with a different tax / fee slot / metadata | the vault compares against the stored commitment and reverts |
| launch with a bigger prebuy | `maxPrebuy` is committed |
| swap through a malicious route | the route and the minimum output are committed |
| steal the collected balance | the vault only sends funds to the committed swap path and to the factory; after that the merkle root binds the distribution |
| front-run the token address | the address is derived from the vault as creator + the mined salt; `LaunchSaltUsed` and `InvalidTokenAddressSuffix` block a copy |
| re-point the fee slot later | **possible by design** — the fee slot admin is the old admin, that is the creator keeping control of their own token |
| grief the collection window | the creator chose the deadline; a griefer can only wait, not change anything |
