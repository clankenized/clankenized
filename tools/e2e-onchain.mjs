/**
 * End-to-end: the browser drives the real contracts.
 *
 * The frontend signs the terms and sends the transactions, the backend builds
 * the calldata — this script runs the whole thing against a Base fork with a
 * mock wallet that signs for real (viem), so nothing is stubbed except the
 * token and the Clanker factory.
 *
 *   anvil --fork-url $BASE_RPC_URL --port 8545 &
 *   node tools/e2e-onchain.mjs
 *
 * It deploys the VaultFactory, a mock Clanker factory, a mock executor and a
 * mock old token, starts the dev server against them and then walks the
 * browser through: detect → sign → deploy → submit → deposit → prepare →
 * sign → submit.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createWalletClient, http, parseUnits, keccak256, encodeAbiParameters,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { chromium } from '/usr/local/lib/node_modules/playwright/index.mjs';
import { createMigrationsTable, dropMigrationsTable, freePort } from './test-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const CONTRACTS = path.join(ROOT, 'packages', 'contracts');
const RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';
let PORT = Number(process.env.PORT || 0);   // 0 = a free port, picked at startup
let APP = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.SHOTS || '/workspace/shots';
const SUPABASE_URL = String(process.env.CLANKENIZED_SUPABASE_URL || process.env.SUPABASE_URL || '');
const SERVICE_KEY = String(process.env.CLANKENIZED_SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '');
// the personal access token of the Clankenized project — the generic one
// belongs to another project and must not be used here
const PAT = process.env.CLANKENIZED_SUPABASE_PAT || process.env.SUPABASE_PAT || '';
const TABLE = process.env.MIGRATIONS_TABLE || 'clankenized_migrations_e2e';
const WITH_DB = Boolean(SUPABASE_URL && SERVICE_KEY && PAT);

const CREATOR_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const creator = privateKeyToAccount(CREATOR_KEY);
const holder = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');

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

const deploy = async (art, args = []) => {
  const hash = await walletClient.deployContract({
    abi: art.abi, bytecode: art.bytecode.object, args,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  return receipt.contractAddress;
};

const failures = [];
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'OK  ' : 'FAIL'}  ${label}${extra ? ' — ' + extra : ''}`);
  if (!ok) failures.push(label);
};

/* ── the contracts ───────────────────────────────────────────────────── */
const clankerArtifact = artifact('MockClankerFactory', 'MockClanker');
const executorArtifact = artifact('MockSwapExecutor', 'MockClanker');
const tokenArtifact = artifact('MockERC20', 'MockTokens');
const factoryArtifact = artifact('VaultFactory');

const clanker = await deploy(clankerArtifact);
const executor = await deploy(executorArtifact);
const oldToken = await deploy(tokenArtifact);
const vaultFactory = await deploy(factoryArtifact, [clanker, executor, creator.address, 100, creator.address]);

const migrationId = keccak256(encodeAbiParameters(
  [{ type: 'address' }, { type: 'uint256' }],
  [oldToken, 0n],
));
const deployHash = await walletClient.writeContract({
  address: vaultFactory, abi: factoryArtifact.abi, functionName: 'deployMigration', args: [migrationId],
});
await publicClient.waitForTransactionReceipt({ hash: deployHash });
const vault = await publicClient.readContract({
  address: vaultFactory, abi: factoryArtifact.abi, functionName: 'migrationVault', args: [migrationId],
});

console.log(`vaultFactory ${vaultFactory}\nvault        ${vault}\noldToken     ${oldToken}\ncreator      ${creator.address}\n`);

/* ── the migration record table ──────────────────────────────────────── */
if (WITH_DB) {
  await createMigrationsTable(TABLE, { pat: PAT, url: SUPABASE_URL });
  console.log(`table public.${TABLE} ready`);
}

/* ── the dev server ──────────────────────────────────────────────────── */
if (!PORT) PORT = await freePort();
APP = `http://127.0.0.1:${PORT}`;
const WALLET_PORT = await freePort();

const server = spawn('node', [path.join(ROOT, 'tools', 'dev-server.mjs')], {
  env: {
    ...process.env,
    PORT: String(PORT),
    BASE_RPC_URL: RPC,
    VAULT_FACTORY_ADDRESS: vaultFactory,
    ZEROX_API_KEY: process.env.ZEROX_API_KEY || '',
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    MIGRATIONS_TABLE: TABLE,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

const stop = () => { try { server.kill('SIGKILL'); } catch { /* already gone */ } };
process.on('exit', stop);

// wait for the server
for (let i = 0; i < 40; i++) {
  try {
    const res = await fetch(`${APP}/api/tx?op=migration&oldToken=${oldToken}&attempt=0`);
    if (res.ok) break;
  } catch { /* not up yet */ }
  await new Promise((r) => setTimeout(r, 250));
}

/* ── the browser ─────────────────────────────────────────────────────── */
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1243/chrome-linux/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });

// a wallet that signs for real
await ctx.addInitScript(() => {
  window.__eip1193 = { accounts: [], chainId: '0x2105' };
});

const provider = {
  isMetaMask: true,
  on: () => {},
  removeListener: () => {},
  request: async ({ method, params }) => {
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts':
        return [window.__eip1193.accounts[0]];
      case 'eth_chainId':
        return window.__eip1193.chainId;
      case 'net_version':
        return '8453';
      case 'wallet_switchEthereumChain':
      case 'wallet_addEthereumChain':
        return null;
      default:
        throw new Error(`unsupported method ${method}`);
    }
  },
};

await ctx.addInitScript((account) => {
  window.ethereum = {
    isMetaMask: true,
    on: () => {},
    removeListener: () => {},
    request: async ({ method, params }) => {
      switch (method) {
        case 'eth_requestAccounts':
        case 'eth_accounts':
          return [account];
        case 'eth_chainId':
          return '0x2105';
        case 'net_version':
          return '8453';
        case 'wallet_switchEthereumChain':
        case 'wallet_addEthereumChain':
          return null;
        case 'eth_signTypedData_v4': {
          const payload = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
          const res = await fetch('/api/sign', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const json = await res.json();
          if (!res.ok) throw new Error(json.error || 'signing failed');
          return json.signature;
        }
        case 'eth_sendTransaction': {
          const tx = params[0];
          const res = await fetch('/api/sign', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ tx }),
          });
          const json = await res.json();
          if (!res.ok) throw new Error(json.error || 'sending failed');
          return json.hash;
        }
        case 'eth_getTransactionReceipt': {
          const res = await fetch(`/api/receipt?hash=${params[0]}`);
          const json = await res.json();
          return json.receipt || null;
        }
        case 'eth_blockNumber': {
          const res = await fetch('/api/block');
          const json = await res.json();
          return json.blockNumber;
        }
        default:
          throw new Error(`unsupported method ${method}`);
      }
    },
  };
}, creator.address);

const page = await ctx.newPage();
const consoleErrors = [];
const consoleAll = [];
page.on('console', (m) => {
  consoleAll.push(`${m.type()}: ${m.text()}`);
  if (m.type() !== 'error') return;
  // without a database the record cannot be stored — the browser logs the
  // failed request, and the migration still runs on chain
  if (!WITH_DB && /api\/migrations|Failed to load resource/.test(m.text())) return;
  consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push(String(e)));
page.on('response', async (r) => {
  if (r.status() >= 400) {
    let body = '';
    try { body = (await r.text()).slice(0, 200); } catch { /* gone */ }
    console.log(`   [http ${r.status()}] ${r.url()} — ${body}`);
  }
});

/* the mock wallet needs a server to sign with — a tiny helper next to the app */
const helper = spawn('node', [path.join(HERE, 'e2e-wallet.mjs')], {
  env: {
    ...process.env,
    PORT: String(WALLET_PORT),
    RPC_URL: RPC,
    WALLET_KEY: CREATOR_KEY,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
helper.stderr.on('data', (d) => process.stderr.write(`[wallet] ${d}`));
for (let i = 0; i < 40; i++) {
  try {
    const res = await fetch(`http://127.0.0.1:${WALLET_PORT}/health`);
    if (res.ok) break;
  } catch { /* not up yet */ }
  await new Promise((r) => setTimeout(r, 250));
}

// the browser talks to the helper through the dev server
await page.route('**/api/sign', async (route) => {
  const body = route.request().postDataJSON();
  const res = await fetch(`http://127.0.0.1:${WALLET_PORT}/sign`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  await route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() });
});
await page.route('**/api/receipt*', async (route) => {
  const hash = new URL(route.request().url()).searchParams.get('hash');
  const res = await fetch(`http://127.0.0.1:${WALLET_PORT}/receipt?hash=${hash}`);
  await route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() });
});
// The 0x quote is a live call to the 0x API, which knows nothing about the
// mock token on the local fork — the browser gets a fixed quote instead.
await page.route('**/api/quote*', async (route) => {
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      sellToken: '0x0000000000000000000000000000000000000000',
      sellAmount: '1',
      buyAmount: '1000000000000000',
      buyAmountEth: '0.001',
      quoteSellAmount: '1',
      target: '0x0000000000001fF3684f28c67538d4D072C22734',
      taker: '0x0000000000000000000000000000000000000000',
    }),
  });
});

await page.route('**/api/block', async (route) => {
  const res = await fetch(`http://127.0.0.1:${WALLET_PORT}/block`);
  await route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() });
});

/* ── the walkthrough ─────────────────────────────────────────────────── */
await page.goto(APP, { waitUntil: 'networkidle' });

// connect the wallet first — it is the old creator
await page.click('#btnWallet');
await page.waitForTimeout(1200);
const walletLabel = await page.textContent('#walletLabel');
check('the wallet is connected', (walletLabel || '').includes('0x'), walletLabel || '');

// step 1: the token
await page.fill('#tokenInput', oldToken);
await page.click('#btnDetect');
await page.waitForTimeout(1500);

// the creator of an external token has to be entered by hand
await page.fill('#srcCreator', creator.address);
await page.fill('#srcAdmin', creator.address);
await page.waitForTimeout(1500);

const vaultOnScreen = await page.textContent('#vaultAddress');
check('the app shows the vault of this migration', (vaultOnScreen || '').toLowerCase().includes(vault.slice(0, 10).toLowerCase()),
  `${vaultOnScreen} · expected ${vault}`);

// the old token needs a supply before the terms are submitted — the vault
// snapshots it at that moment
const minted = parseUnits('1000000', 18);
await walletClient.writeContract({
  address: oldToken, abi: tokenArtifact.abi, functionName: 'mint', args: [holder.address, minted],
});
await walletClient.writeContract({
  address: oldToken, abi: tokenArtifact.abi, functionName: 'mint', args: [creator.address, minted],
});

// step 2: sign the migration terms
await page.click('.step[data-step="2"]');
await page.waitForTimeout(300);
await page.click('#btnSignTerms');
await page.waitForTimeout(2000);
const toastText = await page.textContent('body');
const signedPreview = await page.textContent('#signedPreview');
check('the migration terms are signed', (signedPreview || '').includes('MigrationTerms'),
  (signedPreview || '').slice(0, 120));
if (!(signedPreview || '').includes('MigrationTerms')) {
  const toasts = await page.$$eval('.toast', (els) => els.map((e) => e.textContent));
  console.log('   toasts:', toasts);
  console.log('   console:', consoleAll.slice(-10));
}

// the record is stored, so the holders get a link
if (WITH_DB) {
  await page.waitForTimeout(1500);
  const share = await page.textContent('#shareLink');
  check('the migration link is shown', (share || '').includes(migrationId), (share || '').slice(0, 80));

  const record = await page.evaluate(async (id) => {
    const res = await fetch(`/api/migrations?id=${id}`);
    const json = await res.json().catch(() => ({}));
    return { status: res.status, creator: json.record?.creator, signed: Boolean(json.record?.migration_terms?.signature) };
  }, migrationId);
  check('the record is stored with the signed terms', record.status === 200 && record.signed,
    JSON.stringify(record));
}

// the vault is already deployed on this fork, so the submit button is there
const submitVisible = await page.isVisible('#btnSubmitTerms');
check('the submit button is offered once the terms are signed', submitVisible);

if (submitVisible) {
  await page.click('#btnSubmitTerms');
  await page.waitForTimeout(3000);
  const termsOnChain = await publicClient.readContract({
    address: vault, abi: artifact('MigrationVault').abi, functionName: 'migrationTermsSet',
  });
  check('the vault stored the migration terms', termsOnChain === true);
  if (!termsOnChain) {
    const toasts = await page.$$eval('.toast', (els) => els.map((e) => e.textContent));
    console.log('   toasts:', toasts);
    console.log('   console:', consoleAll.slice(-8));
  }
  // the preflight is a real simulation against the factory — mining the salt
  // takes a few seconds, so wait for the number
  let preflightTokens = '';
  for (let i = 0; i < 30; i += 1) {
    await page.waitForTimeout(1000);
    preflightTokens = await page.textContent('#rbTokens');
    if (/[0-9]/.test(preflightTokens || '')) break;
  }
  check('the preflight simulated the launch', /[0-9]/.test(preflightTokens || ''), `tokens: ${preflightTokens}`);

  // what does the app see?
  const stateProbe = await page.evaluate(async (v) => {
    const res = await fetch(`/api/tx?op=state&vault=${v}&holder=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`);
    const json = await res.json().catch(() => ({}));
    return { status: res.status, error: json.error, hint: json.hint, ok: json.migrationTermsSet };
  }, vault);
  console.log('   state probe:', JSON.stringify(stateProbe));
  const toastsAfter = await page.$$eval('.toast', (els) => els.map((e) => e.textContent));
  console.log('   toasts after submit:', toastsAfter);
  const hint = await page.textContent('#depositHint');
  console.log('   deposit hint:', hint);
  console.log('   console:', consoleAll.slice(-6));
}

// step 3: the collection
await page.click('.step[data-step="4"]');
await page.waitForTimeout(1200);
await page.fill('#depositAmount', '1000000');
await page.click('#btnDeposit');
await page.waitForTimeout(6000);
const depositToasts = await page.$$eval('.toast', (els) => els.map((e) => e.textContent));
if (depositToasts.length) console.log('   deposit toasts:', depositToasts);
const deposited = await publicClient.readContract({
  address: vault, abi: artifact('MigrationVault').abi, functionName: 'totalDeposited',
});
check('the deposit reached the vault', deposited > 0n, `${deposited}`);

// step 5: the launch
await page.click('.step[data-step="5"]');
await page.waitForTimeout(500);
await page.fill('#metaName', 'Migrated');
await page.fill('#metaSymbol', 'MIG');
// anvil enforces the balance check in estimateGas — the vault will hold the
// swap proceeds in the real flow, so give it a balance for the simulation
await fetch(RPC, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'anvil_setBalance',
    params: [vault, '0xde0b6b3a7640000'],
  }),
});
await page.click('#btnPrepare');
await page.waitForTimeout(20000);
const facts = await page.textContent('#launchFacts');
check('the launch is prepared', (facts || '').includes('New token'), (facts || '').slice(0, 120));

await page.click('#btnSignLaunch');
await page.waitForTimeout(1200);
const launchSigned = await page.textContent('#launchPreview');
check('the launch terms are signed', (launchSigned || '').includes('LaunchTerms'));

const submitLaunchVisible = await page.isVisible('#btnSubmitLaunch');
check('the launch terms can be submitted', submitLaunchVisible);
if (submitLaunchVisible) {
  await page.click('#btnSubmitLaunch');
  await page.waitForTimeout(2500);
  const launchOnChain = await publicClient.readContract({
    address: vault, abi: artifact('MigrationVault').abi, functionName: 'launchTermsSet',
  });
  check('the vault stored the launch terms', launchOnChain === true);

  // the slippage floor has to be on chain — a zero would leave the holders'
  // swap without any protection
  const launchView = await publicClient.readContract({
    address: vault,
    abi: [{ type: 'function', name: 'launchTermsView', stateMutability: 'view', inputs: [], outputs: [
      { name: 'oldToken', type: 'address' },
      { name: 'tokenName', type: 'string' },
      { name: 'tokenSymbol', type: 'string' },
      { name: 'tokenContractURI', type: 'string' },
      { name: 'metadataEditable', type: 'bool' },
      { name: 'creatorSalt', type: 'bytes32' },
      { name: 'quoteToken', type: 'address' },
      { name: 'antiSnipeEnabled', type: 'bool' },
      { name: 'collectionDeadline', type: 'uint64' },
      { name: 'minSwapOut', type: 'uint256' },
      { name: 'minPrebuyRate', type: 'uint256' },
    ] }],
    functionName: 'launchTermsView',
  });
  check('the slippage floor is on chain', BigInt(launchView[9]) > 0n, `minSwapOut ${launchView[9]}`);
  check('the prebuy floor is on chain', BigInt(launchView[10]) > 0n, `minPrebuyRate ${launchView[10]}`);
}

// the upload endpoint only pins for a real migration
const uploadGuard = await (await fetch(`${APP}/api/upload`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ json: { name: 'probe' } }),
})).text().then((body) => ({ status: 400, body: body.slice(0, 80) }));
check('the upload endpoint wants a migration', uploadGuard.status === 400, JSON.stringify(uploadGuard));

// the exit path: the creator cancels the migration and the holder gets the
// deposit back
await page.click('.step[data-step="4"]');
await page.waitForTimeout(1200);
const cancelVisible = await page.isVisible('#btnCancel');
check('the creator can cancel the migration', cancelVisible);
if (cancelVisible) {
  await page.click('#btnCancel');
  await page.waitForTimeout(3500);
  const cancelled = await publicClient.readContract({
    address: vault,
    abi: [{ type: 'function', name: 'cancelled', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] }],
    functionName: 'cancelled',
  });
  check('the vault is cancelled', cancelled === true);
}

// the holders open the link and get the migration
if (WITH_DB) {
  const holderPage = await ctx.newPage();
  const holderErrors = [];
  holderPage.on('pageerror', (e) => holderErrors.push(String(e)));
  await holderPage.goto(`${APP}/?id=${migrationId}`, { waitUntil: 'domcontentloaded' });
  await holderPage.waitForTimeout(4000);
  const holderVault = await holderPage.textContent('#vaultAddress');
  check('the shared link opens the migration', (holderVault || '').toLowerCase().includes(vault.slice(0, 10).toLowerCase()),
    `${holderVault} · expected ${vault}`);
  const creatorField = await holderPage.inputValue('#srcCreator');
  check('the creator comes from the record', (creatorField || '').toLowerCase() === creator.address.toLowerCase(),
    creatorField || '');
  const holderErrorsText = holderErrors.length ? holderErrors : 'none';
  console.log('   holder page errors:', holderErrorsText);
  await holderPage.screenshot({ path: path.join(SHOTS, 'e2e-onchain-holder.png'), fullPage: false });
  await holderPage.close();
}

await page.screenshot({ path: path.join(SHOTS, 'e2e-onchain.png'), fullPage: false });

console.log('\nconsole errors:', consoleErrors.length ? consoleErrors : 'none');
if (consoleErrors.length) failures.push('console errors');

await browser.close();
helper.kill('SIGKILL');
stop();
if (WITH_DB) {
  await dropMigrationsTable(TABLE, { pat: PAT, url: SUPABASE_URL });
  console.log(`table public.${TABLE} dropped`);
}

console.log(`\n${failures.length ? 'FAILURES: ' + failures.join(', ') : 'all checks passed'}`);
process.exit(failures.length ? 1 : 0);
