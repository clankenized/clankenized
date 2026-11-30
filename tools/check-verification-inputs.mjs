/**
 * Check that the exported standard JSON input files reproduce the deployment
 * transactions on chain.
 *
 * This is the check that matters for BaseScan: it compares the creation
 * bytecode plus the constructor arguments with the input of the transaction
 * that deployed the contract — byte for byte.
 *
 *   node tools/check-verification-inputs.mjs
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { compileLocally } from './lib/standard-input.mjs';

const require = createRequire(import.meta.url);
const { ethers } = require('ethers');

const RPC = process.env.BASE_RPC_URL || 'https://mainnet.base.org';
const DIR = '/workspace/clankenized/packages/contracts/verification';

const TARGETS = [
  {
    name: 'VaultFactory',
    address: '0xa08F40D8B7Be8f23A9c21e616c4E88a2ACd71B7B',
    identifier: 'src/VaultFactory.sol:VaultFactory',
    args: [
      ['address', '0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0'],
      ['address', '0xF69888E6045Da85140d6b199b5F2F0936b1Bd141'],
      ['address', '0x3C82Ecd616a96578Ab320c3ecae3D9b3bc59B057'],
      ['uint16', 100],
      ['address', '0x3C82Ecd616a96578Ab320c3ecae3D9b3bc59B057'],
    ],
    deployTx: '0xb7f689f1cc6db204c81674cc355d2071015bc49088ae5516dd61178bacdbb4d5',
  },
  {
    name: 'ZeroExSwapExecutor',
    address: '0xF69888E6045Da85140d6b199b5F2F0936b1Bd141',
    identifier: 'src/swap/ZeroExSwapExecutor.sol:ZeroExSwapExecutor',
    args: [
      ['address', '0x0000000000001fF3684f28c67538d4D072C22734'],
      ['address', '0x4200000000000000000000000000000000000006'],
    ],
    deployTx: '0x28b675e6d11646c78b19f6a124009add3e18600e6a0aaa40f3e6993083f6b0b6',
  },
  {
    name: 'EcosystemVault',
    address: '0xBE8a04Fc99c1Da8265674c22bd1AEDecD9942613',
    identifier: 'src/EcosystemVault.sol:EcosystemVault',
    args: [
      ['address', '0x4A2036917F388A340a79D317B9B962358401cCcc'],
      ['address', '0x0000000000001fF3684f28c67538d4D072C22734'],
      ['address', '0x6E81796d901BABa5BFAF000B38824d5a15e72875'],
    ],
    deployTx: '0xf0680c58efb8877ff7e12a5f173c1e62b73b90026a87b33ae8527fa7e27430c6',
  },
];

async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

let allOk = true;
for (const target of TARGETS) {
  const path = `${DIR}/${target.name}.standard-input.json`;
  const input = JSON.parse(readFileSync(path, 'utf8'));
  const compiled = compileLocally(input, target.identifier);

  const constructorArguments = new ethers.utils.AbiCoder().encode(
    target.args.map((a) => a[0]),
    target.args.map((a) => a[1]),
  );

  const local = `${compiled.creation.replace(/^0x/, '')}${constructorArguments.replace(/^0x/, '')}`.toLowerCase();
  const tx = await rpc('eth_getTransactionByHash', [target.deployTx]);
  const onchain = tx.input.replace(/^0x/, '').toLowerCase();

  const same = local === onchain;
  allOk = allOk && same;
  console.log(`${target.name}`);
  console.log(`  file: ${path}`);
  console.log(`  deploy tx: ${target.deployTx}`);
  console.log(
    `  creation bytecode + constructor arguments: ${local.length / 2} bytes ` +
      `(tx input ${onchain.length / 2} bytes)`,
  );
  console.log(`  byte-for-byte identical to the deployment: ${same}`);
  if (!same) {
    let i = 0;
    while (i < local.length && local[i] === onchain[i]) i += 1;
    console.log(`  first difference at byte ${Math.floor(i / 2)}`);
  }
}
process.exit(allOk ? 0 : 1);
