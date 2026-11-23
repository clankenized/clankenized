/**
 * Check a signed migration request.
 *
 *   node tools/inspect-signature.mjs signed-request.json
 *   cat signed-request.json | node tools/inspect-signature.mjs
 *
 * The file is what the app's "Copy signed request" button puts on the
 * clipboard: the EIP-712 payload plus the signature. This recovers the
 * signer over that payload and compares it with the creator in the terms,
 * so it is clear whether the wallet signed the payload or something else.
 */
import { readFileSync } from 'node:fs';
import { recoverTypedDataAddress } from 'viem/utils';
import { TERM_TYPES } from '../apps/web/terms.js';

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

console.log('primary type    :', primaryType);
console.log('domain          :', JSON.stringify(domain));
console.log('creator         :', message.feeSlotRecipient);
console.log('signature       :', String(signature).slice(0, 26) + '…', `(${String(signature).replace(/^0x/, '').length / 2} bytes)`);

let signer = null;
try {
  signer = await recoverTypedDataAddress({
    domain,
    types: TERM_TYPES,
    primaryType,
    message,
    signature,
  });
} catch (error) {
  console.log('\nThe signature does not recover over this payload:');
  console.log(' ', String(error.shortMessage || error.message).slice(0, 300));
}

console.log('\nrecovered signer :', signer || '—');
if (signer && message.feeSlotRecipient) {
  const same = signer.toLowerCase() === String(message.feeSlotRecipient).toLowerCase();
  console.log(same
    ? '✓ the signature belongs to the creator — the terms are good'
    : `✗ the signature belongs to somebody else — the creator is ${message.feeSlotRecipient}`);
}
