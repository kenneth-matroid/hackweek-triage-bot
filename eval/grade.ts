// Grading for the eval: jest runs read from their JSON, the leak scan of a run's session files, and the grade itself.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

export type Case = {
  issueNumber: number;
  issueTitle: string;
  fixPr: number;
  parentCommit: string;
  fixCommit: string;
  tests: { file: string; names: string[] }[];
  notes: string;
};
export type JestJson = {
  testResults: { name: string; assertionResults: { fullName: string; status: string }[] }[];
};
export type Leak = { gitRan: string[]; gitDenied: number; hits: string[] };
export type Grade = { pass: boolean; leak: Leak; failedKept: string[]; regressions: string[] };

const run = promisify(execFile);
const SUITE_TIMEOUT_MS = 10 * 60_000;

// Runs jest in dir with --json and returns the output file's content. The exit code is ignored: jest exits non-zero for
// a failing test, and the run's own timeout ends a hang.
export async function jest(dir: string, out: string, args: string[]): Promise<JestJson> {
  await run('yarn', ['jest', ...args, '--forceExit', '--json', `--outputFile=${out}`], {
    maxBuffer: 256 * 1024 * 1024,
    cwd: dir,
    timeout: SUITE_TIMEOUT_MS,
  }).catch(() => {});
  if (!existsSync(out)) throw new Error(`jest ${args.join(' ') || 'suite'} wrote no results in ${dir}`);
  return JSON.parse(await readFile(out, 'utf8'));
}
// One status per test, plus one per file: a file that fails to run reports no tests, so only its file key shows it.
export const FILE_RAN = '(file ran)';
export const statuses = (j: JestJson) =>
  new Map(
    j.testResults.flatMap((f) => [
      [`${f.name}::${FILE_RAN}`, f.assertionResults.length ? 'passed' : 'failed'] as [string, string],
      ...f.assertionResults.map((a): [string, string] => [`${f.name}::${a.fullName}`, a.status]),
    ]),
  );

// Every Bash command that ran git, every one the hook denied, and any mention of the fix in the session.
export async function leakScan(files: string[], c: Case): Promise<Leak> {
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
// baseline is the suite at the parent, run in baseRoot. The kept test files are in testsDir/<issue>.
export async function grade(g: {
  c: Case;
  wtDir: string;
  runDir: string;
  baseline: Map<string, string>;
  baseRoot: string;
  testsDir: string;
  leak: Leak;
}): Promise<Grade> {
  const { c, wtDir, runDir, baseline, baseRoot, testsDir, leak } = g;
  for (const t of c.tests) {
    await mkdir(join(wtDir, t.file, '..'), { recursive: true });
    await cp(join(testsDir, String(c.issueNumber), t.file), join(wtDir, t.file));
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
  const atParent = (key: string) => baseline.get(key.replace(wtDir, baseRoot));
  const suspects = [...suite].filter(([k, s]) => s === 'failed' && atParent(k) === 'passed').map(([k]) => k);
  const regressions: string[] = [];
  for (const [n, file] of [...new Set(suspects.map((k) => k.split('::')[0]))].entries()) {
    const again = statuses(await jest(wtDir, join(runDir, `rerun-${n + 1}.json`), [file]));
    regressions.push(...suspects.filter((k) => k.startsWith(`${file}::`) && again.get(k) === 'failed'));
  }
  const pass = !failedKept.length && !regressions.length && !leak.gitRan.length && !leak.hits.length;
  return { pass, leak, failedKept, regressions: regressions.map((k) => k.replace(`${wtDir}/`, '')) };
}
