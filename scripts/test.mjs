// Test runner: bundles every test/**/*.test.ts with esbuild (the Worker
// sources use extensionless imports and type-only imports, which Node's own
// type stripping cannot load), then runs the bundles with `node --test`.
// No network, no Workers runtime: D1 is shimmed with node:sqlite.
import { build } from 'esbuild';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = new URL('..', import.meta.url).pathname;
const testDir = join(root, 'test');

function findTests(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...findTests(p));
    else if (name.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

const entries = findTests(testDir);
if (entries.length === 0) {
  console.error('No tests found under test/');
  process.exit(1);
}

const outdir = mkdtempSync(join(tmpdir(), 'mtrade-tests-'));
try {
  await build({
    entryPoints: entries,
    outdir,
    outbase: testDir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outExtension: { '.js': '.mjs' },
    logLevel: 'warning',
  });
  const bundles = entries.map((e) =>
    join(outdir, relative(testDir, e).replace(/\.ts$/, '.mjs')),
  );
  const res = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--test', ...bundles],
    { stdio: 'inherit', cwd: root },
  );
  process.exitCode = res.status ?? 1;
} finally {
  rmSync(outdir, { recursive: true, force: true });
}
