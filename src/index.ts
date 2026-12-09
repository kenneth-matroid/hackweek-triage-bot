import { setTimeout as sleep } from 'node:timers/promises';
import { askAgent } from './agent.ts';
import { pollOnce, updateClone } from './github.ts';
import { log } from './log.ts';

const POLL_MS = 5 * 60_000;

if (import.meta.main) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    log.error('Set GITHUB_TOKEN');
    process.exit(1);
  }
  const { Octokit } = await import('octokit');
  const octokit = new Octokit({ auth: token });
  // The next poll starts five minutes after the last one ends.
  for (;;) {
    await pollOnce(octokit, askAgent, () => updateClone(token));
    await sleep(POLL_MS);
  }
}
