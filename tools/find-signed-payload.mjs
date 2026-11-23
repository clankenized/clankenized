/**
 * Which payload did the wallet actually sign?
 *
 * The app and the API agree on the payload — recovering the signed request
 * over it gives exactly the address the API reported. So the wallet hashed
 * something else. This tries the variants a non-standard implementation
 * would have hashed and reports the one that recovers to the creator.
 *
 *   node tools/find-signed-payload.mjs signed-request.json
 */
import { readFileSync } from 'node:fs';
import { recoverAddress, hashTypedData } from 'viem';
import { typesFor } from '../apps/web/terms.js';

const raw = process.argv[2] ? readFileSync(process.argv[2], 'utf8') : readFileSync(0, 'utf8');
const request = JSON.parse(raw);
const payload = request.payload || request;
const signature = request.signature || payload.signature;
const domain = payload.domain || {};
const message = payload.message || {};
const creator = String(message.feeSlotRecipient || '').toLowerCase();

const types = payload.types || typesFor(payload.primaryType || 'MigrationTerms');
const primaryType = payload.primaryType || 'MigrationTerms';

/** the same struct with different field types or a different order */
const withTypes = (fields) => ({ [primaryType]: fields });
const base = types[primaryType].map((f) => ({ ...f }));

const variants = [];

// 1. the baseline
variants.push(['the payload as it is', { domain, types, primaryType, message }]);

// 2. wider integers — a classic implementation difference
for (const width of ['uint256']) {
  variants.push([`the integers as ${width}`, {
    domain,
    types: withTypes(base.map((f) => (f.type.startsWith('uint') ? { ...f, type: width } : f))),
    primaryType,
    message,
  }]);
}

// 3. a different field order
variants.push(['the fields sorted by name', {
  domain,
  types: withTypes([...base].sort((a, b) => a.name.localeCompare(b.name))),
  primaryType,
  message,
}]);
variants.push(['the fields in reverse order', {
  domain,
  types: withTypes([...base].reverse()),
  primaryType,
  message,
}]);

// 4. the addresses as strings
variants.push(['the addresses as strings', {
  domain,
  types: withTypes(base.map((f) => (f.type === 'address' ? { ...f, type: 'string' } : f))),
  primaryType,
  message,
}]);
variants.push(['the addresses as lowercase strings', {
  domain,
  types: withTypes(base.map((f) => (f.type === 'address' ? { ...f, type: 'string' } : f))),
  primaryType,
  message: Object.fromEntries(Object.entries(message).map(([k, v]) => [k, typeof v === 'string' ? v.toLowerCase() : v])),
}]);

// 5. the domain without the chain, or with the verifying contract as a string
variants.push(['the verifying contract as a string', {
  domain: { ...domain, verifyingContract: String(domain.verifyingContract).toLowerCase() },
  types: withTypes(base.map((f) => (f.type === 'address' ? { ...f, type: 'string' } : f))),
  primaryType,
  message,
}]);

// 6. no domain at all
variants.push(['no domain', { domain: {}, types, primaryType, message }]);

// 7. the deadline as a number instead of a string
variants.push(['the integers as numbers', {
  domain,
  types,
  primaryType,
  message: Object.fromEntries(Object.entries(message).map(([k, v]) => [k, /^\d+$/.test(v) ? Number(v) : v])),
}]);

// 8. the deadline in milliseconds
variants.push(['the deadline in milliseconds', {
  domain,
  types,
  primaryType,
  message: { ...message, collectionDeadline: String(Number(message.collectionDeadline) * 1000) },
}]);

let found = 0;
for (const [label, value] of variants) {
  let signer = null;
  try {
    const hash = hashTypedData(value);
    signer = await recoverAddress({ hash, signature });
  } catch (error) {
    console.log(`—  ${label} (${String(error.shortMessage || error.message).split('\n')[0].slice(0, 70)})`);
    continue;
  }
  const hit = signer.toLowerCase() === creator;
  if (hit) found++;
  console.log(`${signer}  ${label}${hit ? '   ← THE CREATOR' : ''}`);
}
console.log(found ? `\n${found} variant(s) recover to the creator.` : '\nNo variant matches — the wallet signed something else entirely.');
