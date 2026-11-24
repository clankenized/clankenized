/**
 * Verifies that the signatures the frontend produces (viem / EIP-712, using the
 * very struct from apps/web/terms.js) are accepted by the deployed contract.
 *
 *   1. the EIP-712 digest from viem == the digest the vault computes
 *   2. a migration terms signature signed by viem is accepted
 *   3. a launch terms signature signed by viem is accepted
 *
 * Run against a local anvil:
 *   anvil --port 8545 &
 *   node packages/contracts/scripts/verify-frontend-signatures.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createWalletClient, http, parseAbi, parseUnits,
  hashTypedData, defineChain, zeroAddress, encodeAbiParameters,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { typesFor, domain as frontendDomain, setVaultAddress } from '../../../apps/web/terms.js';
import { ACTIONS } from '../../../api/tx.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';

/**
 * The frontend signs for Base (chainId 8453), so the check has to run on a
 * Base fork — start anvil with `anvil --fork-url $BASE_RPC_URL`.
 */
const chain = defineChain({
  id: Number(process.env.CHAIN_ID || 8453),
  name: 'base-fork',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

const creator = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const holder = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');

const artifact = (name, file = name) => JSON.parse(
  fs.readFileSync(path.join(ROOT, 'out', `${file}.sol`, `${name}.json`), 'utf8'),
);

const vaultArtifact = artifact('MigrationVault');
const factoryArtifactV = artifact('VaultFactory');
const tokenArtifact = artifact('MockERC20', 'MockTokens');
const factoryArtifact = artifact('MockClankerFactory', 'MockClanker');
const executorArtifact = artifact('MockSwapExecutor', 'MockClanker');

const publicClient = createPublicClient({ chain, transport: http(RPC) });
const walletClient = createWalletClient({ chain, transport: http(RPC), account: creator });

const deploy = async (art, args = []) => {
  const hash = await walletClient.deployContract({
    abi: art.abi,
    bytecode: art.bytecode.object,
    args,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  return receipt.contractAddress;
};

const failures = [];
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'OK  ' : 'FAIL'}  ${label}${extra ? ' — ' + extra : ''}`);
  if (!ok) failures.push(label);
};

/* ── deploy ──────────────────────────────────────────────────────────── */
const factory = await deploy(factoryArtifact);
const executor = await deploy(executorArtifact);
const vaultFactory = await deploy(factoryArtifactV, [factory, executor, creator.address, 100, creator.address]);
// /api/tx only builds an approval for a vault of the configured factory
process.env.VAULT_FACTORY_ADDRESS = vaultFactory;

// one vault per migration, deployed with CREATE2 through the factory
const migrationId = '0x' + '11'.repeat(32);
const predicted = await publicClient.readContract({
  address: vaultFactory, abi: factoryArtifactV.abi, functionName: 'predictMigration', args: [migrationId],
});
const deployHash = await walletClient.writeContract({
  address: vaultFactory, abi: factoryArtifactV.abi, functionName: 'deployMigration', args: [migrationId],
});
await publicClient.waitForTransactionReceipt({ hash: deployHash });
const vault = await publicClient.readContract({
  address: vaultFactory, abi: factoryArtifactV.abi, functionName: 'migrationVault', args: [migrationId],
});

const oldToken = await deploy(tokenArtifact);
console.log(`vault       ${vault}\nvaultFactory ${vaultFactory}\nclanker     ${factory}\nexecutor    ${executor}\noldToken    ${oldToken}\n`);

check('the predicted vault address is the deployed one', predicted.toLowerCase() === vault.toLowerCase(),
  `${predicted}`);

const vaultAbi = vaultArtifact.abi;
const tokenAbi = tokenArtifact.abi;

/* ── 1. the digests have to match ────────────────────────────────────── */
const deadline = String(Math.floor(Date.now() / 1000) + 86400);
const migrationTerms = {
  oldToken,
  taxBps: 150,
  feeSlotRecipient: creator.address,
  feeSlotAdmin: holder.address,
  minSupplyBps: 1000,
  collectionDeadline: deadline,
};
// the launch buy route the vault accepts: one hop, native ETH into the
// launch pool of the token that is about to be created
const ROUTE = [{ type: 'tuple[]', components: [
  { name: 'swapType', type: 'uint8' }, { name: 'tokenIn', type: 'address' },
  { name: 'tokenOut', type: 'address' }, { name: 'poolAddress', type: 'address' },
  { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' },
  { name: 'hooks', type: 'address' }, { name: 'hookData', type: 'bytes' }] }];

const mockToken = await publicClient.readContract({
  address: factory, abi: factoryArtifact.abi, functionName: 'newToken',
});
const mockHook = await publicClient.readContract({
  address: factory, abi: factoryArtifact.abi, functionName: 'hookContract',
});
const mockTickSpacing = await publicClient.readContract({
  address: factory, abi: factoryArtifact.abi, functionName: 'tickSpacing',
});
const launchRoute = encodeAbiParameters(ROUTE, [[
  { swapType: 2, tokenIn: zeroAddress, tokenOut: mockToken, poolAddress: zeroAddress,
    fee: 0, tickSpacing: mockTickSpacing, hooks: mockHook, hookData: '0x' },
]]);

const launchTerms = {
  oldToken,
  tokenName: 'Migrated',
  tokenSymbol: 'MIG',
  tokenContractURI: 'ipfs://Qm-test',
  metadataEditable: true,
  metadataKeys: ['description'],
  metadataValues: ['migrated token'],
  creatorSalt: '0x' + '11'.repeat(32),
  quoteToken: zeroAddress,
  antiSnipeEnabled: false,
  collectionDeadline: deadline,
  routeData: launchRoute,
  minSwapOut: '1',
  minPrebuyRate: '1',
};

// the frontend builds its own domain — the script uses the very same one
setVaultAddress(vault);
const domain = frontendDomain();
const types = typesFor('MigrationTerms');

check('the frontend domain matches', domain.verifyingContract.toLowerCase() === vault.toLowerCase()
  && domain.chainId === chain.id && domain.name === 'Clankenized' && domain.version === '1',
`${JSON.stringify(domain)}`);

const migrationDigest = hashTypedData({ domain, types, primaryType: 'MigrationTerms', message: migrationTerms });
const launchDigest = hashTypedData({ domain, types: typesFor('LaunchTerms'), primaryType: 'LaunchTerms', message: launchTerms });

const onChainMigration = await publicClient.readContract({
  address: vault, abi: vaultAbi, functionName: 'migrationTermsDigest', args: [migrationTerms],
});
const onChainLaunch = await publicClient.readContract({
  address: vault, abi: vaultAbi, functionName: 'launchTermsDigest', args: [launchTerms],
});

check('migration terms digest matches', migrationDigest === onChainMigration, `${migrationDigest}`);
check('launch terms digest matches', launchDigest === onChainLaunch, `${launchDigest}`);

/* ── 2. the migration terms signature is accepted ────────────────────── */
// the old token has to exist before the terms are submitted — the vault
// snapshots its supply at that moment
const minted = parseUnits('1000000', 18);
await walletClient.writeContract({
  address: oldToken, abi: tokenAbi, functionName: 'mint', args: [holder.address, minted],
});

const migrationSignature = await creator.signTypedData({
  domain, types, primaryType: 'MigrationTerms', message: migrationTerms,
});

// the exact calldata the frontend gets from /api/tx — the payload shape is
// the one the browser sends (the numbers arrive as strings)
const submitTermsTx = await ACTIONS.submitMigrationTerms({
  vault,
  terms: {
    oldToken: migrationTerms.oldToken,
    taxBps: String(migrationTerms.taxBps),
    feeSlotRecipient: migrationTerms.feeSlotRecipient,
    feeSlotAdmin: migrationTerms.feeSlotAdmin,
    minSupplyBps: String(migrationTerms.minSupplyBps),
    collectionDeadline: String(migrationTerms.collectionDeadline),
  },
  signature: migrationSignature,
});
const submitTerms = await walletClient.sendTransaction({
  to: submitTermsTx.to, data: submitTermsTx.data, value: BigInt(submitTermsTx.value),
});
await publicClient.waitForTransactionReceipt({ hash: submitTerms });
const stored = await publicClient.readContract({ address: vault, abi: vaultAbi, functionName: 'migrationTerms' });
check(
  'the vault stored the migration terms (calldata from /api/tx)',
  Number(stored[1]) === 150 && stored[2].toLowerCase() === creator.address.toLowerCase(),
  `taxBps=${stored[1]} creator=${stored[2]}`,
);

/* ── 3. the launch terms signature is accepted ───────────────────────── */
const holderClient = createWalletClient({ chain, transport: http(RPC), account: holder });
// the holder deposits the way a real holder would: approve, then deposit()
// both through the calldata /api/tx builds
const approveTx = await ACTIONS.approve({ token: oldToken, spender: vault, amount: minted.toString() });
await holderClient.sendTransaction({ to: approveTx.to, data: approveTx.data, value: BigInt(approveTx.value) });

const depositTx = await ACTIONS.deposit({ vault, amount: minted.toString() });
const depositHash = await holderClient.sendTransaction({
  to: depositTx.to, data: depositTx.data, value: BigInt(depositTx.value),
});
await publicClient.waitForTransactionReceipt({ hash: depositHash });
const status = await publicClient.readContract({ address: vault, abi: vaultAbi, functionName: 'depositStatus' });
check('the deposit reached the minimum', status[2] === true, `deposited=${status[0]} required=${status[1]}`);

const launchSignature = await creator.signTypedData({
  domain, types: typesFor('LaunchTerms'), primaryType: 'LaunchTerms', message: launchTerms,
});
let launchAccepted = true;
try {
  const submitLaunchTx = await ACTIONS.submitLaunchTerms({
    vault,
    terms: {
      oldToken: launchTerms.oldToken,
      tokenName: launchTerms.tokenName,
      tokenSymbol: launchTerms.tokenSymbol,
      tokenContractURI: launchTerms.tokenContractURI,
      metadataEditable: launchTerms.metadataEditable,
      metadataKeys: launchTerms.metadataKeys,
      metadataValues: launchTerms.metadataValues,
      creatorSalt: launchTerms.creatorSalt,
      quoteToken: launchTerms.quoteToken,
      antiSnipeEnabled: launchTerms.antiSnipeEnabled,
      collectionDeadline: String(launchTerms.collectionDeadline),
      routeData: launchTerms.routeData,
      minSwapOut: String(launchTerms.minSwapOut),
      minPrebuyRate: String(launchTerms.minPrebuyRate),
    },
    signature: launchSignature,
  });
  const submitLaunch = await walletClient.sendTransaction({
    to: submitLaunchTx.to, data: submitLaunchTx.data, value: BigInt(submitLaunchTx.value),
  });
  await publicClient.waitForTransactionReceipt({ hash: submitLaunch });
} catch (error) {
  launchAccepted = false;
  console.log('   submitLaunchTerms failed:', error.shortMessage || error.message);
}
check('the launch terms signature is accepted (calldata from /api/tx)', launchAccepted);

console.log(`\n${failures.length ? 'FAILURES: ' + failures.join(', ') : 'all checks passed'}`);
process.exit(failures.length ? 1 : 0);
