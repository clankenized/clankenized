/**
 * Check a signed migration request.
 *
 *   node tools/inspect-signature.mjs signed-request.json
 *   cat signed-request.json | node tools/inspect-signature.mjs
 *
 * The file is what the app's "Copy signed request" button puts on the
 * clipboard: the EIP-712 payload plus the signature. This recovers the
 * signer over that payload — and over the variants a wallet that does not
 * sign EIP-712 the standard way would have signed instead — so it becomes
 * clear what the wallet actually signed.
 */
import { readFileSync } from 'node:fs';
import { keccak256, toHex, recoverAddress, hashTypedData } from 'viem';
import { recoverTypedDataAddress } from 'viem/utils';
import { typesFor } from '../apps/web/terms.js';

const raw = process.argv[2] ? readFileSync(process.argv[2], 'utf8') : readFileSync(0, 'utf8');
let request;
try {
  request = JSON.parse(raw);
} catch (error) {
  console.error('the file is not JSON:', error.message);
  process.exit(1);
}

const payload = request.payload || request;
const signature = request.signature || payload.signature;
const domain = payload.domain || {};
const message = payload.message || {};
const primaryType = payload.primaryType || 'MigrationTerms';
const creator = String(message.feeSlotRecipient || '');

console.log('primary type    :', primaryType);
console.log('domain          :', JSON.stringify(domain));
console.log('creator         :', creator);
console.log('signature       :', String(signature).slice(0, 26) + '…', `(${String(signature).replace(/^0x/, '').length / 2} bytes)`);
console.log('');

const same = (a) => a && creator && a.toLowerCase() === creator.toLowerCase();

/** EIP-712 — the standard. */
async function typedData(d, m, types = typesFor(primaryType)) {
  return recoverTypedDataAddress({ domain: d, types, primaryType, message: m, signature });
}

/** The variants a wallet that ignores the typed data would have signed. */
const variants = [
  ['EIP-712 over this payload (the standard)', () => typedData(domain, message)],
  ['EIP-712 with the placeholder vault as the domain', () => typedData(
    { ...domain, verifyingContract: '0x1111111111111111111111111111111111111111' }, message)],
  ['EIP-712 with the lowercased addresses in the message', () => typedData(domain, Object.fromEntries(
    Object.entries(message).map(([k, v]) => [k, typeof v === 'string' && v.startsWith('0x') ? v.toLowerCase() : v]),
  ))],
  ['EIP-191 personal_sign of the payload as a string', async () => recoverAddress({
    hash: keccak256(toHex(JSON.stringify(payload))), signature,
  })],
  ['EIP-191 personal_sign of the message as a string', async () => recoverAddress({
    hash: keccak256(toHex(JSON.stringify(message))), signature,
  })],
];

for (const [label, run] of variants) {
  let signer = null;
  let note = '';
  try {
    signer = await run();
  } catch (error) {
    note = `(${String(error.shortMessage || error.message).split('\n')[0].slice(0, 90)})`;
  }
  const hit = same(signer) ? '  ← THE CREATOR' : '';
  console.log(`${signer || '—'}  ${label}${note}${hit}`);
}

console.log('\nThe hash the vault would check (EIP-712 over this payload):');
console.log(' ', hashTypedData({ domain, types: typesFor(primaryType), primaryType, message }));
