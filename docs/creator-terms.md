# Creator terms

Two commitments, signed at two different moments. The first locks the
economics, the second locks the identity of the new token. Between them sits
the collection — the window where the old token's holders opt in.

Both signatures are EIP-712, typed data over the same domain:

```
domain = {
  name: "Clankenized",
  version: "1",
  chainId: 8453,                  // Base
  verifyingContract: <MigrationVault>
}
```

The domain separator is bound to the vault address and to Base, so a signature
cannot be replayed against another chain or another vault.

---

## 1. MigrationTerms — signed before the collection starts

Signed by the **old token's creator**, once, at the start of the migration.
It is stored by the vault and can never change.

| Field | Type | Meaning |
|---|---|---|
| `oldToken` | `address` | the token being migrated |
| `taxBps` | `uint16` | the trading tax of the new token, in basis points (100 = 1%) |
| `feeSlotRecipient` | `address` | who receives the tax — the old creator |
| `feeSlotAdmin` | `address` | who can re-point the fee slot later — the old admin |
| `minSupplyBps` | `uint16` | minimum share of the old supply that must be collected (1000 = 10%) |
| `collectionDeadline` | `uint64` | unix seconds; the collection and the launch both close at this moment |

**Why these are locked early.** The tax and the fee slot are what the holders
are trusting when they opt in. If the creator could raise the tax after seeing
how much was collected, the migration would be a rug. Locking them with a
signature *before* the first deposit removes that possibility entirely: the
terms are part of the vault's storage, not a parameter of the execute call.

`minSupplyBps` is measured against a **supply snapshot** taken by the vault
when the terms are submitted. A creator cannot inflate the old supply after
the fact and thereby lower the real minimum.

`collectionDeadline` is UTC. The UI shows both the UTC value and the same
moment in the viewer's own timezone so there is never a mismatch.

---

## 2. LaunchTerms — signed just before the launch

Signed by the **same creator**, after the collection is complete and the money
is in the vault. It fixes the token that actually goes live.

| Field | Type | Meaning |
|---|---|---|
| `oldToken` | `address` | the token being migrated (binds the launch to the migration) |
| `tokenName` | `string` | name of the new token |
| `tokenSymbol` | `string` | symbol of the new token |
| `tokenContractURI` | `string` | IPFS URI of the metadata JSON — may be empty |
| `metadataEditable` | `bool` | whether the metadata stays editable after launch |
| `metadataKeys` | `string[]` | Clanker's on-chain `extraMetadata` keys |
| `metadataValues` | `string[]` | the matching values |
| `creatorSalt` | `bytes32` | the mined salt that decides the token's address |
| `quoteToken` | `address` | the quote asset — `0x0` means native ETH |
| `antiSnipeEnabled` | `bool` | always `false` for migrations |
| `collectionDeadline` | `uint64` | the same deadline — the launch cannot outlive it |
| `routeData` | `bytes` | the encoded swap route for the launch buy |
| `minSwapOut` | `uint256` | the slippage guard for the old-token → ETH swap, in wei |
| `minPrebuyRate` | `uint256` | the floor of the launch buy — new token wei per wei of ETH, scaled by 1e18 |

**The launch buy route.** The prebuy is the holders' money, so the route is
not a free parameter: the vault only accepts the single native buy in the new
token's own launch pool (one hop, Uniswap v4, the factory's tick spacing, the
Clanker hook, no hook data). A route with more hops could route the money
through a venue the creator picks, so it is refused — both when the terms are
submitted and when the migration runs.

**The two floors.** `minSwapOut` guards the swap of the holders' old tokens
into ETH; `minPrebuyRate` guards what that ETH buys in the launch pool. Both
are the creator's commitment and both are enforced by the vault: a swap below
`minSwapOut` or a launch buy below `minPrebuyRate` does not happen, and the
migration fails instead — the holders keep their old tokens.

**What the vault refuses.** The launch terms have to be launchable: the quote
token has to be the native one (the prebuy is funded with ETH), the anti-snipe
premium stays off, and the minimum of the collection may not exceed the whole
supply of the old token. The execution itself takes no value — the prebuy is
the swap proceeds, and nothing else.

**What may be signed again.** The identity of the token and the route are
locked: a second signature has to repeat them exactly. Only `minPrebuyRate`
may change, so a launch that would have missed its floor can be re-signed
with a lower one — the price of a fresh token moves, and a floor that was
right an hour ago can be wrong now.

**Why the metadata is decided late.** The token's name, symbol and image are
not a promise to the holders — they are the identity of the thing the holders
receive. Deciding them at the end means the creator decides them *with the
money already collected*, which is exactly when the decision is meaningful.
Until then the collection carries no identity commitment.

**The salt.** `creatorSalt` is mined off-chain so the token address ends in
`cccc` (Clanker's `TOKEN_ADDRESS_SUFFIX`). Mining happens **after** the name
and symbol are final, because the launch init code — and therefore the
address — depends on them. The vault address is the miner's caller, so the
salt's scope matches the account that will actually launch.

---

## The vault

`packages/contracts/src/MigrationVault.sol` implements exactly this. There is
one vault per migration, deployed by `VaultFactory` with CREATE2 — the address
is known before anything is deployed, so the creator can check the bytecode and
sign against it. The lifecycle:

```
submitMigrationTerms(terms, signature)   the creator signs; the supply is snapshotted
        ↓
deposit(amount)                          the holders opt in (approve + deposit)
        ↓
submitLaunchTerms(terms, signature)      the creator signs; only above the minimum
        ↓
execute()                                swap → launch + prebuy → the distribution opens
                                         (the keeper or the creator calls it)
        ↓
claim()                                  every holder pulls their pro-rata share
```

`cancel()` lets the creator stop the migration; after that (or after the
deadline without the minimum) `refund()` returns the deposit untouched,
because nothing is swapped before `execute()`.

The contract is dependency-free — no OpenZeppelin, no external libraries — and
`execute()` takes **no arguments**: the free parameters of the previous design
were replaced by the two commitments.

## What the executor cannot change

`execute()` takes **no free parameters**. The vault rebuilds Clanker's
`LaunchParams` from the two stored commitments:

```
creator              = vault
feeSlots             = [{ recipient: feeSlotRecipient, admin: feeSlotAdmin,
                          relativeWeightBps: 10_000, isCreator: false }]
tokenName/Symbol     = LaunchTerms
tokenContractURI     = LaunchTerms
creatorSalt          = LaunchTerms
quoteToken           = LaunchTerms
expectedConfigVersion= factory.configVersion()
deadline             = LaunchTerms.collectionDeadline
metadataEditable     = LaunchTerms
metadataKeys/Values  = LaunchTerms
routeData            = LaunchTerms
taxConfiguration     = from MigrationTerms.taxBps
antiSnipeEnabled     = LaunchTerms
```

The swap that turns the collected balance into ETH is delegated to a
`swapExecutor` contract: the vault approves it for the old tokens and asks it
for ETH with the committed `minSwapOut` as the guard. Which implementation sits
behind it — an aggregator wrapper (0x, 1inch, Odos) or a direct Uniswap v4 /
Aerodrome router — is a deployment decision, so the route stays open.

The prebuy is also derived, not chosen:

```
gross      = ETH received from the single swap of the collected balance
commission = gross × 1%          → ours
prebuy     = gross − commission  → the launch tx (native ETH)
tax        = prebuy × taxBps    → the old creator's fee slot
tokens     = tokens bought by the prebuy → distributed pro-rata
```

Whoever sends the execute transaction can only choose **when** it happens
(within the deadline and above the minimum). They cannot change the tax, the
fee slot, the minimum, the deadline, the token's identity, the salt, the
prebuy size or the distribution.

---

## The two exits

**Refund.** If the deadline passes and the minimum was not reached, every
holder can withdraw their old tokens. Nothing is swapped before `execute()`,
so the refund is a plain transfer of the deposited amount — no swap, no
price impact, no loss beyond the gas.

**Execution.** If the minimum is reached, the migration runs. One atomic
transaction:

1. swap the whole collected balance → ETH (one swap, one average price)
2. `createLaunchAndBuy` — deploy the new token, create the pool, seed it and
   buy in the same transaction
3. distribute the bought tokens pro-rata through a merkle tree

The distribution transfers are tax-free: Clanker's `TaxLaunchToken._transfer`
is a plain balance move, and the tax is applied on buys and sells only.

---

## Protections a holder gets

| Protection | Where it comes from |
|---|---|
| The tax cannot be raised after the collection | `MigrationTerms` is signed before the first deposit and stored by the vault |
| The fee slot cannot be swapped for another address | same — the slot is fixed in the signed terms (the old admin can still re-point it later, by design) |
| The minimum is measured against a snapshotted supply | the vault snapshots `totalSupply` when the terms are submitted |
| The deadline cannot be extended | it is in the signed terms, and `LaunchTerms` repeats it |
| The token that launches is the one that was signed | `LaunchTerms` carries the name, symbol, metadata and salt |
| Nobody can buy in front of the holders | the prebuy happens inside the launch transaction, which is exempt from the anti-snipe premium |
| One average price for everyone | one swap for the whole balance, not one per holder |
| Full refund if it does not happen | nothing is swapped until `execute()` |
