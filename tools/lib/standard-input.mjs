/**
 * The standard JSON input of a contract, and the checks around it.
 *
 * The input comes from the foundry build info, filtered to the files the
 * contract actually imports — the build info holds the whole project, tests
 * included, and none of that belongs in a verification submission.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const CONTRACTS = '/workspace/clankenized/packages/contracts';

/** The solc that produced the bytecode, so the local check means something. */
export const SOLC =
  '/run/csi/mount-root/nas/eab0d61a99b6696edb3d2aff87b585e8/.home/.local/share/svm/0.8.24/solc-0.8.24';

/** solc releases need the commit hash — the plain version is not a download. */
export const SOLC_FULL = {
  '0.8.24': '0.8.24+commit.e11b9ed9',
  '0.8.26': '0.8.26+commit.8a97fa7a',
};

/**
 * Read the solc input of a contract out of the foundry build info.
 *
 * Import resolution needs three cases: an exact path, a relative path
 * (`../x.sol`) and a remapping prefix (`forge-std/=lib/forge-std/src/`).
 */
export function stdJsonInput(file, identifier) {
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

    const resolve = (from, imported) => {
      if (all[imported]) return imported;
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
      for (const mapping of remappings) {
        const [prefix, target] = mapping.split('=');
        if (!imported.startsWith(prefix)) continue;
        const candidate = `${target}${imported.slice(prefix.length)}`;
        if (all[candidate]) return candidate;
      }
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
          // the filtered sources import nothing from a remapped library, and
          // an explorer does not have the library on disk
          remappings: undefined,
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
export function readImmutableRefs(info, file, identifier) {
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

/** Compile the standard JSON input locally and return the bytecode. */
export function compileLocally(input, identifier) {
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
export async function onChainCode(address, rpc) {
  const res = await fetch(rpc, {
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

/**
 * Compare a local build with the code on chain.
 *
 * The runtime bytecode is identical byte for byte, except at the immutable
 * slots: there the local build has zeros and the chain holds the constructor
 * arguments. Those positions are skipped, everything else must be equal.
 */
export function matchesChain(localRuntime, chainRuntime, immutableRefs) {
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
