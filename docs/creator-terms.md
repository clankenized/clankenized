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
  creatorSalt         bytes32,     // the mined salt — the token address is derived from it
  quoteToken          address,    // 0x0 = native ETH
  antiSnipeEnabled    bool,       // false for migrations
  minSupplyBps        uint16,     // minimum share of the old supply, in basis points
  collectionDeadline  uint64      // unix seconds (UTC)
)
```

Field order is part of the typehash — `apps/web/terms.js` is the reference
implementation and must not be reordered.

### Metadata is passed by value, not stored by us

Clanker's v5 launch takes the metadata **as call arguments** and stores it in
the token contract itself:

| what | where it ends up | stored where |
|---|---|---|
| `tokenName`, `tokenSymbol` | `LaunchParams` | on-chain, in the token contract |
| `metadataKeys[]` / `metadataValues[]` | `LaunchParams` | on-chain, `extraMetadata(key, value)` |
| `tokenContractURI` | `LaunchParams` | on-chain, a plain string — **often empty** |

Checked on Base: 12 of 12 live v5 tokens have an **empty `contractURI()`** and
**no `extraMetadata("image")` key**. A v5 token is perfectly valid with just a
name and a symbol — the image and the metadata JSON are optional.

So the only thing that has to exist outside the chain is the **image file**,
because bytes cannot be stored on-chain. Everything else is handed to Clanker
as-is and lands in the token contract.

**Why we launch the token ourselves instead of going through Clanker's UI:**
the caller of `createLaunchAndBuy` becomes the token's **creator** — it holds
the creator rights and the creator fee slot. Clanker's own launch flow pins the
image to *their* Pinata account and creates the token with *their* service
account as creator. We need the **vault** to be the creator, because the vault
has to hold the creator rights until it hands them to the old creator, and the
fee slot has to point at the old creator with the old admin as the slot admin.
Delegating the launch would put the old creator's fee slot out of reach.

**Pinning the image.** `POST /api/upload` (no dependencies):

- `PINATA_JWT` set → pins through Pinata and returns `ipfs://<cid>`;
- `IPFS_API_URL` set → pins through a self-hosted node (`/api/v0/add?pin=true`);
- neither → answers 501 and the UI keeps the local preview and asks for an
  existing URI. The token then simply launches **without** an image, exactly
  like the real v5 tokens on Base.

The body is JSON with a base64 payload rather than multipart: the function has
no dependencies and a Vercel Node function does not parse multipart for you.
Images are capped at 3 MB on the server and 2 MB in the browser.

### Where each field ends up

| field | goes into |
|---|---|
| `tokenName`, `tokenSymbol`, `tokenContractURI`, `metadataEditable`, `metadataKeys`, `metadataValues` | `LaunchParams` — stored on-chain by the token contract |
| `taxBps` | `LaunchParams.taxConfiguration` (buy = sell = taxBps, clamped by the factory to 1–10%) |
| `feeSlotRecipient`, `feeSlotAdmin` | `LaunchParams.feeSlots[0]` — `relativeWeightBps = 10000`, `isCreator = false` |
| `saltSeed` | mined into `LaunchParams.creatorSalt` (see below) |
| `quoteToken` | `LaunchParams.quoteToken` and `LaunchBuyParams.fundingToken` |
| `antiSnipeEnabled` | `LaunchParams.antiSnipeEnabled` |
| `minSupplyBps`, `collectionDeadline` | vault-only parameters — they never reach the factory |
| `oldToken` | vault-only — the token being migrated |

### The salt

The factory requires the token address to end in `cccc`
(`InvalidTokenAddressSuffix`) and rejects a reused salt (`LaunchSaltUsed`), so
the salt has to be **mined**: keep changing it until the derived CREATE2
address ends in `cccc`. That is 16 bits of luck — roughly 65,000 attempts.

**The Clanker SDK does the mining** (`mineTaxSalt()`, called automatically by
`deploy()`), so nothing has to be hand-rolled. Two facts from the chain decide
how we use it:

- `launchTokenInitCodeHash(draft)` **does not depend on the salt** (measured:
  same hash for a different `creatorSalt`), so mining is cheap — one factory
  read plus a loop of two keccaks per attempt;
- it **does depend on `tokenName` and `tokenSymbol`** (measured: different
  hash), so **the salt can only be mined after the creator has finalised the
  name and symbol**.

That fixes the order of operations:

```
creator fills in the terms (name, symbol, tax, fee slot, window)
   -> the terms are prepared off-chain
   -> mineTaxSalt() runs, producing (creatorSalt, predicted token address)
   -> the creator signs the commitment including that creatorSalt
   -> the vault stores it and refuses to launch with a different salt
```

Two more details that are easy to get wrong:

- the salt scope includes the creator address (`keccak256(creator, nonce)`),
  so mining must use **the vault's address** as the creator, not an EOA —
  otherwise the predicted address is not the address that gets deployed;
- if the salt is **not** in the commitment, the executor can mine a different
  one at execution time, the token lands at an address nobody announced, and a
  retry after a `SEND_UNCERTAIN` deploys a *second* token. Pinning the salt in
  the commitment removes both problems.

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
2. `require(depositedOldTokens >= minSupplyBps * supplySnapshot / 10000)`
   — else `NotEnoughCollected()`
3. `require(now <= collectionDeadline)` — else `CollectionWindowClosed()`
4. `require(now <= launchDeadline)` — the factory's own `deadline` field
5. `require(commitment matches)` — tax, fee slots, metadata, salt seed, prebuy
   bounds, deadline
6. swap **the entire** old-token balance in **one** swap, with a minimum output
   that is committed by the creator (otherwise the swap route is attacker
   controlled)
7. keep `commission = 1% of gross` for us, pass the remaining 99% to
   `createLaunchAndBuy` as the launch buy
8. `require(prebuy == gross - commission)` — the prebuy is derived, not chosen
9. fix the merkle root of the distribution before handing out the new tokens

One swap for the whole balance is not an optimisation, it is the mechanism: one
swap means **one average price for every holder**. Splitting it would give the
first depositor a good price and the last one a bad price.

### The minimum is a share of the old supply, not an amount

`minSupplyBps` is a percentage of the old token's supply (10% = 1000 bps). A
percentage is launchpad-agnostic: it means the same thing for a token worth
$10k and one worth $10M, and it does not need a price to be expressed.

The vault **snapshots `totalSupply()` of the old token when the terms are
submitted** and stores it next to the commitment. The threshold is then
`minSupplyBps * snapshot / 10000`. The snapshot matters: without it the creator
could mint the old supply after signing and make the threshold unreachable, or
burn it and make the threshold trivially easy.

### The prebuy is derived, never a free parameter

There is no maximum-prebuy field any more, and there does not need to be one:

```
gross      = value of the collected old tokens after the swap
commission = gross * 1%          (ours)
prebuy     = gross - commission  (the factory's launch buy)
```

The prebuy is a **function of the collection**, so the executor has no freedom
at all — they cannot pick an amount. The creator's `minSupplyBps` is what
indirectly sizes it: a bigger minimum means a bigger prebuy.

### The deadline is UTC

`collectionDeadline` is unix seconds, and the creator picks the moment in
**UTC** — the frontend labels the field "Deadline (UTC)", shows the value as
`YYYY-MM-DD HH:MM UTC` and adds the equivalent in the reader's own timezone.
The value is signed, so it cannot be reinterpreted later.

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
| `now > collectionDeadline` and `collected < minSupplyBps * snapshot / 10000` | refund window opens: every holder can call `claimRefund()` and gets their deposited amount back, minus the vault's gas |
| `now > collectionDeadline` and the minimum was reached | the migration is still allowed during a grace window (`collectionDeadline + grace`), then it turns into a refund |
| `execute()` reverts (swap failure, launch failure) | the whole transaction reverts, the vault keeps the old tokens, holders can retry or refund |
| `execute()` succeeded | the new tokens are in the vault, the merkle root is fixed, holders claim the new token pro-rata |

The refund is proportional to what each holder deposited, minus the vault's
gas, so a failed migration costs the holders nothing but the gas.

**The deadline is the creator's to set, and so is the refund that follows it.**
Both live in the same signed commitment, so they cannot be changed after
signing, and they cannot be changed independently of each other.

## 4b. How each holder's share of the new token is worked out

The prebuy buys `prebuyTokens` new tokens with the whole collected balance.
Every holder must get **the same average price**, so the split is strictly
proportional to what they put in:

```
newTokens_i = (deposit_i / totalDeposited) x prebuyTokens
```

The vault computes these amounts at execution time, fixes them in a **merkle
tree** (leaf = `keccak256(abi.encode(account, amount))`) and each holder claims
their own leaf with a Merkle proof.

Verified on-chain detail: `TaxLaunchToken._transfer` is a plain balance move —
**there is no fee on transfers**, the tax is only taken on swaps by the hook.
So a claim delivers exactly the amount in the leaf, with no tax eaten.

Two things worth knowing:

- every transfer calls `setShare` on the dividend tracker, so a claim costs a
  bit more gas than a plain ERC-20 transfer — the holder pays it, not the vault;
- holders below the factory's `minimumDividendHolding` are excluded from the
  dividend set. That is the v5 dividend rule, not a distribution problem.

## 5. What a third party can and cannot do

| attack | protection |
|---|---|
| launch with a different tax / fee slot / metadata | the vault compares against the stored commitment and reverts |
| launch with a bigger prebuy | impossible — the prebuy is derived from the collection, there is no parameter for it |
| dilute the holders by minting the old supply | the vault snapshots `totalSupply()` when the terms are submitted |
| swap through a malicious route | the route and the minimum output are committed |
| steal the collected balance | the vault only sends funds to the committed swap path and to the factory; after that the merkle root binds the distribution |
| change the swap route | the route and its minimum output are part of the commitment |
| front-run the token address | the address is derived from the vault as creator + the mined salt; `LaunchSaltUsed` and `InvalidTokenAddressSuffix` block a copy |
| re-point the fee slot later | **possible by design** — the fee slot admin is the old admin, that is the creator keeping control of their own token |
| grief the collection window | the creator chose the deadline; a griefer can only wait, not change anything |
