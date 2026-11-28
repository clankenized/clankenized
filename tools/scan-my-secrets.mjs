#!/usr/bin/env node
/**
 * Look for the *actual* secrets of this machine in the git history.
 *
 * It reads the keys from the environment and searches every blob that was
 * ever committed. A hit means the secret is in the history — and the
 * history is public the moment the repository is.
 *
 *   node tools/scan-my-secrets.mjs
 */
import { execSync } from 'node:child_process';

const repo = process.argv[2] || '.';

const NAMES = [
  'CLANKENIZED_PK',
  'KEEPER_PRIVATE_KEY',
  'CLANKENIZED_GIT_PAT',
  'CLANKENIZED_VERCEL_PAT',
  'CLANKENIZED_SUPABASE_PAT',
  'CLANKENIZED_SUPABASE_SERVICE_ROLE_KEY',
  'CLANKENIZED_SUPABASE_URL',
  'ZEROX_API_KEY',
  'PINATA_API_KEY',
  'PINATA_API_KEY_SECRET',
  'PINATA_JWT',
  'PINATA_SECRET_KEY',
  'BASE_RPC_URL',
];

const sh = (cmd) => execSync(cmd, { cwd: repo, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

const objects = sh('git rev-list --objects --all').split('\n').filter(Boolean);
const blobs = new Map();
for (const line of objects) {
  const [hash, path] = line.split(' ');
  if (path) blobs.set(hash, path);
}

const secrets = NAMES.map((n) => [n, process.env[n]]).filter(([, v]) => v && v.length > 8);

if (!secrets.length) {
  console.log('no secrets in the environment to look for');
  process.exit(0);
}

let hits = 0;
for (const [hash, path] of blobs) {
  const type = sh(`git cat-file -t ${hash}`).trim();
  if (type !== 'blob') continue;
  const content = sh(`git cat-file -p ${hash}`);
  for (const [name, value] of secrets) {
    if (content.includes(value)) {
      console.log(`LEAK  ${name}  in ${path} (blob ${hash.slice(0, 10)})`);
      hits++;
    }
  }
}

console.log(hits ? `\n${hits} leak(s) found` : '\nno secret of this machine is in the history ✓');
