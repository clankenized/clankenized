/**
 * Verify the deployed contracts on BaseScan (Etherscan V2 API).
 *
 * The contracts are already verified on Sourcify, which is the keyless proof
 * that the source in this repository is what runs on chain. BaseScan is the
 * explorer people actually look at, so the same source is pushed there too.
 *
 *   export ETHERSCAN_API_KEY=…            # free key, https://etherscan.io/myapikey
 *   forge build --build-info              # in packages/contracts
 *   node tools/verify-etherscan.mjs
 *
 * One Etherscan key covers every chain, so the same key works for Base
 * (chainid 8453).
 *
 * Before anything is sent, the standard JSON input is compiled locally with
 * the same solc and compared with the bytecode on chain. A mismatch stops the
 * run — BaseScan would reject it anyway, and a wrong submission is harder to
 * undo than a missing one.
 *
 * To verify by hand instead, run `node tools/export-etherscan-input.mjs` and
 * use the files it writes.
 */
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

const CHAIN_ID = 8453;
const API = 'https://api.etherscan.io/v2/api';
const KEY = String(process.env.ETHERSCAN_API_KEY || '').trim();
const RPC = process.env.BASE_RPC_URL || 'https://mainnet.base.org';

/** The contracts to verify, with the constructor arguments they were deployed with. */
const TARGETS = [
  {
    name: 'ZeroExSwapExecutor',
    address: '0xF69888E6045Da85140d6b199b5F2F0936b1Bd141',
    file: 'src/swap/ZeroExSwapExecutor.sol',
    identifier: 'src/swap/ZeroExSwapExecutor.sol:ZeroExSwapExecutor',
    args: [
      ['address', '0x0000000000001fF3684f28c67538d4D072C22734'],
      ['address', '0x4200000000000000000000000000000000000006'],
    ],
  },
  {
    name: 'VaultFactory',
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
];

/** POST a form to the Etherscan V2 API. */
async function apiCall(params) {
  const body = new URLSearchParams();
  body.set('apikey', KEY);
  for (const [k, v] of Object.entries(params)) body.set(k, v);
  const res = await fetch(`${API}?chainid=${CHAIN_ID}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  return res.json().catch(() => ({}));
}

/** Push one contract to BaseScan and wait for the result. */
async function verify(target, dryRun) {
  const { input, solcVersion, immutableRefs } = stdJsonInput(target.file, target.identifier);
  const constructorArguments = new ethers.utils.AbiCoder().encode(
    target.args.map((a) => a[0]),
    target.args.map((a) => a[1]),
  );

  // the local check: does this input still reproduce the code on chain?
  const compiled = compileLocally(input, target.identifier);
  const deployed = await onChainCode(target.address, RPC);
  if (!deployed || deployed === '0x') throw new Error('no code at that address');
  const check = matchesChain(compiled.runtime, deployed, immutableRefs);
  if (!check.ok) {
    throw new Error(`the local build does not match the bytecode on chain (${check.why})`);
  }
  console.log(
    `${target.name}: the local build reproduces the bytecode on chain ` +
      `(${compiled.runtime.length / 2 - 1} bytes, ${immutableRefs.length} immutable slots masked)`,
  );
  if (dryRun) return true;

  const submitted = await apiCall({
    module: 'contract',
    action: 'verifysourcecode',
    contractaddress: target.address,
    sourceCode: JSON.stringify(input),
    contractname: target.identifier,
    compilerversion: `v${SOLC_FULL[solcVersion] || solcVersion}`,
    codeformat: 'solidity-standard-json-input',
    constructorArguments,
    licenseType: '3',
  });
  console.log(`${target.name}: submitted — ${JSON.stringify(submitted).slice(0, 300)}`);
  if (!submitted.result || submitted.result === '0' || submitted.result === '') {
    console.log(`${target.name}: submission failed — ${submitted.result}`);
    return false;
  }

  const guid = submitted.result;
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 4000));
    const status = await apiCall({ module: 'contract', action: 'checkverifystatus', guid });
    const result = String(status.result || '');
    if (/PASS|Verified|already verified/i.test(result)) {
      console.log(`${target.name}: ${result}`);
      return true;
    }
    if (/FAIL|Error/i.test(result)) {
      console.log(`${target.name}: ${result}`);
      return false;
    }
  }
  console.log(`${target.name}: still pending`);
  return false;
}

const DRY_RUN = process.argv.includes('--dry-run');

if (!KEY && !DRY_RUN) {
  console.error('ETHERSCAN_API_KEY is missing — create a free key at https://etherscan.io/myapikey');
  console.error('(use --dry-run to only run the local check)');
  process.exit(2);
}

let allOk = true;
for (const target of TARGETS) {
  try {
    allOk = (await verify(target, DRY_RUN)) && allOk;
  } catch (error) {
    console.log(`${target.name}: failed — ${error.message}`);
    allOk = false;
  }
}
process.exit(allOk ? 0 : 1);
