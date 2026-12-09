import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { HookCallback, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import type { Octokit } from 'octokit';

const run = promisify(execFile);

export const TO_TRIAGE = 'TriageBot: To Triage';
export const TRIAGING = 'TriageBot: Triaging';
export const ERROR = 'TriageBot: Error';
export const ESCALATE = 'TriageBot: Escalate';
export const MISSING = 'TriageBot: Missing information on Issue';
export const VERIFIED = 'TriageBot: Verified';
const OWNER = 'matroid';
const REPO = 'matroid';
const POLL_MS = 5 * 60_000;
const TIMEOUT_MS = 10 * 60_000;

export type GitHub = Pick<Octokit, 'rest' | 'paginate'>;
export type Issue = { number: number; title: string; body: string; url: string; comments: { author?: string; body: string }[] };
export type Verdict = { verdict: 'escalate' | 'missing_info' | 'root_cause'; root_cause?: string; missing?: string };
export type TriageFn = (dir: string, issue: Issue) => Promise<Verdict>;
export type UpdateFn = () => Promise<{ dir: string; sha: string }>;
type GitHubIssue = { number: number; title: string; body?: string | null; html_url: string; pull_request?: unknown };

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { enum: ['escalate', 'missing_info', 'root_cause'] },
    root_cause: { type: 'string' },
    missing: { type: 'string' },
  },
  required: ['verdict'],
  additionalProperties: false,
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

// Denies any Read, Grep or Glob that reaches outside the clone. allowedTools alone approves every path.
export function confineTo(root: string): HookCallback {
  const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } });
  const escapes = (glob: unknown) => typeof glob === 'string' && (isAbsolute(glob) || glob.split(/[\\/]/).includes('..'));
  return async (hookInput) => {
    const { tool_name, tool_input } = hookInput as PreToolUseHookInput;
    const input = (tool_input ?? {}) as { file_path?: unknown; path?: unknown; glob?: unknown; pattern?: unknown };
    // Grep's pattern is a regex, so only Glob's pattern and Grep's glob filter are checked as paths.
    if (escapes(input.glob) || (tool_name === 'Glob' && escapes(input.pattern))) return deny('glob must stay inside the repository');
    const target = input.file_path ?? input.path;
    if (target === undefined) return {};
    try {
      const rel = relative(root, await realpath(resolve(root, String(target))));
      if (rel.startsWith('..') || isAbsolute(rel)) return deny('path is outside the repository');
    } catch {
      return deny('path does not exist');
    }
    return {};
  };
}

// Asks a read-only agent, confined to dir, for a verdict. The agent never talks to GitHub.
export async function askAgent(dir: string, issue: Issue): Promise<Verdict> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const root = await realpath(dir);
  const { GITHUB_TOKEN, ...env } = process.env;
  const comments = issue.comments.map((c) => `<comment author="${c.author}">\n${c.body}\n</comment>`).join('\n');
  const prompt = `Root cause the GitHub issue below against the repository in the current directory.

Return verdict "missing_info" if the issue lacks something you need to find the cause, such as steps to reproduce,
the error message or where it happens. Put what the reporter should add in missing, as a short list.
Return verdict "escalate" if the issue has enough information but you cannot pin down a root cause with confidence.
Otherwise return verdict "root_cause" and put the root cause in root_cause, with file paths and line numbers.

<issue number="${issue.number}" url="${issue.url}">
<title>${issue.title}</title>
<body>
${issue.body}
</body>
<comments>
${comments}
</comments>
</issue>`;

  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), TIMEOUT_MS);
  try {
    for await (const msg of query({
      prompt,
      options: {
        cwd: root,
        env,
        model: 'claude-opus-5-5',
        tools: ['Read', 'Grep', 'Glob'],
        allowedTools: ['Read', 'Grep', 'Glob'],
        permissionMode: 'dontAsk',
        settingSources: [],
        maxTurns: 100,
        abortController,
        // The sandbox only covers shell commands, and the agent has none, so these two settings are
        // what keep Read, Grep and Glob (and any later Write or Edit) inside the clone.
        settings: { permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true } },
        // Writes default to the working directory (plus a per-user temp directory). Needs bubblewrap and socat on Linux,
        // or every run fails and the issue goes to Error.
        sandbox: { enabled: true, allowUnsandboxedCommands: false, filesystem: { denyRead: ['/'], allowRead: [root] } },
        hooks: { PreToolUse: [{ hooks: [confineTo(root)], onFailure: 'block' }] },
        outputFormat: { type: 'json_schema', schema: VERDICT_SCHEMA },
      },
    })) {
      if (msg.type !== 'result') continue;
      if (msg.subtype !== 'success') throw new Error(`agent ended with ${msg.subtype}: ${msg.errors.join('; ')}`);
      return msg.structured_output as Verdict;
    }
    throw new Error('agent returned no result');
  } finally {
    clearTimeout(timer);
  }
}

// Brings the persistent clone up to the remote default branch and returns its path and commit.
async function updateClone(token: string) {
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

if (import.meta.main) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    console.error('Set GITHUB_TOKEN');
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
