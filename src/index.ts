import { setTimeout as sleep } from 'node:timers/promises';
import { askAgent } from './agent.ts';
import { CLONE_DIR, pollOnce, updateClone } from './github.ts';
import { log, step } from './log.ts';
import { prepareDeps, worktrees } from './worktree.ts';

const POLL_MS = 5 * 60_000;

if (import.meta.main) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    log.error('Set GITHUB_TOKEN');
    process.exit(1);
  }
  const { Octokit } = await import('octokit');
  const octokit = new Octokit({ auth: token });
  const updateFn = async () => {
    const clone = await updateClone(token);
    await step(log, 'prepare deps', () => prepareDeps(clone.dir, clone.sha));
    return clone;
  };
  // The next poll starts five minutes after the last one ends.
  for (;;) {
    await pollOnce(octokit, askAgent, updateFn, worktrees(CLONE_DIR, token));
    await sleep(POLL_MS);
  }
}
