/**
 * GET /api/contracts — the contracts this app talks to, with the addresses
 * they run at.
 *
 * The point is that a user can check the app instead of trusting it: every
 * address here is the one the API uses, read from the same environment the
 * transactions are built from, and it is the one the source in this
 * repository produces.
 *
 * Answer:
 *   { chain, contracts: [{ name, address, role, source }], commission, source }
 */
import { createPublicClient, http, isAddress } from 'viem';
import { base } from 'viem/chains';

const RPC = process.env.BASE_RPC_URL || process.env.RPC || 'https://base-rpc.publicnode.com';

const CHAIN_ID = 8453;

const FACTORY_ABI = [
  { type: 'function', name: 'swapExecutor', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'clankerFactory', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'commissionRecipient', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'commissionBps', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint16' }] },
  { type: 'function', name: 'swapOperator', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
];

const client = createPublicClient({ chain: base, transport: http(RPC) });

/** Where the source of this app lives — the repository the user can read. */
const SOURCE_URL = process.env.SOURCE_REPOSITORY_URL || 'https://github.com/clankenized/clankenized';

/**
 * The verified source on Sourcify.
 *
 * The contracts are published there with the exact solc input that produced
 * the bytecode on chain, so anybody can check that the source in this
 * repository is what runs — not just that the addresses look right.
 */
const verifiedUrl = (address) => `https://sourcify.dev/server/repo-ui/${CHAIN_ID}/${address}`;

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'GET only' });
    return;
  }

  const factory = String(process.env.VAULT_FACTORY_ADDRESS || '').trim();
  if (!isAddress(factory)) {
    res.status(501).json({ error: 'no vault factory configured' });
    return;
  }

  try {
    const [swapExecutor, clankerFactory, commissionRecipient, commissionBps, swapOperator] = await Promise.all([
      client.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'swapExecutor' }),
      client.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'clankerFactory' }),
      client.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'commissionRecipient' }),
      client.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'commissionBps' }),
      client.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'swapOperator' }),
    ]);

    res.status(200).json({
      chain: 'Base',
      source: SOURCE_URL,
      commission: { bps: Number(commissionBps), percent: Number(commissionBps) / 100 },
      contracts: [
        {
          name: 'VaultFactory',
          address: factory,
          role: 'deploys one vault per migration; holds the commission and the keeper',
          source: 'packages/contracts/src/VaultFactory.sol',
          verified: verifiedUrl(factory),
        },
        {
          name: 'MigrationVault',
          address: 'one per migration — the address is known before anything is deployed',
          role: 'holds the deposits, swaps them, launches the new token, distributes it',
          source: 'packages/contracts/src/MigrationVault.sol',
        },
        {
          name: 'ZeroExSwapExecutor',
          address: swapExecutor,
          role: 'sells the collected tokens for ETH — it never touches the fee slots',
          source: 'packages/contracts/src/swap/ZeroExSwapExecutor.sol',
          verified: verifiedUrl(swapExecutor),
        },
        {
          name: 'Clanker v5 factory',
          address: clankerFactory,
          role: 'deploys the new token and creates its pool',
          source: 'third party — clanker.world',
        },
        {
          name: 'Commission recipient',
          address: commissionRecipient,
          role: `where our ${Number(commissionBps) / 100}% commission goes`,
          source: null,
        },
        {
          name: 'Keeper (swap operator)',
          address: swapOperator,
          role: 'prepares the swap route and triggers the execution — nothing else',
          source: null,
        },
      ],
    });
  } catch (error) {
    res.status(502).json({ error: String(error.shortMessage || error.message || error) });
  }
}
