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
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ethers } = require('ethers');

const CONTRACTS = '/workspace/clankenized/packages/contracts';
const CHAIN_ID = 8453;
const API = 'https://api.etherscan.io/v2/api';
const KEY = String(process.env.ETHERSCAN_API_KEY || '').trim();
const RPC = process.env.BASE_RPC_URL || 'https://mainnet.base.org';

/** The solc that produced the bytecode, so the local check means something. */
const SOLC = '/run/csi/mount-root/nas/eab0d61a99b6696edb3d2aff87b585e8/.home/.local/share/svm/0.8.24/solc-0.8.24';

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

/**
 * The solc input of a contract, straight from the foundry build info.
 *
 * Only the files the contract actually imports are kept — the build info
 * holds the whole project, tests included, and none of that belongs in a
 * verification submission.
 */
function stdJsonInput(file, identifier) {
  const dir = `${CONTRACTS}/out/build-info`;
  if (!existsSync(dir)) throw new Error('no build info — run `forge build --build-info` first');
  const wanted = file.split('/').pop();
  for (const name of readdirSync(dir)) {
    const info = JSON.parse(readFileSync(`${dir}/${name}`, 'utf8'));
    const all = info.input?.sources || {};
    const key = Object.keys(all).find((k) => k.endsWith(wanted));
    if (!key) continue;

    const remappings = info.input.settings?.remappings || [];
    const sources = {};
    const queue = [key];

    /** Turn an import statement into the source key it refers to. */
    const resolve = (from, imported) => {
      if (all[imported]) return imported;
      // a relative import: walk up from the importing file
      if (imported.startsWith('.')) {
        const parts = from.split('/').slice(0, -1);
        for (const segment of imported.split('/')) {
          if (segment === '.') continue;
          else if (segment === '..') parts.pop();
          else parts.push(segment);
        }
        const candidate = parts.join('/');
        if (all[candidate]) return candidate;
      }
      // a remapped import: prefix -> target
      for (const mapping of remappings) {
        const [prefix, target] = mapping.split('=');
        if (!imported.startsWith(prefix)) continue;
        const candidate = `${target}${imported.slice(prefix.length)}`;
        if (all[candidate]) return candidate;
      }
      // last resort: the same file name anywhere in the project
      const tail = imported.split('/').pop();
      return Object.keys(all).find((k) => k.endsWith(`/${tail}`)) || null;
    };

    while (queue.length) {
      const current = queue.pop();
      if (!current || sources[current]) continue;
      const source = all[current];
      if (!source) continue;
      sources[current] = source;
      for (const match of source.content.matchAll(/import\s+(?:[^'"]*from\s*)?['"]([^'"]+)['"]/g)) {
        const resolved = resolve(current, match[1]);
        if (resolved) queue.push(resolved);
      }
    }

    return {
      input: {
        language: info.input.language,
        sources,
        settings: {
          ...info.input.settings,
          // only the bytecode is needed, and a smaller output compiles faster
          outputSelection: {
            '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] },
          },
        },
      },
      solcVersion: info.solcVersion,
      // where the immutable values sit in the runtime bytecode — those bytes
      // hold the constructor arguments on chain and zeros in a local build
      immutableRefs: readImmutableRefs(info, file, identifier),
    };
  }
  throw new Error(`no build info for ${file}`);
}

/** The immutable slots of a contract, as byte ranges in the runtime code. */
function readImmutableRefs(info, file, identifier) {
  const contractName = identifier.split(':')[1];
  const contract = info.output?.contracts?.[file]?.[contractName];
  const refs = contract?.evm?.deployedBytecode?.immutableReferences;
  if (!refs) return [];
  const ranges = [];
  for (const list of Object.values(refs)) {
    for (const { start, length } of list) ranges.push([start, length]);
  }
  return ranges;
}

/** Compile the standard JSON input locally and return the creation bytecode. */
function compileLocally(input, identifier) {
  const dir = mkdtempSync(join(tmpdir(), 'solc-'));
  const file = join(dir, 'input.json');
  writeFileSync(file, JSON.stringify(input));
  const out = execFileSync(SOLC, ['--standard-json'], {
    input: readFileSync(file),
    maxBuffer: 256 * 1024 * 1024,
  }).toString();
  const parsed = JSON.parse(out);
  for (const error of parsed.errors || []) {
    if (error.severity === 'error') throw new Error(`solc: ${error.formattedMessage}`);
  }
  // the output is grouped by source file, then by contract name
  const [sourceFile, contractName] = identifier.split(':');
  const contract = parsed.contracts?.[sourceFile]?.[contractName];
  if (!contract) throw new Error(`solc did not produce ${identifier}`);
  return {
    creation: `0x${contract.evm.bytecode.object}`,
    runtime: `0x${contract.evm.deployedBytecode.object}`,
  };
}

/** The bytecode that is actually on chain at the address. */
async function onChainCode(address) {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getCode',
      params: [address, 'latest'],
    }),
  });
  const body = await res.json();
  return body.result;
}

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

/**
 * Compare a local build with the code on chain.
 *
 * The runtime bytecode is identical byte for byte, except at the immutable
 * slots: there the local build has zeros and the chain holds the constructor
 * arguments. Those positions are skipped, everything else must be equal.
 */
function matchesChain(localRuntime, chainRuntime, immutableRefs) {
  const local = Buffer.from(localRuntime.replace(/^0x/, ''), 'hex');
  const chain = Buffer.from(chainRuntime.replace(/^0x/, ''), 'hex');
  if (local.length !== chain.length) {
    return { ok: false, why: `length ${local.length} vs ${chain.length}` };
  }
  const skip = new Set();
  for (const [start, length] of immutableRefs) {
    for (let i = start; i < start + length && i < local.length; i += 1) skip.add(i);
  }
  for (let i = 0; i < local.length; i += 1) {
    if (skip.has(i)) continue;
    if (local[i] !== chain[i]) {
      return { ok: false, why: `byte ${i}: 0x${local[i].toString(16)} vs 0x${chain[i].toString(16)}` };
    }
  }
  return { ok: true };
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
  const deployed = await onChainCode(target.address);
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
    compilerversion: `v${solcVersion}`,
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
