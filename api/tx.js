/**
 * The contract gateway — everything the frontend needs to talk to the
 * MigrationVault and the VaultFactory.
 *
 * The browser never encodes calldata itself: it asks this endpoint for the
 * unsigned transaction and hands it to the wallet. That keeps one implementation
 * of the ABI (here, with viem) and lets the same code build the transactions
 * for the tests.
 *
 * GET  /api/tx?op=migration&oldToken=0x…&attempt=0
 *      → { id, vault, deployed, factory }
 *      The migration id is the CREATE2 salt, so the vault address is known
 *      before anything is deployed.
 *
 * GET  /api/tx?op=state&vault=0x…&holder=0x…
 *      → the vault state: the terms, the collection, the launch, the claim
 *
 * GET  /api/tx?op=balance&token=0x…&holder=0x…
 *      → { balance, decimals, symbol }
 *
 * POST /api/tx   { action, … }
 *      → { to, data, value } — the unsigned transaction for the wallet
 */
import {
  createPublicClient, http, isAddress, isHex, keccak256, encodeAbiParameters,
  encodeFunctionData, formatUnits, zeroAddress,
} from 'viem';
import { base } from 'viem/chains';

const RPC = process.env.BASE_RPC_URL || process.env.RPC || 'https://base-rpc.publicnode.com';
const client = createPublicClient({ chain: base, transport: http(RPC) });

/* ── the ABIs ─────────────────────────────────────────────────────────── */

const MIGRATION_TERMS = [
  { name: 'oldToken', type: 'address' },
  { name: 'taxBps', type: 'uint16' },
  { name: 'feeSlotRecipient', type: 'address' },
  { name: 'feeSlotAdmin', type: 'address' },
  { name: 'minSupplyBps', type: 'uint16' },
  { name: 'collectionDeadline', type: 'uint64' },
];

const LAUNCH_TERMS = [
  { name: 'oldToken', type: 'address' },
  { name: 'tokenName', type: 'string' },
  { name: 'tokenSymbol', type: 'string' },
  { name: 'tokenContractURI', type: 'string' },
  { name: 'metadataEditable', type: 'bool' },
  { name: 'metadataKeys', type: 'string[]' },
  { name: 'metadataValues', type: 'string[]' },
  { name: 'creatorSalt', type: 'bytes32' },
  { name: 'quoteToken', type: 'address' },
  { name: 'antiSnipeEnabled', type: 'bool' },
  { name: 'collectionDeadline', type: 'uint64' },
  { name: 'routeData', type: 'bytes' },
  { name: 'minSwapOut', type: 'uint256' },
  { name: 'minPrebuyRate', type: 'uint256' },
];

const VAULT_ABI = [
  { type: 'function', name: 'migrationId', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'deployer', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'clankerFactory', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'swapExecutor', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'swapOperator', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'commissionRecipient', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'commissionBps', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint16' }] },
  { type: 'function', name: 'migrationTermsSet', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'launchTermsSet', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'executed', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'cancelled', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'routePrepared', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'totalDeposited', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'minCollected', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'supplySnapshot', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'totalDistributed', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'totalClaimed', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'newToken', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'poolId', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'deposits', stateMutability: 'view', inputs: [{ name: '', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'claimed', stateMutability: 'view', inputs: [{ name: '', type: 'address' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'depositStatus', stateMutability: 'view', inputs: [], outputs: [
    { name: 'deposited', type: 'uint256' },
    { name: 'required', type: 'uint256' },
    { name: 'met', type: 'bool' },
    { name: 'deadline', type: 'uint256' },
  ] },
  { type: 'function', name: 'claimable', stateMutability: 'view', inputs: [{ name: 'holder', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'migrationTerms', stateMutability: 'view', inputs: [], outputs: [
    { name: 'oldToken', type: 'address' },
    { name: 'taxBps', type: 'uint16' },
    { name: 'feeSlotRecipient', type: 'address' },
    { name: 'feeSlotAdmin', type: 'address' },
    { name: 'minSupplyBps', type: 'uint16' },
    { name: 'collectionDeadline', type: 'uint64' },
  ] },
  { type: 'function', name: 'launchTermsView', stateMutability: 'view', inputs: [], outputs: [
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
  ] },
  { type: 'function', name: 'submitMigrationTerms', stateMutability: 'nonpayable', inputs: [
    { name: 'terms', type: 'tuple', components: MIGRATION_TERMS },
    { name: 'signature', type: 'bytes' },
  ], outputs: [] },
  { type: 'function', name: 'submitLaunchTerms', stateMutability: 'nonpayable', inputs: [
    { name: 'terms', type: 'tuple', components: LAUNCH_TERMS },
    { name: 'signature', type: 'bytes' },
  ], outputs: [] },
  { type: 'function', name: 'deposit', stateMutability: 'nonpayable', inputs: [{ name: 'amount', type: 'uint256' }], outputs: [] },
  { type: 'function', name: 'claim', stateMutability: 'nonpayable', inputs: [], outputs: [] },
  { type: 'function', name: 'refund', stateMutability: 'nonpayable', inputs: [], outputs: [] },
  { type: 'function', name: 'cancel', stateMutability: 'nonpayable', inputs: [], outputs: [] },
  { type: 'function', name: 'sweepEth', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }], outputs: [] },
  { type: 'function', name: 'setRewardRecipient', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }], outputs: [] },
  { type: 'function', name: 'setRewardAdmin', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }], outputs: [] },
  { type: 'function', name: 'prepareSwap', stateMutability: 'nonpayable', inputs: [
    { name: 'routeData', type: 'bytes' },
    { name: 'validUntil', type: 'uint256' },
  ], outputs: [] },
  { type: 'function', name: 'execute', stateMutability: 'payable', inputs: [], outputs: [] },
  { type: 'function', name: 'proposeCreatorRightsTransfer', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }], outputs: [] },
  { type: 'function', name: 'setCreatorFeeRecipient', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }], outputs: [] },
];

const FACTORY_ABI = [
  { type: 'function', name: 'predictMigration', stateMutability: 'view', inputs: [{ name: 'id', type: 'bytes32' }], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'migrationVault', stateMutability: 'view', inputs: [{ name: 'id', type: 'bytes32' }], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'isMigrationVault', stateMutability: 'view', inputs: [
    { name: 'id', type: 'bytes32' },
    { name: 'vault', type: 'address' },
  ], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'deployMigration', stateMutability: 'nonpayable', inputs: [{ name: 'id', type: 'bytes32' }], outputs: [{ type: 'address' }] },
];

const CLANKER_FACTORY_ABI = [
  { type: 'function', name: 'acceptCreatorRightsTransfer', stateMutability: 'nonpayable', inputs: [{ name: 'token', type: 'address' }], outputs: [] },
  { type: 'function', name: 'creatorRights', stateMutability: 'view', inputs: [{ name: 'token', type: 'address' }], outputs: [{
    name: 'rights', type: 'tuple', components: [
      { name: 'originalCreator', type: 'address' },
      { name: 'currentCreator', type: 'address' },
      { name: 'pendingCreator', type: 'address' },
      { name: 'creatorFeeRecipient', type: 'address' },
      { name: 'poolId', type: 'bytes32' },
      { name: 'metadataEditable', type: 'bool' },
    ],
  }] },
];

const ERC20_ABI = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [
    { name: 'spender', type: 'address' },
    { name: 'amount', type: 'uint256' },
  ], outputs: [{ type: 'bool' }] },
];

/* ── helpers ──────────────────────────────────────────────────────────── */

const factoryAddress = () => String(process.env.VAULT_FACTORY_ADDRESS || '').trim();
const isBytes32 = (v) => /^0x[0-9a-fA-F]{64}$/.test(String(v || ''));

/**
 * The migration id — the CREATE2 salt.
 * `keccak256(abi.encode(oldToken, attempt))`, so the same token can be
 * migrated again with a different attempt number.
 */
export function migrationIdFor(oldToken, attempt = 0) {
  return keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }],
    [oldToken, BigInt(attempt)],
  ));
}

/** The struct of the signed terms, in the order the contract expects. */
function migrationTermsStruct(message) {
  return {
    oldToken: message.oldToken,
    taxBps: Number(message.taxBps),
    feeSlotRecipient: message.feeSlotRecipient,
    feeSlotAdmin: message.feeSlotAdmin,
    minSupplyBps: Number(message.minSupplyBps),
    collectionDeadline: BigInt(message.collectionDeadline),
  };
}

function launchTermsStruct(message) {
  return {
    oldToken: message.oldToken,
    tokenName: message.tokenName,
    tokenSymbol: message.tokenSymbol,
    tokenContractURI: message.tokenContractURI || '',
    metadataEditable: Boolean(message.metadataEditable),
    metadataKeys: message.metadataKeys || [],
    metadataValues: message.metadataValues || [],
    creatorSalt: message.creatorSalt,
    quoteToken: message.quoteToken,
    antiSnipeEnabled: Boolean(message.antiSnipeEnabled),
    collectionDeadline: BigInt(message.collectionDeadline),
    routeData: message.routeData && message.routeData !== '0x' ? message.routeData : '0x',
    minSwapOut: BigInt(message.minSwapOut || 0),
    minPrebuyRate: BigInt(message.minPrebuyRate || 0),
  };
}

/* ── reads ────────────────────────────────────────────────────────────── */

async function readMigration(oldToken, attempt) {
  const factory = factoryAddress();
  if (!isAddress(factory)) {
    const error = new Error('no vault factory configured');
    error.status = 501;
    error.hint = 'set VAULT_FACTORY_ADDRESS in the Vercel environment variables';
    throw error;
  }
  const id = migrationIdFor(oldToken, attempt);
  const [predicted, deployed] = await Promise.all([
    client.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'predictMigration', args: [id] }),
    client.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'migrationVault', args: [id] }),
  ]);
  return {
    id,
    factory,
    vault: predicted,
    deployed: deployed !== zeroAddress && deployed.toLowerCase() === predicted.toLowerCase(),
    attempt: Number(attempt),
    oldToken,
  };
}

async function readState(vault, holder) {
  const read = (functionName, args) =>
    client.readContract({ address: vault, abi: VAULT_ABI, functionName, args: args || [] });

  // a vault that is not deployed yet has no code — the reads would all fail
  const code = await client.getCode({ address: vault });
  if (!code || code === '0x') {
    return {
      vault,
      deployed: false,
      migrationTermsSet: false,
      launchTermsSet: false,
      executed: false,
      cancelled: false,
      routePrepared: false,
      totalDeposited: '0',
      minCollected: '0',
      supplySnapshot: '0',
      totalDistributed: '0',
      totalClaimed: '0',
      newToken: zeroAddress,
      poolId: '0x' + '00'.repeat(32),
      deposited: '0',
      required: '0',
      minimumMet: false,
      deadline: '0',
      commissionRecipient: zeroAddress,
      commissionBps: 0,
      swapOperator: zeroAddress,
      swapExecutor: zeroAddress,
      clankerFactory: zeroAddress,
      oldToken: zeroAddress,
      decimals: 18,
      symbol: '',
      holder: holder ? { address: holder, deposit: '0', balance: '0', claimable: '0', claimed: false } : null,
      migrationTerms: null,
      launchTerms: null,
    };
  }

  const [
    migrationId, migrationTermsSet, launchTermsSet, executed, cancelled, routePrepared,
    totalDeposited, minCollected, supplySnapshot, totalDistributed, totalClaimed,
    newToken, poolId, depositStatus, claimable, migrationTerms, launchTerms,
    commissionRecipient, commissionBps, swapOperator, swapExecutor, clankerFactory,
  ] = await Promise.all([
    read('migrationId'),
    read('migrationTermsSet'),
    read('launchTermsSet'),
    read('executed'),
    read('cancelled'),
    read('routePrepared'),
    read('totalDeposited'),
    read('minCollected'),
    read('supplySnapshot'),
    read('totalDistributed'),
    read('totalClaimed'),
    read('newToken'),
    read('poolId'),
    read('depositStatus'),
    holder ? read('claimable', [holder]) : Promise.resolve(0n),
    read('migrationTerms'),
    read('launchTermsView'),
    read('commissionRecipient'),
    read('commissionBps'),
    read('swapOperator'),
    read('swapExecutor'),
    read('clankerFactory'),
  ]);

  const oldToken = migrationTerms[0];
  const hasToken = Boolean(oldToken) && oldToken !== zeroAddress;

  // the creator rights of the new token live in the Clanker factory
  let creatorRights = null;
  if (executed && newToken && newToken !== zeroAddress) {
    try {
      const rights = await client.readContract({
        address: clankerFactory,
        abi: CLANKER_FACTORY_ABI,
        functionName: 'creatorRights',
        args: [newToken],
      });
      creatorRights = {
        originalCreator: rights[0],
        currentCreator: rights[1],
        pendingCreator: rights[2],
        creatorFeeRecipient: rights[3],
      };
    } catch {
      creatorRights = null;
    }
  }
  const balance = holder && hasToken
    ? await client.readContract({ address: oldToken, abi: ERC20_ABI, functionName: 'balanceOf', args: [holder] })
    : 0n;
  const deposit = holder
    ? await client.readContract({ address: vault, abi: VAULT_ABI, functionName: 'deposits', args: [holder] })
    : 0n;
  const claimed = holder
    ? await client.readContract({ address: vault, abi: VAULT_ABI, functionName: 'claimed', args: [holder] })
    : false;

  let decimals = 18;
  let symbol = '';
  if (hasToken) {
    try {
      [decimals, symbol] = await Promise.all([
        client.readContract({ address: oldToken, abi: ERC20_ABI, functionName: 'decimals' }),
        client.readContract({ address: oldToken, abi: ERC20_ABI, functionName: 'symbol' }),
      ]);
    } catch {
      /* an exotic token without decimals/symbol — the defaults are fine */
    }
  }

  return {
    vault,
    deployed: true,
    migrationId,
    migrationTermsSet,
    launchTermsSet,
    executed,
    cancelled,
    routePrepared,
    totalDeposited: totalDeposited.toString(),
    minCollected: minCollected.toString(),
    supplySnapshot: supplySnapshot.toString(),
    totalDistributed: totalDistributed.toString(),
    totalClaimed: totalClaimed.toString(),
    newToken,
    poolId,
    deposited: depositStatus[0].toString(),
    required: depositStatus[1].toString(),
    minimumMet: depositStatus[2],
    deadline: depositStatus[3].toString(),
    commissionRecipient,
    commissionBps: Number(commissionBps),
    swapOperator,
    swapExecutor,
    clankerFactory,
    creatorRights,
    oldToken,
    decimals,
    symbol,
    holder: holder ? {
      address: holder,
      deposit: deposit.toString(),
      balance: balance.toString(),
      claimable: claimable.toString(),
      claimed,
    } : null,
    migrationTerms: migrationTerms[0] && migrationTerms[0] !== zeroAddress ? {
      oldToken: migrationTerms[0],
      taxBps: Number(migrationTerms[1]),
      feeSlotRecipient: migrationTerms[2],
      feeSlotAdmin: migrationTerms[3],
      minSupplyBps: Number(migrationTerms[4]),
      collectionDeadline: Number(migrationTerms[5]),
    } : null,
    launchTerms: launchTermsSet ? {
      oldToken: launchTerms[0],
      tokenName: launchTerms[1],
      tokenSymbol: launchTerms[2],
      tokenContractURI: launchTerms[3],
      metadataEditable: launchTerms[4],
      creatorSalt: launchTerms[5],
      quoteToken: launchTerms[6],
      antiSnipeEnabled: launchTerms[7],
      collectionDeadline: Number(launchTerms[8]),
      minSwapOut: launchTerms[9].toString(),
      minPrebuyRate: launchTerms[10].toString(),
    } : null,
  };
}

/* ── the transaction builder ──────────────────────────────────────────── */

const ACTIONS = {
  async deployMigration({ migrationId: id }) {
    if (!isBytes32(id)) throw badRequest('migrationId must be a bytes32');
    const factory = factoryAddress();
    if (!isAddress(factory)) {
      const error = new Error('no vault factory configured');
      error.status = 501;
      error.hint = 'set VAULT_FACTORY_ADDRESS in the Vercel environment variables';
      throw error;
    }
    return {
      to: factory,
      data: encodeFunctionData({ abi: FACTORY_ABI, functionName: 'deployMigration', args: [id] }),
      value: '0',
      label: 'Deploy the migration vault',
    };
  },

  async submitMigrationTerms({ vault, terms, signature }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    if (!terms) throw badRequest('terms are missing');
    if (!isHex(signature || '')) throw badRequest('signature must be hex');
    return {
      to: vault,
      data: encodeFunctionData({
        abi: VAULT_ABI,
        functionName: 'submitMigrationTerms',
        args: [migrationTermsStruct(terms), signature],
      }),
      value: '0',
      label: 'Submit the migration terms',
    };
  },

  async submitLaunchTerms({ vault, terms, signature }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    if (!terms) throw badRequest('terms are missing');
    if (!isHex(signature || '')) throw badRequest('signature must be hex');
    return {
      to: vault,
      data: encodeFunctionData({
        abi: VAULT_ABI,
        functionName: 'submitLaunchTerms',
        args: [launchTermsStruct(terms), signature],
      }),
      value: '0',
      label: 'Submit the launch terms',
    };
  },

  async approve({ token, spender, amount, from }) {
    if (!isAddress(token)) throw badRequest('token must be an address');
    if (!isAddress(spender)) throw badRequest('spender must be an address');
    // the spender has to be a migration vault of our factory — the endpoint
    // must not be an oracle for approvals to arbitrary contracts
    const factory = factoryAddress();
    if (!isAddress(factory)) {
      const error = new Error('no vault factory configured');
      error.status = 501;
      throw error;
    }
    const code = await client.getCode({ address: spender });
    if (!code || code === '0x') throw badRequest('the spender has no contract on Base');
    const deployer = await client.readContract({
      address: spender, abi: VAULT_ABI, functionName: 'deployer',
    });
    if (deployer.toLowerCase() !== factory.toLowerCase()) {
      throw badRequest('the spender has to be a migration vault of this factory');
    }
    // and the amount cannot be more than the holder has
    let value;
    try {
      value = BigInt(amount || 0);
    } catch {
      throw badRequest('amount must be a whole number');
    }
    if (value <= 0n) throw badRequest('amount must be greater than zero');
    if (isAddress(from)) {
      const balance = await client.readContract({
        address: token, abi: ERC20_ABI, functionName: 'balanceOf', args: [from],
      });
      if (value > balance) throw badRequest('the amount is more than the balance');
    }
    return {
      to: token,
      data: encodeFunctionData({
        abi: ERC20_ABI,
        functionName: 'approve',
        args: [spender, value],
      }),
      value: '0',
      label: 'Approve the vault to take the tokens',
    };
  },

  async deposit({ vault, amount }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    return {
      to: vault,
      data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'deposit', args: [BigInt(amount)] }),
      value: '0',
      label: 'Deposit into the migration',
    };
  },

  async claim({ vault }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    return {
      to: vault,
      data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'claim', args: [] }),
      value: '0',
      label: 'Claim the new tokens',
    };
  },

  async refund({ vault }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    return {
      to: vault,
      data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'refund', args: [] }),
      value: '0',
      label: 'Refund the deposit',
    };
  },

  async cancel({ vault }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    return {
      to: vault,
      data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'cancel', args: [] }),
      value: '0',
      label: 'Cancel the migration',
    };
  },

  async setRewardRecipient({ vault, to }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    if (!isAddress(to)) throw badRequest('to must be an address');
    return {
      to: vault,
      data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'setRewardRecipient', args: [to] }),
      value: '0',
      label: 'Move the reward recipient',
    };
  },

  async setRewardAdmin({ vault, to }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    if (!isAddress(to)) throw badRequest('to must be an address');
    return {
      to: vault,
      data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'setRewardAdmin', args: [to] }),
      value: '0',
      label: 'Hand the reward slot admin over',
    };
  },

  async sweepEth({ vault, to }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    if (!isAddress(to)) throw badRequest('to must be an address');
    return {
      to: vault,
      data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'sweepEth', args: [to] }),
      value: '0',
      label: 'Sweep the ETH the vault holds',
    };
  },

  async prepareSwap({ vault, routeData, validUntil }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    if (!isHex(routeData || '')) throw badRequest('routeData must be hex');
    return {
      to: vault,
      data: encodeFunctionData({
        abi: VAULT_ABI,
        functionName: 'prepareSwap',
        args: [routeData, BigInt(validUntil)],
      }),
      value: '0',
      label: 'Prepare the swap route',
    };
  },

  async proposeCreatorRightsTransfer({ vault, to }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    if (!isAddress(to)) throw badRequest('to must be an address');
    return {
      to: vault,
      data: encodeFunctionData({
        abi: VAULT_ABI,
        functionName: 'proposeCreatorRightsTransfer',
        args: [to],
      }),
      value: '0',
      label: 'Hand the creator rights over',
    };
  },

  async setCreatorFeeRecipient({ vault, to }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    if (!isAddress(to)) throw badRequest('to must be an address');
    return {
      to: vault,
      data: encodeFunctionData({
        abi: VAULT_ABI,
        functionName: 'setCreatorFeeRecipient',
        args: [to],
      }),
      value: '0',
      label: 'Move the creator fee recipient',
    };
  },

  async acceptCreatorRights({ vault }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    // the Clanker factory only accepts a transfer from the pending creator,
    // so the receiver's own wallet sends this
    const [clankerFactory, newToken] = await Promise.all([
      client.readContract({ address: vault, abi: VAULT_ABI, functionName: 'clankerFactory' }),
      client.readContract({ address: vault, abi: VAULT_ABI, functionName: 'newToken' }),
    ]);
    return {
      to: clankerFactory,
      data: encodeFunctionData({
        abi: CLANKER_FACTORY_ABI,
        functionName: 'acceptCreatorRightsTransfer',
        args: [newToken],
      }),
      value: '0',
      label: 'Accept the creator rights',
    };
  },

  async execute({ vault, value }) {
    if (!isAddress(vault)) throw badRequest('vault must be an address');
    return {
      to: vault,
      data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'execute', args: [] }),
      value: value || '0',
      label: 'Run the migration',
    };
  },
};

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

/* ── the handler ──────────────────────────────────────────────────────── */

export default async function handler(req, res) {
  const method = req.method || 'GET';
  const query = req.query || {};
  const body = req.body || {};

  try {
    if (method === 'GET') {
      const op = String(query.op || '').trim();

      if (op === 'migration') {
        const oldToken = String(query.oldToken || '').trim();
        if (!isAddress(oldToken)) {
          res.status(400).json({ error: 'oldToken must be an address' });
          return;
        }
        const attempt = Number(query.attempt || 0);
        res.status(200).json(await readMigration(oldToken, attempt));
        return;
      }

      if (op === 'state') {
        const vault = String(query.vault || '').trim();
        if (!isAddress(vault)) {
          res.status(400).json({ error: 'vault must be an address' });
          return;
        }
        const holder = query.holder && isAddress(String(query.holder)) ? String(query.holder) : '';
        res.status(200).json(await readState(vault, holder));
        return;
      }

      if (op === 'balance') {
        const token = String(query.token || '').trim();
        const holder = String(query.holder || '').trim();
        if (!isAddress(token) || !isAddress(holder)) {
          res.status(400).json({ error: 'token and holder must be addresses' });
          return;
        }
        const [balance, decimals, symbol] = await Promise.all([
          client.readContract({ address: token, abi: ERC20_ABI, functionName: 'balanceOf', args: [holder] }),
          client.readContract({ address: token, abi: ERC20_ABI, functionName: 'decimals' }),
          client.readContract({ address: token, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => ''),
        ]);
        res.status(200).json({ token, balance: balance.toString(), decimals, symbol });
        return;
      }

      res.status(400).json({ error: 'unknown op — use migration, state or balance' });
      return;
    }

    if (method === 'POST') {
      const action = String(body.action || '').trim();
      const build = ACTIONS[action];
      if (!build) {
        res.status(400).json({ error: `unknown action — use one of ${Object.keys(ACTIONS).join(', ')}` });
        return;
      }
      const tx = await build(body);
      res.status(200).json({ ...tx, action });
      return;
    }

    res.status(405).json({ error: 'GET or POST only' });
  } catch (error) {
    const status = error?.status || (error?.statusCode) || 500;
    res.status(status).json({
      error: String(error?.shortMessage || error?.message || error),
      hint: error?.hint,
    });
  }
}

export { VAULT_ABI, FACTORY_ABI, ERC20_ABI, MIGRATION_TERMS, LAUNCH_TERMS, ACTIONS, client };
