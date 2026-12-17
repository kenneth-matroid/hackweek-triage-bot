import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { clearBuild } from './worktree.ts';

test('clearBuild removes every workspace build, so no stale .js shadows a folder', async () => {
  const clone = await mkdtemp(join(tmpdir(), 'clone-'));
  const stale = join(clone, 'routes', 'dist', 'middleware', 'rate_limit.js');
  await mkdir(join(stale, '..'), { recursive: true });
  await writeFile(stale, '');
  await writeFile(join(clone, 'routes', 'tsconfig.tsbuildinfo'), '');
  await mkdir(join(clone, 'routes', 'src'));
  await clearBuild(clone);
  assert.equal(existsSync(join(clone, 'routes', 'dist')), false);
  assert.equal(existsSync(join(clone, 'routes', 'tsconfig.tsbuildinfo')), false);
  assert.equal(existsSync(join(clone, 'routes', 'src')), true);
});
