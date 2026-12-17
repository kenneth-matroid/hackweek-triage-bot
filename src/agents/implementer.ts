import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { Logger } from 'winston';
import { ARTIFACT_DIR, BROWSER_TOOLS, confineBrowser, openBrowser, VIDEO_TOOLS } from '../browser.ts';
import { logModelBlocks, runUsage } from '../log.ts';
import type { BrowserCall, ImplementResult, ImplementVerdict, Issue, Plan, Run } from '../types.ts';
import { Agent } from '../types.ts';
import {
  agentEnv,
  browserRules,
  confineTo,
  isFrontendPath,
  lastBareRun,
  RELATED_TESTS,
  repoPath,
  SETUP_FAILURE,
  sandbox,
  TEST_COMMANDS,
  TEST_FAILURE,
  TEST_MONGO_URI,
} from './investigation.ts';
import { strings } from './spec.ts';

// ponytail: 30 minutes and 150 turns are guesses for a run that edits, tests and walks the browser. Tune them from the
// issue logs.
const TIMEOUT_MS = 30 * 60_000;

const run = promisify(execFile);

// A Bash run or browser call with the position of its tool call in the run, so the checks can tell what came after
// the agent's last edit.
export type At<T> = T & { at: number };
// A Write or Edit the agent asked for, with the path relative to the worktree root.
export type Edit = { file: string; at: number };

const OPEN = '<GENERATED_PLAN>';
const CLOSE = '</GENERATED_PLAN>';

// Reads the fix plan from the last comment with a complete <GENERATED_PLAN> block. Only that block: the
// <DESIGN_NOTES> beside it are for people. Commit and Repro test are the block's first two lines, which the bot wrote;
// model text follows and can hold lines that look like them. Paths are read only from list items that start with one,
// since notes can hold backticked paths too, and cases only from numbers at the start of a line, since steps can be
// numbered. Undefined when no comment has a block of that shape.
export function parsePlan(comments: { body: string }[]): Plan | undefined {
  for (const { body } of comments.toReversed()) {
    // The bot writes the plan block first; the design notes after it are model text and may quote the tags.
    const start = body.indexOf(OPEN);
    const end = body.indexOf(CLOSE, start);
    if (start < 0 || end < 0) continue;
    // specComment quiets every @ in prose with a zero-width joiner. The agent reads the plan as it was written.
    const text = body
      .slice(start + OPEN.length, end)
      .trim()
      .replaceAll('@‍', '@');
    const [first, second] = text.split('\n');
    const commit = first?.match(/^Commit: (\S+)$/)?.[1];
    const repro = second?.match(/^Repro test: (?:`([^`]+)`|none)$/);
    if (!commit || !repro) continue;
    // Before the evidence fence, the only unindented lines of model text are the goal's, which come first, so each
    // heading is its last occurrence there.
    const main = text.split('\nShows the bug now and must be gone after the fix:')[0];
    const section = (heading: string) => {
      const from = main.lastIndexOf(`\n### ${heading}\n`);
      if (from < 0) return '';
      const rest = main.slice(from + heading.length + 6);
      const to = rest.indexOf('\n### ');
      return to < 0 ? rest : rest.slice(0, to);
    };
    const paths = (s: string) => [...s.matchAll(/^- `([^`]+)`:/gm)].map((m) => m[1]);
    const evidence = text.match(/\nShows the bug now and must be gone after the fix:\n\n```\n([\s\S]*)\n```$/)?.[1];
    return {
      text,
      commit,
      reproTest: repro[1],
      changes: paths(section('Changes')),
      tests: paths(section('Tests')),
      cases: [...section('Playwright cases').matchAll(/^\d+\. (.*)$/gm)].map((m) => m[1].trim()),
      evidence,
    };
  }
}

// A test file: under a test directory or named .test or .spec, or a jest snapshot, which a test run writes and matroid
// commits. The agent may write these besides the plan's changes.
export const isTestPath = (path: string) =>
  /(^|\/)(test|tests|__tests__)\/.+\.(js|ts|jsx|tsx)$/.test(path) ||
  /\.(test|spec)\.(js|ts|jsx|tsx)$/.test(path) ||
  /(^|\/)__snapshots__\/.+\.snap$/.test(path);

// What the agent may write: frontend source or a test. The stack serves the worktree outside the sandbox, so confineTo
// enforces this as the agent writes, and treeCheck again on the tree afterwards.
export const canWrite = (path: string) => isFrontendPath(path) || isTestPath(path);

// jest prints "Tests: 2 passed", mocha prints "2 passing". At least one, so a run that skipped every test is no pass.
// A pass rests on the exit status and the counts: setup-failure text can be in a passing run's log.
const TEST_PASS = /Tests:.*\b[1-9]\d* passed|\b[1-9]\d* passing\b/;
const passed = (r: Run | undefined) => !!r && !r.isError && TEST_PASS.test(r.output) && !TEST_FAILURE.test(r.output);
const failedInATest = (r: Run) => r.isError && TEST_FAILURE.test(r.output) && !SETUP_FAILURE.test(r.output);

// found holds what differs from the plan without failing the work, such as a plan test that could not run.
type Check = { problems: string[]; checks: string[]; proof: boolean; found: string[] };

// Decides from the agent's own test runs whether its fix makes the tests pass. Only bare runs after the agent's last
// edit count, since a later edit can break a test that passed. The verified repro test must be the one from hand-off
// and pass. With no verified repro test, a test the plan names that git does not track is the new test the agent
// writes: it must have failed in a test before the agent's first edit to a non-test file, with no edit to it after
// that failure, so it shows the bug and not only the fix. proof is set when one of the two held. Every plan test is
// read from the runs, not from what the agent says it ran: one that fails in a test is a problem, one that did not run
// or failed in setup is a deviation. A test the agent says it ran must pass.
export function verifyFix(
  runs: At<Run>[],
  edits: Edit[],
  plan: Plan,
  testsRun: string[],
  { reproChanged, newTests }: { reproChanged: boolean; newTests: string[] },
): Check {
  const out: Check = { problems: [], checks: [], proof: false, found: [] };
  const lastEdit = Math.max(-1, ...edits.map((e) => e.at));
  const firstFix = Math.min(Infinity, ...edits.filter((e) => !isTestPath(e.file)).map((e) => e.at));
  const after = runs.filter((r) => r.at > lastEdit);
  const done = new Set<string>();
  if (plan.reproTest) {
    done.add(plan.reproTest);
    if (reproChanged) out.problems.push(`the agent changed ${plan.reproTest}, the test that reproduces the bug`);
    else if (!passed(lastBareRun(after, plan.reproTest)))
      out.problems.push(`${plan.reproTest} did not pass in a bare run after the last edit`);
    else {
      out.checks.push(`\`${plan.reproTest}\`, which failed on the plan's commit, passes`);
      out.proof = true;
    }
  }
  for (const test of newTests) {
    done.add(test);
    const failure = lastBareRun(
      runs.filter((r) => r.at < firstFix),
      test,
    );
    if (!failure || !failedInATest(failure))
      out.problems.push(`${test} is new and did not fail in a test before the fix`);
    else if (edits.some((e) => e.file === test && e.at > failure.at))
      out.problems.push(`${test} was changed after it failed, so its failure may not be the one it checks now`);
    else if (!passed(lastBareRun(after, test)))
      out.problems.push(`${test} did not pass in a bare run after the last edit`);
    else {
      out.checks.push(`\`${test}\` is new, failed before the fix and passes after it`);
      out.proof = true;
    }
  }
  for (const test of plan.tests) {
    if (done.has(test)) continue;
    done.add(test);
    const last = lastBareRun(after, test);
    if (passed(last)) out.checks.push(`\`${test}\` passes`);
    else if (last && failedInATest(last)) out.problems.push(`${test} fails after the last edit`);
    else
      out.found.push(
        `\`${test}\`, which the plan lists, ${last ? 'failed in setup' : 'was not run'} after the last edit`,
      );
  }
  for (const test of testsRun) {
    if (done.has(test)) continue;
    done.add(test);
    if (passed(lastBareRun(after, test))) out.checks.push(`\`${test}\` passes`);
    else out.problems.push(`${test} did not pass in a bare run after the last edit`);
  }
  return out;
}

// The file a browser_take_screenshot result saved, by base name, or none for an error result. The name comes from the
// server's file link, "- [Screenshot of viewport](<path>)", the first line of its Result section whatever the codegen
// setting, never from the agent. It must look like the server's own, so it is safe to attach to the PR from the output
// dir.
export function savedShot(c: BrowserCall): string[] {
  if (c.isError) return [];
  const name = basename(c.output.match(/^- \[Screenshot of [^\]\n]*\]\(([^)\s]+)\)/m)?.[1] ?? '');
  return /^page-[\w.-]+\.(png|jpeg|webp)$/.test(name) ? [name] : [];
}

// The video a browser_stop_video result saved, by base name, the same way as savedShot: from the server's
// "- [Video](<path>)" link, shaped like the server's own name.
export function savedVideo(c: BrowserCall): string[] {
  if (c.isError) return [];
  const name = basename(c.output.match(/^- \[Video\]\(([^)\s]+)\)/m)?.[1] ?? '');
  return /^video-[\w.-]+\.webm$/.test(name) ? [name] : [];
}

// GitHub's limit for a video attachment on its smallest plan. A bigger video is left out of the PR, with a note.
export const VIDEO_MAX_BYTES = 10 * 1024 * 1024;

type BrowserCheck = Check & { screenshots: Record<number, string>; video?: string };

// The failing tests in a jest run's output, as "<file> › <test>", or "<file> › Test suite failed to run".
export function failingTests(output: string): Set<string> {
  const out = new Set<string>();
  let file = '';
  for (const line of output.split('\n')) {
    const fail = line.match(/^FAIL (?:matroid )?(\S+)/);
    if (fail) file = fail[1];
    const test = line.match(/^\s+● (.+)$/);
    if (test && file) out.add(`${file} › ${test[1].trim()}`);
  }
  return out;
}

// The matroid-web source files a change touched, whose importing tests RELATED_TESTS runs.
export const relatedSources = (changed: [string, string][]) =>
  changed.map(([, p]) => p).filter((p) => /^matroid-web\/src\/.+\.(js|ts|jsx|tsx)$/.test(p) && !isTestPath(p));

// Decides from the agent's RELATED_TESTS runs whether its change breaks a test elsewhere. The last related run after
// the last edit must name every changed source file. A test that fails there and not in a related run before the first
// edit to a non-test file is new, unless a bare run of its file alone passed after the related run, since some
// matroid-web tests time out only under load. One that failed before too is a finding, not a problem.
export function verifyRelated(runs: At<Run>[], edits: Edit[], sources: string[]): Check {
  const out: Check = { problems: [], checks: [], proof: false, found: [] };
  if (!sources.length) return out;
  const lastEdit = Math.max(-1, ...edits.map((e) => e.at));
  const firstFix = Math.min(Infinity, ...edits.filter((e) => !isTestPath(e.file)).map((e) => e.at));
  const related = runs.filter((r) => r.command.trim().startsWith(`${RELATED_TESTS} `));
  const args = (r: Run) => r.command.trim().slice(RELATED_TESTS.length).trim().split(/\s+/);
  const after = related.findLast((r) => r.at > lastEdit && sources.every((f) => args(r).includes(f)));
  if (!after)
    return { ...out, problems: [`the tests related to ${sources.join(', ')} were not run after the last edit`] };
  if (passed(after)) return { ...out, checks: ['every test related to the changed files passes'] };
  const failing = failingTests(after.output);
  if (!failing.size) return { ...out, problems: ['the related tests failed without naming a failing test'] };
  const before = related.findLast((r) => r.at < firstFix);
  const known = before ? failingTests(before.output) : new Set<string>();
  for (const t of failing) {
    const file = t.split(' › ')[0];
    if (known.has(t)) out.found.push(`\`${t}\` fails in the related tests, and failed before the change too`);
    else if (
      passed(
        lastBareRun(
          runs.filter((r) => r.at > after.at),
          file,
        ),
      )
    )
      out.found.push(`\`${t}\` failed in the related tests but its file passes alone`);
    else out.problems.push(`${t} fails after the change${before ? '' : ', with no related run before it to compare'}`);
  }
  return out;
}

// Decides from the agent's own browser calls whether it walked the plan's cases on the fixed code: a page of the
// worktree origin loaded after the last edit, every case is reported as passed, and the evidence that showed the bug
// is in no browser result after the last edit. ponytail: the cases themselves rest on the agent's word, and an absent
// string only shows the agent did not see the bug, not that it looked where the bug was. A case's screenshot counts only
// if a screenshot result after the last edit saved it, and the video only if it was started and stopped after the last
// edit, so it shows the fixed code. A missing one is a deviation, not a failure.
export function verifyBrowserCases(
  calls: At<BrowserCall>[],
  edits: Edit[],
  origin: string | undefined,
  plan: Plan,
  reported: ImplementVerdict['playwright'] = [],
): BrowserCheck {
  const out: BrowserCheck = {
    problems: [],
    checks: [],
    proof: false,
    found: [],
    screenshots: {},
  };
  if (!plan.cases.length && !plan.evidence) return out;
  if (!origin) return { ...out, problems: ['the plan has browser checks, but the agent had no browser'] };
  const lastEdit = Math.max(-1, ...edits.map((e) => e.at));
  const after = calls.filter((c) => c.at > lastEdit);
  const loaded = after.some((c) => {
    if (c.isError || !c.tool.endsWith('browser_navigate')) return false;
    try {
      return new URL(String(c.input.url)).origin === origin;
    } catch {
      return false;
    }
  });
  if (!loaded) return { ...out, problems: [`no page of ${origin} loaded after the last edit`] };
  const shots = new Set(after.flatMap((c) => (c.tool.endsWith('browser_take_screenshot') ? savedShot(c) : [])));
  for (let i = 1; i <= plan.cases.length; i++) {
    const c = reported.find((r) => r.case === i);
    if (!c) out.problems.push(`Playwright case ${i} was not reported`);
    else if (!c.passed) out.problems.push(`Playwright case ${i} failed: ${c.observed}`);
    else {
      out.checks.push(`Playwright case ${i} walked after the last edit; the agent reports it passed`);
      const shot = c.screenshot && basename(c.screenshot);
      if (shot && shots.has(shot)) out.screenshots[i] = shot;
      else out.found.push(`Playwright case ${i} has no screenshot taken after the last edit`);
    }
  }
  let started = false;
  for (const c of after) {
    if (c.tool.endsWith('browser_start_video') && !c.isError) started = true;
    if (c.tool.endsWith('browser_stop_video') && started) out.video = savedVideo(c)[0] ?? out.video;
  }
  if (plan.cases.length && !out.video)
    out.found.push('no video of the Playwright cases was recorded after the last edit');
  if (plan.evidence) {
    const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
    const text = flat(plan.evidence);
    // Any result counts, errors too: the evidence can be a hover or click that another element blocked.
    if (after.some((c) => flat(c.output).includes(text)))
      out.problems.push('the browser evidence of the bug still shows after the last edit');
    else {
      out.checks.push('the browser evidence of the bug no longer shows');
      out.proof = true;
    }
  }
  return out;
}

// The git status entries (from --porcelain -z, or one per line) that are new since hand-off, as [status, path].
export function changedLines(before: string, after: string): [string, string][] {
  const seen = new Set(before.split(/[\0\n]/));
  return after
    .split(/[\0\n]/)
    .filter((l) => l && !seen.has(l))
    .map((l) => [l.slice(0, 2), l.slice(3)]);
}

// Every changed file must be frontend source or a test. Anything else is refused, whatever the agent says.
export const treeCheck = (changed: [string, string][]) =>
  changed
    .filter(([, p]) => !canWrite(p))
    .map(([, p]) => `the agent changed ${p}, outside the frontend source and tests`);

// Where the tree differs from the plan, so the deviations do not rest on the agent's own report. verifyFix adds the
// plan tests that did not run.
export function planDeviations(plan: Plan, changed: [string, string][]): string[] {
  const paths = changed.map(([, p]) => p);
  return [
    ...paths
      .filter((p) => !isTestPath(p) && !plan.changes.includes(p))
      .map((p) => `changed \`${p}\`, which the plan does not list`),
    ...plan.changes.filter((p) => !paths.includes(p)).map((p) => `did not change \`${p}\`, which the plan lists`),
    ...changed.filter(([s, p]) => s !== '??' && isTestPath(p)).map(([, p]) => `changed the existing test \`${p}\``),
  ];
}

const IMPLEMENT_SCHEMA = {
  type: 'object',
  properties: {
    status: { enum: ['done', 'blocked'] },
    blocked_reason: { type: 'string' },
    pr_title: { type: 'string' },
    pr_body: { type: 'string' },
    tests_run: { type: 'array', items: { type: 'string' } },
    playwright: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          case: { type: 'integer' },
          passed: { type: 'boolean' },
          observed: { type: 'string' },
          screenshot: { type: 'string' },
        },
        required: ['case', 'passed', 'observed'],
        additionalProperties: false,
      },
    },
    deviations: { type: 'array', items: strings('plan_item', 'what_changed', 'why') },
  },
  required: ['status'],
  additionalProperties: false,
};

// The browser section of the prompt, with the same rules as the investigation's.
const browserPrompt = (origin: string, issue: number) => `
  This commit's web app runs at ${origin}, the browser is already signed in, and the app serves the files in this
  worktree, so it shows your changes once webpack has rebuilt them. After your last code change, walk each Playwright
  case with the mcp__playwright__browser_* tools. If a page still shows the old behavior, wait a few seconds and reload.
  - Record the cases as one video, which goes in the PR. After your last code change, open ${origin} first, since a
    chapter needs an open page, then call browser_start_video with size {"width": 1280, "height": 720} and fps 5,
    without filename. Before each case, call browser_video_chapter with the case's number and title as the title.
    After the last case, call browser_stop_video. Keep it short: the video is dropped from the PR over 10 MB.
${browserRules(origin, issue)}
  - Once a case's page shows what Expected says, take one browser_take_screenshot of the viewport, without filename.
    These screenshots go in the PR, so take them after your last code change.
  - Put one entry per case in playwright: its number, whether the page showed what Expected says, what you saw, and
    in screenshot the file name the screenshot result says it saved.
`;

const implementPrompt = (
  plan: Plan,
  issue: Issue,
  origin: string | undefined,
) => `Implement the fix plan below in the repository in the current directory, a matroid worktree at commit ${plan.commit}.
  Nobody will answer questions, so take the most reasonable reading of the plan and note it as a deviation.

  - Change the files under Changes with Edit or Write. You may add or change test files only as Tests says. Any
    other file is refused, and the bot refuses the work if you change one.
${
  plan.reproTest
    ? `  - ${plan.reproTest} fails on this commit and shows the bug. Do not change it. Make it pass.`
    : `  - No unit test reproduced the bug. If Tests names a new test to write, write it first and run it before you
    change any other file. It must fail on an assertion, then pass once you fix the code.`
}
  - Run a test with one of these commands, passing the path:
    - matroid-web/src: yarn jest --forceExit --silent <path from the repository root>
    - common/src, lib/src, models/src: yarn workspace @matroid/<common|lib|models> test <path from the workspace>
    - routes/src: yarn test-controller-one-ts <path from the repository root>
    Run it from the repository root exactly in that form, with nothing before or after it: no cd, timeout, pipe or
    redirect. Any other way of running a test is denied. The bot reads the exit status of that exact command and ignores any other run.
  - Before your first edit, run every test that imports a file under Changes in matroid-web/src:
    ${RELATED_TESTS} <each of those files, from the repository root>
    After your last edit, run it again with every matroid-web/src source file you changed. The bot compares the two
    runs: a test that fails only after your change is a regression to fix. If one fails only in that run, it may have
    timed out under load; run its file alone with the jest command above to show it passes.
  - After your last change to any file, run ${plan.reproTest ? `${plan.reproTest}, ` : ''}every test you wrote and every
    test under Tests once more. The bot counts only runs after your last edit. Put each test file you ran then in
    tests_run.
${origin ? browserPrompt(origin, issue.number) : '  - You have no browser. Return an empty playwright list.\n'}
  - Keep a list in deviations of every place you did something other than what the plan says, and why: another
    file, an extra change, a test you could not run, a step you skipped.
  - If the plan cannot work, stop and return status "blocked" with the reason in blocked_reason. Do not drift from
    it to make something pass.
  - When done, return status "done", pr_title (under 70 characters) and pr_body: what changed and why, for a reviewer,
    without issue numbers, images or a testing section. The bot adds the tests and screenshots.

  <plan>
  ${plan.text}
  </plan>

  <issue number="${issue.number}" url="${issue.url}">
  <title>${issue.title}</title>
  <body>
  ${issue.body}
  </body>
  </issue>`;

const sha256 = async (path: string) =>
  existsSync(path)
    ? createHash('sha256')
        .update(await readFile(path))
        .digest('hex')
    : '';

// Implements the fix plan posted on the issue, in the worktree the investigation used, then checks the work from the
// agent's own test runs and browser calls and from the tree. The plan comes from issue.comments, which handleIssue
// gives with the plan it just rendered. Only the plan block and the issue's title and body go in the prompt: the
// comments hold the design notes, which are for people. The agent can Edit and Write only frontend source and tests,
// run only TEST_COMMANDS in the sandbox, and with url and a QA account, drive a browser confined to the stack. It
// never touches git or GitHub: the bot commits the paths it returns.
export class ImplementerAgent extends Agent<ImplementResult> {
  async askAgent(dir: string, issue: Issue, sha: string, logger: Logger, url?: string): Promise<ImplementResult> {
    const plan = parsePlan(issue.comments);
    if (!plan) throw new Error('no complete <GENERATED_PLAN> block in the issue comments');
    if (plan.commit !== sha) throw new Error(`the plan is for commit ${plan.commit}, the worktree is at ${sha}`);
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const root = await realpath(dir);
    // The bot reads and commits the tree with this git dir, never with the worktree's .git file.
    const gitDir = (await run('git', ['-C', root, 'rev-parse', '--absolute-git-dir'])).stdout.trim();
    const status = async () =>
      (
        await run(
          'git',
          [`--git-dir=${gitDir}`, `--work-tree=${root}`, 'status', '--porcelain', '-z', '--untracked-files=all'],
          { maxBuffer: 64 * 1024 * 1024 },
        )
      ).stdout;
    const before = await status();
    // A file already changed or untracked at hand-off, such as the investigation's tests, keeps its status line when
    // it changes again, so a change to one only shows in its hash.
    const handoff = new Map<string, { code: string; hash: string }>();
    for (const [code, p] of changedLines('', before)) handoff.set(p, { code, hash: await sha256(join(root, p)) });
    const reproHash = plan.reproTest
      ? (handoff.get(plan.reproTest)?.hash ?? (await sha256(join(root, plan.reproTest))))
      : '';
    // With no verified repro test, a plan test git does not track is the one the agent writes, so it must fail first.
    const newTests = plan.reproTest
      ? []
      : plan.tests.filter((t) => handoff.get(t)?.code === '??' || !existsSync(join(root, t)));
    const runs: At<Run>[] = [];
    const browserCalls: At<BrowserCall>[] = [];
    const edits: Edit[] = [];
    const calls = new Map<string, { tool: string; input: Record<string, unknown>; at: number }>();
    let at = 0;
    const browser = url ? await openBrowser(url, issue.number, logger, ARTIFACT_DIR) : undefined;
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), TIMEOUT_MS);
    try {
      for await (const msg of query({
        prompt: implementPrompt(plan, issue, browser?.origin),
        options: {
          cwd: root,
          env: {
            ...agentEnv(process.env),
            TEST_MONGO_URI,
            BASH_DEFAULT_TIMEOUT_MS: '600000',
            BASH_MAX_TIMEOUT_MS: '600000',
          },
          model: 'claude-opus-5-5',
          thinking: { type: 'adaptive', display: 'summarized' },
          tools: ['Read', 'Grep', 'Glob', 'Write', 'Edit', 'Bash'],
          allowedTools: [
            'Read',
            'Grep',
            'Glob',
            'Write',
            'Edit',
            ...TEST_COMMANDS.map((c) => `Bash(${c} *)`),
            ...(browser ? [...BROWSER_TOOLS, ...VIDEO_TOOLS] : []),
          ],
          strictMcpConfig: true,
          mcpServers: browser ? { playwright: browser.server } : {},
          permissionMode: 'dontAsk',
          settingSources: [],
          maxTurns: 150,
          abortController,
          // These two settings and confineTo keep the file tools inside the worktree, and confineTo keeps Write and
          // Edit to frontend source and tests.
          settings: {
            permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true },
          },
          sandbox: sandbox(root),
          hooks: {
            PreToolUse: [
              { hooks: [confineTo(root, canWrite)], onFailure: 'block' },
              ...(browser
                ? [
                    {
                      hooks: [confineBrowser(browser.origin, root, [...BROWSER_TOOLS, ...VIDEO_TOOLS])],
                      onFailure: 'block' as const,
                    },
                  ]
                : []),
            ],
          },
          outputFormat: { type: 'json_schema', schema: IMPLEMENT_SCHEMA },
        },
      })) {
        if (msg.type === 'assistant') {
          logModelBlocks(logger, msg.message);
          for (const b of msg.message.content) {
            if (b.type !== 'tool_use') continue;
            const input = (b.input ?? {}) as Record<string, unknown>;
            at++;
            // An edit counts from when the agent asked for it, denied or not, so every check errs toward later runs.
            if (b.name === 'Write' || b.name === 'Edit')
              edits.push({ file: repoPath(root, String(input.file_path ?? '')) ?? String(input.file_path), at });
            if (b.name === 'Bash' || b.name.startsWith('mcp__playwright__'))
              calls.set(b.id, { tool: b.name, input, at });
          }
        }
        if (msg.type === 'user' && Array.isArray(msg.message.content)) {
          for (const b of msg.message.content) {
            if (b.type !== 'tool_result') continue;
            const output =
              typeof b.content === 'string'
                ? b.content
                : (b.content ?? []).map((c: { type: string; text?: string }) => c.text ?? '').join('\n');
            const isError = b.is_error === true;
            const call = calls.get(b.tool_use_id);
            if (call?.tool === 'Bash')
              runs.push({ command: String(call.input.command ?? ''), output, isError, at: call.at });
            else if (call) browserCalls.push({ ...call, output, isError });
          }
        }
        if (msg.type !== 'result') continue;
        if (msg.subtype !== 'success') throw new Error(`agent ended with ${msg.subtype}: ${msg.errors.join('; ')}`);
        const raw = (msg.structured_output ?? {}) as ImplementVerdict;
        const testsRun = (raw.tests_run ?? []).flatMap((t) => repoPath(root, t) ?? []);
        const changed = changedLines(before, await status());
        for (const [p, { code, hash }] of handoff)
          if (!changed.some(([, c]) => c === p) && (await sha256(join(root, p))) !== hash) changed.push([code, p]);
        const fix = verifyFix(runs, edits, plan, testsRun, {
          reproChanged: !!plan.reproTest && (await sha256(join(root, plan.reproTest))) !== reproHash,
          newTests,
        });
        const seen = verifyBrowserCases(browserCalls, edits, browser?.origin, plan, raw.playwright);
        const related = verifyRelated(runs, edits, relatedSources(changed));
        const problems = [...treeCheck(changed), ...fix.problems, ...seen.problems, ...related.problems];
        if (!changed.some(([, p]) => !isTestPath(p))) problems.push('the agent changed no source file');
        // Fail closed: something has to show the bug is gone, not only that nothing else broke.
        if (!fix.proof && !seen.proof) problems.push('nothing shows the fix works: no reproduction passes or is gone');
        // The repro test is untracked from the investigation and unchanged, so it is in neither list, and it goes in the
        // commit.
        const paths = [
          ...new Set([...changed.map(([, p]) => p), ...(plan.reproTest && reproHash ? [plan.reproTest] : [])]),
        ];
        const outDir = browser?.outDir ?? '';
        const video = seen.video ? await stat(join(outDir, seen.video)).catch(() => undefined) : undefined;
        const testing = plan.cases.length
          ? {
              dir: outDir,
              cases: plan.cases.map((title, i) => {
                const file = seen.screenshots[i + 1];
                return { title, file: file && existsSync(join(outDir, file)) ? file : undefined };
              }),
              video: video && video.size <= VIDEO_MAX_BYTES ? seen.video : undefined,
              videoTooBigMb: video && video.size > VIDEO_MAX_BYTES ? Math.round(video.size / 104857.6) / 10 : undefined,
            }
          : undefined;
        const result: ImplementResult = {
          ...raw,
          status: raw.status === 'done' ? 'done' : 'blocked',
          tests_run: testsRun,
          problems,
          checks: [...fix.checks, ...seen.checks, ...related.checks],
          found: [...planDeviations(plan, changed), ...(fix.found ?? []), ...seen.found, ...related.found],
          testing,
          paths,
          gitDir,
          usage: runUsage(msg.modelUsage),
        };
        logger.info('implement check', {
          status: result.status,
          problems,
          checks: result.checks,
          found: result.found,
          paths,
          runs: runs.map((r) => ({ command: r.command, isError: r.isError, at: r.at })),
          edits,
          browserCalls: browserCalls.map((c) => ({ tool: c.tool, isError: c.isError, at: c.at })),
        });
        return result;
      }
      throw new Error('agent returned no result');
    } finally {
      clearTimeout(timer);
      await browser?.close();
    }
  }
}
