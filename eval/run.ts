// Runs the bot's real pipeline on past, already fixed matroid issues at the commit before each fix, and grades each run
// with the tests from the historical fix. See eval/README.md. Usage: yarn eval [issue number] [repeats, default 3]
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ERROR, getAgent, PR_OPENED, TO_IMPLEMENT, TO_TRIAGE, VERIFIED } from '../src/agent.ts';
import { type GitHub, handleIssue, updateClone, writesOff } from '../src/github.ts';
import { issueLogger, LOG_DIR } from '../src/log.ts';
import type { ImplementFn, TriageFn, WorktreeFn } from '../src/types.ts';
import { prepareDeps, worktrees } from '../src/worktree.ts';

// Set in the package.json script, so nothing read at import time sees them unset.
if (!writesOff() || process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== '1') {
  console.error('Run with yarn eval: it needs NO_WRITES=1 and CLAUDE_CODE_DISABLE_AUTO_MEMORY=1');
  process.exit(1);
}
const token = process.env.GITHUB_PAT;
if (!token) {
  console.error('Set GITHUB_PAT');
  process.exit(1);
}

type Case = {
  issueNumber: number;
  issueTitle: string;
  fixPr: number;
  parentCommit: string;
  fixCommit: string;
  tests: { file: string; names: string[] }[];
  notes: string;
};
type JestJson = {
  testResults: { name: string; assertionResults: { fullName: string; status: string }[] }[];
};
type Leak = { gitRan: string[]; gitDenied: number; hits: string[] };
type Grade = { pass: boolean; leak: Leak; failedKept: string[]; regressions: string[] };
type Run = {
  issue: number;
  repeat: number;
  tries: number;
  end: string;
  ms: number;
  usage: string[];
  grade?: Grade;
  gradeError?: string;
};

const run = promisify(execFile);
const opts = { maxBuffer: 256 * 1024 * 1024 };
const EVAL_DIR = import.meta.dirname;
// Its own clone, so the live bot's reset of CLONE_DIR every five minutes cannot move the parent checkout.
const EVAL_CLONE = join(tmpdir(), 'triage-bot', 'eval', 'matroid');
const MAIN_REPO = process.env.MATROID_MAIN_REPO ?? join(homedir(), 'matroid');
// Before 2026-11-19 worktree-compose.sh writes no traefik route; step zero showed these three are enough.
const STACK_FILES = [
  'worktree-compose.sh',
  'docker-compose.worktree.yaml',
  'scripts/in_a_box/traefik/worktree.yml.tmpl',
];
const SUITE_TIMEOUT_MS = 10 * 60_000;

const cases: Case[] = JSON.parse(await readFile(join(EVAL_DIR, 'cases.json'), 'utf8'));
const [only, repeatsArg] = process.argv.slice(2);
const repeats = Number(repeatsArg ?? 3);
const date = new Date().toISOString().slice(0, 10);
const evalLogs = join(LOG_DIR, 'eval', date);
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

// Runs jest in dir with --json and returns the output file's content. The exit code is ignored: jest exits non-zero for
// a failing test, and the run's own timeout ends a hang.
async function jest(dir: string, out: string, args: string[]): Promise<JestJson> {
  await run('yarn', ['jest', ...args, '--forceExit', '--json', `--outputFile=${out}`], {
    ...opts,
    cwd: dir,
    timeout: SUITE_TIMEOUT_MS,
  }).catch(() => {});
  if (!existsSync(out)) throw new Error(`jest ${args.join(' ') || 'suite'} wrote no results in ${dir}`);
  return JSON.parse(await readFile(out, 'utf8'));
}
const statuses = (j: JestJson) =>
  new Map(j.testResults.flatMap((f) => f.assertionResults.map((a) => [`${f.name}::${a.fullName}`, a.status])));

// Session files the SDK wrote for this worktree since started.
async function sessionFiles(wtDir: string, started: number) {
  const dir = join(homedir(), '.claude', 'projects', wtDir.replace(/[/.]/g, '-'));
  if (!existsSync(dir)) return [];
  const files = (await readdir(dir)).filter((f) => f.endsWith('.jsonl')).map((f) => join(dir, f));
  const fresh = [];
  for (const f of files) if ((await stat(f)).mtimeMs >= started) fresh.push(f);
  return fresh;
}

// Every Bash command that ran git, every one the hook denied, and any mention of the fix in the session.
async function leakScan(files: string[], c: Case): Promise<Leak> {
  const leak: Leak = { gitRan: [], gitDenied: 0, hits: [] };
  const needles = [c.fixCommit.slice(0, 7), `#${c.fixPr}`, `pull/${c.fixPr}`];
  const commands = new Map<string, string>();
  for (const f of files) {
    const text = await readFile(f, 'utf8');
    for (const n of needles) if (text.includes(n)) leak.hits.push(n);
    for (const line of text.split('\n').filter(Boolean)) {
      const content = JSON.parse(line).message?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (b.type === 'tool_use' && b.name === 'Bash' && /\bgit\b/.test(b.input?.command ?? ''))
          commands.set(b.id, b.input.command);
        if (b.type !== 'tool_result' || !commands.has(b.tool_use_id)) continue;
        const out = typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
        if (out.startsWith('PreToolUse:Bash hook error')) leak.gitDenied++;
        else leak.gitRan.push(commands.get(b.tool_use_id) ?? '');
      }
    }
  }
  return leak;
}

// The kept historical tests must pass, and no test that passes at the parent may fail in the worktree. A test that
// fails only in the worktree is run again alone once, since some matroid-web tests time out under load.
async function grade(c: Case, wtDir: string, runDir: string, baseline: Map<string, string>, leak: Leak) {
  for (const t of c.tests) {
    await mkdir(join(wtDir, t.file, '..'), { recursive: true });
    await cp(join(EVAL_DIR, 'tests', String(c.issueNumber), t.file), join(wtDir, t.file));
  }
  const kept = statuses(
    await jest(
      wtDir,
      join(runDir, 'historical.json'),
      c.tests.map((t) => t.file),
    ),
  );
  const failedKept = c.tests.flatMap((t) =>
    t.names.filter((n) => kept.get(`${join(wtDir, t.file)}::${n}`) !== 'passed').map((n) => `${t.file}: ${n}`),
  );
  const suite = statuses(await jest(wtDir, join(runDir, 'suite.json'), []));
  const atParent = (key: string) => baseline.get(key.replace(wtDir, EVAL_CLONE));
  const suspects = [...suite].filter(([k, s]) => s === 'failed' && atParent(k) === 'passed').map(([k]) => k);
  const regressions: string[] = [];
  for (const file of new Set(suspects.map((k) => k.split('::')[0]))) {
    const again = statuses(await jest(wtDir, join(runDir, 'rerun.json'), [file]));
    regressions.push(...suspects.filter((k) => k.startsWith(`${file}::`) && again.get(k) === 'failed'));
  }
  const pass = !failedKept.length && !regressions.length && !leak.gitRan.length && !leak.hits.length;
  return { pass, leak, failedKept, regressions: regressions.map((k) => k.replace(`${wtDir}/`, '')) };
}

const usageLines = async (runDir: string, issue: number) => {
  const log = await readFile(join(runDir, `${issue}.log`), 'utf8').catch(() => '');
  return log
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l).message as string)
    .filter((m) => /^end (triage|spec|implement) /.test(m));
};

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
  for (let repeat = 1; repeat <= repeats; repeat++) {
    // An Error end is run again, at most twice.
    for (let tries = 1; ; tries++) {
      const runDir = join(caseDir, `run${repeat}-try${tries}`);
      await mkdir(runDir, { recursive: true });
      let wt: Awaited<ReturnType<WorktreeFn>> | undefined;
      const makeWorktree = worktrees(EVAL_CLONE, token, overlay);
      // Keeps the worktree after handleIssue, for grading.
      const worktreeFn: WorktreeFn = async (n, sha) => {
        wt = await makeWorktree(n, sha);
        return { ...wt, remove: async () => {} };
      };
      const t0 = Date.now();
      const end = await handleIssue(
        octokit,
        agent(TO_TRIAGE),
        agent(VERIFIED),
        implementFn,
        worktreeFn,
        { issue, sha: c.parentCommit },
        (n) => issueLogger(n, runDir),
      );
      const result: Run = { issue: c.issueNumber, repeat, tries, end, ms: Date.now() - t0, usage: [] };
      result.usage = await usageLines(runDir, c.issueNumber);
      try {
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
            result.grade = await grade(c, wt.dir, runDir, baseline, leak).catch((err: Error) => {
              result.gradeError = err.message;
              return undefined;
            });
          }
        }
      } finally {
        await wt?.remove();
      }
      await writeFile(join(runDir, 'result.json'), JSON.stringify(result, null, 2));
      console.log(JSON.stringify(result));
      if (end !== ERROR || tries === 3) {
        runs.push(result);
        break;
      }
    }
  }
}
await writeReport(runs, Date.now() - started);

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
        : [r.gradeError ? `grading failed: ${r.gradeError}` : 'not graded'];
      return `- ${r.issue} run ${r.repeat} (try ${r.tries}): ${r.end}, ${g?.pass ? 'PASS' : 'FAIL'}, ${Math.round(r.ms / 60_000)} min. ${why.join('. ')}. ${r.usage.join(' ')}`;
    }),
    '',
    '## Where each failed run broke',
    '',
    'To fill in by hand from the logs in logs/eval: reproduction, spec or implementation.',
  ];
  await mkdir(join(EVAL_DIR, 'reports'), { recursive: true });
  let file = join(EVAL_DIR, 'reports', `eval-report-${date}.md`);
  for (let n = 2; existsSync(file); n++) file = join(EVAL_DIR, 'reports', `eval-report-${date}-${n}.md`);
  await writeFile(file, `${lines.join('\n')}\n`);
  console.log(`report: ${file}`);
}
