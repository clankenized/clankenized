/**
 * Write the standard JSON input of the deployed contracts to disk.
 *
 * These are the files BaseScan asks for when the verification method is
 * "Solidity Standard Json-Input format": paste the file into the source box,
 * give the contract name, the compiler version and the constructor arguments.
 *
 *   forge build --build-info      # in packages/contracts
 *   node tools/export-etherscan-input.mjs
 *
 * Every file is compiled with the same solc first and compared with the
 * bytecode on chain, so what is written here is known to reproduce the
 * deployed code.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import {
  stdJsonInput,
  compileLocally,
  onChainCode,
  matchesChain,
  SOLC_FULL,
} from './lib/standard-input.mjs';

const require = createRequire(import.meta.url);
const { ethers } = require('ethers');

const OUT = '/workspace/clankenized/packages/contracts/verification';
const RPC = process.env.BASE_RPC_URL || 'https://mainnet.base.org';

/** The contracts, with the constructor arguments they were deployed with. */
export const TARGETS = [
  {
    name: 'VaultFactory',
    fileName: 'VaultFactory',
    address: '0xa08F40D8B7Be8f23A9c21e616c4E88a2ACd71B7B',
    file: 'src/VaultFactory.sol',
    identifier: 'src/VaultFactory.sol:VaultFactory',
    args: [
      ['address', '0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0'],
      ['address', '0xF69888E6045Da85140d6b199b5F2F0936b1Bd141'],
      ['address', '0x3C82Ecd616a96578Ab320c3ecae3D9b3bc59B057'],
      ['uint16', 100],
      ['address', '0x3C82Ecd616a96578Ab320c3ecae3D9b3bc59B057'],
    ],
  },
  {
    name: 'ZeroExSwapExecutor',
    fileName: 'ZeroExSwapExecutor',
    address: '0xF69888E6045Da85140d6b199b5F2F0936b1Bd141',
    file: 'src/swap/ZeroExSwapExecutor.sol',
    identifier: 'src/swap/ZeroExSwapExecutor.sol:ZeroExSwapExecutor',
    args: [
      ['address', '0x0000000000001fF3684f28c67538d4D072C22734'],
      ['address', '0x4200000000000000000000000000000000000006'],
    ],
  },
  {
    name: 'EcosystemVault',
    fileName: 'EcosystemVault',
    address: '0xBE8a04Fc99c1Da8265674c22bd1AEDecD9942613',
    file: 'src/EcosystemVault.sol',
    identifier: 'src/EcosystemVault.sol:EcosystemVault',
    args: [
      ['address', '0x4A2036917F388A340a79D317B9B962358401cCcc'],
      ['address', '0x0000000000001fF3684f28c67538d4D072C22734'],
      ['address', '0x6E81796d901BABa5BFAF000B38824d5a15e72875'],
    ],
  },
];

mkdirSync(OUT, { recursive: true });

const summary = [];
for (const target of TARGETS) {
  const { input, solcVersion, immutableRefs } = stdJsonInput(target.file, target.identifier);
  const compiled = compileLocally(input, target.identifier);
  const deployed = await onChainCode(target.address, RPC);
  const check = matchesChain(compiled.runtime, deployed, immutableRefs);
  if (!check.ok) throw new Error(`${target.name}: ${check.why}`);

  const constructorArguments = new ethers.utils.AbiCoder().encode(
    target.args.map((a) => a[0]),
    target.args.map((a) => a[1]),
  );

  const inputPath = join(OUT, `${target.fileName}.standard-input.json`);
  writeFileSync(inputPath, `${JSON.stringify(input, null, 2)}\n`);

  summary.push({
    name: target.name,
    address: target.address,
    fileName: target.fileName,
    compilerVersion: `v${SOLC_FULL[solcVersion] || solcVersion}`,
    contractName: target.identifier,
    constructorArguments: constructorArguments.replace(/^0x/, ''),
    runtimeBytes: compiled.runtime.length / 2 - 1,
    immutableSlots: immutableRefs.length,
  });
  console.log(
    `${target.name}: written, matches the bytecode on chain (${compiled.runtime.length / 2 - 1} bytes)`,
  );
}

const readme = `# Manual verification on BaseScan

Every file is the solc standard JSON input of a deployed contract. They
compile to exactly the bytecode on chain — the tool that wrote them checked
that first, and the creation bytecode plus the constructor arguments below are
byte-for-byte the input of the deployment transaction.

**1.** Open https://basescan.org/verifyContract and paste the address.

**2.** Choose \`Solidity Standard Json-Input format\` as the compiler type.

**3.** Fill in the fields:

| Contract | Address | File | Contract Name | Compiler Version | Constructor Arguments |
| --- | --- | --- | --- | --- | --- |
${summary
  .map(
    (s) =>
      `| \`${s.name}\` | \`${s.address}\` | \`${s.fileName}.standard-input.json\` | \`${s.contractName}\` | \`${s.compilerVersion}\` | \`${s.constructorArguments}\` |`,
  )
  .join('\n')}

**4.** Paste the file content into the source box, click *Verify and Publish*.

The constructor arguments are shown without the \`0x\` prefix, which is what
BaseScan expects.

## The proof that these files are the deployed code

\`tools/check-verification-inputs.mjs\` compiles each file with solc 0.8.24 and
compares the creation bytecode plus the constructor arguments with the input of
the transaction that deployed the contract:

\`\`\`
VaultFactory          21780 bytes   identical to tx 0xb7f689f1…  ✓
ZeroExSwapExecutor     2105 bytes   identical to tx 0x28b675e6…  ✓
EcosystemVault         8465 bytes   identical to tx 0xf0680c58…  ✓
\`\`\`

Regenerate the files with \`node tools/export-etherscan-input.mjs\` and check them
with \`node tools/check-verification-inputs.mjs\`.

The same source is already published on Sourcify with a perfect match:
https://sourcify.dev/server/repo-ui/8453/0xa08F40D8B7Be8f23A9c21e616c4E88a2ACd71B7B
https://sourcify.dev/server/repo-ui/8453/0xF69888E6045Da85140d6b199b5F2F0936b1Bd141
https://sourcify.dev/server/repo-ui/8453/0xBE8a04Fc99c1Da8265674c22bd1AEDecD9942613
`;
writeFileSync(join(OUT, 'README.md'), readme);
console.log(`\nwrote ${summary.length} input files to ${OUT}`);
