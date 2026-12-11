import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { CLONE_DIR, GH_MIN, ghTooOld, pollOnce, updateClone, writesOff } from './github.ts';
import { log, step } from './log.ts';
import { prepareDeps, worktrees } from './worktree.ts';

const POLL_MS = 5 * 60_000;

if (import.meta.main) {
  const token = process.env.GITHUB_PAT;
  if (!token) {
    log.error('Set GITHUB_PAT');
    process.exit(1);
  }
  // gh opens the PRs, with their screenshots. Without it, or too old, the bot would fail only after a full Implementer run.
  const gh = await promisify(execFile)('gh', ['--version']).catch(() => ({ stdout: '' }));
  if (ghTooOld(gh.stdout)) {
    log.error(`Install gh ${GH_MIN.join('.')} or later (found: ${gh.stdout.split('\n')[0] || 'none'})`);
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
