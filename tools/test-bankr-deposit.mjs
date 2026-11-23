/**
 * The deposit path against the real Bankr/Doppler token, on a fork of Base.
 *
 * The question: does the token take a cut on transfer? The vault refuses a
 * fee-on-transfer token, so if it does, the migration cannot start at all.
 *
 *   node tools/test-bankr-deposit.mjs
 */
import { createPublicClient, createWalletClient, http, keccak256, encodeAbiParameters, encodeFunctionData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { readFileSync } from 'node:fs';

const RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';
const FACTORY = process.env.VAULT_FACTORY_ADDRESS || '0xd468D68D693D46FcA0CE54055cE712cb5D8E82f1';
const TOKEN = process.env.TEST_TOKEN || '0x9f81d8Ec693F00f66Eb82a6e6170d8708F645BA3';
/** The address that holds the tokens after the launch. */
const HOLDER = process.env.TEST_HOLDER || '0x660eAaEdEBc968f8f3694354FA8EC0b4c5Ba8D12';

const client = createPublicClient({ chain: base, transport: http(RPC) });

const vaultAbi = JSON.parse(readFileSync(new URL('../packages/contracts/out/MigrationVault.sol/MigrationVault.json', import.meta.url))).abi;
const factoryAbi = JSON.parse(readFileSync(new URL('../packages/contracts/out/VaultFactory.sol/VaultFactory.json', import.meta.url))).abi;
const erc20Abi = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 's', type: 'address' }, { name: 'v', type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ name: 't', type: 'address' }, { name: 'v', type: 'uint256' }], outputs: [{ type: 'bool' }] },
];

const account = privateKeyToAccount('0x' + '11'.repeat(32));
const wallet = createWalletClient({ account, chain: base, transport: http(RPC) });

const MIGRATION_TERMS = [
  { name: 'oldToken', type: 'address' },
  { name: 'taxBps', type: 'uint16' },
  { name: 'feeSlotRecipient', type: 'address' },
  { name: 'feeSlotAdmin', type: 'address' },
  { name: 'minSupplyBps', type: 'uint16' },
  { name: 'collectionDeadline', type: 'uint64' },
];
const TYPES = {
  MigrationTerms: MIGRATION_TERMS,
};
const domain = (vault) => ({
  name: 'Clankenized', version: '1', chainId: 8453, verifyingContract: vault,
});

/** the migration id — the CREATE2 salt */
const id = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [TOKEN, 0n]));

// the fork copies the real balances — our test accounts have none
await client.request({ method: 'anvil_setBalance', params: [account.address, '0xde0b6b3a7640000'] });
await client.request({ method: 'anvil_setBalance', params: [HOLDER, '0xde0b6b3a7640000'] });

console.log('token       :', TOKEN);
console.log('holder      :', HOLDER);
console.log('migration id:', id);

// 1. the vault
const vault = await client.readContract({
  address: FACTORY, abi: factoryAbi, functionName: 'predictMigration', args: [id],
});
console.log('vault       :', vault);

// 2. deploy it (skip when it is already there)
const existing = await client.readContract({
  address: FACTORY, abi: factoryAbi, functionName: 'migrationVault', args: [id],
});
if (existing === '0x0000000000000000000000000000000000000000') {
  const deployHash = await wallet.writeContract({
    address: FACTORY, abi: factoryAbi, functionName: 'deployMigration', args: [id],
  });
  await client.waitForTransactionReceipt({ hash: deployHash });
  console.log('deployed    :', deployHash.slice(0, 12));
} else {
  console.log('deployed    : already there');
}

// 3. the migration terms, signed by the test creator
const terms = {
  oldToken: TOKEN,
  taxBps: 150,
  feeSlotRecipient: account.address,
  feeSlotAdmin: account.address,
  minSupplyBps: 100,
  collectionDeadline: Math.floor(Date.now() / 1000) + 86400,
};
const signature = await account.signTypedData({
  domain: domain(vault),
  types: TYPES,
  primaryType: 'MigrationTerms',
  message: terms,
});
const alreadySet = await client.readContract({
  address: vault, abi: vaultAbi, functionName: 'migrationTermsSet',
});
if (!alreadySet) {
  const submitHash = await wallet.writeContract({
    address: vault, abi: vaultAbi, functionName: 'submitMigrationTerms', args: [terms, signature],
  });
  await client.waitForTransactionReceipt({ hash: submitHash });
  console.log('terms       :', submitHash.slice(0, 12));
} else {
  console.log('terms       : already set');
}

// 4. the holder deposits — impersonate them
await client.request({ method: 'anvil_impersonateAccount', params: [HOLDER] });
const holderClient = createWalletClient({ account: HOLDER, chain: base, transport: http(RPC) });

const balance = await client.readContract({ address: TOKEN, abi: erc20Abi, functionName: 'balanceOf', args: [HOLDER] });
console.log('holder has  :', balance.toString());

const amount = balance / 10n;
const send = async (to, data) => {
  const hash = await client.request({
    method: 'eth_sendTransaction',
    params: [{ from: HOLDER, to, data, gas: '0x1c9c380' }],
  });
  return client.waitForTransactionReceipt({ hash, timeout: 60_000 });
};

await send(TOKEN, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [vault, amount] }));
console.log('approved    :', amount.toString());

const before = await client.readContract({ address: TOKEN, abi: erc20Abi, functionName: 'balanceOf', args: [vault] });
try {
  const receipt = await send(vault, encodeFunctionData({ abi: vaultAbi, functionName: 'deposit', args: [amount] }));
  const depositHash = receipt.transactionHash;
  const after = await client.readContract({ address: TOKEN, abi: erc20Abi, functionName: 'balanceOf', args: [vault] });
  const deposited = await client.readContract({ address: vault, abi: vaultAbi, functionName: 'totalDeposited' });
  console.log('\nDEPOSIT OK');
  console.log('  asked for      :', amount.toString());
  console.log('  the vault got  :', (after - before).toString());
  console.log('  totalDeposited :', deposited.toString());
  console.log('  fee taken      :', (amount - (after - before)).toString());
  console.log('  status         :', receipt.status);
} catch (error) {
  console.log('\nDEPOSIT FAILED');
  console.log('  ', String(error.shortMessage || error.message).slice(0, 400));
  const data = error?.cause?.data || error?.data;
  if (data) console.log('  data:', String(data).slice(0, 120));
}
