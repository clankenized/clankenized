/* The creator's signed terms.
 *
 * Two commitments, signed at two different moments:
 *
 *   MigrationTerms — signed BEFORE the collection starts. It locks the
 *   economics (tax, fee slot) and the collection rules (minimum share of the
 *   old supply, deadline). The tax and the fee slot have to be locked early,
 *   otherwise the creator could raise the tax after seeing how much came in.
 *
 *   LaunchTerms — signed just before the launch, once the prebuy money is
 *   there. It locks the identity of the new token (name, symbol, metadata)
 *   and the mined salt that decides its address.
 *
 * The vault stores both and rebuilds the Clanker LaunchParams from them, so
 * whoever triggers the execution cannot change anything.
 */

/**
 * The MigrationVault — the verifying contract of both signatures.
 *
 * There is one vault per migration, so the address is not a constant: it
 * belongs to the migration the user is working on. It is read from the URL
 * (`?vault=0x…`) until the backend serves the migration record, and it falls
 * back to a placeholder so the prototype still runs.
 */
let vaultAddress = '0x1111111111111111111111111111111111111111';

export function setVaultAddress(address) {
  if (typeof address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(address)) {
    vaultAddress = address;
    return true;
  }
  return false;
}

export function getVaultAddress() {
  return vaultAddress;
}

/** The placeholder used before the vault is deployed. */
export const VAULT_PLACEHOLDER = vaultAddress;
export const BASE_CHAIN_ID = 8453;
export const NATIVE_TOKEN = '0x0000000000000000000000000000000000000000';

export const TERM_TYPES = {
  MigrationTerms: [
    { name: 'oldToken', type: 'address' },
    { name: 'taxBps', type: 'uint16' },
    { name: 'feeSlotRecipient', type: 'address' },
    { name: 'feeSlotAdmin', type: 'address' },
    { name: 'minSupplyBps', type: 'uint16' },
    { name: 'collectionDeadline', type: 'uint64' },
  ],
  LaunchTerms: [
    { name: 'oldToken', type: 'address' },
    { name: 'tokenName', type: 'string' },
    { name: 'tokenSymbol', type: 'string' },
    { name: 'tokenContractURI', type: 'string' },
    { name: 'metadataEditable', type: 'bool' },
    { name: 'metadataKeys', type: 'string[]' },
    { name: 'metadataValues', type: 'string[]' },
    { name: 'creatorSalt', type: 'bytes32' },
    { name: 'quoteToken', type: 'address' },
    { name: 'antiSnipeEnabled', type: 'bool' },
    { name: 'collectionDeadline', type: 'uint64' },
    { name: 'routeData', type: 'bytes' },
    { name: 'minSwapOut', type: 'uint256' },
    { name: 'minPrebuyRate', type: 'uint256' },
  ],
};

/**
 * The EIP-712 domain type.
 *
 * It has to be part of the types map: @metamask/eth-sig-util — the library
 * behind MetaMask mobile, OKX and a lot of wallet bridges — fills in an empty
 * `EIP712Domain` when the map does not carry it, and then hashes the domain
 * with no fields at all. The name, version, chainId and verifyingContract
 * would be dropped, the signature would be over a digest nobody else
 * computes, and the vault would reject it.
 */
export const EIP712_DOMAIN_TYPES = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];

/**
 * The types of one primary type only, plus the domain type.
 *
 * EIP-712 allows the primary type, the struct types it references and the
 * domain type — nothing else. A wallet that uses ethers v5 refuses a map
 * with an extra type ("ambiguous primary types or unused types"), and the
 * ones that swallow the error sign the bare struct with a default domain —
 * a signature no verifier accepts.
 */
export function typesFor(primaryType = 'MigrationTerms', variant = 'metamask') {
  // 'metamask' carries the domain type — @metamask/eth-sig-util needs it and
  // hashes the domain with an empty type otherwise, which drops the
  // verifyingContract. 'ethers' leaves it out — ethers v5 and v6 refuse a
  // types map with an extra type. Both produce the same digest.
  if (variant === 'ethers') {
    return { [primaryType]: TERM_TYPES[primaryType] };
  }
  return {
    EIP712Domain: EIP712_DOMAIN_TYPES,
    [primaryType]: TERM_TYPES[primaryType],
  };
}

export function domain() {
  return {
    name: 'Clankenized',
    version: '1',
    chainId: BASE_CHAIN_ID,
    verifyingContract: vaultAddress,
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

/**
 * Unix seconds from a `datetime-local` value that is read as **UTC**.
 * "2026-12-06T12:17" means 12:17 UTC, whatever timezone the browser is in.
 */
export function utcToUnix(dateInput) {
  // the deadline is typed by hand as well, so a space is accepted too
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(dateInput || ''));
  if (!m) return '0';
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  return String(Math.floor(ms / 1000));
}

/** The same value formatted as "YYYY-MM-DD HH:MM UTC". */
export function formatUtc(dateInput) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(dateInput || ''));
  if (!m) return '—';
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]} UTC`;
}

export function randomBytes32() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return '0x' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Build the full typed-data payload. */
export function buildTypedData(message, primaryType = 'MigrationTerms', variant = 'metamask') {
  return {
    domain: domain(),
    types: typesFor(primaryType, variant),
    primaryType,
    message,
  };
}

/**
 * Ask the wallet to sign the terms. Returns the raw signature.
 *
 * The provider is the one the user picked, not whatever happens to be
 * `window.ethereum` — with several wallets installed those are not the same
 * one, and the signature would come from the wrong wallet.
 */
export async function signTerms(message, primaryType, account, provider, form = 'object', variant = 'metamask') {
  const walletProvider = provider || window.ethereum;
  if (!walletProvider) throw new Error('No injected wallet found.');
  const payload = buildTypedData(message, primaryType, variant);
  // The payload goes over as an object. Some wallet SDKs read the domain
  // from `params[1].domain` — with the JSON string they find nothing and sign
  // the struct without the domain separator, which no verifier accepts.
  //
  // `form` picks the encoding: 'object' or 'string'. The caller tries one,
  // checks whether the signature recovers to the creator, and falls back to
  // the other one when it does not.
  let signature;
  if (form === 'string') {
    signature = await walletProvider.request({
      method: 'eth_signTypedData_v4',
      params: [account, JSON.stringify(payload)],
    });
  } else {
    try {
      signature = await walletProvider.request({
        method: 'eth_signTypedData_v4',
        params: [account, payload],
      });
    } catch (error) {
      // a wallet that refuses the object gets the string
      signature = await walletProvider.request({
        method: 'eth_signTypedData_v4',
        params: [account, JSON.stringify(payload)],
      });
    }
  }
  // payloadForm says how the payload went over — the copy of the signed
  // request carries it, so a wrong signature can be traced to the encoding
  return { ...payload, signature, signer: account, payloadForm: form, typesVariant: variant };
}
