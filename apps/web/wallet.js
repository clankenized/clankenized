/* Minimal EIP-1193 wallet connection.
 * No bundler and no dependencies: it talks to whatever wallet is injected
 * (MetaMask, Rabby, Coinbase Wallet, …) through window.ethereum.
 *
 * Discovery is not a one-shot `Boolean(window.ethereum)`:
 *  - EIP-6963 is the standard way a wallet announces itself. We listen for
 *    `eip6963:announceProvider` and ask for announcements with
 *    `eip6963:requestProvider` — this works even when `window.ethereum` is
 *    missing, shadowed or replaced;
 *  - `window.ethereum` / `window.ethereum.providers` is the fallback for
 *    wallets that do not implement EIP-6963;
 *  - extensions inject asynchronously, so the provider can appear long after
 *    the page scripts have run (the `ethereum#initialized` event and a short
 *    poll cover that);
 *  - when several wallets are installed the user picks one in the header
 *    popover, instead of the page guessing.
 */
const BASE_CHAIN_ID = 8453;
const BASE_CHAIN = {
  chainId: '0x2105',
  chainName: 'Base',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: ['https://mainnet.base.org'],
  blockExplorerUrls: ['https://basescan.org'],
};

/* Wallet fingerprints, used to name a provider that does not announce itself. */
const KNOWN_WALLETS = [
  ['isRabby', 'Rabby'],
  ['isMetaMask', 'MetaMask'],
  ['isCoinbaseWallet', 'Coinbase Wallet'],
  ['isBraveWallet', 'Brave Wallet'],
  ['isTrust', 'Trust Wallet'],
  ['isTokenPocket', 'TokenPocket'],
  ['isMathWallet', 'Math Wallet'],
  ['isOKExChain', 'OKX Wallet'],
  ['isFrame', 'Frame'],
  ['isImToken', 'imToken'],
  ['isBackpack', 'Backpack'],
  ['isPhantom', 'Phantom'],
];

export const wallet = {
  address: null,
  chainId: null,
  available: false,      // at least one injected wallet was found
  provider: null,       // the provider we are talking to
  providerName: null,   // "MetaMask", "Rabby", …
  wallets: [],           // [{ name, provider, icon }] — every wallet we found
  onChange: [],          // listeners
  onError: [],           // listeners
};

const hexToNumber = (h) => (typeof h === 'string' ? Number.parseInt(h, 16) : Number(h));
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');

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

/** Human readable name of a provider object. */
function nameOf(p) {
  for (const [flag, name] of KNOWN_WALLETS) {
    if (p?.[flag]) return name;
  }
  return 'Browser wallet';
}

/* ── EIP-6963 announcements ─────────────────────────────────────────── */
const announced = new Map();   // uuid -> { info, provider }

function onAnnounce(event) {
  const detail = event?.detail;
  if (!detail?.provider || !detail?.info?.uuid) return;
  announced.set(detail.info.uuid, detail);
  refreshWallets();
}

/**
 * Every wallet we can reach: the EIP-6963 announcements first, the
 * window.ethereum candidates as a fallback.
 */
export function scanWallets() {
  const found = [];

  for (const detail of announced.values()) {
    if (typeof detail.provider?.request !== 'function') continue;
    found.push({
      name: detail.info.name || nameOf(detail.provider),
      provider: detail.provider,
      icon: detail.info.icon || null,
      rdns: detail.info.rdns || null,
    });

  }

  if (typeof window !== 'undefined' && window.ethereum) {
    const eth = window.ethereum;
    const list = Array.isArray(eth.providers) && eth.providers.length ? eth.providers : [eth];
    for (const p of list) {
      if (!p || typeof p.request !== 'function') continue;
      if (found.some((w) => w.provider === p)) continue;   // already announced
      found.push({ name: nameOf(p), provider: p, icon: null, rdns: null });
    }
  }

  return found;
}

/** The provider we are currently bound to, or a fresh detection. */
function provider() {
  return wallet.provider || scanWallets()[0]?.provider || null;
}

/* ── provider binding ───────────────────────────────────────────────── */
function bindProviderEvents(p) {
  if (!p?.on) return;
  try {
    p.on('accountsChanged', (accounts) => {
      wallet.address = accounts?.[0] ?? null;
      emit();
    });
    p.on('chainChanged', (chainId) => {
      wallet.chainId = hexToNumber(chainId);
      emit();
    });
    p.on('disconnect', () => {
      wallet.address = null;
      emit();
    });
  } catch (e) {
    console.warn('[clankenized] could not bind provider events', e);
  }
}

/**
 * The name of a provider.
 *
 * The announced name comes first: many extensions set `isMetaMask`, so the
 * fingerprint alone would call an OKX or a Rainbow wallet "MetaMask" — and
 * in a dapp browser the bridge would be indistinguishable from the extension
 * the user actually picked.
 */
export function nameFor(p) {
  for (const detail of announced.values()) {
    if (detail.provider === p) return detail.info?.name || nameOf(p);
  }
  for (const w of wallet.wallets) {
    if (w.provider === p) return w.name;
  }
  return p ? nameOf(p) : null;
}

/** Adopt a provider (or clear it). Returns true when the provider changed. */
function adopt(p) {
  if (wallet.provider === p) return false;
  wallet.provider = p;
  wallet.providerName = p ? nameFor(p) : null;
  wallet.available = Boolean(p);
  if (p) bindProviderEvents(p);
  emit();
  return true;
}

/** Re-scan the wallets and keep the binding in sync. */
function refreshWallets() {
  const found = scanWallets();
  const changed = found.length !== wallet.wallets.length
    || found.some((w, i) => w.provider !== wallet.wallets[i]?.provider);
  wallet.wallets = found;
  wallet.available = found.length > 0;

  if (!found.length) {
    if (wallet.provider) adopt(null);
    else emit();
    return;
  }
  if (!wallet.provider || !found.some((w) => w.provider === wallet.provider)) {
    const switched = adopt(found[0].provider);
    // a wallet that was already authorised reconnects on its own
    if (switched) restoreWallet().catch(() => {});
  } else {
    emit();
  }
  if (changed) { /* the list changed — listeners already got the update */ }
}

/** Switch to another installed wallet (from the header popover). */
export async function selectProvider(index) {
  const target = wallet.wallets[index];
  if (!target) return null;
  adopt(target.provider);
  const restored = await restoreWallet();
  if (!restored) {
    // the new wallet needs an explicit permission request
    await connectWallet();
  }
  return target.name;
}

/* ── talking to the wallet ──────────────────────────────────────────── */
async function readAccounts() {
  const p = provider();
  if (!p) return [];
  try {
    const accounts = await p.request({ method: 'eth_accounts' });
    return Array.isArray(accounts) ? accounts : [];
  } catch {
    return [];
  }
}

async function refreshChainId() {
  const p = provider();
  if (!p) return null;
  try { return hexToNumber(await p.request({ method: 'eth_chainId' })); } catch { return null; }
}

/** Turn the raw provider error into something a human can act on. */
export function friendlyError(error) {
  const code = error?.code ?? error?.data?.originalError?.code;
  if (code === 4001) return 'Request rejected in the wallet.';
  if (code === -32002) return 'The wallet already has a pending request — open the wallet window and finish it first.';
  if (code === -32003) return 'The wallet could not reach the network. Try again in a moment.';
  if (code === 4902) return 'Base is not added to the wallet yet.';
  const message = error?.message || String(error);
  if (/No injected wallet/i.test(message)) {
    return 'No injected wallet found. Install MetaMask, Rabby or Coinbase Wallet, then reload this page.';
  }
  if (/user rejected|denied/i.test(message)) return 'Request rejected in the wallet.';
  return message;
}

export async function connectWallet() {
  const p = provider();
  if (!p) {
    const err = new Error(friendlyError({ message: 'No injected wallet found.' }));
    emitError(err);
    throw err;
  }
  if (p !== wallet.provider) adopt(p);
  try {
    const accounts = await p.request({ method: 'eth_requestAccounts' });
    wallet.address = accounts?.[0] ?? null;
    wallet.chainId = await refreshChainId();
    emit();
    return wallet.address;
  } catch (error) {
    const err = new Error(friendlyError(error));
    err.cause = error;
    emitError(err);
    throw err;
  }
}

export async function switchToBase() {
  const p = provider();
  if (!p) {
    const err = new Error(friendlyError({ message: 'No injected wallet found.' }));
    emitError(err);
    throw err;
  }
  try {
    await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: BASE_CHAIN.chainId }] });
  } catch (error) {
    // 4902 = chain not added yet
    if (error?.code === 4902 || error?.data?.originalError?.code === 4902) {
      await p.request({ method: 'wallet_addEthereumChain', params: [BASE_CHAIN] });
    } else {
      const err = new Error(friendlyError(error));
      err.cause = error;
      emitError(err);
      throw err;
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
  const p = provider();
  if (!p) return false;
  if (p !== wallet.provider) adopt(p);
  const accounts = await readAccounts();
  if (!accounts.length) return false;
  wallet.address = accounts[0];
  wallet.chainId = await refreshChainId();
  emit();
  return true;
}

/**
 * Keep looking for injected wallets.
 * Handles late injection (the events and the poll) and a provider that gets
 * replaced while the page is open.
 */
export function watchWallet() {
  if (typeof window === 'undefined') return;

  window.addEventListener('eip6963:announceProvider', onAnnounce);
  window.addEventListener('ethereum#initialized', () => { refreshWallets(); });
  window.addEventListener('eip6963:requestProvider', () => { /* wallets answer with an announcement */ });

  // ask every wallet to announce itself, now and a moment later
  const ask = () => window.dispatchEvent(new Event('eip6963:requestProvider'));
  ask();
  setTimeout(ask, 400);
  setTimeout(ask, 1500);

  refreshWallets();
  restoreWallet().catch(() => {});

  // some extensions inject without any event, and some replace the object
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    const found = scanWallets();
    if (found.length !== wallet.wallets.length
      || found.some((w, i) => w.provider !== wallet.wallets[i]?.provider)) {
      refreshWallets();
      restoreWallet().catch(() => {});
    }
    if (ticks > 80) clearInterval(timer);   // 80 × 250 ms = 20 s
  }, 250);
}

export { BASE_CHAIN_ID, short };
