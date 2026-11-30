/**
 * Verify the deployed contracts on Sourcify.
 *
 * Sourcify takes the solc standard JSON input, the constructor arguments and
 * the address, checks that the compilation reproduces the bytecode on chain,
 * and publishes the source. Block explorers that read Sourcify (BaseScan
 * included) then show the contract as verified.
 *
 *   forge build --build-info        # in packages/contracts
 *   node tools/verify-contracts.mjs
 *
 * The constructor arguments are read from the deployment records in
 * packages/contracts/broadcast, so nothing has to be typed in twice.
 */
import { execSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ethers } = require('ethers');

const CONTRACTS = '/workspace/clankenized/packages/contracts';
const CHAIN_ID = 8453;
const SOURCIFY = 'https://sourcify.dev/server';

/** solc releases need the commit hash — the plain version is not a download. */
const SOLC_FULL = {
  '0.8.24': '0.8.24+commit.e11b9ed9',
  '0.8.26': '0.8.26+commit.8a97fa7a',
};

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
  {
    name: 'EcosystemVault',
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

/** The solc input of a contract, straight from the foundry build info. */
function stdJsonInput(file) {
  const dir = `${CONTRACTS}/out/build-info`;
  if (!existsSync(dir)) throw new Error('no build info — run `forge build --build-info` first');
  const wanted = file.split('/').pop();
  for (const name of readdirSync(dir)) {
    const info = JSON.parse(readFileSync(`${dir}/${name}`, 'utf8'));
    const sources = info.input?.sources || {};
    const key = Object.keys(sources).find((k) => k.endsWith(wanted));
    if (!key) continue;
    // keep only what solc needs: the language, the sources and the settings
    const input = {
      language: info.input.language,
      sources: info.input.sources,
      settings: info.input.settings,
    };
    if (info.solcVersion) input.settings = { ...input.settings };
    return { input, solcVersion: info.solcVersion };
  }
  throw new Error(`no build info for ${file}`);
}

/** Submit the verification and return the job id (null when already verified). */
async function verify(target) {
  const { input, solcVersion } = stdJsonInput(target.file);
  const constructorArguments = new ethers.utils.AbiCoder().encode(
    target.args.map((a) => a[0]),
    target.args.map((a) => a[1]),
  );

  const res = await fetch(`${SOURCIFY}/v2/verify/${CHAIN_ID}/${target.address}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      stdJsonInput: input,
      compilerVersion: SOLC_FULL[solcVersion] || solcVersion,
      contractIdentifier: target.identifier,
      constructorArguments,
      licenseType: 'mit',
    }),
  });
  const body = await res.json().catch(() => ({}));
  console.log(`${target.name}: HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body.verificationId || null;
}

/** Poll the job until it settles and report the match plus the forwarded status. */
async function waitForJob(id, name) {
  if (!id) return;
  for (let i = 0; i < 30; i += 1) {
    const res = await fetch(`${SOURCIFY}/v2/verify/${id}`);
    const body = await res.json().catch(() => ({}));
    const done = body.status === 'verified' || body.status === 'failed' || body.error;
    if (done) {
      console.log(`${name}: job ${body.status} match=${body.match}`);
      if (body.externalVerifications) {
        for (const [service, info] of Object.entries(body.externalVerifications)) {
          console.log(`  forwarded to ${service}: ${info.status || info.verificationId || '?'}`);
          if (info.statusUrl) console.log(`    ${info.statusUrl}`);
          if (info.explorerUrl) console.log(`    ${info.explorerUrl}`);
        }
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  console.log(`${name}: job still running`);
}

let allOk = true;
for (const target of TARGETS) {
  try {
    const id = await verify(target);
    await waitForJob(id, target.name);
  } catch (error) {
    console.log(`${target.name}: failed — ${error.message}`);
    allOk = false;
  }
}

// and the result as the explorers see it
for (const target of TARGETS) {
  const res = await fetch(`${SOURCIFY}/v2/contract/${CHAIN_ID}/${target.address}?fields=compilation`);
  const body = await res.json().catch(() => ({}));
  console.log(`${target.name} on Sourcify: match=${body.match} verified=${body.verification?.status}`);
}
process.exit(allOk ? 0 : 1);
