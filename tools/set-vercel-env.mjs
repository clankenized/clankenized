/**
 * Set the Clankenized environment variables on Vercel.
 *
 * The values come from the environment — nothing is hardcoded and nothing is
 * printed:
 *
 *   CLANKENIZED_VERCEL_PAT=… \
 *   ZEROX_API_KEY=… PINATA_API_KEY=… PINATA_API_KEY_SECRET=… KEEPER_PRIVATE_KEY=… \
 *   node tools/set-vercel-env.mjs
 *
 * Optional:
 *   VERCEL_TEAM_ID   the team (default: the Clankenized team)
 *   VERCEL_PROJECT_ID the project (default: the clankenized project)
 *
 * It prints the names it wrote, never the values.
 */
const PAT = process.env.CLANKENIZED_VERCEL_PAT || process.env.VERCEL_TOKEN || '';
const TEAM = process.env.VERCEL_TEAM_ID || 'team_G6zVf51cuABnNs7pHW3svMmc';
const PROJECT = process.env.VERCEL_PROJECT_ID || 'prj_ITSpeZKgj0uDfOwuCJmmrgmsYLsP';
const TARGETS = ['production', 'preview', 'development'];

if (!PAT) {
  console.error('CLANKENIZED_VERCEL_PAT is required');
  process.exit(1);
}

/** The variables to write: the ones that are in the environment. */
const wanted = [
  'ZEROX_API_KEY',
  'PINATA_API_KEY',
  'PINATA_API_KEY_SECRET',
  'PINATA_SECRET_KEY',
  'PINATA_JWT',
  'KEEPER_PRIVATE_KEY',
  'VAULT_FACTORY_ADDRESS',
  'VAULT_FACTORY_LEGACY_ADDRESSES',
  'BASE_RPC_URL',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'CLANKENIZED_SUPABASE_URL',
  'CLANKENIZED_SUPABASE_SERVICE_ROLE_KEY',
];

/**
 * The Supabase values come from the project specific variables only.
 *
 * The generic SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in a shell may belong
 * to a different project — this app must never write into somebody else's
 * database, so those names are only written when the Clankenized ones are
 * present.
 */
const SUPABASE_VALUES = {
  SUPABASE_URL: process.env.CLANKENIZED_SUPABASE_URL || '',
  SUPABASE_SERVICE_ROLE_KEY: process.env.CLANKENIZED_SUPABASE_SERVICE_ROLE_KEY || '',
};

const api = async (method, path, body) => {
  const res = await fetch(`https://api.vercel.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${PAT}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
};

// what is already there
const current = await api('GET', `/v9/projects/${PROJECT}/env?teamId=${TEAM}`);
const existing = new Map((current.envs || []).map((e) => [e.key, e]));

const written = [];
const skipped = [];

for (const key of wanted) {
  const value = key in SUPABASE_VALUES ? SUPABASE_VALUES[key] : process.env[key];
  if (!value) {
    if (existing.has(key)) skipped.push(`${key} (already set, no value in the environment)`);
    continue;
  }
  const before = existing.get(key);
  if (before) {
    await api('DELETE', `/v9/projects/${PROJECT}/env/${before.id}?teamId=${TEAM}`);
  }
  await api('POST', `/v10/projects/${PROJECT}/env?teamId=${TEAM}`, {
    key,
    value,
    type: 'encrypted',
    target: TARGETS,
  });
  written.push(key);
}

console.log('written:', written.join(', ') || 'nothing');
if (skipped.length) console.log('skipped:', skipped.join(', '));

// and the result
const after = await api('GET', `/v9/projects/${PROJECT}/env?teamId=${TEAM}`);
console.log('\nthe project now has:');
for (const e of (after.envs || []).sort((a, b) => a.key.localeCompare(b.key))) {
  console.log(' -', e.key);
}
