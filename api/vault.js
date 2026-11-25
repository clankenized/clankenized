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

/**
 * The factories that deployed vaults, newest first.
 *
 * A vault is deployed per migration with CREATE2, so the address depends on
 * the factory that deployed it. The first factory is retired — its vaults
 * called the Clanker factory with the wrong selector — but the migrations
 * that started there still have their records and their cancelled vaults,
 * so their addresses are still looked up there.
 */
const legacyFactories = () =>
  String(process.env.VAULT_FACTORY_LEGACY_ADDRESSES || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => isAddress(s));

const factories = () => {
  const primary = String(process.env.VAULT_FACTORY_ADDRESS || '').trim();
  return [primary, ...legacyFactories()].filter((s) => isAddress(s));
};

const isBytes32 = (v) => /^0x[0-9a-fA-F]{64}$/.test(String(v || ''));

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'GET only' });
    return;
  }

  const q = req.query || {};
  const id = String(q.id || '').trim();
  const asked = String(q.factory || '').trim();
  const list = asked && isAddress(asked) ? [asked] : factories();

  if (!isBytes32(id)) {
    res.status(400).json({ error: 'id must be a bytes32 (0x + 64 hex characters)' });
    return;
  }
  if (!list.length) {
    res.status(501).json({
      error: 'no vault factory configured',
      hint: 'set VAULT_FACTORY_ADDRESS in the Vercel environment variables, or pass ?factory=0x…',
    });
    return;
  }

  try {
    let fallback = null;
    for (const factory of list) {
      const predicted = await client.readContract({
        address: factory, abi: FACTORY_ABI, functionName: 'predictMigration', args: [id],
      });
      const deployed = await client.readContract({
        address: factory, abi: FACTORY_ABI, functionName: 'migrationVault', args: [id],
      });
      const live = deployed !== zeroAddress && deployed === predicted;
      if (live) {
        res.status(200).json({ id, factory, vault: predicted, deployed: true });
        return;
      }
      if (!fallback) fallback = { id, factory, vault: predicted, deployed: false };
    }
    res.status(200).json(fallback);
  } catch (error) {
    res.status(502).json({ error: String(error.shortMessage || error.message || error) });
  }
}
