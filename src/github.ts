import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Octokit } from 'octokit';
import type { Logger } from 'winston';
import {
  getAgent,
  getNextState,
  IMPLEMENTING,
  implementedComment,
  implementFailedComment,
  mediaErrorComment,
  PR_OPENED,
  prBody,
  prFailedComment,
  SPECCING,
  specComment,
  specOutsideComment,
  TO_IMPLEMENT,
  TO_TRIAGE,
  TRIAGING,
  toComment,
  VERIFIED,
} from './agent.ts';
import { ARTIFACT_DIR } from './browser.ts';
import type { MakeLogger } from './log.ts';
import { issueLogger, log, message, step } from './log.ts';
import { MediaError } from './media.ts';
import type { ImplementFn, ImplementResult, Issue, TriageFn, TriageResult, UpdateFn, WorktreeFn } from './types.ts';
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

// The bot's identity for its commits, with hooks off. matroid's core.hooksPath is .husky, in the tree the agent wrote,
// so a hook would run the agent's code outside the sandbox with GITHUB_PAT in the environment.
const BOT_GIT = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'user.name=TriageBot',
  '-c',
  'user.email=triagebot@users.noreply.github.com',
];

// Commits paths, relative to dir, on the worktree's detached HEAD, with the git dir the bot read before the agent ran,
// never the worktree's .git file. Only the paths the bot checked are staged. No branch is made, so removing the
// worktree leaves nothing behind.
export async function commitFix(gitDir: string, dir: string, paths: string[], message: string) {
  const git = (...args: string[]) =>
    run('git', [`--git-dir=${gitDir}`, `--work-tree=${dir}`, ...BOT_GIT, ...args], { cwd: dir });
  await git('add', '--', ...paths);
  await git('commit', '--no-verify', '-m', message);
}

// gh pr create --attach, which uploads the PR's screenshots, came in gh 2.99.0. index.ts checks this at startup.
export const GH_MIN = [2, 99, 0];
export const ghTooOld = (version: string) => {
  const v = version
    .match(/(\d+)\.(\d+)\.(\d+)/)
    ?.slice(1)
    .map(Number);
  if (!v) return true;
  const i = v.findIndex((n, j) => n !== GH_MIN[j]);
  return i >= 0 && v[i] < GH_MIN[i];
};

// Opens the draft PR with gh, which uploads each screenshot the body references and rewrites its path to a private
// user-attachments URL. There is no REST endpoint for that. The body file sits beside the screenshots, since gh reads
// its paths relative to it, and each is attached by the same ./ path the body uses. gh gets the token in GH_TOKEN and
// an empty config dir, so this machine's gh login is never used. If an upload fails, gh still opens the PR and prints
// its URL but exits non-zero; the PR is open, so that is logged, not thrown.
async function createPullRequest(
  logger: Logger,
  pr: { head: string; base: string; title: string; body: string },
  dir: string,
  files: string[],
): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'body.md'), pr.body);
  const config = await mkdtemp(join(tmpdir(), 'triage-gh-'));
  const args = ['pr', 'create', `--repo=${OWNER}/${REPO}`, '--draft', `--head=${pr.head}`, `--base=${pr.base}`];
  args.push(`--title=${pr.title}`, '--body-file=body.md', ...files.map((f) => `--attach=./${f}`));
  const env = {
    ...process.env,
    GH_TOKEN: process.env.GITHUB_PAT ?? '',
    GH_CONFIG_DIR: config,
    GH_PROMPT_DISABLED: '1',
  };
  const url = (out: string) => out.match(/https:\/\/github\.com\/\S+\/pull\/\d+/)?.[0];
  try {
    const { stdout } = await run('gh', args, { cwd: dir, env });
    const opened = url(stdout);
    if (!opened) throw new Error(`gh pr create printed no PR URL: ${stdout.slice(0, 500)}`);
    return opened;
  } catch (err) {
    const opened = url(String((err as { stdout?: unknown }).stdout ?? ''));
    if (!opened) throw err;
    logger.warn('the PR opened, but a screenshot did not upload', { error: message(err) });
    return opened;
  } finally {
    await rm(config, { recursive: true, force: true });
  }
}

// Commits the checked work, pushes it to a new branch and opens a draft PR that fixes the issue. The push names the
// HTTPS URL, not origin: ~/matroid's origin is SSH, which ignores the token header and would push with this machine's
// key. There is no force push, so a branch left from an earlier run fails the push. Returns the PR's URL, or undefined
// with writes off.
async function openPullRequest(
  octokit: GitHub,
  logger: Logger,
  issue: GitHubIssue,
  branch: string,
  dir: string,
  impl: ImplementResult,
) {
  const { title, body } = prBody(impl, issue);
  await step(logger, 'commit', () => commitFix(impl.gitDir, dir, impl.paths, `${title}\n\nFixes #${issue.number}`));
  const target = `https://github.com/${OWNER}/${REPO}.git`;
  // Read before the push, so a failed read cannot leave a branch with no PR.
  const base = (await octokit.rest.repos.get({ owner: OWNER, repo: REPO })).data.default_branch;
  await write(logger, `push ${branch}`, { branch }, () =>
    run('git', [`--git-dir=${impl.gitDir}`, ...BOT_GIT, 'push', target, `HEAD:refs/heads/${branch}`], {
      env: gitEnv(process.env.GITHUB_PAT ?? ''),
    }),
  );
  let url: string | undefined;
  const shots = [...new Set(impl.testing?.cases.flatMap((c) => c.file ?? []))];
  const shotDir = impl.testing?.dir || join(ARTIFACT_DIR, String(issue.number));
  await write(logger, 'create pull request', { head: branch, base, title, body, screenshots: shots }, async () => {
    url = await createPullRequest(logger, { head: branch, base, title, body }, shotDir, shots);
  });
  return url;
}

// Moves one issue from To Triage through Triaging to its outcome, as getNextState decides. An issue carries
// one TriageBot label at a time. Removing To Triage is the claim, so an issue is handled at most once even if
// a later write fails. A Verified issue then goes through Speccing: the Spec agent picks up the investigation's
// session, and the issue ends in To Implement with a spec comment, or back in Verified without one. To Implement is
// claimed into Implementing at once: the Implementer reads the plan just rendered and works in the same worktree, and
// the issue ends in PR Opened with a draft PR, or in Implementation Failed with nothing pushed. All three agents work
// in one worktree of the issue's own, removed when the issue is done.
export async function handleIssue(
  octokit: GitHub,
  triageFn: TriageFn,
  specFn: TriageFn,
  implementFn: ImplementFn,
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
    // Runs the Implementer on the issue with the plan comment added, posted or not, so NO_WRITES takes the same path.
    let runImplement: ((plan: string) => Promise<ImplementResult>) | undefined;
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
      runImplement = (plan) =>
        implementFn(
          wt.dir,
          { ...data, comments: [...data.comments, { author: 'TriageBot', body: plan }] },
          sha,
          logger,
          wt.url,
        );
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
    let plan = '';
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
      if (next === TO_IMPLEMENT) plan = body;
    } catch (err) {
      logger.error('spec failed', { error: message(err) });
      next = VERIFIED;
    }
    await move(SPECCING, next);
    if (next !== TO_IMPLEMENT || !runImplement || !worktree) return;
    // The implement step. The plan is posted. Nothing is pushed unless every check of the bot held.
    const dir = worktree.dir;
    const implement = runImplement;
    let done: string;
    try {
      await move(TO_IMPLEMENT, getNextState(TO_IMPLEMENT));
      const impl = await step(
        logger,
        'implement',
        () => implement(plan),
        (r) => r?.usage,
      );
      done = getNextState(IMPLEMENTING, impl);
      logger.info('implement result', { status: impl.status, problems: impl.problems, paths: impl.paths, next: done });
      // Once the PR is open the issue is PR Opened, even if this comment fails.
      if (done === PR_OPENED) {
        const branch = `triagebot/issue-${issue.number}-${sha.slice(0, 7)}`;
        // The checks held, so say on the issue what failed instead of leaving it in Error with nothing.
        const url = await openPullRequest(octokit, logger, issue, branch, dir, impl).catch(async (err) => {
          await comment(prFailedComment(branch, message(err)).slice(0, 65000)).catch(() => {});
          throw err;
        });
        await comment(implementedComment(impl, url).slice(0, 65000)).catch(() => {});
      } else await comment(implementFailedComment(impl).slice(0, 65000)).catch(() => {});
    } catch (err) {
      logger.error('implement failed', { error: message(err) });
      done = getNextState(IMPLEMENTING);
    }
    await move(IMPLEMENTING, done);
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
  getAgentFn: typeof getAgent = getAgent,
) {
  try {
    await step(log, 'poll', async () => {
      const agent = getAgentFn(TO_TRIAGE);
      const triageFn: TriageFn = (...args) => agent.askAgent(...args);
      const specAgent = getAgentFn(VERIFIED);
      const specFn: TriageFn = (...args) => specAgent.askAgent(...args);
      const implementer = getAgentFn(TO_IMPLEMENT);
      const implementFn: ImplementFn = (...args) => implementer.askAgent(...args);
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
            handleIssue(octokit, triageFn, specFn, implementFn, worktreeFn, { issue, sha }, makeLogger),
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
