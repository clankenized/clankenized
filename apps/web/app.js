import {
  wallet, connectWallet, switchToBase, disconnectWallet, restoreWallet, watchWallet, isBase, shortAddress,
  selectProvider,
} from './wallet.js';
import {
  signTerms, buildTypedData, ethToWei, utcToUnix, formatUtc, setVaultAddress, getVaultAddress,
  NATIVE_TOKEN, typesFor, VAULT_PLACEHOLDER,
} from './terms.js';
import {
  readMigration, readState, readBalance, sendTx, runKeeper, readQuote,
  readMigrationRecord, saveMigrationRecord, saveLaunchTerms,
} from './chain.js';

/* Clankenized — the frontend.
 * Every number on the screen comes from the chain: the token is read through
 * /api/inspect, the launch is simulated with eth_call against the Clanker v5
 * factory on Base and the migration itself runs through /api/tx and
 * /api/keeper. Nothing on the screen is sample data.
 */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const fmt = (n, d = 2) => n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const short = (a) => a && a.length > 14 ? a.slice(0, 6) + '…' + a.slice(-4) : a || '';
/**
 * Escape a value for the HTML.
 *
 * Some of the values on the screen come from outside the app: the symbol of
 * the old token is whatever its contract returns, the name of an installed
 * wallet comes from the extension. They are never trusted.
 */
const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');
/** Wei as ETH, with the small numbers readable. */
const ethOf = (wei) => {
  try {
    const value = BigInt(wei || 0);
    const whole = value / 10n ** 18n;
    const frac = (value % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
    return frac ? `${whole}.${frac.slice(0, 6)}` : String(whole);
  } catch {
    return '0';
  }
};
const fmtNumber = (n) => {
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { maximumFractionDigits: n < 1 ? 6 : 2 });
};

/* The vault is deployed per migration, so its address comes with the
 * migration: ?vault=0x… directly, or ?id=0x… which the API resolves through
 * the VaultFactory (CREATE2, so the address is known before the deployment). */
const vaultParams = new URLSearchParams(location.search);
const vaultFromUrl = vaultParams.get('vault');
// The vault in the URL is only a hint — the address the terms are signed
// against is always the one the factory predicts, set when the migration is
// looked up. A vault from the URL must never end up in the EIP-712 domain.
if (vaultFromUrl) setVaultAddress(vaultFromUrl);

const vaultFromId = vaultParams.get('id');
if (vaultFromId && !vaultFromUrl) {
  fetch(`/api/vault?id=${encodeURIComponent(vaultFromId)}`)
    .then((res) => (res.ok ? res.json() : null))
    .then((json) => {
      if (json?.vault) {
        setVaultAddress(json.vault);
        if (typeof renderTerms === 'function') renderTerms();
        if (typeof renderLaunch === 'function') renderLaunch();
      }
    })
    .catch(() => {});
}

/* ── measured curve (1% tax, anti-snipe off, ETH quote) ─────────────── */
const ANCHORS = [
  { gross: 0.01, keep: 98.6 },
  { gross: 0.1, keep: 95.2 },
  { gross: 0.5, keep: 82.6 },
  { gross: 1.0, keep: 70.9 },
  { gross: 4.0, keep: 38.3 },
];
const START_PRICE = 2.4701e-9; // ETH per token at the pool start tick
const COMMISSION = 0.01;
const GAS_ETH = 0.00002;

function keepPct(gross, taxPct) {
  let keep;
  if (gross <= ANCHORS[0].gross) keep = ANCHORS[0].keep;
  else if (gross >= ANCHORS.at(-1).gross) {
    const a = ANCHORS.at(-2), b = ANCHORS.at(-1);
    const t = (Math.log(gross) - Math.log(a.gross)) / (Math.log(b.gross) - Math.log(a.gross));
    keep = a.keep + (b.keep - a.keep) * t;
  } else {
    const i = ANCHORS.findIndex((x, k) => k < ANCHORS.length - 1 && x.gross <= gross && gross <= ANCHORS[k + 1].gross);
    const a = ANCHORS[i], b = ANCHORS[i + 1];
    const t = (Math.log(gross) - Math.log(a.gross)) / (Math.log(b.gross) - Math.log(a.gross));
    keep = a.keep + (b.keep - a.keep) * t;
  }
  // tax adjustment relative to the 1% baseline of the measured curve
  return Math.max(0, Math.min(100, keep * ((1 - 0.01) / (1 - taxPct / 100))));
}

const state = {
  token: { addr: '', creator: '', admin: '', supply: '0', decimals: 18, symbol: '', name: '' },
  tax: 1.5,
  gross: 0.1,
  step: 1,
  signed: null,            // the signed migration terms
  imageFailed: false,
  launch: { salt: null, prepared: null, signed: null, quote: null, minSwapOut: '0' },
  preflight: null,         // the real simulation of the launch
  quote: null,             // the live 0x quote of the collected balance
  // the migration vault — one per migration, deployed with CREATE2
  vault: { id: '', address: '', deployed: false, factory: '', verified: false },
  // what the chain says about the vault
  chain: null,
  // the stored record of this migration, when it was loaded from the index
  record: null,
  recordError: null,        // why the last record write failed
  signerMismatch: false,    // the wallet signed with another key
  signedSigner: null,       // the address the signature really belongs to
};

/* ── step navigation ───────────────────────────────────────────────── */
function goStep(n) {
  state.step = n;
  $$('.panel').forEach((p) => p.classList.toggle('is-active', +p.dataset.panel === n));
  $$('.step').forEach((s) => {
    const active = +s.dataset.step === n;
    s.classList.toggle('is-active', active);
    s.classList.toggle('is-done', +s.dataset.step < n);
    // keep the active step visible in the horizontal rail (mobile)
    if (active && s.parentElement.scrollWidth > s.parentElement.clientWidth) {
      s.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }
  });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
$$('.step').forEach((s) => s.addEventListener('click', () => goStep(+s.dataset.step)));
$('#btnToStep2').addEventListener('click', () => goStep(2));
$('#btnToStep3').addEventListener('click', () => goStep(3));
$('#btnToStep4').addEventListener('click', () => goStep(4));
$('#btnToStep5').addEventListener('click', () => goStep(5));

/* ── detection ─────────────────────────────────────────────────────── */
const isAddr = (v) => /^0x[0-9a-fA-F]{40}$/.test(v);

function renderDetected(t, meta, { keepIdentity = false } = {}) {
  // The chain fills in the token — but for a stored migration the creator and
  // the admin come from the record, not from a chain that cannot read them.
  const identity = keepIdentity
    ? { creator: state.token.creator, admin: state.token.admin }
    : {};
  state.token = { ...state.token, ...t, ...identity };
  $('#srcLogo').textContent = t.logo;
  $('#srcName').textContent = t.name;
  $('#srcAddr').textContent = t.addrShort;
  $('#srcLaunchpad').textContent = t.launchpad;
  $('#srcPair').textContent = t.pair;
  $('#srcLiq').textContent = t.liq;
  $('#srcVol').textContent = t.vol;
  $('#srcHolders').textContent = t.holders;
  const locked = String(t.version || '').startsWith('Clanker');
  const creatorEl = $('#srcCreator');
  const adminEl = $('#srcAdmin');
  if (!keepIdentity) {
    creatorEl.value = t.creator && t.creator !== 'not found' && t.creator !== '—' ? t.creator : '';
    adminEl.value = t.admin && t.admin !== 'not found' && t.admin !== '—' ? t.admin : '';
  }
  creatorEl.readOnly = locked;
  adminEl.readOnly = locked;
  $('#creatorHint').textContent = locked
    ? 'Read from the chain — the creator signs the terms, the admin can later re-point the fee slot.'
    : 'Not readable on chain for this launchpad — type the creator and admin addresses manually. The creator is the one who signs the terms.';
  $('#srcVersion').textContent = t.version;
  $('#srcVersion').className = 'badge ' + (t.versionClass || '');
  $('#sumLogo').textContent = t.logo;
  $('#sumName').textContent = t.name;
  $('#sumAddr').textContent = t.addrShort;
  renderSummary();
  if (!keepIdentity) {
    $('#slotRecipient').textContent = t.creator;
    $('#slotAdmin').textContent = t.admin;
  }
  $('#checks').innerHTML = t.checks
    .map((c) => {
      if (c.info) return `<li class="check info"><span>\u00b7</span> ${c.label}</li>`;
      if (c.warn) return `<li class="check warn"><span>!</span> ${c.label}</li>`;
      return `<li class="check ${c.ok ? 'ok' : 'bad'}"><span>${c.ok ? '\u2714' : '\u2715'}</span> ${c.label}</li>`;
    })
    .join('');
  $('#dataState').textContent = meta.state;
  $('#dataState').style.color = meta.live ? 'var(--accent)' : 'var(--warn)';
  $('#detectStatus').textContent = meta.status;
}

/**
 * Read the old token from Base.
 *
 * `keepIdentity` is for a stored migration: the creator, the admin and the
 * name of the new token come from the record, not from the chain — the chain
 * only fills in what the record does not know (the supply, the decimals, the
 * pool).
 */
async function inspectToken(raw, { keepIdentity = false } = {}) {
  const res = await fetch('/api/inspect?address=' + raw);
  if (!res.ok) throw new Error('inspect failed ' + res.status);
  const d = await res.json();
    const c = d.checks || {};
    const version = d.clankerVersion === 'v5' ? 'Clanker v5' : d.clankerVersion === 'v4' ? 'Clanker v4' : 'External token';
    const sell = d.sell || {};
    const sellLabel = sell.state === 'yes'
      ? `Can be sold for WETH — ${ethOf(sell.buyAmount)} ETH for ${sell.bps != null ? (sell.bps / 100) : '?'}% of the supply (no honeypot)`
      : sell.state === 'no'
        ? `Cannot be sold for WETH — ${sell.reason || 'no route'}`
        : 'Sellability not verified right now — the preflight quotes it again before you sign';
    const liq = d.pool ? d.pool.liquidityUsd : 0;
    renderDetected({
      name: d.name || 'Unknown token',
      logo: (d.symbol || '?').slice(0, 2).toUpperCase(),
      addrShort: short(raw),
      launchpad: d.pool ? d.pool.source : 'no indexed pool found',
      pair: d.pool ? d.pool.quoteSymbol : '—',
      liq: d.pool ? '$' + fmt(liq, 0) : '—',
      vol: d.pool ? '$' + fmt(d.pool.volume24h, 0) : '—',
      holders: '—',
      creator: d.creator || 'not found',
      admin: d.admin || 'not found',
      version,
      versionClass: d.clankerVersion ? 'badge-ok' : 'badge-warn',
      checks: [
        { ok: c.hasPool, label: 'Pool found with liquidity' },
        sell.state === 'yes'
          ? { ok: true, label: sellLabel }
          : sell.state === 'no'
            ? { ok: false, label: sellLabel }
            : { warn: true, label: sellLabel },
        c.depth
          ? { ok: true, label: `Deep enough for a 1x swap — the pool holds $${fmt(liq, 0)}` }
          : { warn: true, label: `Thin pool: $${fmt(liq, 0)} of liquidity — the swap will move the price` },
        c.liquid
          ? { ok: true, label: 'Liquidity above $1,000' }
          : { warn: true, label: 'Liquidity below $1,000 — the migration will be small' },
        { info: true, label: 'Token metadata readable — the old token keeps its own name and symbol' },
        c.clankerNative
          ? { ok: true, label: 'Native Clanker token — creator and fee slot read from chain' }
          : { info: true, label: 'External token — the old creator and admin have to be entered by hand' },
      ],
    }, { state: 'live data', live: true, status: 'Read live from Base mainnet.' }, { keepIdentity });
    state.token.addr = raw;
    state.token.supply = d.totalSupply || state.token.supply || '0';
    state.token.decimals = d.decimals ?? state.token.decimals ?? 18;
    state.token.symbol = d.symbol || state.token.symbol;
    state.token.name = d.name || state.token.name;
    if (!keepIdentity) {
      // carry the identity of the old token over to the new one
      $('#metaName').value = d.name || '';
      $('#metaSymbol').value = (d.symbol || '').toUpperCase().slice(0, 12);
      syncCreatorAdmin();
    }
    renderSummary();
    refreshMigration();
    return d;
}

async function detect() {
  const raw = $('#tokenInput').value.trim();
  const btn = $('#btnDetect');
  if (!raw) {
    $('#detectStatus').textContent = 'Paste the contract address of the token you want to migrate.';
    return;
  }
  if (!isAddr(raw)) {
    $('#detectStatus').textContent = 'That does not look like a contract address.';
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Checking…';
  $('#detectStatus').textContent = 'Reading Base mainnet…';
  try {
    await inspectToken(raw);
  } catch (e) {
    $('#detectStatus').textContent = 'Live check unavailable (' + e.message + ') — the rest of the prototype still works.';
    renderDetected({
      name: 'Unknown token', logo: '?', addrShort: short(raw), launchpad: 'not found on Base',
      pair: '—', liq: '—', vol: '—', holders: '—', creator: '—', admin: '—',
      version: 'unverified', versionClass: 'badge-warn',
      checks: [{ ok: false, label: 'No pool with liquidity found for this address on Base' }],
    }, { state: 'unverified', live: false, status: 'Could not read this address.' });
    state.token.addr = raw;
    renderSummary();
    refreshMigration();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Detect';
  }
}

function syncCreatorAdmin() {
  state.token.creator = $('#srcCreator').value.trim();
  state.token.admin = $('#srcAdmin').value.trim();
  state.signed = null;
  renderTerms();
}
$('#srcCreator').addEventListener('input', syncCreatorAdmin);
$('#srcAdmin').addEventListener('input', syncCreatorAdmin);

$('#btnDetect').addEventListener('click', () => detect());

/* ── the migration vault ─────────────────────────────────────────────── */
/* One vault per migration, deployed by the VaultFactory with CREATE2. The
 * address is therefore known before anything is deployed: the creator checks
 * the bytecode, signs the terms against that address and only then pays for
 * the deployment. Both signatures are made against the vault address, so a
 * signature is only ever valid for the migration it was made for. */

const EXPLORER = 'https://basescan.org';
const explorerTx = (hash) => `${EXPLORER}/tx/${hash}`;
const explorerAddress = (address) => `${EXPLORER}/address/${address}`;

/** Ask the factory for the vault of this migration. */
async function refreshMigration() {
  const oldToken = state.token.addr;
  if (!isAddr(oldToken)) return;
  try {
    const m = await readMigration(oldToken, 0);
    const changed = state.vault.address
      && state.vault.address.toLowerCase() !== m.vault.toLowerCase();
    // the vault comes from the factory, so it is the one the creator signs against
    state.vault = { id: m.id, address: m.vault, deployed: m.deployed, factory: m.factory, verified: true };
    setVaultAddress(m.vault);
    if (changed) {
      // a different vault means a different domain: the signatures are void
      state.signed = null;
      state.launch.signed = null;
      state.launch.prepared = null;
      state.launch.salt = null;
    }
    renderVault();
    await refreshVaultState();
  } catch (error) {
    console.warn('[clankenized] migration lookup failed:', error.message);
    renderVault(error.message);
  }
}

/** Read the vault: the terms, the collection and the launch. */
async function refreshVaultState() {
  if (!state.vault.address) return;
  try {
    state.chain = await readState(state.vault.address, wallet.address || '');
    // the chain knows whether the vault is deployed
    state.vault.deployed = Boolean(state.chain.deployed);
    // the collected balance is worth something only after the holders deposited
    await refreshQuote();
    renderVault();
    renderTermsLock();
    renderCollection();
    renderLaunch();
    // the simulation needs the vault — it is known once the terms are on chain
    schedulePreflight();
  } catch (error) {
    // a vault that is not deployed yet has no code — that is not an error
    if (state.vault.deployed) {
      console.warn('[clankenized] vault state unavailable:', error.message);
    }
  }
}

function renderVault(error) {
  const el = $('#vaultStatus');
  const addrEl = $('#vaultAddress');
  const idEl = $('#vaultId');
  if (!el) return;

  // the record is only an index — the chain is what holds the money. When the
  // write failed, the reason is shown here instead of being swallowed.
  const recErr = $('#recordError');
  if (recErr) {
    recErr.hidden = !state.recordError;
    recErr.innerHTML = state.recordError
      ? `<span class="check bad"><span>✕</span></span> ${state.signerMismatch
          ? 'The signature is not from the creator — '
          : 'The migration record was not stored — '}${esc(state.recordError)}. `
        + (state.signerMismatch
          ? 'The vault checks the signature the same way, so the terms would be rejected on chain too. '
          : 'The migration itself is unaffected: the vault, the terms and the deposits live on chain. ')
        + `<button class="chip-btn" id="btnRetryRecord" type="button">Try again</button>`
      : '';
  }

  if (error) {
    el.innerHTML = `<span class="check bad"><span>✕</span></span> The vault factory is not reachable — ${esc(error)}`;
    return;
  }

  const v = state.vault;
  if (!v.address) {
    el.innerHTML = '<span class="check info"><span>·</span></span> Detect the old token to get the migration vault.';
    return;
  }
  if (idEl) idEl.textContent = v.id ? `${v.id.slice(0, 10)}…${v.id.slice(-6)}` : '—';
  if (addrEl) {
    addrEl.innerHTML = `<a href="${esc(explorerAddress(v.address))}" target="_blank" rel="noopener" class="mono">${esc(v.address)}</a>`;
  }

  const chain = state.chain;
  if (!v.deployed) {
    el.innerHTML = '<span class="check info"><span>·</span></span> The vault address is known — it is deployed with CREATE2, so the creator can check the bytecode before anything is spent.';
  } else if (chain && chain.migrationTermsSet) {
    el.innerHTML = '<span class="check ok"><span>✔</span></span> The vault is deployed and the migration terms are on chain.';
  } else {
    el.innerHTML = '<span class="check ok"><span>✔</span></span> The vault is deployed — the migration terms can be submitted.';
  }

  const deployBtn = $('#btnDeployVault');
  const submitBtn = $('#btnSubmitTerms');
  if (deployBtn) deployBtn.hidden = v.deployed;
  // a signature the vault would reject is not worth a transaction
  if (submitBtn) submitBtn.hidden = !v.deployed || !state.signed || state.signerMismatch;

  // the link the holders get
  const linkEl = $('#shareLink');
  if (linkEl) {
    const link = shareLink();
    linkEl.innerHTML = link
      ? `<a href="${esc(link)}" class="mono">${esc(link)}</a>`
      : '—';
  }
  const copyBtn = $('#btnCopyLink');
  if (copyBtn) copyBtn.hidden = !v.id;
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('#btnRetryRecord')) return;
  e.preventDefault();
  storeRecord(state.launch.signed ? 'launch' : 'migration');
});

$('#btnDeployVault')?.addEventListener('click', async () => {
  const btn = $('#btnDeployVault');
  btn.disabled = true;
  btn.textContent = 'Deploying…';
  try {
    const { hash } = await sendTx('deployMigration', { migrationId: state.vault.id });
    toast('Vault deployed — ' + hash.slice(0, 10) + '…', 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The deployment failed', 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Deploy the vault';
  }
});

$('#btnSubmitTerms')?.addEventListener('click', async () => {
  const btn = $('#btnSubmitTerms');
  if (!state.signed) return;
  btn.disabled = true;
  btn.textContent = 'Submitting…';
  try {
    const { hash } = await sendTx('submitMigrationTerms', {
      vault: state.vault.address,
      terms: state.signed.message,
      signature: state.signed.signature,
    });
    toast('Migration terms submitted — ' + hash.slice(0, 10) + '…', 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The submission failed', 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Submit the migration terms';
  }
});

/* ── the migration record ────────────────────────────────────────────── */
/* A migration is addressed by its id — the CREATE2 salt. The record keeps
 * the signed terms and the metadata, so the migration survives the browser
 * that created it: anybody can submit the terms, and the holders get a link
 * that opens the migration instead of an empty form. */

const MIGRATION_ID = (new URLSearchParams(location.search).get('id') || '').trim();

/** The unix timestamp as the deadline input wants it — UTC, always. */
function unixToUtcInput(value) {
  const ms = typeof value === 'number' ? value * 1000 : Date.parse(value);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** Open a migration from its record. */
async function loadMigration(id) {
  try {
    const { record } = await readMigrationRecord(id);
    if (!record) throw new Error('no such migration');

    state.record = record;
    state.token.addr = record.old_token;
    state.token.creator = record.creator;
    state.token.admin = record.fee_slot_admin || record.creator;
    state.tax = Number(record.tax_bps || 0) / 100;

    setVaultAddress(record.vault);
    // the record may still name the vault of an older factory — the vault
    // always comes from the factory, and a signature is only valid for the
    // vault it was made for
    await refreshMigration();

    if (record.migration_terms
      && String(record.vault).toLowerCase() === state.vault.address.toLowerCase()) {
      state.signed = {
        domain: { name: 'Clankenized', version: '1', chainId: 8453, verifyingContract: record.vault },
        types: typesFor('MigrationTerms'),
        primaryType: 'MigrationTerms',
        message: record.migration_terms.message,
        signature: record.migration_terms.signature,
        signer: record.creator,
      };
    }
    const deadline = unixToUtcInput(record.collection_deadline);
    if (deadline) $('#collectionDeadline').value = deadline;
    $('#srcCreator').value = record.creator;
    $('#srcAdmin').value = state.token.admin;
    $('#minSupplyPct').value = String(Number(record.min_supply_bps || 0) / 100);

    if (record.metadata) {
      const meta = record.metadata;
      if (meta.name) $('#metaName').value = meta.name;
      if (meta.symbol) $('#metaSymbol').value = meta.symbol;
      if (meta.uri) $('#metaURI').value = meta.uri;
      if (meta.image) $('#metaImageUri').value = meta.image;
      if (meta.description) $('#metaDescription').value = meta.description;
    }

    renderTerms();
    renderLaunch();
    renderVault();
    await refreshVaultState();
    // the chain fills in what the record does not know — the supply, the
    // decimals, the pool — and the summary shows the old token
    try {
      await inspectToken(record.old_token, { keepIdentity: true });
    } catch (error) {
      console.warn('[clankenized] the token could not be read:', error.message);
    }
    renderSummary();
    toast('Migration loaded — ' + short(record.old_token), 'ok');
  } catch (error) {
    console.warn('[clankenized] could not load the migration:', error.message);
    toast(error.message || 'Could not load the migration', 'bad');
  }
}

/** Store the signed terms, so the migration is not lost with this tab. */
async function storeRecord(kind) {
  if (!state.vault.id) return;
  try {
    if (kind === 'launch') {
      if (!state.launch.signed) return;
      await saveLaunchTerms(state.vault.id, {
        message: state.launch.signed.message,
        signature: state.launch.signed.signature,
      }, {
        name: $('#metaName').value.trim(),
        symbol: $('#metaSymbol').value.trim(),
        uri: $('#metaURI').value.trim(),
        image: $('#metaImageUri').value.trim(),
        description: $('#metaDescription').value.trim(),
      });
    } else {
      if (!state.signed) return;
      // the signature is bound to the vault address in the domain — if the two
      // disagree, the record and the chain would read different payloads
      const signedVault = state.signed?.domain?.verifyingContract || '';
      if (signedVault && state.vault.address && signedVault.toLowerCase() !== state.vault.address.toLowerCase()) {
        throw new Error(`the terms were signed against the vault ${signedVault}, but this migration uses ${state.vault.address}`);
      }
      const res = await saveMigrationRecord({
        id: state.vault.id,
        oldToken: state.token.addr,
        attempt: 0,
        vault: state.vault.address,
        creator: state.token.creator,
        terms: { message: state.signed.message, signature: state.signed.signature },
      });
      state.signedSigner = res.signer || null;
    }
    state.recordError = null;
    state.signerMismatch = false;
    renderVault();
    return true;
  } catch (error) {
    // the migration still works on chain — only the index is missing
    console.warn('[clankenized] the migration record was not stored:', error.message);
    const detail = error.detail && typeof error.detail === 'object' ? error.detail : null;
    const creator = state.token.creator || '';
    if (detail?.domainless) {
      // the wallet hashed the struct without the EIP-712 domain — the
      // signature is valid for the creator but over the wrong digest
      state.signerMismatch = true;
      state.recordError = 'the wallet signed the terms without the domain separator, so the signature is over the wrong digest and the vault would reject it. '
        + `The signature came from ${wallet.providerName || 'the browser wallet'}: a dapp browser's wallet bridge often signs the bare struct and drops the EIP-712 domain. `
        + 'Switch to the extension itself in the wallet menu, or open this page in a normal desktop browser — the vault only accepts the standard EIP-712 digest.';
    } else if (detail?.signer && creator && detail.signer.toLowerCase() !== creator.toLowerCase()) {
      // The wallet signed with another key — a session key under a managed
      // wallet, for example. The vault recovers the signature the same way,
      // so the terms would be rejected on chain as well.
      state.signerMismatch = true;
      state.recordError = `the wallet signed with ${detail.signer}, not with the creator ${creator}. `
        + 'The terms have to be signed by the creator\'s own key — a wallet that signs with a session key cannot sign for this migration.';
    } else {
      state.signerMismatch = false;
      state.recordError = String(error.message || error);
    }
    renderVault();
    toast('The migration record could not be stored: ' + state.recordError, 'bad');
    error.recordError = state.recordError;
    throw error;
  }
}

/** The link the holders get. */
function shareLink() {
  if (!state.vault.id) return '';
  const url = new URL(location.origin + location.pathname);
  url.searchParams.set('id', state.vault.id);
  return url.toString();
}

$('#btnCopyLink')?.addEventListener('click', async () => {
  const link = shareLink();
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    toast('Migration link copied', 'ok');
  } catch {
    toast('Clipboard blocked — the link is shown above', 'bad');
  }
});

/* ── tax ───────────────────────────────────────────────────────────── */
function renderTax() {
  const t = state.tax;
  $('#taxValue').textContent = t + '%';
  $('#sumTax').textContent = t + '%';
  renderSummary();
  const protocol = Math.max(0.5, Math.min(1, t * 0.1));
  const creator = t - protocol;
  $('#legendCreator').textContent = creator.toFixed(2) + '%';
  const bar = $('#splitBar');
  bar.innerHTML = `
    <div class="seg seg-protocol" style="width:${(protocol / t) * 100}%">protocol</div>
    <div class="seg seg-creator" style="width:${(creator / t) * 100}%">creator</div>`;
}
$('#taxRange').addEventListener('input', (e) => {
  state.tax = +e.target.value;
  // the tax is part of the signed terms — a new value means a new signature
  state.signed = null;
  renderTax();
  renderTerms();
  renderPreflight();
});


/* ── creator terms ───────────────────────────────────────────────────── */
const defaultDeadline = () => {
  const d = new Date(Date.now() + 14 * 864e5);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};
$('#collectionDeadline').value = defaultDeadline();

/* ── the deadline picker ───────────────────────────────────────────────
 * The native datetime-local field opens in Chrome, but in most in-app
 * browsers and desktop WebViews it has no picker at all and cannot even be
 * focused — so the deadline goes into a plain text field and the calendar
 * below is ours. Everything is UTC: the chain knows nothing else.
 */
const dl = { y: 0, m: 0, d: 0, hh: 0, mm: 0, view: null };
const dlPad = (n) => String(n).padStart(2, '0');

/** Read the field — "YYYY-MM-DD HH:MM" or "YYYY-MM-DDTHH:MM". */
function dlRead() {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String($('#collectionDeadline').value || '').trim());
  if (!m) return null;
  return { y: +m[1], m: +m[2] - 1, d: +m[3], hh: +m[4], mm: +m[5] };
}

/** Write the field and refresh everything that depends on it. */
function dlWrite(v) {
  Object.assign(dl, v);
  $('#collectionDeadline').value = `${v.y}-${dlPad(v.m + 1)}-${dlPad(v.d)} ${dlPad(v.hh)}:${dlPad(v.mm)}`;
  state.signed = null;
  renderTerms();
}

/** The days of the month that is on screen. */
function dlRender() {
  const view = dl.view || { y: dl.y, m: dl.m };
  dl.view = view;
  $('#dlMonth').textContent = new Date(Date.UTC(view.y, view.m, 1))
    .toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const start = (new Date(Date.UTC(view.y, view.m, 1)).getUTCDay() + 6) % 7;  // Monday first
  const days = new Date(Date.UTC(view.y, view.m + 1, 0)).getUTCDate();
  const now = new Date();
  const todayKey = now.getUTCFullYear() * 10000 + (now.getUTCMonth() + 1) * 100 + now.getUTCDate();
  const cells = [];
  for (let i = 0; i < start; i++) cells.push('<span class="dl-day empty"></span>');
  for (let d = 1; d <= days; d++) {
    const key = view.y * 10000 + (view.m + 1) * 100 + d;
    const cls = ['dl-day'];
    if (key === todayKey) cls.push('today');
    if (view.y === dl.y && view.m === dl.m && d === dl.d) cls.push('sel');
    cells.push(`<button class="${cls.join(' ')}" type="button" data-dl-day="${d}">${d}</button>`);
  }
  $('#dlDays').innerHTML = cells.join('');
  $('#dlHour').value = dlPad(dl.hh);
  $('#dlMinute').value = dlPad(dl.mm);
}

function dlOpen() {
  const current = dlRead() || dlRead() || {
    y: new Date().getUTCFullYear(),
    m: new Date().getUTCMonth(),
    d: new Date().getUTCDate(),
    hh: 12,
    mm: 0,
  };
  Object.assign(dl, current);
  dl.view = { y: current.y, m: current.m };
  $('#deadlineMenu').hidden = false;
  $('#btnDeadlinePick').setAttribute('aria-expanded', 'true');
  dlRender();
}

function dlClose() {
  $('#deadlineMenu').hidden = true;
  $('#btnDeadlinePick').setAttribute('aria-expanded', 'false');
}

$('#btnDeadlinePick')?.addEventListener('click', () => {
  if ($('#deadlineMenu').hidden) dlOpen(); else dlClose();
});
$('#dlPrev')?.addEventListener('click', () => {
  const d = new Date(Date.UTC(dl.view.y, dl.view.m - 1, 1));
  dl.view = { y: d.getUTCFullYear(), m: d.getUTCMonth() };
  dlRender();
});
$('#dlNext')?.addEventListener('click', () => {
  const d = new Date(Date.UTC(dl.view.y, dl.view.m + 1, 1));
  dl.view = { y: d.getUTCFullYear(), m: d.getUTCMonth() };
  dlRender();
});
$('#dlDays')?.addEventListener('click', (e) => {
  // the calendar is re-rendered, so the click must not reach the handler
  // that closes the menu when it happens outside of it
  e.stopPropagation();
  const btn = e.target.closest('[data-dl-day]');
  if (!btn) return;
  dl.y = dl.view.y;
  dl.m = dl.view.m;
  dl.d = Number(btn.dataset.dlDay);
  dlRender();
});
$('#dlApply')?.addEventListener('click', () => {
  const hh = Math.min(23, Math.max(0, Number($('#dlHour').value || 0)));
  const mm = Math.min(59, Math.max(0, Number($('#dlMinute').value || 0)));
  dlWrite({ y: dl.y, m: dl.m, d: dl.d, hh, mm });
  dlClose();
});
$('#dlPresets')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const btn = e.target.closest('[data-dl-hours]');
  if (!btn) return;
  const d = new Date(Date.now() + Number(btn.dataset.dlHours) * 3600e3);
  dlWrite({
    y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(),
    hh: d.getUTCHours(), mm: d.getUTCMinutes(),
  });
  dlClose();
});
document.addEventListener('click', (e) => {
  if ($('#deadlineMenu')?.hidden) return;
  if (e.target.closest('#deadlineMenu') || e.target.closest('#btnDeadlinePick')) return;
  dlClose();
});

/* The metadata is handed to Clanker by value — it is stored on-chain by the
 * token contract itself (name, symbol, extraMetadata). The only thing that
 * has to live somewhere else is the image file, because bytes cannot go on
 * chain. Everything else is optional: real v5 tokens on Base launch with an
 * empty contractURI and no image at all.
 */
const META_FIELDS = [
  { key: 'description', sel: '#metaDescription' },
  { key: 'twitter', sel: '#metaTwitter' },
  { key: 'telegram', sel: '#metaTelegram' },
  { key: 'website', sel: '#metaWebsite' },
];

function metaEntries() {
  const entries = [];
  const image = $('#metaImageUri').value.trim();
  if (image) entries.push(['image', image]);
  for (const f of META_FIELDS) {
    const value = $(f.sel).value.trim();
    if (value) entries.push([f.key, value]);
  }
  return entries;
}

/* ── image upload ───────────────────────────────────────────────────── */
const MAX_UPLOAD = 2 * 1024 * 1024;
const zone = $('#uploadZone');
const fileInput = $('#imageInput');

function toBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(new Error('could not read the file'));
    reader.readAsDataURL(file);
  });
}

function showImage(url, name, size) {
  $('#imagePreview').src = url;
  $('#imagePreview').hidden = false;
  $('#uploadEmpty').hidden = true;
  $('#uploadMeta').hidden = false;
  $('#uploadName').textContent = `${name} · ${(size / 1024).toFixed(0)} KB`;
}

async function handleImage(file) {
  if (!file) return;
  if (!file.type.startsWith('image/')) {
    toast('That is not an image file', 'bad');
    return;
  }
  if (file.size > MAX_UPLOAD) {
    toast(`The image is ${(file.size / 1048576).toFixed(1)} MB — the limit is 2 MB`, 'bad');
    return;
  }
  showImage(URL.createObjectURL(file), file.name, file.size);
  state.imageFailed = false;
  $('#uploadStatus').innerHTML = '<span class="spin">pinning to IPFS…</span>';

  try {
    const dataBase64 = await toBase64(file);
    const res = await fetch('/api/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        filename: file.name,
        contentType: file.type,
        dataBase64,
        vault: state.vault.address,
        creator: state.token.creator,
      }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.hint ? `${json.error} — ${json.hint}` : json.error || `upload failed (${res.status})`);
    $('#metaImageUri').value = json.uri;
    $('#uploadStatus').innerHTML = `pinned · <b class="mono">${esc(json.uri)}</b>`;
    state.signed = null;
    renderTerms();
    toast('Image pinned', 'ok');
  } catch (error) {
    $('#uploadStatus').innerHTML = '<b>not pinned</b>';
    state.imageFailed = true;
    console.warn('[clankenized] image not pinned:', error.message);
    toast('Image not pinned — the token can still launch without one', 'bad');
    renderTerms();
  }
}

zone.addEventListener('click', () => fileInput.click());
zone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
fileInput.addEventListener('change', () => handleImage(fileInput.files[0]));
['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('is-over'); }));
['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove('is-over'); }));
zone.addEventListener('drop', (e) => handleImage(e.dataTransfer.files[0]));

/* ── migration terms: signed before the collection starts ─────────────── */
function migrationMessage() {
  return {
    oldToken: state.token.addr || NATIVE_TOKEN,
    taxBps: String(Math.round(state.tax * 100)),
    feeSlotRecipient: state.token.creator || NATIVE_TOKEN,
    feeSlotAdmin: state.token.admin || NATIVE_TOKEN,
    minSupplyBps: String(Math.round(Number($('#minSupplyPct').value || 0) * 100)),
    collectionDeadline: utcToUnix($('#collectionDeadline').value),
  };
}

/* ── launch terms: signed just before the launch ─────────────────────── */

/**
 * The floor of the launch buy — the minimum number of new token wei the
 * prebuy has to buy per wei of ETH.
 *
 * The simulation of the prepared launch gives the rate; the tolerance the
 * creator picks is the margin on it. The vault refuses a launch that buys
 * less than this, so a launch that would empty the holders' ETH into a bad
 * price does not happen at all.
 */
function prebuyFloor() {
  const p = state.launch.prepared;
  if (!p || !p.prebuyRate) return '0';
  try {
    const tolerance = BigInt(Math.round(Number($('#prebuyFloorPct')?.value || 25) * 100));
    const rate = BigInt(p.prebuyRate);
    return ((rate * (10000n - tolerance)) / 10000n).toString();
  } catch {
    return '0';
  }
}

/** The same floor as a readable number of new tokens per ETH. */
function prebuyFloorPerEth() {
  const floor = prebuyFloor();
  if (!floor || floor === '0') return '0';
  try {
    return fmtNumber(Number(BigInt(floor)) / 1e18);
  } catch {
    return '0';
  }
}

function launchMessage() {
  const entries = metaEntries();
  return {
    oldToken: state.token.addr || NATIVE_TOKEN,
    tokenName: $('#metaName').value.trim(),
    tokenSymbol: $('#metaSymbol').value.trim(),
    tokenContractURI: $('#metaURI').value.trim(),
    metadataEditable: $('#metaEditable').checked,
    metadataKeys: entries.map((e) => e[0]),
    metadataValues: entries.map((e) => e[1]),
    creatorSalt: state.launch.salt || '0x' + '00'.repeat(32),
    quoteToken: NATIVE_TOKEN,
    antiSnipeEnabled: false,
    collectionDeadline: utcToUnix($('#collectionDeadline').value),
    routeData: state.launch.prepared?.routeData || '0x',
    minSwapOut: state.launch.prepared?.minSwapOut || '0',
    minPrebuyRate: prebuyFloor(),
  };
}

function renderTerms() {
  // fee slot mirrors the creator / admin entered in step 1
  $('#slotRecipient').textContent = short(state.token.creator) || '—';
  $('#slotAdmin').textContent = short(state.token.admin) || '—';

  const pct = Number($('#minSupplyPct').value || 0);
  const supply = BigInt(state.token.supply || '0');
  const minTokens = (supply * BigInt(Math.round(pct * 100))) / 10n ** 4n;  // pct -> bps
  const decimals = state.token.decimals ?? 18;
  const shown = Number(minTokens) / 10 ** decimals;

  $('#sumMin').textContent = `${pct}% of supply`;
  renderSummary();
  $('#collectTarget').textContent = `${pct}% of supply`;
  $('#sumShare').textContent = 'pro-rata by deposit';

  const deadline = $('#collectionDeadline').value;
  const dl = deadline ? new Date(utcToUnix(deadline) * 1000) : null;
  $('#sumDeadline').textContent = deadline ? formatUtc(deadline) : '—';

  $('#minSupplyReadout').innerHTML = supply === 0n
    ? 'The old token supply could not be read — enter the minimum in tokens instead once the supply is known.'
    : `<b>${pct}%</b> of ${fmtNumber(shown)} ${esc(state.token.symbol || 'tokens')} (supply ${fmtNumber(Number(supply) / 10 ** decimals)}). The vault snapshots the supply when the terms are submitted, so it cannot be inflated later.`;
  $('#deadlineReadout').innerHTML = deadline && dl && !isNaN(dl)
    ? `<b>${formatUtc(deadline)}</b> — that is ${dl.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })} in your own timezone.`
    : 'Pick a date and time in UTC.';

  const warn = [];
  if (pct <= 0) warn.push('the minimum share is zero — the migration could run on an empty collection');
  if (pct > 100) warn.push('the minimum share is above 100%');
  if (dl && !isNaN(dl) && dl.getTime() < Date.now()) warn.push('the deadline is in the past');
  $('#windowNote').innerHTML =
    `The migration can only run once at least <b>${pct}% of the old supply</b> (${fmtNumber(shown)} tokens) is collected and before the deadline. ` +
    `The prebuy is not a free parameter — it is whatever the collection is worth, minus our 1% commission. ` +
    `If the deadline passes without the minimum, every holder can pull their tokens back: nothing is swapped before that point, so the refund is the full deposited amount.` +
    (warn.length ? ` <b style="color:var(--warn)">${warn.join(' · ')}</b>` : '');

  renderSignStatus();
  renderLaunchSignStatus();
  renderVault();
  renderLaunchState();
}

function renderSignStatus() {
  const el = $('#signStatus');
  const creator = state.token.creator;
  const btn = $('#btnSignTerms');
  const copy = $('#btnCopyRequest');
  if (!creator) {
    el.innerHTML = '<span class="check bad"><span>✕</span></span> The old creator address is unknown — enter it in step 1.';
    btn.disabled = true;
  } else if (!wallet.address) {
    el.innerHTML = `<span class="check bad"><span>✕</span></span> Connect the old creator's wallet (<b class="mono">${esc(short(creator))}</b>) to sign these terms.`;
    btn.disabled = true;
  } else if (wallet.address.toLowerCase() !== creator.toLowerCase()) {
    el.innerHTML = `<span class="check bad"><span>✕</span></span> The connected wallet (<b class="mono">${esc(short(wallet.address))}</b>) is not the old creator (<b class="mono">${esc(short(creator))}</b>). Only the creator can sign.`;
    btn.disabled = true;
  } else {
    el.innerHTML = `<span class="check ok"><span>✔</span></span> Connected as the old creator (<b class="mono">${esc(short(creator))}</b>) with <b>${esc(wallet.providerName || 'the browser wallet')}</b> — ready to sign.`;
    btn.disabled = false;
  }
  if (!state.vault.verified) {
    el.innerHTML = '<span class="check bad"><span>✕</span></span> The migration vault could not be confirmed with the factory — nothing is signed against an unverified address.';
    btn.disabled = true;
  }
  if (!state.signed) {
    copy.disabled = true;
    $('#signedPreview').hidden = true;
    $('#copyHint').textContent = '';
  } else {
    copy.disabled = false;
    $('#copyHint').textContent = 'Signed with ' + short(state.signed.signer)
      + (state.signedSigner ? ' — the signature belongs to ' + short(state.signedSigner) : '');
    $('#signedPreview').hidden = false;
    $('#signedPreview').textContent = JSON.stringify(state.signed, null, 2);
  }
}

$('#btnSignTerms').addEventListener('click', async () => {
  const creator = state.token.creator;
  if (!creator || !wallet.address) return;
  // The payload is offered as an object first and as a JSON string second, and
  // the types map comes in two flavours — see `typesFor`. A wallet that reads
  // the domain from `params[1].domain` sees nothing in the string and signs
  // the struct without the domain separator; a wallet built on ethers refuses
  // a types map that carries the domain type. Both are only reached when the
  // previous attempt came back wrong, so the normal flow opens one wallet
  // popup, not two.
  const attempts = [
    { form: 'object', variant: 'metamask' },
    { form: 'string', variant: 'metamask' },
    { form: 'object', variant: 'ethers' },
    { form: 'string', variant: 'ethers' },
  ];
  for (const attempt of attempts) {
    try {
      // The domain binds the signature to the vault — the same address the
      // record is stored for. Set it right here, so the two can never drift.
      setVaultAddress(state.vault.address);
      state.signed = await signTerms(
        migrationMessage(), 'MigrationTerms', wallet.address, wallet.provider, attempt.form, attempt.variant,
      );
      renderTerms();
      await storeRecord('migration');
      toast('Migration terms signed by ' + short(creator), 'ok');
      return;
    } catch (error) {
      // the wallet signed the terms over the wrong digest — the next attempt
      // offers the payload in another shape, which asks the wallet again
      if (error?.detail?.domainless) {
        console.warn('[clankenized] the wallet signed the terms without the domain separator — retrying', attempt);
        continue;
      }
      if (error?.recordError) return;  // the card already shows the reason
      toast(error.message || 'Signing was rejected', 'bad');
      return;
    }
  }
});

$('#btnCopyRequest').addEventListener('click', async () => {
  if (!state.signed) return;
  const text = JSON.stringify(state.signed, null, 2);
  try {
    await navigator.clipboard.writeText(text);
    toast('Signed request copied — send it to the vault', 'ok');
  } catch {
    $('#signedPreview').hidden = false;
    toast('Clipboard blocked — the request is shown below, copy it manually', 'bad');
  }
});

/**
 * The migration summary.
 *
 * Everything in it is either a number the creator signs against or a fact
 * from the chain. The ETH numbers come from the live 0x quote of the
 * collected balance — never from the scenario slider, which is only a guess.
 */
function renderSummary() {
  // the fee slot: the old creator receives the trading fee, the vault holds
  // the slot until the creator moves it
  const recipient = state.token.creator || '';
  const vault = state.vault.address && state.vault.address !== VAULT_PLACEHOLDER ? state.vault.address : '';
  $('#sumSlot').textContent = recipient ? short(recipient) : '—';
  $('#sumSlotAdmin').textContent = vault ? short(vault) : '—';

  // the live quote — what the collected balance is worth right now
  const q = state.quote;
  const collected = q && Number(q.buyAmountEth || 0) > 0 ? Number(q.buyAmountEth) : null;
  const fee = collected !== null ? collected * COMMISSION : null;
  const prebuy = collected !== null ? collected - fee : null;

  $('#sumCollected').textContent = collected !== null ? `${collected.toFixed(6)} ETH` : '—';
  $('#sumFee').textContent = fee !== null ? `1% · ${fee.toFixed(6)} ETH` : '1%';
  $('#sumPrebuy').textContent = prebuy !== null ? `${prebuy.toFixed(6)} ETH` : '—';

  const note = $('#sumNote');
  if (note) {
    if (collected === null) {
      const deposited = BigInt(state.chain?.deposited || '0');
      note.textContent = deposited > 0n
        ? 'The quote failed — the numbers above stay empty until it works again.'
        : 'Nothing is collected yet. The collected value and the prebuy appear once the holders deposit.';
    } else {
      note.textContent = `The collected balance is worth ${collected.toFixed(6)} ETH right now — the keeper quotes again when it runs, and the vault refuses anything below the floor the creator signed.`;
    }
  }
}

/* ── launch: metadata, prepare, sign ─────────────────────────────────── */
function renderLaunch() {
  const entries = metaEntries();
  const p = state.launch.prepared;

  $('#metaSalt').value = state.launch.salt || '';
  $('#sumMeta').textContent = `${$('#metaName').value.trim() || '—'} · ${$('#metaSymbol').value.trim() || '—'}`;
  const imageHint = state.imageFailed
    ? ' The image could not be pinned — paste an existing IPFS URI in Advanced to attach one.'
    : '';
  $('#metaNote').innerHTML = (entries.length
    ? `Clanker stores this on-chain: <b>${entries.map((e) => e[0]).join(', ')}</b>. Only the image file is pinned to IPFS — everything else lives in the token contract.`
    : `Clanken stores the name, symbol and tax on-chain. The image is optional — real v5 tokens on Base launch without one.`) + imageHint;

  const facts = $('#launchFacts');
  if (!p) {
    facts.innerHTML = '<div class="kv"><span>Status</span><b id="lpStatus">not prepared</b></div>';
    $('#sumNew').textContent = '—';
    if ($('#resultName')) $('#resultName').textContent = '—';
    if ($('#resultAddr')) $('#resultAddr').textContent = '0x…cccc';
    if ($('#resultTokens')) $('#resultTokens').textContent = '—';
    if ($('#resultLiq')) $('#resultLiq').textContent = '—';
    if ($('#tlLaunch')) $('#tlLaunch').textContent = 'pending';
  } else {
    facts.innerHTML = `
      <div class="kv"><span>New token</span><b class="mono accent">${esc(p.token)}</b></div>
      <div class="kv"><span>Pool id</span><b class="mono">${esc(short(p.poolId))}</b></div>
      <div class="kv"><span>Collected</span><b>${p.collectedEth} ETH</b></div>
      <div class="kv"><span>Commission (1%)</span><b>${p.commissionEth} ETH</b></div>
      <div class="kv"><span>Prebuy</span><b>${p.prebuyEth} ETH</b></div>
      <div class="kv"><span>Tokens bought by the prebuy</span><b>${p.tokensBoughtFormatted}</b></div>
      <div class="kv"><span>vs pool start price</span><b>+${p.vsStartPricePct}%</b></div>
      <div class="kv"><span>Holders keep</span><b>${p.holdersKeepPct}% of fair value</b></div>
      <div class="kv"><span>Slippage floor (signed)</span><b>${ethOf(p.minSwapOut || '0')} ETH</b></div>
      <div class="kv"><span>Prebuy floor (signed)</span><b>${esc(prebuyFloorPerEth())} tokens / ETH</b></div>
      <div class="kv"><span>Creator salt</span><b class="mono">${esc(short(p.creatorSalt))}</b></div>`;
    $('#sumNew').textContent = short(p.token);
    if ($('#resultName')) $('#resultName').textContent = `${$('#metaName').value.trim()} (${$('#metaSymbol').value.trim()})`;
    if ($('#resultAddr')) $('#resultAddr').textContent = p.token;
    if ($('#resultTokens')) $('#resultTokens').textContent = p.tokensBoughtFormatted;
    if ($('#resultLiq')) $('#resultLiq').textContent = `${p.prebuyEth} ETH (locked)`;
    if ($('#resultFee')) $('#resultFee').textContent = `${state.tax}% → old creator`;
    if ($('#tlLaunch')) $('#tlLaunch').textContent = short(p.token);
  }

  renderLaunchSignStatus();
  renderLaunchState();
}

function renderLaunchSignStatus() {
  const el = $('#launchSignStatus');
  const btn = $('#btnSignLaunch');
  const copy = $('#btnCopyLaunch');
  const creator = state.token.creator;
  el.hidden = false;

  if (!state.vault.verified) {
    el.innerHTML = '<span class="check bad"><span>✕</span></span> The migration vault could not be confirmed with the factory — nothing is signed against an unverified address.';
    btn.disabled = true;
  } else if (!state.launch.prepared) {
    el.innerHTML = '<span class="check info"><span>·</span></span> Prepare the launch first — that is what mines the salt and predicts the token address.';
    btn.disabled = true;
  } else if (!creator) {
    el.innerHTML = '<span class="check bad"><span>✕</span></span> The old creator address is unknown.';
    btn.disabled = true;
  } else if (!wallet.address) {
    el.innerHTML = `<span class="check bad"><span>✕</span></span> Connect the old creator's wallet (<b class="mono">${esc(short(creator))}</b>) to sign the launch terms.`;
    btn.disabled = true;
  } else if (wallet.address.toLowerCase() !== creator.toLowerCase()) {
    el.innerHTML = `<span class="check bad"><span>✕</span></span> The connected wallet (<b class="mono">${esc(short(wallet.address))}</b>) is not the old creator (<b class="mono">${esc(short(creator))}</b>).`;
    btn.disabled = true;
  } else {
    el.innerHTML = `<span class="check ok"><span>✔</span></span> Connected as the old creator — the launch terms are ready to sign.`;
    btn.disabled = false;
  }

  if (!state.launch.signed) {
    copy.disabled = true;
    $('#launchPreview').hidden = true;
    $('#launchCopyHint').textContent = '';
  } else {
    copy.disabled = false;
    $('#launchCopyHint').textContent = 'Signed by ' + short(state.launch.signed.signer);
    $('#launchPreview').hidden = false;
    $('#launchPreview').textContent = JSON.stringify(state.launch.signed, null, 2);
  }
}

$('#btnPrepare').addEventListener('click', async () => {
  const btn = $('#btnPrepare');
  const name = $('#metaName').value.trim();
  const symbol = $('#metaSymbol').value.trim();
  if (!name || !symbol) {
    toast('The new token needs a name and a symbol', 'bad');
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Preparing…';
  try {
    // The slippage floor: what the collected balance is worth right now, minus
    // the tolerance the creator picked. The creator signs it into the launch
    // terms and the vault refuses any swap below it.
    const deposited = BigInt(state.chain?.deposited || '0');
    if (deposited <= 0n) {
      throw new Error('Nothing is collected yet — the holders have to deposit first.');
    }
    const slippageBps = BigInt(Math.round(Number($('#slippagePct').value || 5) * 100));
    const quote = await readQuote(state.token.addr, deposited);
    const quoted = BigInt(quote.buyAmount || '0');
    if (quoted <= 0n) {
      throw new Error('The quote came back empty — the pool may be too shallow to sell into.');
    }
    const minSwapOut = (quoted * (10_000n - slippageBps)) / 10_000n;
    if (minSwapOut <= 0n) {
      throw new Error('The slippage floor would be zero — lower the tolerance.');
    }
    state.launch.quote = quote;
    state.launch.minSwapOut = minSwapOut.toString();
    // The launch is simulated with the value of the collected balance — the
    // scenario slider is only a guess and must never set a floor.
    const quotedEth = Number(quote.buyAmountEth || 0);
    if (!(quotedEth > 0)) {
      throw new Error('The quote did not produce a value — the pool may be too shallow to sell into.');
    }

    const params = new URLSearchParams({
      name,
      symbol,
      uri: $('#metaURI').value.trim(),
      imageUri: $('#metaImageUri').value.trim(),
      description: $('#metaDescription').value.trim(),
      metaEditable: String($('#metaEditable').checked),
      meta: JSON.stringify(metaEntries()),
      taxBps: String(Math.round(state.tax * 100)),
      feeRecipient: state.token.creator || '',
      feeAdmin: state.token.admin || '',
      collected: String(quotedEth),
      minSwapOut: minSwapOut.toString(),
      deadline: String(Math.floor(Date.now() / 1000) + 1200),
      vault: getVaultAddress(),
    });
    const res = await fetch('/api/prepare?' + params.toString());
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `prepare failed (${res.status})`);
    state.launch.prepared = json;
    state.launch.salt = json.creatorSalt;
    state.launch.signed = null;
    // the prepare pins the metadata json — show the URI it produced
    if (json.tokenContractURI && !$('#metaURI').value.trim()) {
      $('#metaURI').value = json.tokenContractURI;
    }
    renderLaunch();
    renderSummary();
    toast('Launch prepared — ' + json.token, 'ok');
  } catch (error) {
    toast(error.message || 'Could not prepare the launch', 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Prepare the launch';
  }
});

$('#btnSignLaunch').addEventListener('click', async () => {
  const creator = state.token.creator;
  if (!creator || !wallet.address || !state.launch.prepared) return;
  const attempts = [
    { form: 'object', variant: 'metamask' },
    { form: 'string', variant: 'metamask' },
    { form: 'object', variant: 'ethers' },
    { form: 'string', variant: 'ethers' },
  ];
  for (const attempt of attempts) {
    try {
      setVaultAddress(state.vault.address);
      state.launch.signed = await signTerms(
        launchMessage(), 'LaunchTerms', wallet.address, wallet.provider, attempt.form, attempt.variant,
      );
      renderLaunch();
      await storeRecord('launch');
      toast('Launch terms signed by ' + short(creator), 'ok');
      return;
    } catch (error) {
      if (error?.detail?.domainless) {
        console.warn('[clankenized] the wallet signed the terms without the domain separator — retrying', attempt);
        continue;
      }
      if (error?.recordError) return;
      toast(error.message || 'Signing was rejected', 'bad');
      return;
    }
  }
});

$('#btnCopyLaunch').addEventListener('click', async () => {
  if (!state.launch.signed) return;
  const text = JSON.stringify(state.launch.signed, null, 2);
  try {
    await navigator.clipboard.writeText(text);
    toast('Signed launch request copied', 'ok');
  } catch {
    $('#launchPreview').hidden = false;
    toast('Clipboard blocked — the request is shown below, copy it manually', 'bad');
  }
});

/* ── the launch, on chain ───────────────────────────────────────────── */
/* The off-chain preparation is only half of it: the signed terms still have
 * to reach the vault, and then the migration itself has to run. The keeper
 * fetches the 0x quote and executes — a quote expires within seconds, so it
 * cannot be part of the creator's signature. */
function renderLaunchState() {
  const chain = state.chain;
  const submitBtn = $('#btnSubmitLaunch');
  const runBtn = $('#btnRunMigration');
  const status = $('#launchChainStatus');
  if (!status) return;

  if (!chain || !chain.migrationTermsSet) {
    status.innerHTML = '<span class="check info"><span>·</span></span> The migration terms have to be on chain before the launch can happen.';
    if (submitBtn) submitBtn.hidden = true;
    if (runBtn) runBtn.hidden = true;
  } else if (!chain.launchTermsSet) {
    const ready = Boolean(state.launch.signed);
    status.innerHTML = ready
      ? '<span class="check ok"><span>✔</span></span> The launch terms are signed — submit them to the vault.'
      : '<span class="check info"><span>·</span></span> The launch terms are not signed yet.';
    if (submitBtn) { submitBtn.hidden = !ready; submitBtn.disabled = !ready; }
    if (runBtn) runBtn.hidden = true;
  } else if (!chain.executed) {
    status.innerHTML = '<span class="check ok"><span>✔</span></span> The launch terms are on chain — the migration can run now.';
    if (submitBtn) submitBtn.hidden = true;
    if (runBtn) { runBtn.hidden = false; runBtn.disabled = false; }
  } else {
    status.innerHTML = `<span class="check ok"><span>✔</span></span> The migration ran — the new token is <b class="mono">${esc(chain.newToken)}</b>.`;
    if (submitBtn) submitBtn.hidden = true;
    if (runBtn) runBtn.hidden = true;
  }

  // the timeline follows the chain
  const items = [
    { id: '#tlSwap', done: Boolean(chain?.executed), running: Boolean(chain?.launchTermsSet && !chain?.executed) },
    { id: '#tlLaunch', done: Boolean(chain?.executed), running: false },
    { id: '#tlDist', done: Boolean(chain?.executed && chain?.totalClaimed === chain?.totalDistributed), running: Boolean(chain?.executed) },
  ];
  for (const item of items) {
    const el = $(item.id);
    if (!el) continue;
    const li = el.closest('li');
    if (!li) continue;
    li.dataset.state = item.done ? 'done' : item.running ? 'running' : 'pending';
  }
  const launchCode = $('#tlLaunch');
  if (launchCode && chain?.newToken && chain.newToken !== '0x0000000000000000000000000000000000000000') {
    launchCode.textContent = chain.newToken;
  }
}

$('#btnSubmitLaunch')?.addEventListener('click', async () => {
  const btn = $('#btnSubmitLaunch');
  if (!state.launch.signed) return;
  btn.disabled = true;
  btn.textContent = 'Submitting…';
  try {
    const { hash } = await sendTx('submitLaunchTerms', {
      vault: state.vault.address,
      terms: state.launch.signed.message,
      signature: state.launch.signed.signature,
    });
    toast('Launch terms submitted — ' + hash.slice(0, 10) + '…', 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The submission failed', 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Submit the launch terms';
  }
});

$('#btnRunMigration')?.addEventListener('click', async () => {
  const btn = $('#btnRunMigration');
  btn.disabled = true;
  btn.textContent = 'Running…';
  try {
    const result = await runKeeper(state.vault.address);
    toast('Migration executed — the new token is ' + result.newToken, 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The migration failed', 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run the migration';
  }
});

renderTerms();
renderLaunch();

['#minSupplyPct', '#collectionDeadline']
  .forEach((sel) => {
    const el = $(sel);
    if (el) el.addEventListener('input', () => { state.signed = null; renderTerms(); });
  });

// the slippage tolerance is part of the signed floor — a change invalidates it
$('#slippagePct')?.addEventListener('input', () => {
  state.launch.prepared = null;
  state.launch.signed = null;
  state.launch.minSwapOut = '0';
  renderLaunch();
});

// the name and the symbol are part of the simulation as well
['#metaName', '#metaSymbol'].forEach((sel) => $(sel)?.addEventListener('input', () => schedulePreflight()));

// any metadata change invalidates the prepared launch (the salt depends on it)
['#metaName', '#metaSymbol', '#metaURI', '#metaImageUri', '#metaDescription', '#metaTwitter', '#metaTelegram', '#metaWebsite', '#metaEditable']
  .forEach((sel) => {
    const el = $(sel);
    if (el) el.addEventListener('input', () => {
      state.launch.signed = null;
      if (state.launch.prepared) {
        state.launch.prepared = null;
        state.launch.salt = null;
        $('#lpStatus') && ($('#lpStatus').textContent = 'metadata changed — prepare again');
      }
      renderLaunch();
    });
  });

/* ── preflight ─────────────────────────────────────────────────────── */
/**
 * The preflight.
 *
 * The numbers come from the factory itself: the launch is simulated with
 * `eth_call` against Clanker v5, so the price impact and the share of the
 * fair value the holders keep are the real ones. The curve behind the chart
 * is an estimate for the other sizes — only the point of the slider is
 * simulated.
 */
function renderPreflight() {
  const gross = state.gross;
  const commission = gross * COMMISSION;
  const prebuy = gross - commission;
  const p = state.preflight;

  $('#rbGross').textContent = gross.toFixed(4) + ' ETH';
  $('#rbFee').textContent = commission.toFixed(4) + ' ETH';
  $('#rbPrebuy').textContent = p ? Number(p.prebuyEth).toFixed(4) + ' ETH' : '—';

  // the raw number for the math, the formatted one for the screen
  const tokens = p ? Number(p.tokensBought || 0) : 0;
  $('#rbTokens').textContent = p ? String(p.tokensBoughtFormatted || '0') : '—';

  const vs = p ? Number(p.vsStartPricePct || 0) : 0;
  $('#statAvg').textContent = p ? Number(p.avgPriceEth || 0).toExponential(4) + ' ETH/token' : '—';
  $('#statVs').textContent = p ? (vs >= 0 ? '+' : '') + vs.toFixed(2) + '%' : '—';
  $('#statKeep').textContent = p ? Number(p.holdersKeepPct || 0).toFixed(1) + '%' : '—';
  const impact = vs < 5 ? 'low' : vs < 25 ? 'moderate' : vs < 60 ? 'high' : 'very high';
  const el = $('#statImpact');
  el.textContent = p ? impact : '—';
  el.style.color = p ? (vs < 5 ? 'var(--accent)' : vs < 25 ? 'var(--warn)' : 'var(--bad)') : '';

  state.prebuyTokens = tokens;
  renderCollection();
  // the scenario preview — the summary has its own, live, numbers
  $('#scenarioNote').textContent = p
    ? `Scenario: holders keep ${Number(p.holdersKeepPct || 0).toFixed(1)}% of fair value · ${impact} price impact · tax ${state.tax}% goes to the old creator.`
    : 'The simulation runs against the factory — a moment.';

  renderChart(gross, keepPct(gross, state.tax));
  renderFlow(gross, commission, prebuy, tokens, p ? Number(p.holdersKeepPct || 0) : keepPct(gross, state.tax));

  // The chart and the flow follow the slider — the scenario. When a live
  // quote exists, the numbers on the screen are not the ones the migration
  // will use, so the cards say so.
  const live = state.quote && Number(state.quote.buyAmountEth || 0) > 0 ? Number(state.quote.buyAmountEth) : null;
  const scenario = Math.abs(live - gross) > 1e-9;
  for (const id of ['#tagImpact', '#tagFlow']) {
    const tag = $(id);
    if (tag) tag.hidden = !(live !== null && scenario);
  }
}

/**
 * What the collected balance is worth right now.
 *
 * This is a real quote from 0x for the amount the vault actually holds — not
 * the slider. The slider is a scenario; this is the number the migration
 * works with.
 */
async function refreshQuote() {
  const deposited = BigInt(state.chain?.deposited || '0');
  if (deposited <= 0n) {
    state.quote = null;
    renderLiveQuote();
    return null;
  }
  try {
    const quote = await readQuote(state.token.addr, deposited);
    // an answer without a value is not a quote
    state.quote = quote && Number(quote.buyAmountEth || 0) > 0 ? quote : null;
  } catch (error) {
    state.quote = null;
    console.warn('[clankenized] the quote failed:', error.message);
  }
  renderLiveQuote();
  renderSummary();
  return state.quote;
}

/** The live quote block — the real collected value and the prebuy it funds. */
function renderLiveQuote() {
  const tokensEl = $('#lqTokens');
  if (!tokensEl) return;
  const deposited = BigInt(state.chain?.deposited || '0');
  const decimals = state.token.decimals || 18;
  const symbol = state.token.symbol || 'tokens';
  const q = state.quote && Number(state.quote.buyAmountEth || 0) > 0 ? state.quote : null;

  if (!q) {
    tokensEl.textContent = deposited > 0n
      ? `${fmtNumber(asNumber(deposited, decimals))} ${symbol}`
      : 'nothing collected yet';
    $('#lqEth').textContent = '—';
    $('#lqFee').textContent = '—';
    $('#lqPrebuy').textContent = '—';
    $('#lqNote').textContent = deposited > 0n
      ? 'The quote failed — the preview below falls back to the scenario.'
      : 'Nothing is collected yet, so there is nothing to quote. The preview below uses the scenario.';
    return;
  }

  const eth = Number(q.buyAmountEth || 0);
  const fee = eth * COMMISSION;
  tokensEl.textContent = `${fmtNumber(asNumber(deposited, decimals))} ${symbol}`;
  $('#lqEth').textContent = `${eth.toFixed(6)} ETH`;
  $('#lqFee').textContent = `${fee.toFixed(6)} ETH`;
  $('#lqPrebuy').textContent = `${(eth - fee).toFixed(6)} ETH`;
  $('#lqNote').textContent =
    'Quoted by 0x at this moment. The price moves — the keeper quotes again when it executes, and the vault refuses anything below the floor the creator signed.';
}

/** The simulation, debounced — the slider moves a lot. */
let preflightTimer = null;
function schedulePreflight() {
  clearTimeout(preflightTimer);
  preflightTimer = setTimeout(() => { runPreflight(); }, 700);
}

async function runPreflight() {
  const vault = getVaultAddress();
  if (!vault || vault === VAULT_PLACEHOLDER) return;
  // the fee slot is part of the launch — without the old creator there is
  // nothing to simulate
  if (!state.token.creator) return;
  const name = $('#metaName').value.trim() || state.token.symbol || 'Token';
  const symbol = $('#metaSymbol').value.trim() || (state.token.symbol || 'TKN').toUpperCase();
  // the same identity as the launch, so the preview shows the token that is
  // really going to be launched
  const params = new URLSearchParams({
    name,
    symbol,
    uri: $('#metaURI').value.trim(),
    imageUri: $('#metaImageUri').value.trim(),
    description: $('#metaDescription').value.trim(),
    metaEditable: String($('#metaEditable').checked),
    meta: JSON.stringify(metaEntries()),
    feeRecipient: state.token.creator || '',
    feeAdmin: state.token.admin || '',
    taxBps: String(Math.round(state.tax * 100)),
    collected: String(state.gross),
    deadline: String(Math.floor(Date.now() / 1000) + 1200),
    vault,
    preview: '1',
  });
  try {
    const res = await fetch('/api/prepare?' + params.toString());
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `preflight failed (${res.status})`);
    state.preflight = json;
  } catch (error) {
    state.preflight = null;
    console.warn('[clankenized] preflight failed:', error.message);
  }
  renderPreflight();
}

/* ── impact chart ──────────────────────────────────────────────────── */
function renderChart(current, currentKeep) {
  const W = 560, H = 210, P = { t: 14, r: 16, b: 30, l: 42 };
  const xs = [0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, 5];
  const pts = xs.map((g) => ({ g, k: keepPct(g, state.tax) }));
  const lx = (g) => P.l + (Math.log(g) - Math.log(0.01)) / (Math.log(5) - Math.log(0.01)) * (W - P.l - P.r);
  const ly = (k) => H - P.b - (k / 100) * (H - P.t - P.b);
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${lx(p.g).toFixed(1)},${ly(p.k).toFixed(1)}`).join(' ');
  const area = `${path} L${lx(5).toFixed(1)},${ly(0)} L${lx(0.01).toFixed(1)},${ly(0)} Z`;
  const cx = lx(current), cy = ly(currentKeep);
  const grid = [100, 90, 75, 50].map((v) => `<line x1="${P.l}" y1="${ly(v)}" x2="${W - P.r}" y2="${ly(v)}" stroke="var(--line-soft)" stroke-width="1"/>
     <text x="${P.l - 8}" y="${ly(v) + 4}" fill="var(--dim)" font-size="10" text-anchor="end">${v}%</text>`).join('');
  const xlab = [0.01, 0.1, 1, 5].map((v) => `<text x="${lx(v)}" y="${H - 10}" fill="var(--dim)" font-size="10" text-anchor="middle">${v} ETH</text>`).join('');
  const dots = pts.map((p) => `<circle cx="${lx(p.g)}" cy="${ly(p.k)}" r="2.4" fill="var(--accent)" opacity=".55"/>`).join('');
  $('#impactChart').innerHTML = `
  <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="share of fair value kept versus prebuy size">
    <defs><linearGradient id="g1" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="var(--accent)" stop-opacity=".35"/>
      <stop offset="100%" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>
    ${grid}${xlab}
    <path d="${area}" fill="url(#g1)"/>
    <path d="${path}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round"/>
    ${dots}
    <line x1="${cx}" y1="${cy}" x2="${cx}" y2="${H - P.b}" stroke="var(--warn)" stroke-width="1" stroke-dasharray="3 3"/>
    <circle cx="${cx}" cy="${cy}" r="5" fill="var(--warn)" stroke="var(--panel)" stroke-width="2"/>
    <text x="${Math.min(cx + 9, W - 96)}" y="${Math.max(cy - 8, 16)}" fill="var(--warn)" font-size="11" font-weight="600">${currentKeep.toFixed(1)}%</text>
  </svg>`;
}

/* ── flow of funds ─────────────────────────────────────────────────── */
function renderFlow(gross, commission, prebuy, tokens, keep) {
  const tax = state.tax;
  const rows = [
    { label: 'Swap proceeds', pct: 100, val: gross.toFixed(4) + ' ETH', color: 'var(--accent-2)' },
    { label: 'Commission → us', pct: COMMISSION * 100, val: commission.toFixed(4) + ' ETH', color: 'var(--warn)' },
    { label: `Tax ${tax}% → old creator`, pct: tax, val: 'per trade', color: 'var(--accent)' },
    { label: 'Prebuy → new pool', pct: 99, val: prebuy.toFixed(4) + ' ETH', color: 'var(--accent)' },
    { label: 'Launch gas → us', pct: 0.2, val: GAS_ETH.toFixed(5) + ' ETH', color: 'var(--bad)' },
  ];
  $('#flow').innerHTML = rows.map((r) => `
    <div class="flow-row">
      <span class="f-label">${r.label}</span>
      <span class="flow-track"><span class="flow-fill" style="width:${Math.min(100, r.pct)}%;background:${r.color}"></span></span>
      <span class="flow-val">${r.val}</span>
    </div>`).join('') + `
    <div class="flow-row" style="margin-top:4px">
      <span class="f-label"><b>→ holders</b></span>
      <span class="flow-track"><span class="flow-fill" style="width:${keep}%;background:linear-gradient(90deg,var(--accent),#7cc7ff)"></span></span>
      <span class="flow-val">${Math.round(tokens).toLocaleString('en-US')} tokens</span>
    </div>`;
}

/* ── the collection ──────────────────────────────────────────────────── */
/* The deposits live in the vault. Everything below is read from the contract:
 * the vault holds the old tokens until the migration runs, and nothing is
 * swapped before that. The vault stores one number per holder, so the totals
 * are exact even though the vault keeps no list of who opted in. */

const asNumber = (value, decimals) => {
  const n = Number(value || 0);
  return decimals > 0 ? n / 10 ** decimals : n;
};

/**
 * The terms are locked on chain the moment they are submitted — the tax, the
 * minimum and the deadline cannot change after that, so the inputs follow the
 * chain instead of the other way round.
 */
function renderTermsLock() {
  const chain = state.chain;
  const locked = Boolean(chain && chain.migrationTermsSet);
  const terms = chain && chain.migrationTerms;
  for (const sel of ['#taxRange', '#minSupplyPct', '#collectionDeadline']) {
    const el = $(sel);
    if (el) el.disabled = locked;
  }
  if (locked && terms) {
    $('#minSupplyPct').value = String(Number(terms.minSupplyBps || 0) / 100);
    const deadline = terms.collectionDeadline
      ? new Date(Number(terms.collectionDeadline) * 1000).toISOString().slice(0, 16).replace('T', ' ')
      : '';
    if (deadline) $('#collectionDeadline').value = deadline;
    state.tax = Number(terms.taxBps || 0) / 100;
    $('#taxRange').value = String(state.tax);
    renderTax();
  }
}

function renderCollection() {
  const chain = state.chain;
  const fill = $('#optInFill');
  if (!fill) return;

  const target = $('#collectTarget');
  const vaultAddr = $('#collectVault');
  const depositHint = $('#depositHint');
  const depositInput = $('#depositAmount');
  const depositBtn = $('#btnDeposit');
  const rows = $('#holderRows');
  const claimRows = $('#claimRows');

  if (vaultAddr) {
    vaultAddr.innerHTML = state.vault.address
      ? `<a href="${esc(explorerAddress(state.vault.address))}" target="_blank" rel="noopener" class="mono">${esc(state.vault.address)}</a>`
      : '—';
  }

  if (!chain || !chain.migrationTermsSet) {
    fill.style.width = '0%';
    $('#optInText').textContent = 'The collection has not started — the migration terms are not on chain yet.';
    $('#optInValue').textContent = '—';
    if (target) target.textContent = '—';
    if (rows) rows.innerHTML = '<tr><td colspan="5" class="dim">The migration terms have to be on chain before anybody can deposit.</td></tr>';
    if (claimRows) claimRows.innerHTML = '';
    if (depositBtn) depositBtn.disabled = true;
    if (depositHint) depositHint.textContent = 'Connect the vault first — the collection opens once the migration terms are submitted.';
    return;
  }

  const deposited = BigInt(chain.deposited || '0');
  const required = BigInt(chain.required || '0');
  const decimals = chain.decimals ?? 18;
  const symbol = chain.symbol || 'tokens';
  const pct = required > 0n ? Number((deposited * 10000n) / required) / 100 : 0;

  fill.style.width = Math.min(100, pct) + '%';
  $('#optInText').textContent =
    `${fmtNumber(asNumber(deposited, decimals))} of ${fmtNumber(asNumber(required, decimals))} ${symbol} collected`;
  $('#optInValue').textContent = chain.minimumMet
    ? 'minimum reached'
    : `${(100 - pct).toFixed(1)}% to go`;
  if (target) {
    target.textContent = `${fmtNumber(asNumber(required, decimals))} ${symbol}`
      + ` (${(Number(chain.migrationTerms?.minSupplyBps || 0) / 100).toFixed(1)}% of the supply)`;
  }

  // the connected holder's own row
  const holder = chain.holder;
  const ownDeposit = holder ? BigInt(holder.deposit || '0') : 0n;
  const claimable = holder ? BigInt(holder.claimable || '0') : 0n;
  const share = chain.executed && chain.totalDistributed !== '0'
    ? (BigInt(chain.totalDistributed) * ownDeposit) / (deposited || 1n)
    : 0n;

  if (rows) {
    if (!wallet.address) {
      rows.innerHTML = '<tr><td colspan="5" class="dim">Connect a wallet to see your own deposit.</td></tr>';
    } else {
      rows.innerHTML = `
        <tr>
          <td class="mono">${esc(wallet.address)}</td>
          <td class="mono">${fmtNumber(asNumber(ownDeposit, decimals))}</td>
          <td>—</td>
          <td class="mono">${fmtNumber(asNumber(share, decimals))}</td>
          <td><span class="badge ${ownDeposit > 0n ? 'badge-ok' : ''}">${ownDeposit > 0n ? 'opted in' : 'not yet'}</span></td>
        </tr>`;
    }
  }

  if (claimRows) {
    if (!wallet.address || ownDeposit === 0n) {
      claimRows.innerHTML = `<tr><td colspan="4" class="dim">${wallet.address ? 'Nothing to claim yet.' : 'Connect a wallet to claim.'}</td></tr>`;
    } else {
      claimRows.innerHTML = `
        <tr><td class="mono">${esc(wallet.address)}</td>
        <td class="mono">${fmtNumber(asNumber(ownDeposit, decimals))}</td>
        <td class="mono">${fmtNumber(asNumber(claimable, decimals))}</td>
        <td><button class="linkish" id="btnClaim">claim</button></td></tr>`;
      $('#btnClaim')?.addEventListener('click', () => claimTokens());
    }
  }

  // the deadline the chain holds, not the one in the form
  const deadlineTs = Number(chain.deadline || 0);
  const deadlineCell = $('#collectDeadline');
  if (deadlineCell) {
    deadlineCell.textContent = deadlineTs
      ? `${new Date(deadlineTs * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`
      : '—';
  }
  const windowClosed = deadlineTs > 0 && Math.floor(Date.now() / 1000) > deadlineTs;

  // the creator rights of the new token
  const rightsCard = $('#rightsCard');
  if (rightsCard) {
    const rights = chain.creatorRights;
    rightsCard.hidden = !chain.executed || !rights;
    if (chain.executed && rights) {
      $('#rightsHolder').textContent = rights.currentCreator || '—';
      $('#rightsFeeRecipient').textContent = rights.creatorFeeRecipient || '—';
      const pending = rights.pendingCreator && rights.pendingCreator !== '0x0000000000000000000000000000000000000000'
        ? rights.pendingCreator : '';
      const isPending = pending && wallet.address && wallet.address.toLowerCase() === pending.toLowerCase();
      const accept = $('#btnAcceptRights');
      if (accept) {
        accept.hidden = !pending;
        accept.disabled = !isPending;
      }
      const propose = $('#btnProposeRights');
      if (propose) {
        propose.disabled = !isCreator || Boolean(pending);
      }
      const move = $('#btnMoveFeeRecipient');
      if (move) move.disabled = !isCreator;
      const moveRecipient = $('#btnMoveRewardRecipient');
      if (moveRecipient) moveRecipient.disabled = !isCreator;
      const moveAdmin = $('#btnMoveRewardAdmin');
      if (moveAdmin) moveAdmin.disabled = !isCreator;
      const hint = $('#rightsHint');
      if (hint) {
        hint.textContent = pending
          ? `Waiting for ${short(pending)} to accept the transfer.`
          : isCreator
            ? 'You are the old creator — you can hand the rights over.'
            : 'Only the old creator can hand the rights over.';
      }
    }
  }

  // the deposit form
  if (depositBtn) {
    depositBtn.disabled = chain.cancelled || chain.executed || windowClosed;
    depositBtn.textContent = chain.executed ? 'Migration done' : chain.cancelled ? 'Cancelled' : windowClosed ? 'The window has closed' : 'Deposit my tokens';
  }

  // the exits: refund for the holders, cancel and sweep for the creator
  const exitCard = $('#exitCard');
  const isCreator = Boolean(wallet.address && chain.migrationTerms
    && wallet.address.toLowerCase() === String(chain.migrationTerms.feeSlotRecipient || '').toLowerCase());
  if (exitCard) {
    exitCard.hidden = false;
    const refund = $('#btnRefund');
    const cancel = $('#btnCancel');
    const sweepEth = $('#btnSweepEth');
    const hint = $('#exitHint');
    if (refund) {
      // the contract only pays a refund after the window closed or the
      // migration was cancelled
      refund.hidden = !ownDeposit || chain.executed;
      refund.disabled = !ownDeposit || chain.executed || !(chain.cancelled || windowClosed);
    }
    if (cancel) {
      cancel.hidden = !isCreator || chain.executed || chain.cancelled;
      cancel.disabled = cancel.hidden;
    }
    if (sweepEth) {
      // the ETH can leave once the migration is over — launched, cancelled or
      // the window closed — and only the creator may move it
      const over = chain.executed || chain.cancelled || windowClosed;
      sweepEth.hidden = !isCreator || !over;
      sweepEth.disabled = sweepEth.hidden;
    }
    if (hint) {
      hint.textContent = chain.executed
        ? 'The migration ran — claim your new tokens below.'
        : chain.cancelled
          ? 'The migration was cancelled. Every holder can pull their deposit back.'
          : windowClosed
            ? 'The collection window has closed. Every holder can pull their deposit back.'
            : 'The refund opens when the collection window closes or the creator cancels the migration.';
    }
  }
  if (depositHint) {
    const balance = holder ? asNumber(holder.balance, decimals) : 0;
    if (chain.executed) {
      depositHint.textContent = 'The migration ran — claim your new tokens below.';
    } else if (chain.cancelled) {
      depositHint.textContent = 'The migration was cancelled — every holder can refund their deposit.';
    } else {
      depositHint.textContent = wallet.address
        ? `Your balance: ${fmtNumber(balance)} ${symbol}. Approving and depositing costs one approve and one deposit — nothing moves until the migration runs.`
        : 'Connect your wallet to approve the vault and deposit your old tokens.';
    }
  }
  if (depositInput && document.activeElement !== depositInput) {
    const balance = holder ? holder.balance : '0';
    depositInput.value = balance !== '0' ? String(asNumber(balance, decimals)) : '';
  }
}

/** Approve the vault and deposit the old tokens. */
async function depositTokens() {
  const chain = state.chain;
  const input = $('#depositAmount');
  const btn = $('#btnDeposit');
  if (!chain || !chain.migrationTermsSet) return;
  const decimals = chain.decimals ?? 18;
  const amount = String(input?.value || '').trim();
  if (!amount || Number(amount) <= 0) {
    toast('Enter how many tokens you want to deposit', 'bad');
    return;
  }
  const raw = BigInt(Math.round(Number(amount) * 10 ** decimals));

  btn.disabled = true;
  btn.textContent = 'Approving…';
  try {
    await sendTx('approve', {
      token: chain.oldToken,
      spender: state.vault.address,
      amount: raw.toString(),
      from: wallet.address,
    });
    btn.textContent = 'Depositing…';
    await sendTx('deposit', { vault: state.vault.address, amount: raw.toString() });
    toast('Deposit confirmed', 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The deposit failed', 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Deposit my tokens';
  }
}

/** Pull the share of the new tokens that belongs to the connected holder. */
async function claimTokens() {
  const btn = $('#btnClaim');
  if (btn) btn.disabled = true;
  try {
    const { hash } = await sendTx('claim', { vault: state.vault.address });
    toast('Claimed — ' + hash.slice(0, 10) + '…', 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The claim failed', 'bad');
    if (btn) btn.disabled = false;
  }
}

$('#btnDeposit')?.addEventListener('click', () => depositTokens());

/* ── the exits: refund, cancel, sweep ─────────────────────────────────── */

async function refundDeposit() {
  const btn = $('#btnRefund');
  if (btn) btn.disabled = true;
  try {
    const { hash } = await sendTx('refund', { vault: state.vault.address });
    toast('Refunded — ' + hash.slice(0, 10) + '…', 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The refund failed', 'bad');
    if (btn) btn.disabled = false;
  }
}

async function cancelMigration() {
  const btn = $('#btnCancel');
  if (btn) btn.disabled = true;
  try {
    const { hash } = await sendTx('cancel', { vault: state.vault.address });
    toast('The migration was cancelled — ' + hash.slice(0, 10) + '…', 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The cancellation failed', 'bad');
    if (btn) btn.disabled = false;
  }
}

async function sweepEth() {
  const btn = $('#btnSweepEth');
  const to = $('#srcCreator').value.trim() || wallet.address;
  if (btn) btn.disabled = true;
  try {
    const { hash } = await sendTx('sweepEth', { vault: state.vault.address, to });
    toast('The ETH was swept — ' + hash.slice(0, 10) + '…', 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The sweep failed', 'bad');
    if (btn) btn.disabled = false;
  }
}

$('#btnRefund')?.addEventListener('click', () => refundDeposit());
$('#btnCancel')?.addEventListener('click', () => cancelMigration());
$('#btnSweepEth')?.addEventListener('click', () => sweepEth());

/* ── the creator rights of the new token ──────────────────────────────── */

async function proposeCreatorRights() {
  const to = $('#rightsNewCreator').value.trim();
  if (!isAddr(to)) {
    toast('That is not an address', 'bad');
    return;
  }
  const btn = $('#btnProposeRights');
  if (btn) btn.disabled = true;
  try {
    const { hash } = await sendTx('proposeCreatorRightsTransfer', { vault: state.vault.address, to });
    toast('The transfer was proposed — ' + hash.slice(0, 10) + '…', 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The proposal failed', 'bad');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function acceptCreatorRights() {
  const btn = $('#btnAcceptRights');
  if (btn) btn.disabled = true;
  try {
    const { hash } = await sendTx('acceptCreatorRights', { vault: state.vault.address });
    toast('The creator rights are yours — ' + hash.slice(0, 10) + '…', 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The acceptance failed', 'bad');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function moveFeeRecipient() {
  const to = $('#rightsNewCreator').value.trim();
  if (!isAddr(to)) {
    toast('That is not an address', 'bad');
    return;
  }
  const btn = $('#btnMoveFeeRecipient');
  if (btn) btn.disabled = true;
  try {
    const { hash } = await sendTx('setCreatorFeeRecipient', { vault: state.vault.address, to });
    toast('The fee recipient was moved — ' + hash.slice(0, 10) + '…', 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The change failed', 'bad');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function moveRewardRecipient() {
  const btn = $('#btnMoveRewardRecipient');
  const to = $('#rewardNewRecipient').value.trim();
  if (!to) return toast('Fill in the address that should receive the tax', 'bad');
  if (btn) btn.disabled = true;
  try {
    const { hash } = await sendTx('setRewardRecipient', { vault: state.vault.address, to });
    toast('The reward recipient was moved — ' + hash.slice(0, 10) + '…', 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The move failed', 'bad');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function moveRewardAdmin() {
  const btn = $('#btnMoveRewardAdmin');
  const to = $('#rewardNewAdmin').value.trim();
  if (!to) return toast('Fill in the address that should administer the slot', 'bad');
  if (btn) btn.disabled = true;
  try {
    const { hash } = await sendTx('setRewardAdmin', { vault: state.vault.address, to });
    toast('The slot admin was moved — ' + hash.slice(0, 10) + '…', 'ok');
    await refreshVaultState();
  } catch (error) {
    toast(error.message || 'The move failed', 'bad');
  } finally {
    if (btn) btn.disabled = false;
  }
}

$('#btnMoveRewardRecipient')?.addEventListener('click', () => moveRewardRecipient());
$('#btnMoveRewardAdmin')?.addEventListener('click', () => moveRewardAdmin());
$('#btnProposeRights')?.addEventListener('click', () => proposeCreatorRights());
$('#btnAcceptRights')?.addEventListener('click', () => acceptCreatorRights());
$('#btnMoveFeeRecipient')?.addEventListener('click', () => moveFeeRecipient());

/* ── theme ─────────────────────────────────────────────────────────── */
$('#btnTheme').addEventListener('click', () => {
  const el = document.documentElement;
  el.dataset.theme = el.dataset.theme === 'light' ? 'dark' : 'light';
});

/* ── init ──────────────────────────────────────────────────────────── */
// a migration opens from its record (?id=0x…); otherwise the form starts empty
if (MIGRATION_ID) {
  detect().then(() => loadMigration(MIGRATION_ID));
}
renderTax();
renderPreflight();
schedulePreflight();
// log-scale slider: 0..1000 maps to 0.01 .. 5 ETH
const sliderToGross = (v) => 0.01 * Math.pow(5 / 0.01, v / 1000);
const grossToSlider = (g) => Math.round((Math.log(g / 0.01) / Math.log(5 / 0.01)) * 1000);
$('#prebuyRange').addEventListener('input', (e) => {
  state.gross = sliderToGross(+e.target.value);
  renderPreflight();
  schedulePreflight();
});
$('#prebuyRange').value = grossToSlider(state.gross);


/* ── wallet ───────────────────────────────────────────────────────── */
const toast = (message, kind = 'info') => {
  const el = document.createElement('div');
  el.className = 'toast toast-' + kind;
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4200);
};

function renderWallet() {
  const connected = Boolean(wallet.address);
  const label = $('#walletLabel');
  const dot = $('#walletDot');
  const pop = $('#walletPop');
  const netPill = $('#netPill');

  label.textContent = connected ? shortAddress() : (wallet.available ? 'Connect wallet' : 'No wallet detected');
  dot.className = 'dot ' + (connected ? (isBase() ? 'ok' : 'warn') : (wallet.available ? 'idle' : 'warn'));
  $('#btnWallet').title = wallet.available
    ? `Connect ${wallet.providerName || 'your wallet'}`
    : 'No injected wallet found — install MetaMask, Rabby or Coinbase Wallet and reload this page';

  $('#popAddr').textContent = connected ? wallet.address : '—';
  $('#popNet').textContent = isBase() ? 'Base (8453)' : wallet.chainId ? `Chain ${wallet.chainId}` : 'Not connected';
  const walletRow = $('#popWallet');
  if (walletRow) walletRow.textContent = wallet.providerName || (wallet.available ? 'Browser wallet' : 'none detected');

  // several wallets installed → let the user pick one
  const list = $('#walletList');
  if (list) {
    const found = wallet.wallets || [];
    if (found.length > 1) {
      list.hidden = false;
      list.innerHTML = found.map((w, i) => {
        const active = w.provider === wallet.provider;
        return `<button class="wallet-choice${active ? ' is-active' : ''}" data-wallet="${i}">`
          + `${w.icon ? `<img src="${esc(w.icon)}" alt="" />` : ''}`
          + `<span>${esc(w.name)}</span>${active ? '<b>active</b>' : ''}</button>`;
      }).join('');
    } else {
      list.hidden = true;
      list.innerHTML = '';
    }
  }
  $('#popNet').style.color = isBase() ? 'var(--accent)' : 'var(--warn)';
  $('#btnSwitch').hidden = connected && isBase();
  $('#btnDisconnect').hidden = !connected;

  if (connected) {
    netPill.hidden = false;
    $('#netLabel').textContent = isBase() ? 'Base' : `Chain ${wallet.chainId}`;
    netPill.classList.toggle('wrong', connected && !isBase());
  } else {
    netPill.hidden = true;
  }

  // the execute step needs a wallet
  const gate = $('#walletGate');
  if (gate) gate.hidden = connected;
  const summaryAddr = $('#sumWallet');
  if (summaryAddr) summaryAddr.textContent = connected ? shortAddress() : 'not connected';
}

$('#btnWallet').addEventListener('click', async () => {
  const pop = $('#walletPop');
  if (wallet.address) {
    pop.hidden = !pop.hidden;
    return;
  }
  try {
    await connectWallet();
    toast('Wallet connected: ' + shortAddress(), 'ok');
    pop.hidden = false;
  } catch (error) {
    // the error is already reported by the wallet.onError listener
    console.warn('[clankenized] connect failed', error);
  }
});
$('#btnGateConnect').addEventListener('click', async () => {
  try {
    await connectWallet();
    toast('Wallet connected', 'ok');
  } catch (error) {
    console.warn('[clankenized] connect failed', error);
  }
});
$('#btnSwitch').addEventListener('click', async () => {
  try {
    await switchToBase();
    toast('Switched to Base', 'ok');
  } catch (error) {
    console.warn('[clankenized] switch failed', error);
  }
});
$('#walletList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-wallet]');
  if (!btn) return;
  try {
    const name = await selectProvider(Number(btn.dataset.wallet));
    if (name) toast('Switched to ' + name, 'ok');
  } catch (error) {
    console.warn('[clankenized] provider switch failed', error);
  }
});
$('#btnDisconnect').addEventListener('click', () => {
  disconnectWallet();
  $('#walletPop').hidden = true;
  toast('Wallet disconnected');
});
document.addEventListener('click', (e) => {
  const pop = $('#walletPop');
  if (!pop.hidden && !e.target.closest('.wallet-wrap')) pop.hidden = true;
});

wallet.onChange.push(renderWallet);
wallet.onChange.push(() => {
  if (typeof renderTerms === 'function') renderTerms();
  if (typeof renderLaunch === 'function') renderLaunch();
});
wallet.onError.push((e) => toast(e.message || 'Wallet error', 'bad'));
watchWallet();
renderWallet();
restoreWallet().then((restored) => { if (restored) toast('Reconnected: ' + shortAddress()); });

/* ── the contracts this app talks to ───────────────────────────────── */
async function renderVerify() {
  const list = $('#verifyList');
  if (!list) return;
  try {
    const res = await fetch('/api/contracts');
    if (!res.ok) throw new Error('no contracts');
    const json = await res.json();
    const rows = (json.contracts || [])
      .filter((c) => /^0x[0-9a-fA-F]{40}$/.test(c.address || ''))
      .map((c) => {
        const source = c.verified
          ? ` <a class="mono" href="${esc(c.verified)}" target="_blank" rel="noopener">source ↗</a>`
          : '';
        return `<div class="kv"><span>${esc(c.name)}</span><b class="mono"><a href="${esc(explorerAddress(c.address))}" target="_blank" rel="noopener">${esc(c.address)}</a>${source}</b></div>`;
      })
      .join('');
    const commission = json.commission ? `${json.commission.percent}% of the gross prebuy` : '';
    list.innerHTML = [
      rows,
      commission ? `<div class="kv"><span>Our cut</span><b>${esc(commission)}</b></div>` : '',
    ].join('');
    if (json.source) $('#verifySource').href = json.source;
    $('#verifyNote').textContent =
      `Contracts are not audited by a third party — read the source and tell us what is wrong.`;
  } catch (error) {
    list.innerHTML = '<div class="kv"><span>Contracts</span><b>unavailable</b></div>';
    $('#verifyNote').textContent = 'The contract list could not be loaded — check the address on the explorer.';
  }
}

renderVerify();
