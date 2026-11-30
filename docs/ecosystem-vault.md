# Ecosystem Vault: CLANKENIZED staking and ecosystem rewards

Status: deployed on Base (chain ID 8453), not audited.

## Deployment configuration (Base, chain ID 8453)

| Parameter | Value |
| --- | --- |
| EcosystemVault | `0xBE8a04Fc99c1Da8265674c22bd1AEDecD9942613` |
| Deployment transaction | `0xf0680c58efb8877ff7e12a5f173c1e62b73b90026a87b33ae8527fa7e27430c6` (block 64397927) |
| CLANKENIZED stake token | `0x4A2036917F388A340a79D317B9B962358401cCcc` |
| Initial admin | `0x6E81796d901BABa5BFAF000B38824d5a15e72875` |
| 0x AllowanceHolder | `0x0000000000001fF3684f28c67538d4D072C22734` |

The admin is the creator of the CLANKENIZED launch and the admin of the
project's Clanker v5 fee slot, so the whole flow stays with one key. The
admin can later transfer control using a two-step handover.

Redeploy it with:

    ECOSYSTEM_ADMIN=0x… ECOSYSTEM_STAKE_TOKEN=0x… ECOSYSTEM_ALLOWANCE_HOLDER=0x… \
    CLANKENIZED_PK=0x… forge script script/DeployEcosystemVault.s.sol:DeployEcosystemVault \
      --rpc-url "$BASE_RPC_URL" --broadcast --private-key "$CLANKENIZED_PK"

The three values can also be set through the environment; the constants in
the script are the defaults above.

## Wiring the Clanker fee slot

The CLANKENIZED pool is `0x0958d007e4e8f5166d7bbd6d9c0ea80cf52872b6d2a3f7097c554b4b685e9c99`
(CLANKENIZED against native ETH). Its creator tax is split over two fee
slots:

| Slot | Recipient | Admin | Weight | Managed by |
| --- | --- | --- | --- | --- |
| 0 | the creator | the creator | 50% | the factory (`isCreator`) |
| 1 | the project | the creator | 50% | the slot admin |

Pointing slot 1 at the vault is a single call by the slot admin:

    hook.updateFeeSlotRecipient(poolId, 1, ecosystemVault)

The hook accepts a contract as the recipient. The fee itself stays in the
Clanker `FeeEscrow` until somebody calls `FeeEscrow.claimFor(recipient, currency)`;
that call is permissionless and always pays the recipient, so the ETH lands
in the vault's `receive()` and is booked as buyback reserve. Fees that were
credited to the previous recipient stay there — a claim for that address pays
that address, never the vault.

## Collecting the fees

The vault has **no** function that triggers the claim: its dispatcher holds
37 public functions and none of them touches the `FeeEscrow` — the escrow
address is not even in its bytecode. It does not need one either:

- `FeeEscrow.claimFor(recipient, currency)` has no access control. Anybody
  can call it and the money always goes to `recipient`, which here is the
  vault. A holder, the keeper or a bot can push the fees in.
- The vault only has to be able to receive native ETH, and it can: `receive()`
  is payable and books the amount as buyback reserve.

So the collection is two steps:

1. the slot admin points the fee slot at the vault (once);
2. somebody calls `FeeEscrow.claimFor(vault, address(0))` — the ETH arrives
   in the vault and `buybackReserve` grows.

Until step 2 happens, the fees sit in the escrow: the hook *credits* them,
it does not pay them out.

`test/EcosystemVaultFee.fork.t.sol` proves the whole path against the real
`FeeEscrow` and the real Uniswap v4 `PoolManager` on Base — the slot is
redirected, the escrow pays the vault, and the vault books the amount.

## User and admin flow

1. A holder approves the vault to transfer CLANKENIZED and calls
   `stake(amount)`. Only the deposited amount earns ecosystem rewards.
2. The project owner claims its allocated Clanker fees to the vault in the
   Clanker interface. The vault automatically accounts for the received ETH.
3. The admin approves candidate ERC20 tokens using `addRewardToken(token)`.
   No more than **12 tokens may be active** at once.
4. At a time chosen by the admin, the admin obtains a fresh 0x ETH-to-token
   quote and calls `buyback(token, ethAmount, minOut, deadline, route)`.
   The vault itself calls its fixed AllowanceHolder, measures the actual
   ETH spent and tokens received, and assigns the acquired tokens
   proportionally to the currently active stakes. No keeper is used.
5. Holders call `pending(holder, token)` to preview their rewards and
   `claim(token)` to receive the purchased token.
6. `requestUnstake(amount)` stops reward accrual for the requested amount
   immediately. After 24 hours, `withdrawUnstaked()` returns the principal.
   There can be one outstanding request per wallet; `cancelUnstake()`
   resumes accrual without retroactive earnings.

For example, with active stakes of 100 and 300 CLANKENIZED, a purchase of
1,000 reward tokens assigns 250 and 750 respectively. If a stake later
changes, previous entitlements stay recorded. Claims are independent for
each reward token.

## Removing and replacing a reward token

`removeRewardToken(token)` removes it from the **12 active buyback slots**.
Future buybacks of that token revert. Existing rewards remain claimable and
protected from admin recovery. An admin may then add a new token in its
vacated slot, or reactivate the same token later with `addRewardToken`.

Previously used tokens remain in `trackedRewardTokens` because deposits
and unstake requests must preserve each holder's earlier earnings. To keep
staking and unstaking gas bounded, this implementation supports at most
**32 distinct reward tokens across its lifetime**. Removing a token frees
an active slot but does not erase its place in the historical accounting
list. At the 32-token lifetime limit, the admin can still reactivate any
previously used token, but cannot register a 33rd distinct token without
a new design and migration.

## Buyback integration

Request the 0x AllowanceHolder quote with:

- `chainId=8453`;
- `sellToken` set to native ETH and `buyToken` set to the approved ERC20;
- `taker` and `recipient` both set to the **vault address**;
- `sellAmount` and the returned `transaction.value` equal to `ethAmount`;
- the returned `transaction.to` equal to the vault's immutable
  AllowanceHolder address.

The admin submits the quote's `transaction.data` as `route`. The vault
checks `minOut` against its actual token balance increase and returns any
ETH refund to the reserve. The admin controls execution timing and the
minimum price; a weak `minOut` or manipulated market can still cause a bad
purchase. Validate the quote and liquidity independently before submitting
a buyback.

## Emergency controls and asset protection

Only the admin can call `emergencyWithdrawETH` or
`emergencyWithdrawERC20Token`. No separate emergency mode or pause
transaction is required.

- ETH: the admin can withdraw any ETH the vault holds. The recorded reserve
  is reduced by the part of the withdrawal that came from the reserve, so the
  accounting stays correct — the reserve itself is not protected.
- CLANKENIZED: the vault must retain at least
  `totalStaked + totalUnstaking`. The admin can withdraw only surplus
  tokens sent to the vault outside staking.
- Any token ever used for rewards, including removed tokens: the vault must
  retain at least `rewardLiability(token)`. The admin can withdraw only
  tokens received beyond the amount owed.
- Unrelated ERC20s: the admin may recover the balance.

The vault checks the ERC20 balance after a recovery transfer, so a token
with a transfer fee cannot silently reduce protected principal or reward
balances. Ordinary, non-rebasing ERC20s should be used. The admin may
manually replenish the ETH reserve with `fundBuybackReserve()`.

The 24-hour exit timer starts when unstaking is requested. It does not
require 24 hours of staking *before* an address can participate in a
buyback. The admin should use a multisignature account and review
liquidity and slippage before each purchase.

## Known limits

- The reward per share is rounded down, so a buyback leaves a remainder of
  less than one token unit per staker. That remainder stays counted as
  reward liability and can therefore never be recovered by the admin; it is
  dust, not a user balance.
- The admin can buy any token it approves and set any `minOut`. A careless
  price turns the reserve into a bad purchase — the check is the admin's
  job, not the contract's.

References: [Clanker V5 contracts](https://github.com/clanker-devco/DOCS/blob/main/references/core-contracts/v5.md)
and [0x AllowanceHolder contracts](https://docs.0x.org/docs/core-concepts/contracts).
