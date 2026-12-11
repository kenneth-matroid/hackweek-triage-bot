import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { CLONE_DIR, pollOnce, updateClone, writesOff } from './github.ts';
import { log, step } from './log.ts';
import { prepareDeps, worktrees } from './worktree.ts';

const POLL_MS = 5 * 60_000;

if (import.meta.main) {
  const token = process.env.GITHUB_PAT;
  if (!token) {
    log.error('Set GITHUB_PAT');
    process.exit(1);
  }
  // gh opens the PRs and uploads their screenshots with --attach (gh 2.99.0 and later). Checked here, or a missing or
  // old gh would fail only after a full Implementer run.
  const help = await promisify(execFile)('gh', ['pr', 'create', '--help']).catch(() => ({ stdout: '' }));
  if (!help.stdout.includes('--attach')) {
    log.error('Install gh 2.99.0 or later, which has gh pr create --attach');
    process.exit(1);
  }
  const { Octokit } = await import('octokit');
  const octokit = new Octokit({ auth: token });
  if (writesOff()) log.info('NO_WRITES is on: labels and comments are logged, not written');
  const updateFn = async () => {
    const clone = await updateClone(token);
    await step(log, 'prepare deps', () => prepareDeps(clone.dir, clone.sha));
    return clone;
  };
  // The next poll starts five minutes after the last one ends.
  for (;;) {
    await pollOnce(octokit, updateFn, worktrees(CLONE_DIR, token));
    await sleep(POLL_MS);
  }
}
