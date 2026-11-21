/* Minimal EIP-1193 wallet connection.
 * No bundler and no dependencies: it talks to whatever wallet is injected
 * (MetaMask, Rabby, Coinbase Wallet, …) through window.ethereum.
 */
const BASE_CHAIN_ID = 8453;
const BASE_CHAIN = {
  chainId: '0x2105',
  chainName: 'Base',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: ['https://mainnet.base.org'],
  blockExplorerUrls: ['https://basescan.org'],
};

export const wallet = {
  address: null,
  chainId: null,
  available: typeof window !== 'undefined' && Boolean(window.ethereum),
  onChange: [],       // listeners
  onError: [],        // listeners
};

const provider = () => window.ethereum;
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
const hexToNumber = (h) => (typeof h === 'string' ? Number.parseInt(h, 16) : Number(h));

function emit() {
  for (const fn of wallet.onChange) {
    try { fn({ address: wallet.address, chainId: wallet.chainId }); } catch (e) { console.error(e); }
  }
}
function emitError(error) {
  for (const fn of wallet.onError) {
    try { fn(error); } catch (e) { console.error(e); }
  }
}

async function readAccounts() {
  const p = provider();
  if (!p) return [];
  try { return await p.request({ method: 'eth_accounts' }); } catch { return []; }
}

async function refreshChainId() {
  const p = provider();
  if (!p) return null;
  try { return hexToNumber(await p.request({ method: 'eth_chainId' })); } catch { return null; }
}

export async function connectWallet() {
  const p = provider();
  if (!p) {
    const err = new Error('No injected wallet found. Install MetaMask, Rabby or Coinbase Wallet.');
    emitError(err);
    throw err;
  }
  try {
    const accounts = await p.request({ method: 'eth_requestAccounts' });
    wallet.address = accounts?.[0] ?? null;
    wallet.chainId = await refreshChainId();
    emit();
    return wallet.address;
  } catch (error) {
    emitError(error);
    throw error;
  }
}

export async function switchToBase() {
  const p = provider();
  if (!p) throw new Error('No injected wallet found.');
  try {
    await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: BASE_CHAIN.chainId }] });
  } catch (error) {
    // 4902 = chain not added yet
    if (error?.code === 4902 || error?.data?.originalError?.code === 4902) {
      await p.request({ method: 'wallet_addEthereumChain', params: [BASE_CHAIN] });
    } else {
      emitError(error);
      throw error;
    }
  }
  wallet.chainId = await refreshChainId();
  emit();
  return wallet.chainId;
}

export function disconnectWallet() {
  wallet.address = null;
  emit();
}

export function isBase() {
  return wallet.chainId === BASE_CHAIN_ID;
}

export function shortAddress() {
  return short(wallet.address);
}

/** Restore a previous session without prompting the user. */
export async function restoreWallet() {
  if (!wallet.available) return false;
  const accounts = await readAccounts();
  if (!accounts?.length) return false;
  wallet.address = accounts[0];
  wallet.chainId = await refreshChainId();
  emit();
  return true;
}

/** Listen to provider events. */
export function watchWallet() {
  const p = provider();
  if (!p?.on) return;
  p.on('accountsChanged', (accounts) => {
    wallet.address = accounts?.[0] ?? null;
    if (!wallet.address) disconnectWallet();
    else emit();
  });
  p.on('chainChanged', (chainId) => {
    wallet.chainId = hexToNumber(chainId);
    emit();
  });
  p.on('disconnect', () => {
    wallet.address = null;
    emit();
  });
}

export { BASE_CHAIN_ID, short };
