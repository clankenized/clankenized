/**
 * GET /api/vault?id=0x… — the address of the migration vault for a migration id.
 *
 * The vault is deployed per migration with CREATE2, so the address can be
 * computed before anything is deployed: the creator gets the address, checks
 * the bytecode on a block explorer and signs against it.
 *
 * Query:
 *   id       the migration id (bytes32, the CREATE2 salt)
 *   factory  the VaultFactory address — defaults to $VAULT_FACTORY_ADDRESS
 *
 * Answer:
 *   { id, factory, vault, deployed }
 */
import { createPublicClient, http, isAddress, zeroAddress } from 'viem';
import { base } from 'viem/chains';

const RPC = process.env.BASE_RPC_URL || process.env.RPC || 'https://base-rpc.publicnode.com';

const FACTORY_ABI = [
  {
    type: 'function',
    name: 'predictMigration',
    stateMutability: 'view',
    inputs: [{ name: 'id', type: 'bytes32' }],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    type: 'function',
    name: 'migrationVault',
    stateMutability: 'view',
    inputs: [{ name: 'id', type: 'bytes32' }],
    outputs: [{ name: '', type: 'address' }],
  },
];

const client = createPublicClient({ chain: base, transport: http(RPC) });

const isBytes32 = (v) => /^0x[0-9a-fA-F]{64}$/.test(String(v || ''));

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'GET only' });
    return;
  }

  const q = req.query || {};
  const id = String(q.id || '').trim();
  const factory = String(q.factory || process.env.VAULT_FACTORY_ADDRESS || '').trim();

  if (!isBytes32(id)) {
    res.status(400).json({ error: 'id must be a bytes32 (0x + 64 hex characters)' });
    return;
  }
  if (!isAddress(factory)) {
    res.status(501).json({
      error: 'no vault factory configured',
      hint: 'set VAULT_FACTORY_ADDRESS in the Vercel environment variables, or pass ?factory=0x…',
    });
    return;
  }

  try {
    const predicted = await client.readContract({
      address: factory, abi: FACTORY_ABI, functionName: 'predictMigration', args: [id],
    });
    const deployed = await client.readContract({
      address: factory, abi: FACTORY_ABI, functionName: 'migrationVault', args: [id],
    });

    res.status(200).json({
      id,
      factory,
      vault: predicted,
      deployed: deployed !== zeroAddress && deployed === predicted,
    });
  } catch (error) {
    res.status(502).json({ error: String(error.shortMessage || error.message || error) });
  }
}
