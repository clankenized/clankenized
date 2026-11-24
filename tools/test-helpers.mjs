/**
 * Helpers for the tests — the SQL side of Supabase.
 *
 * The Management API runs SQL against a project, which is how the tests
 * create and drop their own table.
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

/** A port nobody is listening on — the tests bind one. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** The project reference of a Supabase url. */
export const projectRef = (url) => String(url).replace(/^https?:\/\//, '').split('.')[0];

/** Run SQL against the project. */
export async function runSql(query, { pat, url }) {
  const res = await fetch(`https://api.supabase.com/v1/projects/${projectRef(url)}/database/query`, {
    method: 'POST',
    // the management API wants the personal access token in both headers
    headers: {
      apikey: pat,
      Authorization: `Bearer ${pat}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`sql failed (${res.status}): ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** Create the migrations table under the given name. */
export async function createMigrationsTable(table, { pat, url }) {
  const sql = fs.readFileSync(
    path.join(ROOT, 'supabase', 'migrations', '20260722_01_migrations_table.sql'),
    'utf8',
  );
  await runSql(`drop table if exists public.${table} cascade;`, { pat, url });
  await runSql(sql.replaceAll('public.migrations', `public.${table}`), { pat, url });
}

/** Drop the table again. */
export async function dropMigrationsTable(table, { pat, url }) {
  await runSql(`drop table if exists public.${table} cascade;`, { pat, url });
}
