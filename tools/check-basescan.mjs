import { createRequire } from 'node:module';

const require = createRequire('/usr/local/lib/node_modules/');
const { chromium } = require('playwright');

const TARGETS = [
  ['VaultFactory', '0xa08F40D8B7Be8f23A9c21e616c4E88a2ACd71B7B'],
  ['ZeroExSwapExecutor', '0xF69888E6045Da85140d6b199b5F2F0936b1Bd141'],
];

const browser = await chromium.launch({
  channel: 'chromium',
  args: [
    '--no-sandbox',
    '--disable-blink-features=AutomationControlled',
    '--disable-dev-shm-usage',
  ],
});
const ctx = await browser.newContext({
  userAgent:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  viewport: { width: 1400, height: 1000 },
  locale: 'en-US',
  timezoneId: 'America/New_York',
  extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
});
const page = await ctx.newPage();

for (const [name, address] of TARGETS) {
  const url = `https://basescan.org/address/${address}#code`;
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
    // Cloudflare challenge: wait for the real page to render
    for (let i = 0; i < 12; i += 1) {
      await page.waitForTimeout(5000);
      const t = await page.title();
      if (!/just a moment|attention required/i.test(t)) break;
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {});
    }
    await page.waitForTimeout(3000);
    const title = await page.title();
    const body = await page.evaluate(() => document.body.innerText.slice(0, 4000));
    console.log(`\n=== ${name} ${address} ===`);
    console.log('title:', title);
    const marks = body.match(
      /Contract Source Code Verified|Partially Verified|Similar Contract|Unverified|Source code not verified|not verified/gi,
    );
    console.log('badges:', marks ? [...new Set(marks)] : 'none found');
    const compiler = body.match(/v?0\.8\.\d+\+commit\.[a-z0-9]+/i);
    console.log('compiler:', compiler ? compiler[0] : 'n/a');
    console.log('has source tab:', /Contract|Code|Read Contract|Contract Code/i.test(body));
    console.log('--- excerpt ---');
    console.log(body.slice(0, 1200));
  } catch (error) {
    console.log(`${name}: ${error.message}`);
  }
}

await browser.close();
