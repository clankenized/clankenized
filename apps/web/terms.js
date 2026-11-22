/* The creator's signed terms.
 *
 * Everything the old creator controls is hashed into one EIP-712 struct and
 * signed with their wallet. The vault stores that commitment and refuses to
 * launch with anything that does not match it, so a third party can trigger
 * the migration but can never change the terms.
 *
 * Field order matters for EIP-712 — it is part of the typehash.
 */

/** Placeholder until the MigrationVault is deployed. */
export const VAULT_ADDRESS = '0x0000000000000000000000000000000000000000';
export const BASE_CHAIN_ID = 8453;
export const NATIVE_TOKEN = '0x0000000000000000000000000000000000000000';

export const TERM_TYPES = {
  MigrationTerms: [
    { name: 'oldToken', type: 'address' },
    { name: 'tokenName', type: 'string' },
    { name: 'tokenSymbol', type: 'string' },
    { name: 'tokenContractURI', type: 'string' },
    { name: 'metadataEditable', type: 'bool' },
    { name: 'metadataKeys', type: 'string[]' },
    { name: 'metadataValues', type: 'string[]' },
    { name: 'taxBps', type: 'uint16' },
    { name: 'feeSlotRecipient', type: 'address' },
    { name: 'feeSlotAdmin', type: 'address' },
    { name: 'saltSeed', type: 'bytes32' },
    { name: 'quoteToken', type: 'address' },
    { name: 'antiSnipeEnabled', type: 'bool' },
    { name: 'minCollected', type: 'uint128' },
    { name: 'maxPrebuy', type: 'uint128' },
    { name: 'collectionDeadline', type: 'uint64' },
  ],
};

export function domain() {
  return {
    name: 'Clankenized',
    version: '1',
    chainId: BASE_CHAIN_ID,
    verifyingContract: VAULT_ADDRESS,
  };
}

/** ETH as a decimal wei string (EIP-712 uints must be strings). */
export function ethToWei(eth) {
  const value = Number(eth);
  if (!Number.isFinite(value) || value < 0) return '0';
  const [whole, frac = ''] = String(value).split('.');
  return (BigInt(whole || '0') * 10n ** 18n + BigInt((frac + '0'.repeat(18)).slice(0, 18))).toString();
}

export function weiToEth(wei) {
  try {
    return (BigInt(wei) / 10n ** 18n).toString();
  } catch {
    return '0';
  }
}

/** Unix seconds as a decimal string. */
export function toUnix(dateInput) {
  const ms = new Date(dateInput).getTime();
  if (!Number.isFinite(ms)) return '0';
  return String(Math.floor(ms / 1000));
}

export function randomSaltSeed() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return '0x' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Build the full typed-data payload. */
export function buildTypedData(message) {
  return {
    domain: domain(),
    types: TERM_TYPES,
    primaryType: 'MigrationTerms',
    message,
  };
}

/** Ask the wallet to sign the terms. Returns the raw signature. */
export async function signTerms(message, account) {
  const provider = window.ethereum;
  if (!provider) throw new Error('No injected wallet found.');
  const payload = buildTypedData(message);
  const signature = await provider.request({
    method: 'eth_signTypedData_v4',
    params: [account, JSON.stringify(payload)],
  });
  return { ...payload, signature, signer: account };
}
