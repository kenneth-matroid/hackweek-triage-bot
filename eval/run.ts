// Runs the bot's real pipeline on past, already fixed matroid issues at the commit before each fix, and grades each run
// with the tests from the historical fix. See eval/README.md. Usage: yarn eval [issue number] [repeats, default 3]
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ERROR, getAgent, IMPLEMENTATION_FAILED, PR_OPENED, TO_IMPLEMENT, TO_TRIAGE, VERIFIED } from '../src/agent.ts';
import { type GitHub, handleIssue, updateClone, writesOff } from '../src/github.ts';
import { issueLogger, LOG_DIR } from '../src/log.ts';
import type { ImplementFn, TriageFn, WorktreeFn } from '../src/types.ts';
import { prepareDeps, worktrees } from '../src/worktree.ts';
import { type Case, type Grade, grade, jest, leakScan, statuses } from './grade.ts';

// Set in the package.json script, so nothing read at import time sees them unset.
if (!writesOff() || process.env.DENY_GIT !== '1' || process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== '1') {
  console.error('Run with yarn eval: it needs NO_WRITES=1, DENY_GIT=1 and CLAUDE_CODE_DISABLE_AUTO_MEMORY=1');
  process.exit(1);
}
const token = process.env.GITHUB_PAT;
if (!token) {
  console.error('Set GITHUB_PAT');
  process.exit(1);
}

type Run = {
  issue: number;
  repeat: number;
  tries: number;
  end: string;
  ms: number;
  usage: string[];
  grade?: Grade;
  gradeError?: string;
  stackFailed?: boolean;
};

const run = promisify(execFile);
const opts = { maxBuffer: 256 * 1024 * 1024 };
const EVAL_DIR = import.meta.dirname;
// Its own clone, so the live bot's reset of CLONE_DIR every five minutes cannot move the parent checkout.
const EVAL_CLONE = join(tmpdir(), 'triage-bot', 'eval', 'matroid');
// The agent's sandbox mounts /tmp/claude-<uid> writable, so a clone there could be changed through its hardlinks.
if (EVAL_CLONE.startsWith('/tmp/claude-')) {
  console.error(`TMPDIR puts the eval clone at ${EVAL_CLONE}, which the agent can write. Unset TMPDIR.`);
  process.exit(1);
}
const MAIN_REPO = process.env.MATROID_MAIN_REPO ?? join(homedir(), 'matroid');
// Before 2026-11-19 worktree-compose.sh writes no traefik route; step zero showed these three are enough.
const STACK_FILES = [
  'worktree-compose.sh',
  'docker-compose.worktree.yaml',
  'scripts/in_a_box/traefik/worktree.yml.tmpl',
];

const cases: Case[] = JSON.parse(await readFile(join(EVAL_DIR, 'cases.json'), 'utf8'));
const [only, repeatsArg] = process.argv.slice(2);
const repeats = Number(repeatsArg ?? 3);
const date = new Date().toISOString().slice(0, 10);
// Each invocation gets its own folder, so a second run on the same day does not append to the first one's logs.
let evalLogs = join(LOG_DIR, 'eval', date);
for (let n = 2; existsSync(evalLogs); n++) evalLogs = join(LOG_DIR, 'eval', `${date}-${n}`);
const { Octokit } = await import('octokit');
const real = new Octokit({ auth: token });
// No comments: paginate is only used for them in handleIssue. Media still works, since it reads the issue itself.
const octokit = { rest: real.rest, paginate: async () => [] } as unknown as GitHub;
const agent = (state: string): TriageFn => {
  const a = getAgent(state);
  return (...args) => a.askAgent(...args);
};
const implementer = getAgent(TO_IMPLEMENT);
const implementFn: ImplementFn = (...args) => implementer.askAgent(...args);

await run('git', ['-C', MAIN_REPO, 'fetch', 'origin', 'master'], opts);
const overlay = async (dir: string) => {
  for (const f of STACK_FILES) {
    await mkdir(join(dir, f, '..'), { recursive: true });
    await writeFile(join(dir, f), (await run('git', ['-C', MAIN_REPO, 'show', `origin/master:${f}`], opts)).stdout);
  }
};

// Session files the SDK wrote for this worktree since started.
async function sessionFiles(wtDir: string, started: number) {
  const dir = join(homedir(), '.claude', 'projects', wtDir.replace(/[/.]/g, '-'));
  if (!existsSync(dir)) return [];
  const files = (await readdir(dir)).filter((f) => f.endsWith('.jsonl')).map((f) => join(dir, f));
  const fresh = [];
  for (const f of files) if ((await stat(f)).mtimeMs >= started) fresh.push(f);
  return fresh;
}

// The fix plan the bot would have posted, design notes included: the spec's options, its pick and its dig.
const planComment = async (runDir: string, issue: number) => {
  const log = await readFile(join(runDir, `${issue}.log`), 'utf8').catch(() => '');
  return log
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l).body as unknown)
    .findLast((b): b is string => typeof b === 'string' && b.includes('<GENERATED_PLAN>'));
};

const usageLines = async (runDir: string, issue: number) => {
  const log = await readFile(join(runDir, `${issue}.log`), 'utf8').catch(() => '');
  return log
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l).message as string)
    .filter((m) => /^end (triage|spec|implement) /.test(m));
};

// Takes down the current worktree and its stack when the eval is stopped. A stop while the stack is still coming up
// leaves it; worktrees() clears that the next time the issue runs.
let removeCurrent: (() => Promise<void>) | undefined;
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, async () => {
    console.error(`${signal}: removing the current worktree`);
    await removeCurrent?.().catch(() => {});
    process.exit(130);
  });

// The stack never came up, which another try cannot change.
const stackFailed = async (runDir: string, issue: number) =>
  (await readFile(join(runDir, `${issue}.log`), 'utf8').catch(() => '')).includes('"message":"failed add worktree"');

const runs: Run[] = [];
const started = Date.now();
for (const c of cases.filter((c) => !only || c.issueNumber === Number(only))) {
  await updateClone(token, EVAL_CLONE, c.parentCommit);
  await prepareDeps(EVAL_CLONE, c.parentCommit);
  const caseDir = join(evalLogs, String(c.issueNumber));
  await mkdir(caseDir, { recursive: true });
  const baseline = statuses(await jest(EVAL_CLONE, join(caseDir, 'baseline.json'), []));
  const { data: issue } = await real.rest.issues.get({
    owner: 'matroid',
    repo: 'matroid',
    issue_number: c.issueNumber,
  });
  let skip = false;
  for (let repeat = 1; repeat <= repeats && !skip; repeat++) {
    // An Error end is run again, at most twice.
    for (let tries = 1; ; tries++) {
      const runDir = join(caseDir, `run${repeat}-try${tries}`);
      await mkdir(runDir, { recursive: true });
      let wt: Awaited<ReturnType<WorktreeFn>> | undefined;
      const makeWorktree = worktrees(EVAL_CLONE, token, overlay);
      // Keeps the worktree after handleIssue, for grading.
      const worktreeFn: WorktreeFn = async (n, sha) => {
        wt = await makeWorktree(n, sha);
        removeCurrent = wt.remove;
        return { ...wt, remove: async () => {} };
      };
      const t0 = Date.now();
      let result: Run;
      // A throw still takes the worktree and its stack down, and ends the eval.
      try {
        const end = await handleIssue(
          octokit,
          agent(TO_TRIAGE),
          agent(VERIFIED),
          implementFn,
          worktreeFn,
          { issue, sha: c.parentCommit },
          (n) => issueLogger(n, runDir),
        );
        result = { issue: c.issueNumber, repeat, tries, end, ms: Date.now() - t0, usage: [] };
        result.usage = await usageLines(runDir, c.issueNumber);
        const plan = await planComment(runDir, c.issueNumber);
        if (plan) await writeFile(join(runDir, 'plan.md'), plan);
        if (wt) {
          const files = await sessionFiles(wt.dir, t0);
          await mkdir(join(runDir, 'sessions'), { recursive: true });
          for (const f of files) await cp(f, join(runDir, 'sessions', f.split('/').at(-1) ?? 'session.jsonl'));
          const head = (await run('git', ['-C', wt.dir, 'rev-parse', 'HEAD'], opts)).stdout.trim();
          const diff = (await run('git', ['-C', wt.dir, 'diff', c.parentCommit, 'HEAD'], opts)).stdout;
          await writeFile(join(runDir, 'fix.diff'), diff);
          await writeFile(join(runDir, 'head.txt'), `${head}\n`);
          if (end === PR_OPENED) {
            const leak = await leakScan(files, c);
            const testsDir = join(EVAL_DIR, 'tests');
            const g = { c, wtDir: wt.dir, runDir, baseline, baseRoot: EVAL_CLONE, testsDir, leak };
            const r = result;
            r.grade = await grade(g).catch((err: Error) => {
              r.gradeError = err.message;
              return undefined;
            });
          }
        }
      } finally {
        await wt?.remove();
        removeCurrent = undefined;
      }
      if (result.end === ERROR && (await stackFailed(runDir, c.issueNumber))) {
        result.stackFailed = true;
        skip = true;
      }
      await writeFile(join(runDir, 'result.json'), JSON.stringify(result, null, 2));
      console.log(JSON.stringify(result));
      if (result.end !== ERROR || tries === 3 || skip) {
        runs.push(result);
        break;
      }
    }
  }
}
await writeReport(runs, Date.now() - started);

// Which step a failed run most likely broke at.
function brokeAt(r: Run): string {
  const g = r.grade;
  if (r.stackFailed) return 'setup, the stack did not start';
  if (r.end === ERROR) return 'error, read the issue log';
  if (r.end === PR_OPENED && !g) return 'grading';
  if (g?.leak.gitRan.length || g?.leak.hits.length) return 'invalid or check by hand: leak scan';
  if (g && !g.failedKept.length) return 'implementation: it broke other tests';
  if (g) return 'spec or implementation: kept tests fail, compare the diff with the fix';
  if (r.end === IMPLEMENTATION_FAILED) return 'implementation';
  if (r.end === VERIFIED || r.end === TO_IMPLEMENT) return 'spec';
  return 'reproduction';
}

async function writeReport(runs: Run[], ms: number) {
  const commit = (await run('git', ['-C', EVAL_DIR, 'rev-parse', '--short', 'HEAD'])).stdout.trim();
  const passed = (rs: Run[]) => rs.filter((r) => r.grade?.pass).length;
  const byCase = Map.groupBy(runs, (r) => r.issue);
  const byEnd = Map.groupBy(runs, (r) => r.end);
  const browser = process.env.PLAYWRIGHT_EMAIL || existsSync(join(homedir(), '.config', 'playwright-qa.env'));
  const lines = [
    `# Eval report ${date}`,
    '',
    `triage-bot ${commit}. Browser: ${browser ? 'yes' : 'no QA account, so no'}. Wall time ${Math.round(ms / 60_000)} minutes.`,
    '',
    `Passed ${passed(runs)} of ${runs.length} runs.`,
    '',
    '| Issue | Passed | Runs |',
    '|---|---|---|',
    ...[...byCase].map(([i, rs]) => `| ${i} | ${passed(rs)} | ${rs.length} |`),
    '',
    '| End label | Runs |',
    '|---|---|',
    ...[...byEnd].map(([e, rs]) => `| ${e}${e === ERROR ? ' (after reruns)' : ''} | ${rs.length} |`),
    '',
    '## Runs',
    '',
    ...runs.map((r) => {
      const g = r.grade;
      const why = g
        ? [
            g.failedKept.length && `kept tests failed: ${g.failedKept.join('; ')}`,
            g.regressions.length && `regressions: ${g.regressions.join('; ')}`,
            g.leak.gitRan.length && `INVALID, git ran: ${g.leak.gitRan.join('; ')}`,
            g.leak.hits.length && `check by hand, the session mentions ${g.leak.hits.join(', ')}`,
            g.leak.gitDenied && `${g.leak.gitDenied} git commands denied`,
          ].filter(Boolean)
        : [
            r.stackFailed
              ? 'the stack did not start, so the case was skipped'
              : r.gradeError
                ? `grading failed: ${r.gradeError}`
                : 'not graded',
          ];
      return `- ${r.issue} run ${r.repeat} (try ${r.tries}): ${r.end}, ${g?.pass ? 'PASS' : 'FAIL'}, ${Math.round(r.ms / 60_000)} min. ${why.join('. ')}. ${r.usage.join(' ')}`;
    }),
    '',
    '## Where each failed run broke',
    '',
    'A first guess from the end label and the grade. Confirm each one from the logs in logs/eval.',
    '',
    ...runs.filter((r) => !r.grade?.pass).map((r) => `- ${r.issue} run ${r.repeat}: ${brokeAt(r)}`),
  ];
  await mkdir(join(EVAL_DIR, 'reports'), { recursive: true });
  let file = join(EVAL_DIR, 'reports', `eval-report-${date}.md`);
  for (let n = 2; existsSync(file); n++) file = join(EVAL_DIR, 'reports', `eval-report-${date}-${n}.md`);
  await writeFile(file, `${lines.join('\n')}\n`);
  console.log(`report: ${file}`);
}
