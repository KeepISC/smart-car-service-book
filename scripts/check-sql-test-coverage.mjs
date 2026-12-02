#!/usr/bin/env node
// Fails when a supabase/tests/*.sql file or a supabase/migrations/* file is
// not referenced by .github/workflows/ci.yml, so new SQL cannot silently
// go unrun in CI.
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Explicit allowlist of files known not to be run by CI. Keep this empty
// unless a file is deliberately skipped; every entry needs a TODO.
const ALLOWLIST = [
  // (none)
];

const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
const list = (dir, ext) =>
  readdirSync(join(root, dir))
    .filter((f) => f.endsWith(ext))
    .sort()
    .map((f) => `${dir}/${f}`);

const tests = list('supabase/tests', '.sql');
const migrations = list('supabase/migrations', '.sql');

const referenced = (file) => ci.includes(file);

// Files pulled in by a referenced test through psql \i / \ir count as covered.
const included = new Set();
for (const file of tests) {
  if (!referenced(file)) continue;
  const text = readFileSync(join(root, file), 'utf8');
  for (const m of text.matchAll(/^\s*\\ir?\s+(\S+)/gm)) {
    const name = m[1].replace(/^['"]|['"]$/g, '');
    included.add(name.split('/').pop());
  }
}

const covered = (file) =>
  referenced(file) ||
  included.has(file.split('/').pop()) ||
  ALLOWLIST.includes(file);

const missing = [...tests, ...migrations].filter((f) => !covered(f));
const allowlisted = ALLOWLIST.filter((f) => !referenced(f));

if (missing.length > 0) {
  console.error('SQL files not run by .github/workflows/ci.yml:');
  for (const f of missing) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(
  `OK: ${tests.length} SQL tests and ${migrations.length} migrations are run by CI` +
    (allowlisted.length ? ` (${allowlisted.length} allowlisted)` : '') +
    '.',
);
