#!/usr/bin/env node
/**
 * Scan the whole git history for anything that must not become public:
 * private keys, API tokens, service role keys, signed URLs.
 *
 *   node tools/scan-secrets.mjs [path]
 */
import { execSync } from 'node:child_process';

const repo = process.argv[2] || '.';

const sh = (cmd) => execSync(cmd, { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// every blob that was ever committed
const objects = sh('git rev-list --objects --all').split('\n').filter(Boolean);
const blobs = new Set();
for (const line of objects) {
  const [hash, path] = line.split(' ');
  if (path) blobs.add(hash);
}

const RULES = [
  ['private key (64 hex after 0x)', /0x[0-9a-fA-F]{64}\b/g],
  ['github token', /gh[pousr]_[A-Za-z0-9]{20,}/g],
  ['github PAT (fine-grained)', /github_pat_[A-Za-z0-9_]{20,}/g],
  ['vercel token', /\b[A-Za-z0-9]{24}\.[A-Za-z0-9]{24}\.[A-Za-z0-9]{24}\b/g],
  ['supabase service role JWT', /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g],
  ['pinata JWT', /eyJ[A-Za-z0-9_-]{30,}\.[A-Za-z0-9_-]{30,}\.[A-Za-z0-9_-]{30,}/g],
  ['alchemy key', /\b[A-Za-z0-9_-]{32,}\b(?=\s*$)[\s\S]{0,0}/g],
  ['secret assignment', /(secret|password|passphrase|private_?key|api_?key|token)\s*[:=]\s*['"][^'"]{12,}['"]/gi],
  ['signed url', /https:\/\/[^\s"']*[?&](signature|X-Amz-Signature|token)=[^\s"']+/g],
  ['rpc url with key', /https:\/\/[^\s"']*(alchemy|infura|quicknode)[^\s"']*\/[v0-9]{2}\/[A-Za-z0-9_-]{10,}/g],
];

const findings = [];

for (const hash of blobs) {
  const type = sh(`git cat-file -t ${hash}`).trim();
  if (type !== 'blob') continue;
  const content = sh(`git cat-file -p ${hash}`);
  if (content.length > 4_000_000) continue;
  for (const [name, re] of RULES) {
    re.lastIndex = 0;
    const matches = content.match(re);
    if (!matches) continue;
    for (const m of matches) {
      // a placeholder is not a secret
      if (/0x0{64}|0x1{64}|0xdead|example|placeholder|your[_-]/i.test(m)) continue;
      findings.push({ name, match: m.slice(0, 90), hash });
    }
  }
}

const unique = new Map();
for (const f of findings) {
  const key = `${f.name}|${f.match}`;
  if (!unique.has(key)) unique.set(key, { ...f, count: 0 });
  unique.get(key).count++;
}

if (!unique.size) {
  console.log('no secrets found in the history ✓');
} else {
  console.log(`${unique.size} distinct hits:\n`);
  for (const f of unique.values()) {
    console.log(` [${f.name}] ${f.match}  (x${f.count}, blob ${f.hash.slice(0, 10)})`);
  }
}
