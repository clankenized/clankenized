import {
  wallet, connectWallet, switchToBase, disconnectWallet, restoreWallet, watchWallet, isBase, shortAddress,
  selectProvider,
} from './wallet.js';
import {
  signTerms, buildTypedData, ethToWei, utcToUnix, formatUtc, setVaultAddress, getVaultAddress, NATIVE_TOKEN,
} from './terms.js';

/* Clankenized — frontend prototype.
 * Numbers come from real eth_call simulations against Clanker v5 on Base
 * (see tools/dryrun-launch.mjs). The chain data here is mock, the model is not.
 */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const fmt = (n, d = 2) => n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const short = (a) => a && a.length > 14 ? a.slice(0, 6) + '…' + a.slice(-4) : a || '';
const fmtNumber = (n) => {
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { maximumFractionDigits: n < 1 ? 6 : 2 });
};

/* ── the example token ──────────────────────────────────────────────── */
/* A real Clanker v5 token on Base. Everything the app shows for it is read
 * live from the chain — name, symbol, supply, creator, fee slots, pool. */
const DEMO = '0xD072072048da26acEeF6EAD42F0bB7eD05CEcccC';

/* The vault is deployed per migration, so its address comes with the
 * migration: ?vault=0x… directly, or ?id=0x… which the API resolves through
 * the VaultFactory (CREATE2, so the address is known before the deployment). */
const vaultParams = new URLSearchParams(location.search);
const vaultFromUrl = vaultParams.get('vault');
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
  token: { addr: DEMO, creator: '', admin: '', supply: '0', decimals: 18, symbol: '', name: '' },
  tax: 1.5,
  gross: 0.1,
  step: 1,
  signed: null,            // the signed migration terms
  collected: 0.0621,       // ETH actually collected when the launch starts
  imageFailed: false,
  launch: { salt: null, prepared: null, signed: null },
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

function renderDetected(t, meta) {
  state.token = t;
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
  creatorEl.value = t.creator && t.creator !== 'not found' && t.creator !== '—' ? t.creator : '';
  adminEl.value = t.admin && t.admin !== 'not found' && t.admin !== '—' ? t.admin : '';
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
  $('#slotRecipient').textContent = t.creator;
  $('#slotAdmin').textContent = t.admin;
  $('#checks').innerHTML = t.checks
    .map((c) => c.info
      ? `<li class="check info"><span>\u00b7</span> ${c.label}</li>`
      : `<li class="check ${c.ok ? 'ok' : 'bad'}"><span>${c.ok ? '\u2714' : '\u2715'}</span> ${c.label}</li>`)
    .join('');
  $('#dataState').textContent = meta.state;
  $('#dataState').style.color = meta.live ? 'var(--accent)' : 'var(--warn)';
  $('#detectStatus').textContent = meta.status;
}

async function detect() {
  const raw = $('#tokenInput').value.trim();
  const btn = $('#btnDetect');
  if (!isAddr(raw)) {
    $('#detectStatus').textContent = 'That does not look like a contract address.';
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Checking…';
  $('#detectStatus').textContent = 'Reading Base mainnet…';
  try {
    const res = await fetch('/api/inspect?address=' + raw);
    if (!res.ok) throw new Error('inspect failed ' + res.status);
    const d = await res.json();
    const c = d.checks || {};
    const version = d.clankerVersion === 'v5' ? 'Clanker v5' : d.clankerVersion === 'v4' ? 'Clanker v4' : 'External token';
    renderDetected({
      name: d.name || 'Unknown token',
      logo: (d.symbol || '?').slice(0, 2).toUpperCase(),
      addrShort: short(raw),
      launchpad: d.pool ? d.pool.source : 'no indexed pool found',
      pair: d.pool ? d.pool.quoteSymbol : '—',
      liq: d.pool ? '$' + fmt(d.pool.liquidityUsd, 0) : '—',
      vol: d.pool ? '$' + fmt(d.pool.volume24h, 0) : '—',
      holders: '—',
      creator: d.creator || 'not found',
      admin: d.admin || 'not found',
      version,
      versionClass: d.clankerVersion ? 'badge-ok' : 'badge-warn',
      checks: [
        { ok: c.hasPool, label: 'Pool found with liquidity' },
        { ok: c.liquid, label: 'Liquidity above $1,000' },
        { ok: c.tradeable, label: 'Token metadata readable' },
        { ok: c.graduated, label: 'Pool is graduated / not a bonding curve' },
        { ok: c.depth, label: 'Deep enough for a 1x swap' },
        c.clankerNative
          ? { ok: true, label: 'Native Clanker token — creator and fee slot read from chain' }
          : { info: true, label: 'External token — the old creator and admin have to be entered by hand' },
      ],
    }, { state: 'live data', live: true, status: 'Read live from Base mainnet.' });
    state.token.addr = raw;
    state.token.supply = d.totalSupply || state.token.supply || '0';
    state.token.decimals = d.decimals ?? state.token.decimals ?? 18;
    state.token.symbol = d.symbol || state.token.symbol;
    state.token.name = d.name || state.token.name;
    // carry the identity of the old token over to the new one
    $('#metaName').value = d.name || '';
    $('#metaSymbol').value = (d.symbol || '').toUpperCase().slice(0, 12);
    syncCreatorAdmin();
  } catch (e) {
    $('#detectStatus').textContent = 'Live check unavailable (' + e.message + ') — the rest of the prototype still works.';
    renderDetected({
      name: 'Unknown token', logo: '?', addrShort: short(raw), launchpad: 'not found on Base',
      pair: '—', liq: '—', vol: '—', holders: '—', creator: '—', admin: '—',
      version: 'unverified', versionClass: 'badge-warn',
      checks: [{ ok: false, label: 'No pool with liquidity found for this address on Base' }],
    }, { state: 'unverified', live: false, status: 'Could not read this address.' });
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
$('#btnDemo').addEventListener('click', () => { $('#tokenInput').value = DEMO; detect(); });

/* ── tax ───────────────────────────────────────────────────────────── */
function renderTax() {
  const t = state.tax;
  $('#taxValue').textContent = t + '%';
  $('#sumTax').textContent = t + '%';
  const protocol = Math.max(0.5, Math.min(1, t * 0.1));
  const creator = t - protocol;
  $('#legendCreator').textContent = creator.toFixed(2) + '%';
  const bar = $('#splitBar');
  bar.innerHTML = `
    <div class="seg seg-protocol" style="width:${(protocol / t) * 100}%">protocol</div>
    <div class="seg seg-creator" style="width:${(creator / t) * 100}%">creator</div>`;
}
$('#taxRange').addEventListener('input', (e) => { state.tax = +e.target.value; renderTax(); renderPreflight(); });


/* ── creator terms ───────────────────────────────────────────────────── */
const defaultDeadline = () => {
  const d = new Date(Date.now() + 14 * 864e5);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
$('#collectionDeadline').value = defaultDeadline();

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
      body: JSON.stringify({ filename: file.name, contentType: file.type, dataBase64 }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.hint ? `${json.error} — ${json.hint}` : json.error || `upload failed (${res.status})`);
    $('#metaImageUri').value = json.uri;
    $('#uploadStatus').innerHTML = `pinned · <b class="mono">${json.uri}</b>`;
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
  $('#collectTarget').textContent = `${pct}% of supply`;
  $('#sumShare').textContent = 'pro-rata by deposit';

  const deadline = $('#collectionDeadline').value;
  const dl = deadline ? new Date(utcToUnix(deadline) * 1000) : null;
  $('#sumDeadline').textContent = deadline ? formatUtc(deadline) : '—';

  $('#minSupplyReadout').innerHTML = supply === 0n
    ? 'The old token supply could not be read — enter the minimum in tokens instead once the supply is known.'
    : `<b>${pct}%</b> of ${fmtNumber(shown)} ${state.token.symbol || 'tokens'} (supply ${fmtNumber(Number(supply) / 10 ** decimals)}). The vault snapshots the supply when the terms are submitted, so it cannot be inflated later.`;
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
    el.innerHTML = `<span class="check bad"><span>✕</span></span> Connect the old creator's wallet (<b class="mono">${short(creator)}</b>) to sign these terms.`;
    btn.disabled = true;
  } else if (wallet.address.toLowerCase() !== creator.toLowerCase()) {
    el.innerHTML = `<span class="check bad"><span>✕</span></span> The connected wallet (<b class="mono">${short(wallet.address)}</b>) is not the old creator (<b class="mono">${short(creator)}</b>). Only the creator can sign.`;
    btn.disabled = true;
  } else {
    el.innerHTML = `<span class="check ok"><span>✔</span></span> Connected as the old creator (<b class="mono">${short(creator)}</b>) — ready to sign.`;
    btn.disabled = false;
  }
  if (!state.signed) {
    copy.disabled = true;
    $('#signedPreview').hidden = true;
    $('#copyHint').textContent = '';
  } else {
    copy.disabled = false;
    $('#copyHint').textContent = 'Signed by ' + short(state.signed.signer);
    $('#signedPreview').hidden = false;
    $('#signedPreview').textContent = JSON.stringify(state.signed, null, 2);
  }
}

$('#btnSignTerms').addEventListener('click', async () => {
  const creator = state.token.creator;
  if (!creator || !wallet.address) return;
  try {
    state.signed = await signTerms(migrationMessage(), 'MigrationTerms', wallet.address);
    renderTerms();
    toast('Migration terms signed by ' + short(creator), 'ok');
  } catch (error) {
    toast(error.message || 'Signing was rejected', 'bad');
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
      <div class="kv"><span>New token</span><b class="mono accent">${p.token}</b></div>
      <div class="kv"><span>Pool id</span><b class="mono">${short(p.poolId)}</b></div>
      <div class="kv"><span>Collected</span><b>${p.collectedEth} ETH</b></div>
      <div class="kv"><span>Commission (1%)</span><b>${p.commissionEth} ETH</b></div>
      <div class="kv"><span>Prebuy</span><b>${p.prebuyEth} ETH</b></div>
      <div class="kv"><span>Tokens bought by the prebuy</span><b>${p.tokensBoughtFormatted}</b></div>
      <div class="kv"><span>vs pool start price</span><b>+${p.vsStartPricePct}%</b></div>
      <div class="kv"><span>Holders keep</span><b>${p.holdersKeepPct}% of fair value</b></div>
      <div class="kv"><span>Creator salt</span><b class="mono">${short(p.creatorSalt)}</b></div>`;
    $('#sumNew').textContent = short(p.token);
    if ($('#resultName')) $('#resultName').textContent = `${$('#metaName').value.trim()} (${$('#metaSymbol').value.trim()})`;
    if ($('#resultAddr')) $('#resultAddr').textContent = p.token;
    if ($('#resultTokens')) $('#resultTokens').textContent = p.tokensBoughtFormatted;
    if ($('#resultLiq')) $('#resultLiq').textContent = `${p.prebuyEth} ETH (locked)`;
    if ($('#resultFee')) $('#resultFee').textContent = `${state.tax}% → old creator`;
    if ($('#tlLaunch')) $('#tlLaunch').textContent = short(p.token);
  }

  renderLaunchSignStatus();
}

function renderLaunchSignStatus() {
  const el = $('#launchSignStatus');
  const btn = $('#btnSignLaunch');
  const copy = $('#btnCopyLaunch');
  const creator = state.token.creator;
  el.hidden = false;

  if (!state.launch.prepared) {
    el.innerHTML = '<span class="check info"><span>·</span></span> Prepare the launch first — that is what mines the salt and predicts the token address.';
    btn.disabled = true;
  } else if (!creator) {
    el.innerHTML = '<span class="check bad"><span>✕</span></span> The old creator address is unknown.';
    btn.disabled = true;
  } else if (!wallet.address) {
    el.innerHTML = `<span class="check bad"><span>✕</span></span> Connect the old creator's wallet (<b class="mono">${short(creator)}</b>) to sign the launch terms.`;
    btn.disabled = true;
  } else if (wallet.address.toLowerCase() !== creator.toLowerCase()) {
    el.innerHTML = `<span class="check bad"><span>✕</span></span> The connected wallet (<b class="mono">${short(wallet.address)}</b>) is not the old creator (<b class="mono">${short(creator)}</b>).`;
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
      collected: String(state.collected),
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
  try {
    state.launch.signed = await signTerms(launchMessage(), 'LaunchTerms', wallet.address);
    renderLaunch();
    toast('Launch terms signed by ' + short(creator), 'ok');
  } catch (error) {
    toast(error.message || 'Signing was rejected', 'bad');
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

renderTerms();
renderLaunch();

['#minSupplyPct', '#collectionDeadline']
  .forEach((sel) => {
    const el = $(sel);
    if (el) el.addEventListener('input', () => { state.signed = null; renderTerms(); });
  });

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
function renderPreflight() {
  const gross = state.gross;
  const commission = gross * COMMISSION;
  const prebuy = gross - commission;
  const keep = keepPct(gross, state.tax);
  const fair = prebuy / START_PRICE;
  const tokens = fair * (keep / 100);
  const avg = prebuy / tokens;

  $('#rbGross').textContent = gross.toFixed(4) + ' ETH';
  $('#rbFee').textContent = commission.toFixed(4) + ' ETH';
  $('#rbPrebuy').textContent = prebuy.toFixed(4) + ' ETH';
  $('#rbTokens').textContent = Math.round(tokens).toLocaleString('en-US');
  $('#sumPrebuy').textContent = prebuy.toFixed(4) + ' ETH';

  const vs = (avg / START_PRICE - 1) * 100;
  $('#statAvg').textContent = avg.toExponential(4) + ' ETH/token';
  $('#statVs').textContent = (vs >= 0 ? '+' : '') + vs.toFixed(2) + '%';
  $('#statKeep').textContent = keep.toFixed(1) + '%';
  const impact = vs < 5 ? 'low' : vs < 25 ? 'moderate' : vs < 60 ? 'high' : 'very high';
  const el = $('#statImpact');
  el.textContent = impact;
  el.style.color = vs < 5 ? 'var(--accent)' : vs < 25 ? 'var(--warn)' : 'var(--bad)';

  state.prebuyTokens = tokens;
  renderHolders();
  $('#sumNote').textContent = `Holders keep ${keep.toFixed(1)}% of fair value · ${impact} price impact · tax ${state.tax}% goes to the old creator.`;

  renderChart(gross, keep);
  renderFlow(gross, commission, prebuy, tokens, keep);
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

/* ── holders / claims ──────────────────────────────────────────────── */
const HOLDERS = [
  { addr: '0x3A91…c40e', tokens: 1284000, usd: 8140, status: 'opted in' },
  { addr: '0x77B2…19af', tokens: 842110, usd: 5336, status: 'opted in' },
  { addr: '0x0Ec4…8b71', tokens: 511980, usd: 3244, status: 'opted in' },
  { addr: '0xB81f…5d02', tokens: 300220, usd: 1902, status: 'opted in' },
  { addr: '0x44D0…9a3e', tokens: 188470, usd: 1194, status: 'pending' },
  { addr: '0x9A12…f7c8', tokens: 96300, usd: 610, status: 'pending' },
];
const deposited = HOLDERS.filter((h) => h.status === 'opted in');
const depositedTotal = deposited.reduce((sum, h) => sum + h.tokens, 0);

/**
 * How a holder's share of the new token is worked out.
 *
 * The prebuy buys `prebuyTokens` new tokens with the whole collected balance.
 * Every holder gets the same average price, so their share is strictly
 * proportional to what they put in:
 *
 *     newTokens_i = (deposit_i / totalDeposited) x prebuyTokens
 *
 * The vault stores these amounts in a merkle tree and holders claim them
 * individually — the new token charges no transfer fee, so a claim delivers
 * exactly the amount in the leaf.
 */
function shareOf(holder) {
  const prebuyTokens = state.prebuyTokens || 0;
  if (!depositedTotal || holder.status !== 'opted in') return null;
  return (holder.tokens / depositedTotal) * prebuyTokens;
}

function renderHolders() {
  $('#holderRows').innerHTML = HOLDERS.map((h) => {
    const share = shareOf(h);
    return `
  <tr>
    <td class="mono">${h.addr}</td>
    <td class="mono">${h.tokens.toLocaleString('en-US')}</td>
    <td>$${h.usd.toLocaleString('en-US')}</td>
    <td class="mono">${share === null ? '—' : Math.round(share).toLocaleString('en-US')}</td>
    <td><span class="badge ${h.status === 'opted in' ? 'badge-ok' : ''}">${h.status}</span></td>
  </tr>`;
  }).join('');

  $('#claimRows').innerHTML = deposited.map((h) => {
    const share = shareOf(h) || 0;
    return `
  <tr><td class="mono">${h.addr}</td><td class="mono">${h.tokens.toLocaleString('en-US')}</td>
  <td class="mono">${Math.round(share).toLocaleString('en-US')}</td>
  <td><button class="linkish">claim</button></td></tr>`;
  }).join('');
}
renderHolders();

/* ── theme ─────────────────────────────────────────────────────────── */
$('#btnTheme').addEventListener('click', () => {
  const el = document.documentElement;
  el.dataset.theme = el.dataset.theme === 'light' ? 'dark' : 'light';
});

/* ── init ──────────────────────────────────────────────────────────── */
detect();
renderTax();
renderPreflight();
// log-scale slider: 0..1000 maps to 0.01 .. 5 ETH
const sliderToGross = (v) => 0.01 * Math.pow(5 / 0.01, v / 1000);
const grossToSlider = (g) => Math.round((Math.log(g / 0.01) / Math.log(5 / 0.01)) * 1000);
$('#prebuyRange').addEventListener('input', (e) => {
  state.gross = sliderToGross(+e.target.value);
  renderPreflight();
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
          + `${w.icon ? `<img src="${w.icon}" alt="" />` : ''}`
          + `<span>${w.name}</span>${active ? '<b>active</b>' : ''}</button>`;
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
