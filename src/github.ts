import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Octokit } from 'octokit';
import type { Logger } from 'winston';
import {
  getAgent,
  getNextState,
  mediaErrorComment,
  SPECCING,
  specComment,
  specOutsideComment,
  TO_IMPLEMENT,
  TO_TRIAGE,
  TRIAGING,
  toComment,
  VERIFIED,
} from './agent.ts';
import type { MakeLogger } from './log.ts';
import { issueLogger, log, message, step } from './log.ts';
import { MediaError } from './media.ts';
import type { Agent, Issue, TriageFn, TriageResult, UpdateFn, WorktreeFn } from './types.ts';
import { gitEnv } from './worktree.ts';

const run = promisify(execFile);

const OWNER = 'matroid';
const REPO = 'matroid';

// The persistent shallow clone. updateClone resets it to the remote default branch on every poll.
export const CLONE_DIR = join(tmpdir(), 'triage-bot', OWNER, REPO);

export type GitHub = Pick<Octokit, 'rest' | 'paginate'>;
type GitHubIssue = { number: number; title: string; body?: string | null; html_url: string; pull_request?: unknown };

// NO_WRITES=1 (or true) turns off every GitHub write. Read on each call so tests can set it.
export const writesOff = () => ['1', 'true'].includes(process.env.NO_WRITES ?? '');

// Runs one GitHub write as a step, or with NO_WRITES on, logs what it would have written and skips it.
// Every label and comment write goes through here.
async function write(logger: Logger, name: string, details: object, fn: () => Promise<unknown>) {
  if (writesOff()) return void logger.info(`NO_WRITES: would ${name}`, details);
  await step(logger, name, fn);
}

// ponytail: with NO_WRITES on, To Triage stays on the issue, so this keeps a poll from triaging it again. In memory
// only, so a restart triages the same issues again. Persist it if NO_WRITES runs get long.
const handledWithoutWrites = new Set<number>();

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
// a later write fails. A Verified issue then goes through Speccing: the Spec agent picks up the investigation's
// session, and the issue ends in To Implement with a spec comment, or back in Verified without one. Both agents work
// in one worktree of the issue's own, removed when the issue is done.
export async function handleIssue(
  octokit: GitHub,
  triageFn: TriageFn,
  specFn: TriageFn,
  worktreeFn: WorktreeFn,
  { issue, sha }: { issue: GitHubIssue; sha: string },
  makeLogger: MakeLogger = issueLogger,
) {
  const logger = makeLogger(issue.number);
  const ref = { owner: OWNER, repo: REPO, issue_number: issue.number };
  const addLabel = (name: string) =>
    write(logger, `add label ${name}`, { labels: [name] }, () =>
      octokit.rest.issues.addLabels({ ...ref, labels: [name] }),
    );
  // Swaps one TriageBot label for the next.
  const move = async (from: string, to: string) => {
    await write(logger, `remove label ${from}`, { name: from }, () =>
      octokit.rest.issues.removeLabel({ ...ref, name: from }),
    ).catch((err: { status?: number }) => {
      if (err.status !== 404) throw err; // 404: the label was never added
    });
    await addLabel(to);
  };
  const comment = (body: string) =>
    write(logger, 'comment', { body }, () => octokit.rest.issues.createComment({ ...ref, body }));
  let worktree: Awaited<ReturnType<WorktreeFn>> | undefined;
  try {
    await write(logger, `remove label ${TO_TRIAGE}`, { name: TO_TRIAGE }, () =>
      octokit.rest.issues.removeLabel({ ...ref, name: TO_TRIAGE }),
    );
    let outcome: string;
    // Set once triage has a result: runs the Spec agent on it, in the same worktree.
    let runSpec: (() => Promise<TriageResult>) | undefined;
    try {
      await addLabel(getNextState(TO_TRIAGE));
      const comments = await step(logger, 'fetch comments', () =>
        octokit.paginate(octokit.rest.issues.listComments, ref),
      );
      const wt = await step(logger, 'add worktree', () => worktreeFn(issue.number, sha));
      worktree = wt;
      const data: Issue = {
        number: issue.number,
        title: issue.title,
        body: issue.body ?? '',
        url: issue.html_url,
        comments: comments.map((c) => ({ author: c.user?.login, body: c.body ?? '' })),
      };
      const result = await step(
        logger,
        'triage',
        () => triageFn(wt.dir, data, sha, logger, wt.url),
        (r) => r?.usage,
      );
      const next = getNextState(TRIAGING, result);
      logger.info('triage result', {
        verdict: result?.verdict,
        confidence: result?.confidence,
        verified: result?.verified,
        fix_files: result?.fix_files,
        next,
      });
      runSpec = () => specFn(wt.dir, data, sha, logger, wt.url, result);
      const body = result ? toComment(result, next, sha) : '';
      // GitHub rejects comments over 65536 characters.
      if (body) await comment(body.slice(0, 65000));
      outcome = next;
    } catch (err) {
      logger.error('triage failed', { error: message(err) });
      // The issue goes to Error either way. A failed comment is logged by step and does not stop the label move.
      if (err instanceof MediaError) await comment(mediaErrorComment(err.failures).slice(0, 65000)).catch(() => {});
      outcome = getNextState(TRIAGING);
    }
    await move(TRIAGING, outcome);
    if (outcome !== VERIFIED || !runSpec) return;
    // The spec step. The reproduction is verified and its comment is posted, so nothing that fails from here on moves
    // the issue to Error: it goes back to Verified, with no spec.
    let next = VERIFIED;
    try {
      // The claim is inside the try, so a failed Speccing label also ends in Verified, not in no label.
      await move(VERIFIED, getNextState(VERIFIED));
      const specced = await step(logger, 'spec', runSpec, (r) => r?.usage);
      next = getNextState(SPECCING, specced);
      logger.info('spec result', {
        spec: Boolean(specced?.spec),
        changes: specced?.spec?.changes.map((c) => c.file),
        next,
      });
      const body = next === TO_IMPLEMENT ? specComment(specced, sha) : specOutsideComment(specced);
      if (body) await comment(body.slice(0, 65000));
    } catch (err) {
      logger.error('spec failed', { error: message(err) });
      next = VERIFIED;
    }
    await move(SPECCING, next);
  } finally {
    if (worktree) await step(logger, 'remove worktree', worktree.remove).catch(() => {});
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
      const specAgent = getAgentFn(VERIFIED);
      const specFn: TriageFn = (...args) => specAgent.askAgent(...args);
      const { sha } = await step(log, 'update clone', updateFn);
      const issues = await step(log, 'list issues', () =>
        octokit.paginate(octokit.rest.issues.listForRepo, {
          owner: OWNER,
          repo: REPO,
          labels: TO_TRIAGE,
          state: 'open',
        }),
      );
      for (const issue of issues) {
        if (issue.pull_request) continue; // the issues endpoint also returns pull requests
        if (writesOff()) {
          if (handledWithoutWrites.has(issue.number)) continue;
          handledWithoutWrites.add(issue.number);
        }
        try {
          await step(log, `handle #${issue.number}`, () =>
            handleIssue(octokit, triageFn, specFn, worktreeFn, { issue, sha }, makeLogger),
          );
        } catch {
          // step logged it. The next issue still runs.
        }
      }
    });
  } catch {
    // step logged it. The next poll tries again.
  }
}
