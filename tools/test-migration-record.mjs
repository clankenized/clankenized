/**
 * The migration record backend, end to end.
 *
 *   1. the record is written with a signature the API can recover
 *   2. the record is written with a signature from somebody else → refused
 *   3. the record is written for a vault the factory does not predict → refused
 *   4. the record is read back, and listed
 *
 * It creates its own table, so it can run against any Supabase project:
 *
 *   SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… node tools/test-migration-record.mjs
 *
 * The table is dropped again at the end.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createWalletClient, http, keccak256, encodeAbiParameters, hashTypedData,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { typesFor } from '../apps/web/terms.js';
import { createMigrationsTable, dropMigrationsTable, freePort } from './test-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const CONTRACTS = path.join(ROOT, 'packages', 'contracts');

const RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';
const SUPABASE_URL = String(process.env.CLANKENIZED_SUPABASE_URL || process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SERVICE_KEY = String(process.env.CLANKENIZED_SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '');
// the personal access token of the Clankenized project — the generic one
// belongs to another project and must not be used here
const PAT = process.env.CLANKENIZED_SUPABASE_PAT || process.env.SUPABASE_PAT || '';
const TABLE = process.env.MIGRATIONS_TABLE || 'clankenized_migrations_test';
let PORT = Number(process.env.PORT || 0);   // 0 = a free port, picked at startup

if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  process.exit(1);
}

const creator = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const stranger = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');

const chain = {
  id: 8453,
  name: 'base-fork',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
};
const publicClient = createPublicClient({ chain, transport: http(RPC) });
const walletClient = createWalletClient({ chain, transport: http(RPC), account: creator });

const artifact = (name, file = name) => JSON.parse(
  fs.readFileSync(path.join(CONTRACTS, 'out', `${file}.sol`, `${name}.json`), 'utf8'),
);

const failures = [];
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'OK  ' : 'FAIL'}  ${label}${extra ? ' — ' + extra : ''}`);
  if (!ok) failures.push(label);
};

/* ── the table ───────────────────────────────────────────────────────── */
await createMigrationsTable(TABLE, { pat: PAT, url: SUPABASE_URL });
console.log(`table public.${TABLE} ready\n`);

/* ── the contracts on the fork ───────────────────────────────────────── */
const clankerArtifact = artifact('MockClankerFactory', 'MockClanker');
const executorArtifact = artifact('MockSwapExecutor', 'MockClanker');
const tokenArtifact = artifact('MockERC20', 'MockTokens');
const factoryArtifact = artifact('VaultFactory');

const deploy = async (art, args = []) => {
  const hash = await walletClient.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  return receipt.contractAddress;
};

const clanker = await deploy(clankerArtifact);
const executor = await deploy(executorArtifact);
const oldToken = await deploy(tokenArtifact);
const vaultFactory = await deploy(factoryArtifact, [clanker, executor, creator.address, 100, creator.address]);
await walletClient.writeContract({
  address: oldToken, abi: tokenArtifact.abi, functionName: 'mint',
  args: [creator.address, 10n ** 24n],
});

const migrationId = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [oldToken, 0n]));
const vault = await publicClient.readContract({
  address: vaultFactory, abi: factoryArtifact.abi, functionName: 'predictMigration', args: [migrationId],
});

/* ── the server ──────────────────────────────────────────────────────── */
if (!PORT) PORT = await freePort();

const server = spawn('node', [path.join(ROOT, 'tools', 'dev-server.mjs')], {
  env: {
    ...process.env,
    PORT: String(PORT),
    BASE_RPC_URL: RPC,
    VAULT_FACTORY_ADDRESS: vaultFactory,
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    MIGRATIONS_TABLE: TABLE,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
const stop = () => { try { server.kill('SIGKILL'); } catch { /* gone */ } };
process.on('exit', stop);

const API = `http://127.0.0.1:${PORT}/api/migrations`;
for (let i = 0; i < 40; i++) {
  try {
    const res = await fetch(`${API}?list=1`);
    if (res.status < 500) break;
  } catch { /* not up yet */ }
  await new Promise((r) => setTimeout(r, 250));
}

const post = async (body) => {
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};
const get = async (query) => {
  const res = await fetch(`${API}${query}`);
  return { status: res.status, json: await res.json().catch(() => ({})) };
};

/* ── the terms ───────────────────────────────────────────────────────── */
const deadline = String(Math.floor(Date.now() / 1000) + 86400);
const message = {
  oldToken,
  taxBps: 150,
  feeSlotRecipient: creator.address,
  feeSlotAdmin: creator.address,
  minSupplyBps: 1000,
  collectionDeadline: deadline,
};
const domain = { name: 'Clankenized', version: '1', chainId: 8453, verifyingContract: vault };
const signature = await creator.signTypedData({ domain, types: typesFor('MigrationTerms'), primaryType: 'MigrationTerms', message });

const payload = {
  id: migrationId,
  oldToken,
  attempt: 0,
  vault,
  creator: creator.address,
  terms: { message, signature },
};

/* 1. the record is written */
const written = await post(payload);
check('the record is written', written.status === 200 && written.json.record?.id === migrationId,
  written.json.error || written.json.record?.id);

const read = await get(`?id=${migrationId}`);
check('the record is read back', read.status === 200 && read.json.record?.creator?.toLowerCase() === creator.address.toLowerCase(),
  read.json.error || '');
check('the signed terms are kept', Boolean(read.json.record?.migration_terms?.signature));

const listed = await get('?list=1');
check('the migration is listed', listed.status === 200 && listed.json.migrations?.some((m) => m.id === migrationId),
  `count=${listed.json.migrations?.length}`);

/* 2. a signature from somebody else is refused */
const strangerSignature = await stranger.signTypedData({ domain, types: typesFor('MigrationTerms'), primaryType: 'MigrationTerms', message });
const forged = await post({ ...payload, terms: { message, signature: strangerSignature } });
check('a foreign signature is refused', forged.status === 403 || forged.status === 400, `status=${forged.status}`);

/* 3. a vault the factory does not predict is refused */
const wrongVault = await post({ ...payload, vault: creator.address });
check('a wrong vault is refused', wrongVault.status === 400, `status=${wrongVault.status}`);

/* 4. an id that does not match the token is refused */
const wrongId = await post({ ...payload, id: keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [oldToken, 7n])) });
check('a wrong id is refused', wrongId.status === 400, `status=${wrongId.status}`);

/* 5. the launch terms update the same record */
const launchMessage = {
  oldToken,
  tokenName: 'Migrated',
  tokenSymbol: 'MIG',
  tokenContractURI: 'ipfs://Qm-test',
  metadataEditable: false,
  metadataKeys: [],
  metadataValues: [],
  creatorSalt: '0x' + '11'.repeat(32),
  quoteToken: '0x0000000000000000000000000000000000000000',
  antiSnipeEnabled: false,
  collectionDeadline: deadline,
  routeData: '0x',
  minSwapOut: '0',
  minPrebuyRate: '0',
};
const launchSignature = await creator.signTypedData({ domain, types: typesFor('LaunchTerms'), primaryType: 'LaunchTerms', message: launchMessage });
const launch = await post({ id: migrationId, launchTerms: { message: launchMessage, signature: launchSignature } });
check('the launch terms are stored', launch.status === 200 && launch.json.record?.launch_terms?.signature,
  launch.json.error || '');

const after = await get(`?id=${migrationId}`);
check('the record still has one row', after.json.record?.id === migrationId);

/* ── clean up ────────────────────────────────────────────────────────── */
await dropMigrationsTable(TABLE, { pat: PAT, url: SUPABASE_URL });
stop();
console.log(`\ntable public.${TABLE} dropped`);
console.log(`${failures.length ? 'FAILURES: ' + failures.join(', ') : 'all checks passed'}`);
process.exit(failures.length ? 1 : 0);
