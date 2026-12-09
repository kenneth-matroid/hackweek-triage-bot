import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Octokit } from 'octokit';
import { TO_TRIAGE, TRIAGING, getAgent, getNextState, toComment } from './agent.ts';
import { issueLogger, log, message, step } from './log.ts';
import type { MakeLogger } from './log.ts';
import type { Agent, TriageFn, UpdateFn, WorktreeFn } from './types.ts';
import { gitEnv } from './worktree.ts';

const run = promisify(execFile);

const OWNER = 'matroid';
const REPO = 'matroid';

// The persistent shallow clone. updateClone resets it to the remote default branch on every poll.
export const CLONE_DIR = join(tmpdir(), 'triage-bot', OWNER, REPO);

export type GitHub = Pick<Octokit, 'rest' | 'paginate'>;
type GitHubIssue = { number: number; title: string; body?: string | null; html_url: string; pull_request?: unknown };

// Brings the persistent clone up to the remote default branch and returns its path and commit.
export async function updateClone(token: string) {
  const dir = CLONE_DIR;
  const env = gitEnv(token);
  const git = (...args: string[]) => run('git', ['-C', dir, ...args], { env });
  if (!existsSync(join(dir, '.git'))) {
    await run('git', ['clone', '--depth=1', `https://github.com/${OWNER}/${REPO}.git`, dir], { env });
  } else {
    await git('fetch', '--depth=1', 'origin', 'HEAD');
    await git('reset', '--hard', 'FETCH_HEAD');
  }
  const { stdout } = await git('rev-parse', 'HEAD');
  return { dir, sha: stdout.trim() };
}

// Moves one issue from To Triage through Triaging to its outcome, as getNextState decides. An issue carries
// one TriageBot label at a time. Removing To Triage is the claim, so an issue is handled at most once even if
// a later write fails. The agent works in a worktree of its own, removed when triage ends.
export async function handleIssue(
  octokit: GitHub,
  triageFn: TriageFn,
  worktreeFn: WorktreeFn,
  { issue, sha }: { issue: GitHubIssue; sha: string },
  makeLogger: MakeLogger = issueLogger,
) {
  const logger = makeLogger(issue.number);
  const ref = { owner: OWNER, repo: REPO, issue_number: issue.number };
  const addLabel = (name: string) => step(logger, `add label ${name}`, () => octokit.rest.issues.addLabels({ ...ref, labels: [name] }));
  try {
    await step(logger, `remove label ${TO_TRIAGE}`, () => octokit.rest.issues.removeLabel({ ...ref, name: TO_TRIAGE }));
    let outcome: string;
    try {
      await addLabel(getNextState(TO_TRIAGE));
      const comments = await step(logger, 'fetch comments', () => octokit.paginate(octokit.rest.issues.listComments, ref));
      const worktree = await step(logger, 'add worktree', () => worktreeFn(issue.number, sha));
      const result = await step(logger, 'triage', () =>
        triageFn(worktree.dir, {
          number: issue.number,
          title: issue.title,
          body: issue.body ?? '',
          url: issue.html_url,
          comments: comments.map((c) => ({ author: c.user?.login, body: c.body ?? '' })),
        }, sha, logger), (r) => r?.usage).finally(() => step(logger, 'remove worktree', worktree.remove).catch(() => {}));
      const next = getNextState(TRIAGING, result);
      logger.info('triage result', { verdict: result?.verdict, confidence: result?.confidence, verified: result?.verified, fix_files: result?.fix_files, next });
      const body = result ? toComment(result, next, sha) : '';
      if (body) {
        // GitHub rejects comments over 65536 characters.
        await step(logger, 'comment', () => octokit.rest.issues.createComment({ ...ref, body: body.slice(0, 65000) }));
      }
      outcome = next;
    } catch (err) {
      logger.error('triage failed', { error: message(err) });
      outcome = getNextState(TRIAGING);
    }
    await step(logger, `remove label ${TRIAGING}`, () => octokit.rest.issues.removeLabel({ ...ref, name: TRIAGING })).catch((err: { status?: number }) => {
      if (err.status !== 404) throw err; // 404: Triaging was never added
    });
    await addLabel(outcome);
  } finally {
    logger.end();
  }
}

// ponytail: one issue at a time, and an issue a crash leaves in Triaging stays there until someone relabels it.
// Requeue Triaging issues on startup if that happens often.
export async function pollOnce(
  octokit: GitHub,
  updateFn: UpdateFn,
  worktreeFn: WorktreeFn,
  makeLogger: MakeLogger = issueLogger,
  getAgentFn: (state: string) => Agent = getAgent,
) {
  try {
    await step(log, 'poll', async () => {
      const agent = getAgentFn(TO_TRIAGE);
      const triageFn: TriageFn = (...args) => agent.askAgent(...args);
      const { sha } = await step(log, 'update clone', updateFn);
      const issues = await step(log, 'list issues', () =>
        octokit.paginate(octokit.rest.issues.listForRepo, { owner: OWNER, repo: REPO, labels: TO_TRIAGE, state: 'open' }));
      for (const issue of issues) {
        if (issue.pull_request) continue; // the issues endpoint also returns pull requests
        try {
          await step(log, `handle #${issue.number}`, () => handleIssue(octokit, triageFn, worktreeFn, { issue, sha }, makeLogger));
        } catch {
          // step logged it. The next issue still runs.
        }
      }
    });
  } catch {
    // step logged it. The next poll tries again.
  }
}
