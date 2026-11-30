# Manual verification on BaseScan

Every file is the solc standard JSON input of a deployed contract. They
compile to exactly the bytecode on chain — the tool that wrote them checked
that first, and the creation bytecode plus the constructor arguments below are
byte-for-byte the input of the deployment transaction.

**1.** Open https://basescan.org/verifyContract and paste the address.

**2.** Choose `Solidity Standard Json-Input format` as the compiler type.

**3.** Fill in the fields:

| Contract | Address | File | Contract Name | Compiler Version | Constructor Arguments |
| --- | --- | --- | --- | --- | --- |
| `VaultFactory` | `0xa08F40D8B7Be8f23A9c21e616c4E88a2ACd71B7B` | `VaultFactory.standard-input.json` | `src/VaultFactory.sol:VaultFactory` | `v0.8.24+commit.e11b9ed9` | `000000000000000000000000572e88d3cd7f23e4241eb6cedd96667271bf09a0000000000000000000000000f69888e6045da85140d6b199b5f2f0936b1bd1410000000000000000000000003c82ecd616a96578ab320c3ecae3d9b3bc59b05700000000000000000000000000000000000000000000000000000000000000640000000000000000000000003c82ecd616a96578ab320c3ecae3d9b3bc59b057` |
| `ZeroExSwapExecutor` | `0xF69888E6045Da85140d6b199b5F2F0936b1Bd141` | `ZeroExSwapExecutor.standard-input.json` | `src/swap/ZeroExSwapExecutor.sol:ZeroExSwapExecutor` | `v0.8.24+commit.e11b9ed9` | `0000000000000000000000000000000000001ff3684f28c67538d4d072c227340000000000000000000000004200000000000000000000000000000000000006` |
| `EcosystemVault` | `0xBE8a04Fc99c1Da8265674c22bd1AEDecD9942613` | `EcosystemVault.standard-input.json` | `src/EcosystemVault.sol:EcosystemVault` | `v0.8.24+commit.e11b9ed9` | `0000000000000000000000004a2036917f388a340a79d317b9b962358401cccc0000000000000000000000000000000000001ff3684f28c67538d4d072c227340000000000000000000000006e81796d901baba5bfaf000b38824d5a15e72875` |

**4.** Paste the file content into the source box, click *Verify and Publish*.

The constructor arguments are shown without the `0x` prefix, which is what
BaseScan expects.

## The proof that these files are the deployed code

`tools/check-verification-inputs.mjs` compiles each file with solc 0.8.24 and
compares the creation bytecode plus the constructor arguments with the input of
the transaction that deployed the contract:

```
VaultFactory          21780 bytes   identical to tx 0xb7f689f1…  ✓
ZeroExSwapExecutor     2105 bytes   identical to tx 0x28b675e6…  ✓
EcosystemVault         8465 bytes   identical to tx 0xf0680c58…  ✓
```

Regenerate the files with `node tools/export-etherscan-input.mjs` and check them
with `node tools/check-verification-inputs.mjs`.

The same source is already published on Sourcify with a perfect match:
https://sourcify.dev/server/repo-ui/8453/0xa08F40D8B7Be8f23A9c21e616c4E88a2ACd71B7B
https://sourcify.dev/server/repo-ui/8453/0xF69888E6045Da85140d6b199b5F2F0936b1Bd141
https://sourcify.dev/server/repo-ui/8453/0xBE8a04Fc99c1Da8265674c22bd1AEDecD9942613
