/* The bridge between the frontend and the contracts.
 *
 * The browser never encodes calldata: /api/tx builds the unsigned transaction
 * with viem and the wallet sends it. That keeps one implementation of the ABI
 * and means a change in the contract shows up in one place.
 */
import { wallet, isBase } from './wallet.js';

const jsonHeaders = { 'content-type': 'application/json' };

async function post(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(json.hint ? `${json.error} — ${json.hint}` : (json.error || `request failed (${res.status})`));
    error.status = res.status;
    error.detail = json.detail;
    throw error;
  }
  return json;
}

async function get(path, params) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${path}?${query}`);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.hint ? `${json.error} — ${json.hint}` : (json.error || `request failed (${res.status})`));
  return json;
}

/** The unsigned transaction for one of the vault calls. */
export function buildTx(action, params = {}) {
  return post('/api/tx', { action, ...params });
}

/** The state of a migration vault. */
export function readState(vault, holder) {
  return get('/api/tx', { op: 'state', vault, holder: holder || '' });
}

/** The migration id and the vault address it will have. */
export function readMigration(oldToken, attempt = 0) {
  return get('/api/tx', { op: 'migration', oldToken, attempt });
}

/** The balance of a token for a holder. */
export function readBalance(token, holder) {
  return get('/api/tx', { op: 'balance', token, holder });
}

/** Run the migration — the keeper fetches the quote and executes. */
export function runKeeper(vault) {
  return post('/api/keeper', { vault });
}

/** What the collected balance is worth in ETH — the basis for the slippage floor. */
export function readQuote(token, amount) {
  return get('/api/quote', { token, amount: String(amount) });
}

/** The stored record of a migration — the signed terms and the metadata. */
export function readMigrationRecord(id) {
  return get('/api/migrations', { id });
}

/** The list of the migrations. */
export function listMigrations(limit = 50) {
  return get('/api/migrations', { list: '1', limit: String(limit) });
}

/** Store the signed migration terms, so the migration survives this tab. */
export function saveMigrationRecord(record) {
  return post('/api/migrations', record);
}

/** Store the signed launch terms. */
export function saveLaunchTerms(id, launchTerms, metadata) {
  return post('/api/migrations', { id, launchTerms, metadata });
}

const toHex = (value) => {
  const asBigInt = BigInt(value || 0);
  return '0x' + asBigInt.toString(16);
};

/**
 * Send a vault call: build it, hand it to the wallet, wait for the receipt.
 * Returns the receipt hash and the receipt itself.
 */
export async function sendTx(action, params = {}) {
  if (!wallet.provider) throw new Error('No wallet found.');
  if (!wallet.address) throw new Error('Connect the wallet first.');
  // everything happens on Base — a transaction on the wrong chain would
  // approve the wrong token and never reach the vault
  if (!isBase()) throw new Error('Switch to Base (8453) first.');

  const tx = await buildTx(action, params);
  const request = {
    from: wallet.address,
    to: tx.to,
    data: tx.data,
    value: toHex(tx.value || 0),
    chainId: '0x2105',
  };

  const hash = await wallet.provider.request({
    method: 'eth_sendTransaction',
    params: [request],
  });

  const receipt = await waitForReceipt(hash);
  return { hash, receipt, tx };
}

/** Poll the receipt until the transaction is mined. */
export async function waitForReceipt(hash, timeoutMs = 120000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const receipt = await wallet.provider.request({
      method: 'eth_getTransactionReceipt',
      params: [hash],
    });
    if (receipt) {
      const status = receipt.status;
      const ok = status === 1 || status === '0x1' || status === 'success';
      if (!ok) {
        throw new Error('The transaction reverted on chain.');
      }
      return receipt;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error('Timed out waiting for the transaction.');
}
