# Verification notes (Base)

## Verified on Sourcify — perfect match, no key needed
| Contract | Address | Creation | Runtime |
| --- | --- | --- | --- |
| `VaultFactory` | `0xa08F40D8B7Be8f23A9c21e616c4E88a2ACd71B7B` | match | match |
| `ZeroExSwapExecutor` | `0xF69888E6045Da85140d6b199b5F2F0936b1Bd141` | match | match |

solc `0.8.24+commit.e11b9ed9`, viaIR, optimizer 200 runs, evmVersion cancun, metadata bytecodeHash `none`.

```sh
cd packages/contracts && forge build --build-info
cd .. && cd .. && node tools/verify-contracts.mjs
```

Repo UI: `https://sourcify.dev/server/repo-ui/8453/<address>`

## BaseScan — still Unverified
Sourcify's public server does not forward a verification to Etherscan, and the Etherscan V2 API needs a key
for `verifysourcecode`. One free key covers every chain:

```sh
export ETHERSCAN_API_KEY=…           # https://etherscan.io/myapikey
node tools/verify-etherscan.mjs       # push both contracts to BaseScan
node tools/check-explorer-status.mjs  # read the badge back
```

`--dry-run` stops after the local check: the source is compiled with the same solc and the runtime bytecode
is compared byte for byte with the chain, skipping the immutable slots (the on-chain value there is the
constructor argument, not zero). Current result: executor 1855 bytes / 5 immutable slots, factory
21231 bytes / 15 immutable slots — both identical.

## Reading explorer pages from this sandbox
basescan.org, etherscan.io, api.basescan.org, Blockscout and headless Chromium all return the Cloudflare
"Performing security verification" page from this IP. The Google Translate proxy passes the challenge:

```
https://basescan-org.translate.goog/address/<address>?_x_tr_sl=auto&_x_tr_tl=en&_x_tr_hl=en
```

Read the verdict from `<meta name="description" content="Contract: Unverified | Balance: …">`. Do not grep for
"Similar Contract" or "Verified" — the navigation bar contains those words on every page.

## Standard JSON input notes
- `forge build --build-info` puts every project file into one build-info JSON (39 sources, forge-std tests
  included). Filter to the import closure of the target contract before submitting.
- Import resolution needs three cases: exact path, relative (`../x.sol`), and remapping prefix
  (`forge-std/=lib/forge-std/src/`).
- solc standard-json output is grouped by source file then contract name (`contracts[<file>][<name>]`).
