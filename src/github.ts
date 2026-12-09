import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Octokit } from 'octokit';
import type { TriageFn, UpdateFn } from './types.ts';

const run = promisify(execFile);

export const TO_TRIAGE = 'TriageBot: To Triage';
export const TRIAGING = 'TriageBot: Triaging';
export const ERROR = 'TriageBot: Error';
export const ESCALATE = 'TriageBot: Escalate';
export const MISSING = 'TriageBot: Missing information on Issue';
export const VERIFIED = 'TriageBot: Verified';
const OWNER = 'matroid';
const REPO = 'matroid';

export type GitHub = Pick<Octokit, 'rest' | 'paginate'>;
type GitHubIssue = { number: number; title: string; body?: string | null; html_url: string; pull_request?: unknown };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

// Brings the persistent clone up to the remote default branch and returns its path and commit.
export async function updateClone(token: string) {
  const dir = join(tmpdir(), 'triage-bot', OWNER, REPO);
  // Token goes in through git's environment, so it is never in .git/config (the agent can read that)
  // or in the command line (execFile errors print that).
  const env = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraheader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  };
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

// Moves one issue from To Triage through Triaging to its outcome. An issue carries one TriageBot label at a time.
// Removing To Triage is the claim, so an issue is handled at most once even if a later write fails.
export async function handleIssue(
  octokit: GitHub,
  triageFn: TriageFn,
  { issue, dir, sha }: { issue: GitHubIssue; dir: string; sha: string },
) {
  const ref = { owner: OWNER, repo: REPO, issue_number: issue.number };
  const addLabel = (name: string) => octokit.rest.issues.addLabels({ ...ref, labels: [name] });
  await octokit.rest.issues.removeLabel({ ...ref, name: TO_TRIAGE });
  let outcome = ERROR;
  try {
    await addLabel(TRIAGING);
    const comments = await octokit.paginate(octokit.rest.issues.listComments, ref);
    const { verdict, root_cause, missing } = (await triageFn(dir, {
      number: issue.number,
      title: issue.title,
      body: issue.body ?? '',
      url: issue.html_url,
      comments: comments.map((c) => ({ author: c.user?.login, body: c.body ?? '' })),
    })) ?? {};
    let next: string;
    let body = '';
    if (verdict === 'escalate') {
      next = ESCALATE;
    } else if (verdict === 'root_cause' && root_cause?.trim()) {
      [next, body] = [VERIFIED, `Root Cause Step: ${root_cause.trim()}\n\nChecked against commit ${sha}.`];
    } else if (verdict === 'missing_info' && missing?.trim()) {
      [next, body] = [MISSING, `Missing information:\n${missing.trim()}\n\nAdd these details, then relabel this issue "${TO_TRIAGE}" to triage it again.`];
    } else {
      throw new Error(`agent returned an unusable verdict: ${verdict}`);
    }
    // GitHub rejects comments over 65536 characters.
    if (body){
      console.log(`Would be commenting: ${body.slice(0, 65000)}`)
      //await octokit.rest.issues.createComment({ ...ref, body: body.slice(0, 65000) });
    } 
    outcome = next;
  } catch (err) {
    console.error(`#${issue.number} triage failed:`, message(err));
  }
  await octokit.rest.issues.removeLabel({ ...ref, name: TRIAGING }).catch((err: { status?: number }) => {
    if (err.status !== 404) throw err; // 404: Triaging was never added
  });
  await addLabel(outcome);
}

// ponytail: one issue at a time, and an issue a crash leaves in Triaging stays there until someone relabels it.
// Requeue Triaging issues on startup if that happens often.
export async function pollOnce(octokit: GitHub, triageFn: TriageFn, updateFn: UpdateFn) {
  try {
    const { dir, sha } = await updateFn();
    const issues = await octokit.paginate(octokit.rest.issues.listForRepo, { owner: OWNER, repo: REPO, labels: TO_TRIAGE, state: 'open' });
    for (const issue of issues) {
      if (issue.pull_request) continue; // the issues endpoint also returns pull requests
      console.log(`triaging #${issue.number}`);
      try {
        await handleIssue(octokit, triageFn, { issue, dir, sha });
      } catch (err) {
        console.error(`#${issue.number} failed:`, message(err));
      }
    }
  } catch (err) {
    console.error('poll failed:', message(err));
  }
}
