/**
 * Read the verification badge of a BaseScan address page.
 *
 * BaseScan is behind Cloudflare and the Google Translate proxy passes the
 * challenge, but it rate-limits quickly — so the reads are spaced out.
 *
 *   node tools/check-explorer-status.mjs [address …]
 */
const TARGETS = [
  ['VaultFactory', '0xa08F40D8B7Be8f23A9c21e616c4E88a2ACd71B7B'],
  ['ZeroExSwapExecutor', '0xF69888E6045Da85140d6b199b5F2F0936b1Bd141'],
];

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The BaseScan address page, through a proxy that can pass the challenge. */
async function fetchPage(address) {
  const url =
    `https://basescan-org.translate.goog/address/${address}` +
    '?_x_tr_sl=auto&_x_tr_tl=en&_x_tr_hl=en';
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  return { status: res.status, html: await res.text() };
}

/**
 * Pull the verification badge out of the page.
 *
 * The page's own meta description is the explorer's verdict, e.g.
 * "Contract: Unverified | Balance: $0 ...". The navigation bar also contains
 * the words "Similar Contract" and "Verify Contract", so those must not be
 * used as the signal.
 */
function readStatus(html) {
  const meta = html.match(/<meta name="description" content="([^"]*)"/);
  const summary = meta ? meta[1] : null;
  const verdict = summary && summary.match(/Contract:\s*([^|]+)/);
  const badge = verdict ? verdict[1].trim() : 'unknown';
  const compiler = (html.match(/v?0\.8\.\d+\+commit\.[a-z0-9]+/) || [])[0] || null;
  return { badge, summary, compiler };
}

const extra = process.argv.slice(2);
const list = extra.length
  ? extra.map((address) => [address, address])
  : TARGETS;

for (const [name, address] of list) {
  try {
    let page = await fetchPage(address);
    // the proxy answers 429 when it is hammered — wait and try again
    for (let i = 0; i < 4 && page.status === 429; i += 1) {
      await sleep(15000);
      page = await fetchPage(address);
    }
    if (page.status !== 200) {
      console.log(`${name} ${address}: could not read — HTTP ${page.status}`);
    } else {
      const status = readStatus(page.html);
      console.log(`${name} ${address}`);
      console.log(`  BaseScan: ${status.badge}`);
      if (status.compiler) console.log(`  compiler: ${status.compiler}`);
      if (status.summary) console.log(`  page says: ${status.summary}`);
    }
  } catch (error) {
    console.log(`${name}: could not read — ${error.message}`);
  }
  await sleep(8000);
}
