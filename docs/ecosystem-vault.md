# Ecosystem Vault: CLANKENIZED staking and ecosystem rewards

Status: implementation for review. It is not deployed or audited.

## Deployment configuration (Base, chain ID 8453)

| Parameter | Value |
| --- | --- |
| CLANKENIZED stake token | `0x4A2036917F388A340a79D317B9B962358401cCcc` |
| Initial admin | `0x6E81796d901BABa5BFAF000B38824d5a15e72875` |
| 0x AllowanceHolder | `0x0000000000001fF3684f28c67538d4D072C22734` |

Pass these three values, in that order, to
`EcosystemVault(stakeToken, allowanceHolder, admin)`.
The admin can later transfer control using a two-step handover.

The project's existing 50% Clanker V5 fee recipient slot is pointed at the
deployed vault **manually**. Fee collection is initiated through the Clanker
interface by the project owner. The vault has no FeeEscrow address, claim
method, or ability to change the fee split. When the Clanker interface sends
native ETH to the vault, `receive()` adds it to `buybackReserve`. ETH sent
to the vault by other sources is also added to the reserve. Clanker already
keeps its V5 fees by recipient and currency until claimed; earlier fees
assigned to a different recipient remain at that previous recipient.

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

- ETH: the admin can withdraw the unspent buyback reserve. The recorded
  reserve is reduced by the ETH removed.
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

References: [Clanker V5 contracts](https://github.com/clanker-devco/DOCS/blob/main/references/core-contracts/v5.md)
and [0x AllowanceHolder contracts](https://docs.0x.org/docs/core-concepts/contracts).
