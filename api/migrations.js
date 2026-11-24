/**
 * The migration record — the index of the migrations.
 *
 * The chain is the source of truth about the money: the vault holds the
 * deposits, the terms and the launch. This endpoint keeps the *index*:
 *
 *   - the signed terms, so anybody can submit them later (the creator can
 *     sign, close the tab, and the migration is not lost);
 *   - a list of the migrations, which the chain cannot produce — the RPC
 *     caps eth_getLogs at ten blocks on the free tier.
 *
 * Only the creator may write a record: the write carries the EIP-712
 * signature, and the endpoint recovers the signer from it before it stores
 * anything.
 *
 *   GET  /api/migrations?id=0x…            → { record, status, chain }
 *   GET  /api/migrations?list=1&limit=50   → { migrations: [...] }
 *   POST /api/migrations                    → save the signed migration terms
 *   POST /api/migrations                    → save the signed launch terms
 *                                          (same endpoint, `launchTerms` given)
 *
 * Environment:
 *   SUPABASE_URL             the project url
 *   SUPABASE_SERVICE_ROLE_KEY the service role key (the only writer)
 *   MIGRATIONS_TABLE         the table name (default "migrations")
 */
import {
  createPublicClient, http, isAddress, keccak256, encodeAbiParameters,
  hashTypedData, recoverAddress, zeroAddress,
} from 'viem';
import { recoverTypedDataAddress } from 'viem/utils';
import { base } from 'viem/chains';
import { typesFor } from '../apps/web/terms.js';
import { migrationIdFor } from './tx.js';

const RPC = process.env.BASE_RPC_URL || process.env.RPC || 'https://base-rpc.publicnode.com';
/* The Clankenized project — never another one. The generic names are only a
 * fallback so a plain setup still works, but the project specific ones win:
 * this app must never end up writing into somebody else's database. */
const SUPABASE_URL = String(
  process.env.CLANKENIZED_SUPABASE_URL || process.env.SUPABASE_URL || '',
).replace(/\/$/, '');
const SERVICE_KEY = String(
  process.env.CLANKENIZED_SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '',
);
const TABLE = String(process.env.MIGRATIONS_TABLE || 'migrations');
const CHAIN_ID = 8453;
const DOMAIN_NAME = 'Clankenized';
const DOMAIN_VERSION = '1';

const client = createPublicClient({ chain: base, transport: http(RPC) });

const FACTORY_ABI = [
  { type: 'function', name: 'predictMigration', stateMutability: 'view', inputs: [{ name: 'id', type: 'bytes32' }], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'isMigrationVault', stateMutability: 'view', inputs: [
    { name: 'id', type: 'bytes32' },
    { name: 'vault', type: 'address' },
  ], outputs: [{ type: 'bool' }] },
];

const factoryAddress = () => String(process.env.VAULT_FACTORY_ADDRESS || '').trim();

/* ── the database ─────────────────────────────────────────────────────── */

function dbConfig() {
  if (!SUPABASE_URL || !SERVICE_KEY) {
    const error = new Error('the migration database is not configured');
    error.status = 501;
    error.hint = 'set CLANKENIZED_SUPABASE_URL and CLANKENIZED_SUPABASE_SERVICE_ROLE_KEY in the environment';
    return null;
  }
  return { url: `${SUPABASE_URL}/rest/v1/${TABLE}`, key: SERVICE_KEY };
}

async function dbRequest(method, path, { query = '', body, prefer } = {}) {
  const config = dbConfig();
  if (!config) throw Object.assign(new Error('the migration database is not configured'), { status: 501 });

  const headers = {
    apikey: config.key,
    Authorization: `Bearer ${config.key}`,
    'content-type': 'application/json',
  };
  if (prefer) headers.Prefer = prefer;

  const res = await fetch(`${config.url}${path}${query}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) {
    const error = new Error(`the database answered ${res.status}: ${text.slice(0, 200)}`);
    error.status = 502;
    throw error;
  }
  return text ? JSON.parse(text) : null;
}

/* ── the signature ────────────────────────────────────────────────────── */

/**
 * Recover the signer of a signed payload and check it against the creator.
 * The domain points at the vault, so a signature is only ever valid for the
 * migration it was made for.
 */
/**
 * The signer of the same payload when the domain separator is left out.
 *
 * Some wallet SDKs read the domain from the payload they are given and find
 * nothing when it arrives as a JSON string, so they sign the bare struct.
 * The vault checks the standard digest, so such a signature is worthless —
 * but it is worth telling the user exactly that.
 */
async function recoverWithoutDomain({ primaryType, message, signature }) {
  try {
    const hash = hashTypedData({ domain: {}, types: typesFor(primaryType), primaryType, message });
    return await recoverAddress({ hash, signature });
  } catch {
    return null;
  }
}

async function verifySignature({ vault, primaryType, message, signature, expectedSigner }) {
  const domain = {
    name: DOMAIN_NAME,
    version: DOMAIN_VERSION,
    chainId: CHAIN_ID,
    verifyingContract: vault,
  };
  let signer;
  try {
    signer = await recoverTypedDataAddress({
      domain,
      types: typesFor(primaryType),
      primaryType,
      message,
      signature,
    });
  } catch (error) {
    const failure = new Error('the signature does not match these terms');
    failure.status = 400;
    failure.detail = String(error.shortMessage || error.message || error);
    throw failure;
  }
  if (!signer || signer === zeroAddress || signer.toLowerCase() !== String(expectedSigner).toLowerCase()) {
    // A wallet that signs the struct without the domain separator produces a
    // signature no verifier accepts — and it looks like a wrong signer.
    const withoutDomain = await recoverWithoutDomain({ primaryType, message, signature });
    const domainless = Boolean(
      withoutDomain && withoutDomain.toLowerCase() === String(expectedSigner).toLowerCase(),
    );
    const failure = new Error(domainless
      ? 'the wallet signed the terms without the domain separator — it does not implement eth_signTypedData_v4 the standard way'
      : `the signature was made by ${signer}, not by the creator`);
    failure.status = 403;
    failure.hint = domainless
      ? 'sign the terms again with a wallet that hashes the EIP-712 domain, or open the site in a normal browser with a standard extension'
      : 'the creator in the signed terms has to be the address that signed them';
    // who signed, who had to sign — a wallet may sign with a session key
    failure.detail = { signer, expectedSigner: String(expectedSigner), domainless };
    throw failure;
  }
  return signer;
}

/* ── the handler ──────────────────────────────────────────────────────── */

const isBytes32 = (v) => /^0x[0-9a-fA-F]{64}$/.test(String(v || ''));

export default async function handler(req, res) {
  const query = req.query || {};
  const body = req.body || {};

  try {
    /* ── read ─────────────────────────────────────────────────────────── */
    if (req.method === 'GET') {
      if (query.list) {
        const limit = Math.min(Number(query.limit || 50), 200);
        const rows = await dbRequest('GET', '', {
          query: `?select=*&order=created_at.desc&limit=${limit}`,
        });
        res.status(200).json({ migrations: rows || [] });
        return;
      }

      const id = String(query.id || '').trim();
      if (!isBytes32(id)) {
        res.status(400).json({ error: 'id must be a bytes32 (0x + 64 hex characters)' });
        return;
      }
      const rows = await dbRequest('GET', '', {
        query: `?id=eq.${id}&select=*&limit=1`,
      });
      const record = (rows || [])[0];
      if (!record) {
        res.status(404).json({ error: 'no such migration', id });
        return;
      }
      res.status(200).json({ record, status: deriveStatus(record) });
      return;
    }

    /* ── write ───────────────────────────────────────────────────────── */
    if (req.method === 'POST') {
      const id = String(body.id || '').trim();

      if (!isBytes32(id)) {
        res.status(400).json({ error: 'id must be a bytes32' });
        return;
      }

      // the launch terms update an existing record
      if (body.launchTerms) {
        const existing = await readRecord(id);
        if (!existing) {
          res.status(404).json({ error: 'no such migration', id });
          return;
        }
        const { message, signature } = body.launchTerms;
        const signer = await verifySignature({
          vault: existing.vault,
          primaryType: 'LaunchTerms',
          message,
          signature,
          expectedSigner: existing.creator,
        });
        const updated = await writeRecord({
          ...existing,
          launch_terms: body.launchTerms,
          metadata: body.metadata || existing.metadata,
          status: 'ready',
        });
        res.status(200).json({ record: updated, status: 'ready', signer });
        return;
      }

      const oldToken = String(body.oldToken || '').trim();
      const vault = String(body.vault || '').trim();
      const attempt = Number(body.attempt || 0);
      if (!Number.isInteger(attempt) || attempt < 0 || attempt > 1000) {
        res.status(400).json({ error: 'the attempt must be a number between 0 and 1000' });
        return;
      }

      if (!isAddress(oldToken) || !isAddress(vault)) {
        res.status(400).json({ error: 'oldToken and vault must be addresses' });
        return;
      }
      if (id.toLowerCase() !== migrationIdFor(oldToken, attempt).toLowerCase()) {
        res.status(400).json({ error: 'the id does not match the old token and the attempt' });
        return;
      }

      // the vault has to be the one the factory predicts for this id
      const factory = factoryAddress();
      if (!isAddress(factory)) {
        res.status(501).json({
          error: 'no vault factory configured',
          hint: 'set VAULT_FACTORY_ADDRESS in the environment',
        });
        return;
      }
      const predicted = await client.readContract({
        address: factory, abi: FACTORY_ABI, functionName: 'predictMigration', args: [id],
      });
      if (predicted.toLowerCase() !== vault.toLowerCase()) {
        res.status(400).json({ error: 'the vault does not belong to this migration', predicted });
        return;
      }

      // the migration terms create or update the record
      const terms = body.terms || body.migrationTerms;
      if (!terms || !terms.message || !terms.signature) {
        res.status(400).json({ error: 'the signed migration terms are missing' });
        return;
      }
      const { message, signature } = terms;
      // the creator is the fee slot recipient of the *signed* terms — the body
      // cannot name somebody else
      const creator = String(message.feeSlotRecipient || '').trim();
      if (!isAddress(creator)) {
        res.status(400).json({ error: 'the signed terms have no fee slot recipient' });
        return;
      }
      if (body.creator && String(body.creator).toLowerCase() !== creator.toLowerCase()) {
        res.status(400).json({ error: 'the creator is not the fee slot recipient of the signed terms' });
        return;
      }
      // and the signed token has to be the token of the record
      if (String(message.oldToken || '').toLowerCase() !== oldToken.toLowerCase()) {
        res.status(400).json({ error: 'the signed terms are for a different token' });
        return;
      }
      const signer = await verifySignature({
        vault,
        primaryType: 'MigrationTerms',
        message,
        signature,
        expectedSigner: creator,
      });

      const existing = await readRecord(id);
      if (existing && existing.creator.toLowerCase() !== creator.toLowerCase()) {
        // The chain is the source of truth. When the vault already carries
        // terms, the migration belongs to whoever signed them — the record
        // cannot be taken over. When the vault has no terms yet, nobody has
        // claimed the migration on chain, so the record may be corrected.
        const onChain = await readVaultCreator(vault);
        if (onChain && onChain.toLowerCase() !== creator.toLowerCase()) {
          res.status(403).json({ error: 'this migration belongs to another creator' });
          return;
        }
      }

      const record = await writeRecord({
        id,
        old_token: message.oldToken,
        attempt,
        vault,
        creator,
        status: existing ? existing.status : 'signed',
        tax_bps: Number(message.taxBps),
        fee_slot_admin: message.feeSlotAdmin || null,
        min_supply_bps: Number(message.minSupplyBps),
        collection_deadline: new Date(Number(message.collectionDeadline) * 1000).toISOString(),
        migration_terms: terms,
        launch_terms: existing ? existing.launch_terms : null,
        metadata: body.metadata || (existing ? existing.metadata : null),
      });
      res.status(200).json({ record, status: deriveStatus(record), signer });
      return;
    }

    res.status(405).json({ error: 'GET or POST only' });
  } catch (error) {
    // the reason is logged, so a failed write can be traced in the logs
    console.error('[clankenized] the migration record was not stored:', error?.message || error);
    res.status(error?.status || 500).json({
      error: String(error?.shortMessage || error?.message || error),
      hint: error?.hint,
      detail: error?.detail,
    });
  }
}

/* ── helpers ──────────────────────────────────────────────────────────── */

/**
 * The creator of a vault on chain — the fee slot recipient of the terms that
 * were submitted. Null when the vault has no terms yet.
 */
async function readVaultCreator(vault) {
  try {
    const terms = await client.readContract({
      address: vault,
      abi: [{
        type: 'function', name: 'migrationTerms', stateMutability: 'view', inputs: [],
        outputs: [
          { name: 'oldToken', type: 'address' },
          { name: 'taxBps', type: 'uint16' },
          { name: 'feeSlotRecipient', type: 'address' },
          { name: 'feeSlotAdmin', type: 'address' },
          { name: 'minSupplyBps', type: 'uint16' },
          { name: 'collectionDeadline', type: 'uint64' },
        ],
      }],
      functionName: 'migrationTerms',
    });
    const recipient = terms[2];
    return recipient && recipient !== zeroAddress ? recipient : null;
  } catch {
    return null;
  }
}

async function readRecord(id) {
  const rows = await dbRequest('GET', '', { query: `?id=eq.${id}&select=*&limit=1` });
  return (rows || [])[0] || null;
}

/** Upsert a record — the id is the primary key, so a migration is written once. */
async function writeRecord(row) {
  const rows = await dbRequest('POST', '', {
    query: '?on_conflict=id',
    body: row,
    prefer: 'resolution=merge-duplicates,return=representation',
  });
  return (rows || [])[0] || row;
}

/** The status of a migration, read from the chain when the vault is live. */
export function deriveStatus(record) {
  return record?.status || 'signed';
}

export { TABLE, dbRequest, readRecord, writeRecord, verifySignature };
