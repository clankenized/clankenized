/**
 * Cross-check the EIP-712 payload the app sends against other EIP-712
 * implementations.
 *
 * The wallet that signs the terms is not viem, so the payload has to be
 * standard — not just "correct for viem". Two implementations disagree about
 * the types map:
 *
 *   - ethers v5 and v6 refuse a types map that carries the domain type
 *     ("ambiguous primary types or unused types"),
 *   - @metamask/eth-sig-util fills in an *empty* domain type when the map
 *     does not carry it, and then hashes the domain with no fields at all —
 *     the name, version, chainId and verifyingContract are dropped.
 *
 * Both have to end up on the same digest, which is the one the vault and the
 * API verify. This signs the exact payload the app builds with all three and
 * compares the digests and the recovered signers.
 *
 *   node tools/eip712-crosscheck.mjs
 */
import { hashTypedData, recoverTypedDataAddress, hashDomain, hashStruct } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ethers } from 'ethers';
import { TypedDataUtils, signTypedData } from '@metamask/eth-sig-util';
import { buildTypedData, setVaultAddress, typesFor } from '../apps/web/terms.js';

// only a domain fixture — the digest does not depend on a real deployment
const VAULT = '0x00000000000000000000000000000000C1A0E000';
const CREATOR = '0x84b3c7F4f69bAD6bA0cff9d64770f0217cD22956';
const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

setVaultAddress(VAULT);

const message = {
  oldToken: '0x9f81d8Ec693F00f66Eb82a6e6170d8708F645BA3',
  taxBps: '150',
  feeSlotRecipient: CREATOR,
  feeSlotAdmin: CREATOR,
  minSupplyBps: '10',
  collectionDeadline: '1795474927',
};

const payload = buildTypedData(message, 'MigrationTerms');
const { domain, types, primaryType, message: msg } = payload;

console.log('payload domain :', JSON.stringify(domain));
console.log('types map      :', Object.keys(types).join(', '));
console.log('');

/* ── 1. the same digest in every implementation ─────────────────────────── */

const digests = {};

digests.viem = hashTypedData({ domain, types, primaryType, message: msg });

// ethers derives the domain type itself and refuses one in the types map
digests['ethers v5'] = ethers.utils._TypedDataEncoder.hash(
  domain, typesFor(primaryType, 'ethers'), msg,
);

// eth-sig-util needs the domain type in the map
digests['eth-sig-util'] = '0x' + Buffer.from(TypedDataUtils.eip712Hash(
  { types, primaryType, domain, message: msg }, 'V4',
)).toString('hex');

console.log('── digests ──────────────────────────────────────────────');
const seen = new Map();
for (const [name, digest] of Object.entries(digests)) {
  const same = seen.get(digest) ? ' (same as ' + seen.get(digest) + ')' : '';
  seen.set(digest, name);
  console.log(`${name.padEnd(14)} ${digest}${same}`);
}
const allEqual = new Set(Object.values(digests)).size === 1;
console.log(allEqual ? '\nall implementations agree' : '\nTHE IMPLEMENTATIONS DISAGREE');
console.log('');

/* ── 2. the domain separator and the struct hash ───────────────────────── */

console.log('── the two parts of the digest ──────────────────────────');
const EIP712_DOMAIN_TYPES = {
  EIP712Domain: [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
  ],
};
console.log('viem           domain ', hashDomain({ domain, types: EIP712_DOMAIN_TYPES }));
console.log('ethers v5      domain ', ethers.utils._TypedDataEncoder.hashDomain(domain));
console.log('eth-sig-util   domain ', '0x' + Buffer.from(TypedDataUtils.eip712DomainHash(
  { types, primaryType, domain, message: msg }, 'V4',
)).toString('hex'));
console.log('viem           struct ', hashStruct({ primaryType, data: msg, types }));
console.log('');

/* ── 3. the same signer from every implementation ──────────────────────── */

console.log('── signers ──────────────────────────────────────────────');
const account = privateKeyToAccount(KEY);
const signers = {};

signers.viem = await account.signTypedData({ domain, types, primaryType, message: msg });

// ethers v5 has no typed-data signer left, so the digest it computes is
// signed as a raw ECDSA signature — the same bytes a wallet produces
signers['ethers v5'] = await account.sign({
  hash: ethers.utils._TypedDataEncoder.hash(domain, typesFor(primaryType, 'ethers'), msg),
});

signers['eth-sig-util'] = signTypedData({
  privateKey: Buffer.from(KEY.slice(2), 'hex'),
  data: { types, primaryType, domain, message: msg },
  version: 'V4',
});

const recoveries = {};
for (const [name, signature] of Object.entries(signers)) {
  recoveries[name] = await recoverTypedDataAddress({ domain, types, primaryType, message: msg, signature });
  const ok = recoveries[name].toLowerCase() === account.address.toLowerCase();
  console.log(`${name.padEnd(14)} ${recoveries[name]} ${ok ? '✔' : '✘'}`);
}
const allRecover = new Set(Object.values(recoveries).map((a) => a.toLowerCase())).size === 1;
console.log(allRecover ? '\nall implementations recover the same signer' : '\nTHE SIGNERS DIFFER');
console.log('');

/* ── 4. what the two broken shapes would produce ───────────────────────── */

console.log('── the shapes that used to break ────────────────────────');
const broken = [
  ['both types in the map', { ...types, LaunchTerms: typesFor('LaunchTerms', 'ethers').LaunchTerms }],
  ['no domain type', typesFor(primaryType, 'ethers')],
];
for (const [label, map] of broken) {
  for (const [name, fn] of [
    ['ethers v5', () => ethers.utils._TypedDataEncoder.hash(domain, map, msg)],
    ['eth-sig-util', () => '0x' + Buffer.from(TypedDataUtils.eip712Hash(
      { types: map, primaryType, domain, message: msg }, 'V4')).toString('hex')],
    ['viem', () => hashTypedData({ domain, types: map, primaryType, message: msg })],
  ]) {
    try {
      const digest = fn();
      console.log(`${label.padEnd(20)} ${name.padEnd(14)} ${digest.slice(0, 18)}… ${digest === digests.viem ? '← the standard digest' : '← a digest nobody else computes'}`);
    } catch (error) {
      console.log(`${label.padEnd(20)} ${name.padEnd(14)} throws: ${(error.reason || error.message).split('\n')[0].slice(0, 80)}`);
    }
  }
}
console.log('');

const ok = allEqual && allRecover;
console.log(ok
  ? 'RESULT: the payload the app sends is standard EIP-712 — every implementation agrees.'
  : 'RESULT: the payload is NOT standard — this is our bug.');
process.exit(ok ? 0 : 1);
