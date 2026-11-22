import {
  wallet, connectWallet, switchToBase, disconnectWallet, restoreWallet, watchWallet, isBase, shortAddress,
} from './wallet.js';

/* Clankenized — frontend prototype.
 * Numbers come from real eth_call simulations against Clanker v5 on Base
 * (see tools/dryrun-launch.mjs). The chain data here is mock, the model is not.
 */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const fmt = (n, d = 2) => n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const short = (a) => a && a.length > 14 ? a.slice(0, 6) + '…' + a.slice(-4) : a || '';

/* ── mock source token ─────────────────────────────────────────────── */
const TOKENS = {
  '0x995de4e4d294b97c13b1da8940f57888ce17acccc': {
    name: 'Fee Intel', symbol: 'FEEINTEL', logo: 'FI', version: 'Clanker v4', versionClass: 'badge-warn',
    launchpad: 'Clanker v4 — Uniswap v4 pool', pair: 'WETH', liq: 41820, vol: 9140, holders: 1284,
    creator: '0xCE20a34A0BD7b4e2a95Dd1762597978f4763eA9d', admin: '0xCE20a34A0BD7b4e2a95Dd1762597978f4763eA9d',
  },
  '0x1a64134eb9fe59dea681fa23983d7c4fcc28acccc': {
    name: 'Ufo', symbol: 'UFO', logo: 'U', version: 'Clanker v4', versionClass: 'badge-warn',
    launchpad: 'Clanker v4 — Uniswap v4 pool', pair: 'ETH', liq: 4000, vol: 0, holders: 12,
    creator: '0x15EDb1c3Eb97feD117098309A6192519a5010bbf', admin: '0x15EDb1c3Eb97feD117098309A6192519a5010bbf',
  },
};
const DEMO = '0x995de4E4d294B97c13b1DA8940f57888ce17aCCcc';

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

const state = { token: TOKENS[DEMO.toLowerCase()], tax: 1.5, gross: 0.1, step: 1 };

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
  $('#srcCreator').textContent = t.creator;
  $('#srcAdmin').textContent = t.admin;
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

function mockToken(addr) {
  const key = addr.toLowerCase();
  const t = TOKENS[key];
  if (!t) return null;
  return {
    name: t.name, logo: t.logo, addrShort: short(addr), launchpad: t.launchpad, pair: t.pair,
    liq: '$' + fmt(t.liq, 0), vol: '$' + fmt(t.vol, 0), holders: fmt(t.holders, 0),
    creator: short(t.creator), admin: short(t.admin), version: t.version, versionClass: t.versionClass,
    checks: [
      { ok: t.liq >= 10000, label: `Pool has real liquidity ($${fmt(t.liq, 0)})` },
      { ok: true, label: 'Token is tradeable (no honeypot)' },
      { ok: true, label: 'No transfer fee on sells' },
      { ok: true, label: 'Pool is graduated / not a bonding curve' },
      { ok: true, label: '1x swap inside 4% of pool depth' },
      { ok: true, label: 'Creator wallet reachable for terms' },
    ],
  };
}

async function detect() {
  const raw = $('#tokenInput').value.trim();
  const btn = $('#btnDetect');
  if (!isAddr(raw)) {
    $('#detectStatus').textContent = 'That does not look like a contract address.';
    return;
  }
  const demo = mockToken(raw);
  if (demo) {
    renderDetected(demo, { state: 'demo data', live: false, status: 'Demo token — same numbers the rest of the prototype uses.' });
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
      creator: d.creator ? short(d.creator) : 'not found',
      admin: d.admin ? short(d.admin) : 'not found',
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

  $('#sumNote').textContent = `Holders keep ${keep.toFixed(1)}% of fair value · ${impact} price impact · tax ${state.tax}% goes to the old creator.`;
  $('#sumNew').textContent = '0x2Fa9…CcCc';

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
  ['0x3A91…c40e', '1,284,000', '$8,140', 'opted in'],
  ['0x77B2…19af', '842,110', '$5,336', 'opted in'],
  ['0x0Ec4…8b71', '511,980', '$3,244', 'opted in'],
  ['0xB81f…5d02', '300,220', '$1,902', 'opted in'],
  ['0x44D0…9a3e', '188,470', '$1,194', 'pending'],
  ['0x9A12…f7c8', '96,300', '$610', 'pending'],
];
$('#holderRows').innerHTML = HOLDERS.map((h) => `
  <tr><td class="mono">${h[0]}</td><td class="mono">${h[1]}</td><td>${h[2]}</td>
  <td><span class="badge ${h[3] === 'opted in' ? 'badge-ok' : ''}">${h[3]}</span></td></tr>`).join('');

$('#claimRows').innerHTML = HOLDERS.slice(0, 4).map((h) => `
  <tr><td class="mono">${h[0]}</td><td class="mono">${h[1]}</td><td class="mono">${Math.round(+h[1].replace(/,/g, '') * 0.0000796).toLocaleString('en-US')}</td>
  <td><button class="linkish">claim</button></td></tr>`).join('');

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

  label.textContent = connected ? shortAddress() : 'Connect wallet';
  dot.className = 'dot ' + (connected ? (isBase() ? 'ok' : 'warn') : 'idle');

  $('#popAddr').textContent = connected ? wallet.address : '—';
  $('#popNet').textContent = isBase() ? 'Base (8453)' : wallet.chainId ? `Chain ${wallet.chainId}` : 'Not connected';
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
    toast(error.message || 'Could not connect the wallet', 'bad');
  }
});
$('#btnGateConnect').addEventListener('click', async () => {
  try {
    await connectWallet();
    toast('Wallet connected', 'ok');
  } catch (error) {
    toast(error.message || 'Could not connect the wallet', 'bad');
  }
});
$('#btnSwitch').addEventListener('click', async () => {
  try {
    await switchToBase();
    toast('Switched to Base', 'ok');
  } catch (error) {
    toast(error.message || 'Could not switch network', 'bad');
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
wallet.onError.push((e) => toast(e.message || 'Wallet error', 'bad'));
watchWallet();
renderWallet();
restoreWallet().then((restored) => { if (restored) toast('Reconnected: ' + shortAddress()); });
