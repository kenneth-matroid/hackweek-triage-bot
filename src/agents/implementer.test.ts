import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserCall, Plan, Run } from '../types.ts';
import type { At, Edit } from './implementer.ts';
import {
  canWrite,
  changedLines,
  failingTests,
  isTestPath,
  planDeviations,
  savedShot,
  savedVideo,
  treeCheck,
  verifyBrowserCases,
  verifyFix,
  verifyRelated,
} from './implementer.ts';
import { confineTo, RELATED_TESTS, sandbox } from './investigation.ts';

const plan: Plan = {
  text: 'plan',
  commit: 'abc',
  reproTest: 'matroid-web/src/a.test.ts',
  changes: ['matroid-web/src/a.js'],
  tests: ['matroid-web/src/b.test.ts'],
  cases: ['Last row shows'],
};
const jest = (path: string, ok: boolean, at: number, output?: string): At<Run> => ({
  command: `yarn jest --forceExit --silent ${path}`,
  isError: !ok,
  output: output ?? (ok ? 'Tests:       2 passed, 2 total' : 'Tests:       1 failed, 1 total'),
  at,
});
const edit = (file: string, at: number): Edit => ({ file, at });
const fixed = { reproChanged: false, newTests: [] };

test('verifyFix: the repro test passes after the last edit', () => {
  const runs = [jest(plan.reproTest as string, false, 1), jest(plan.reproTest as string, true, 3)];
  const out = verifyFix(runs, [edit('matroid-web/src/a.js', 2)], plan, [], fixed);
  assert.deepEqual(out.problems, []);
  assert.equal(out.proof, true);
});

test('verifyFix: a pass before a later edit does not count', () => {
  const runs = [jest(plan.reproTest as string, true, 2)];
  const out = verifyFix(runs, [edit('matroid-web/src/a.js', 1), edit('matroid-web/src/a.js', 3)], plan, [], fixed);
  assert.deepEqual(out.problems, ['matroid-web/src/a.test.ts did not pass in a bare run after the last edit']);
  assert.equal(out.proof, false);
});

test('verifyFix: a changed repro test fails, whatever its runs say', () => {
  const runs = [jest(plan.reproTest as string, true, 3)];
  const out = verifyFix(runs, [edit('matroid-web/src/a.js', 2)], plan, [], { ...fixed, reproChanged: true });
  assert.deepEqual(out.problems, ['the agent changed matroid-web/src/a.test.ts, the test that reproduces the bug']);
  assert.equal(out.proof, false);
});

test('verifyFix: a wrapped run, a setup failure or a run with no passing test does not count', () => {
  const e = [edit('matroid-web/src/a.js', 1)];
  for (const r of [
    { ...jest(plan.reproTest as string, true, 2), command: `yarn jest --forceExit --silent ${plan.reproTest} | tail` },
    jest(plan.reproTest as string, true, 2, 'Test suite failed to run'),
    jest(plan.reproTest as string, true, 2, 'No tests found'),
  ])
    assert.equal(verifyFix([r], e, plan, [], fixed).proof, false, r.output);
});

test('verifyFix: a new test must fail before the first fix and pass after the last edit', () => {
  const noRepro = { ...plan, reproTest: undefined };
  const t = 'matroid-web/src/b.test.ts';
  const edits = [edit(t, 1), edit('matroid-web/src/a.js', 3)];
  const ok = verifyFix([jest(t, false, 2), jest(t, true, 4)], edits, noRepro, [t], { ...fixed, newTests: [t] });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.checks, ['`matroid-web/src/b.test.ts` is new, failed before the fix and passes after it']);
  assert.equal(ok.proof, true);
  // It only ever passed, so it does not show the bug.
  const never = verifyFix([jest(t, true, 4)], edits, noRepro, [t], { ...fixed, newTests: [t] });
  assert.deepEqual(never.problems, ['matroid-web/src/b.test.ts is new and did not fail in a test before the fix']);
  // It failed only after the fix started.
  const late = verifyFix([jest(t, false, 3.5), jest(t, true, 4)], edits, noRepro, [t], { ...fixed, newTests: [t] });
  assert.equal(late.proof, false);
});

test('verifyFix: a run of another workspace with the same relative path, or of no test, is no pass', () => {
  const p = { ...plan, reproTest: 'common/src/a.test.ts', tests: [] };
  const e = [edit('common/src/a.ts', 1)];
  const lib: At<Run> = {
    command: 'yarn workspace @matroid/lib test src/a.test.ts',
    isError: false,
    output: '3 passing',
    at: 2,
  };
  assert.equal(verifyFix([lib], e, p, [], fixed).proof, false);
  const common = { ...lib, command: 'yarn workspace @matroid/common test src/a.test.ts' };
  assert.equal(verifyFix([common], e, p, [], fixed).proof, true);
  assert.equal(verifyFix([{ ...common, output: '0 passing\n3 pending' }], e, p, [], fixed).proof, false);
  // Setup-failure words in a passing run's log do not make it fail.
  assert.equal(
    verifyFix([{ ...common, output: 'warn: Cannot find module x\n3 passing' }], e, p, [], fixed).proof,
    true,
  );
});

test('verifyFix: a new test changed after the failure it counts does not count', () => {
  const noRepro = { ...plan, reproTest: undefined };
  const t = 'matroid-web/src/b.test.ts';
  // It failed, then was loosened before the fix.
  const edits = [edit(t, 1), edit(t, 2.5), edit('matroid-web/src/a.js', 3)];
  const out = verifyFix([jest(t, false, 2), jest(t, true, 4)], edits, noRepro, [t], { ...fixed, newTests: [t] });
  assert.deepEqual(out.problems, [
    'matroid-web/src/b.test.ts was changed after it failed, so its failure may not be the one it checks now',
  ]);
  assert.equal(out.proof, false);
});

test('verifyFix: plan tests are read from the runs, not from tests_run', () => {
  const e = [edit('matroid-web/src/a.js', 2)];
  const repro = jest(plan.reproTest as string, true, 3);
  const t = 'matroid-web/src/b.test.ts';
  // It fails, and the agent left it out of tests_run.
  assert.deepEqual(verifyFix([repro, jest(t, false, 4)], e, plan, [], fixed).problems, [
    `${t} fails after the last edit`,
  ]);
  // It never ran, or failed in setup: a deviation, not a failure.
  assert.deepEqual(verifyFix([repro], e, plan, [], fixed).found, [
    `\`${t}\`, which the plan lists, was not run after the last edit`,
  ]);
  const setup = jest(t, false, 4, 'Test suite failed to run');
  const out = verifyFix([repro, setup], e, plan, [], fixed);
  assert.deepEqual(out.problems, []);
  assert.deepEqual(out.found, [`\`${t}\`, which the plan lists, failed in setup after the last edit`]);
  assert.deepEqual(verifyFix([repro, jest(t, true, 4)], e, plan, [], fixed).checks.at(-1), `\`${t}\` passes`);
});

test('verifyFix: every test the agent says it ran must pass after the last edit', () => {
  const runs = [jest(plan.reproTest as string, true, 3), jest('matroid-web/src/c.test.ts', false, 4)];
  const out = verifyFix(runs, [edit('matroid-web/src/a.js', 2)], plan, ['matroid-web/src/c.test.ts'], fixed);
  assert.deepEqual(out.problems, ['matroid-web/src/c.test.ts did not pass in a bare run after the last edit']);
  // Workspace commands run the path relative to the workspace.
  const ws: At<Run> = {
    command: 'yarn workspace @matroid/common test src/x.test.ts',
    isError: false,
    output: '3 passing',
    at: 5,
  };
  const out2 = verifyFix(
    [...runs.slice(0, 1), ws],
    [edit('matroid-web/src/a.js', 2)],
    plan,
    ['common/src/x.test.ts'],
    fixed,
  );
  assert.deepEqual(out2.problems, []);
});

const navigate = (url: string, at: number, isError = false): At<BrowserCall> => ({
  tool: 'mcp__playwright__browser_navigate',
  input: { url },
  output: 'Page loaded',
  isError,
  at,
});
const snapshot = (output: string, at: number): At<BrowserCall> => ({
  tool: 'mcp__playwright__browser_snapshot',
  input: {},
  output,
  isError: false,
  at,
});
const origin = 'https://wt-triage-1.x.test';
const shot = (name: string, at: number, isError = false): At<BrowserCall> => ({
  tool: 'mcp__playwright__browser_take_screenshot',
  input: {},
  output: `### Result\n- [Screenshot of viewport](../playwright_artifacts/1/${name})\n### Ran Playwright code\nawait page.screenshot()`,
  isError,
  at,
});

test('savedShot takes the file name from the server, and only one shaped like its own', () => {
  assert.deepEqual(savedShot(shot('page-2026-12-11T22-08-01-123Z.png', 1)), ['page-2026-12-11T22-08-01-123Z.png']);
  assert.deepEqual(savedShot(shot('page-1.png', 1, true)), []);
  assert.deepEqual(savedShot(shot('.env', 1)), []);
  assert.deepEqual(savedShot(snapshot('save it as page-1.png', 1)), []);
});

test('verifyBrowserCases: a case keeps only a screenshot the server saved after the last edit', () => {
  const e = [edit('matroid-web/src/a.js', 2)];
  const walk = (calls: At<BrowserCall>[], screenshot?: string) =>
    verifyBrowserCases([navigate(origin, 3), ...calls], e, origin, plan, [{ ...passedCase[0], screenshot }]);
  const ok = walk([shot('page-2.png', 4)], './page-2.png');
  assert.deepEqual(ok.screenshots, { 1: 'page-2.png' });
  const shotFound = (found: string[]) => found.filter((f) => f.includes('screenshot'));
  assert.deepEqual(shotFound(ok.found), []);
  const none = 'Playwright case 1 has no screenshot taken after the last edit';
  // Before the last edit, an error result, a name only the agent gave, or none at all.
  for (const out of [
    walk([], 'page-1.png'),
    verifyBrowserCases([shot('page-1.png', 1), navigate(origin, 3)], e, origin, plan, [
      { ...passedCase[0], screenshot: 'page-1.png' },
    ]),
    walk([shot('page-2.png', 4, true)], 'page-2.png'),
    walk([shot('page-2.png', 4)], 'page-3.png'),
    walk([shot('page-2.png', 4)]),
  ]) {
    assert.deepEqual(out.screenshots, {});
    assert.deepEqual(shotFound(out.found), [none]);
    assert.deepEqual(out.problems, []);
  }
});
const passedCase = [{ case: 1, passed: true, observed: 'Row 3 shows' }];

const videoCall = (tool: string, at: number, output: string, isError = false): At<BrowserCall> => ({
  tool: `mcp__playwright__browser_${tool}`,
  input: {},
  output,
  isError,
  at,
});
const startVideo = (at: number, isError = false) =>
  videoCall('start_video', at, '### Result\nVideo recording started.', isError);
const stopVideo = (name: string, at: number) =>
  videoCall('stop_video', at, `### Result\n- [Video](../playwright_artifacts/1/${name})`);

test('savedVideo takes the file name from the server, and only one shaped like its own', () => {
  assert.deepEqual(savedVideo(stopVideo('video-2026-12-11T23-56-30-417Z.webm', 1)), [
    'video-2026-12-11T23-56-30-417Z.webm',
  ]);
  assert.deepEqual(savedVideo(stopVideo('.env', 1)), []);
  assert.deepEqual(savedVideo(videoCall('stop_video', 1, 'No videos were recorded.')), []);
});

test('verifyBrowserCases: the video counts only if it was started and stopped after the last edit', () => {
  const e = [edit('matroid-web/src/a.js', 2)];
  const check = (calls: At<BrowserCall>[]) =>
    verifyBrowserCases([navigate(origin, 3), ...calls], e, origin, plan, passedCase);
  const none = 'no video of the Playwright cases was recorded after the last edit';
  const ok = check([startVideo(4), stopVideo('video-1.webm', 5)]);
  assert.equal(ok.video, 'video-1.webm');
  assert.ok(!ok.found.includes(none));
  // Started before the last edit, so it shows the unfixed code too.
  const early = verifyBrowserCases(
    [startVideo(1), navigate(origin, 3), stopVideo('video-1.webm', 5)],
    e,
    origin,
    plan,
    passedCase,
  );
  // A start that failed, a stop with no start, or no video at all.
  for (const out of [
    early,
    check([startVideo(4, true), stopVideo('video-1.webm', 5)]),
    check([stopVideo('video-1.webm', 5)]),
    check([]),
  ]) {
    assert.equal(out.video, undefined);
    assert.ok(out.found.includes(none));
    assert.deepEqual(out.problems, []);
  }
});

test('verifyBrowserCases: cases walked after the last edit, and the evidence gone', () => {
  const p = { ...plan, evidence: 'TypeError: x is\n undefined' };
  const before = snapshot('console: TypeError: x is undefined', 1);
  const calls = [before, navigate(`${origin}/detectors`, 3), snapshot('Row 3', 4)];
  const out = verifyBrowserCases(calls, [edit('matroid-web/src/a.js', 2)], origin, p, passedCase);
  assert.deepEqual(out.problems, []);
  assert.equal(out.proof, true);
  // Still there after the fix, with whitespace collapsed.
  const still = verifyBrowserCases(
    [...calls, snapshot('TypeError:   x is undefined', 5)],
    [edit('matroid-web/src/a.js', 2)],
    origin,
    p,
    passedCase,
  );
  assert.deepEqual(still.problems, ['the browser evidence of the bug still shows after the last edit']);
  assert.equal(still.proof, false);
});

test('verifyBrowserCases: a blocked click that still fails after the fix is not gone', () => {
  const evidence = 'locator.click: <div class="overlay"> intercepts pointer events';
  const click: At<BrowserCall> = {
    tool: 'mcp__playwright__browser_click',
    input: { ref: 'e5' },
    output: `Error: ${evidence}`,
    isError: true,
    at: 4,
  };
  const out = verifyBrowserCases(
    [navigate(origin, 3), click],
    [edit('matroid-web/src/a.js', 2)],
    origin,
    { ...plan, evidence },
    passedCase,
  );
  assert.deepEqual(out.problems, ['the browser evidence of the bug still shows after the last edit']);
  assert.equal(out.proof, false);
});

test('verifyBrowserCases: no browser, no page after the last edit, or a case missing or failed', () => {
  const e = [edit('matroid-web/src/a.js', 2)];
  assert.deepEqual(verifyBrowserCases([], e, undefined, plan, passedCase).problems, [
    'the plan has browser checks, but the agent had no browser',
  ]);
  assert.deepEqual(verifyBrowserCases([navigate(origin, 1)], e, origin, plan, passedCase).problems, [
    `no page of ${origin} loaded after the last edit`,
  ]);
  assert.deepEqual(
    verifyBrowserCases([navigate('https://wt-triage-12.x.test', 3)], e, origin, plan, passedCase).problems,
    [`no page of ${origin} loaded after the last edit`],
  );
  assert.deepEqual(verifyBrowserCases([navigate(origin, 3)], e, origin, plan, []).problems, [
    'Playwright case 1 was not reported',
  ]);
  assert.deepEqual(
    verifyBrowserCases([navigate(origin, 3)], e, origin, plan, [{ case: 1, passed: false, observed: 'Row 2' }])
      .problems,
    ['Playwright case 1 failed: Row 2'],
  );
  // Cases without evidence are walked, not proof.
  assert.equal(verifyBrowserCases([navigate(origin, 3)], e, origin, plan, passedCase).proof, false);
  // A plan with no browser checks asks for none.
  assert.deepEqual(verifyBrowserCases([], e, undefined, { ...plan, cases: [] }, []), {
    problems: [],
    checks: [],
    proof: false,
    found: [],
    screenshots: {},
  });
});

test('changedLines, treeCheck and planDeviations', () => {
  const before = '?? matroid-web/src/a.test.ts\n';
  const after = [
    '?? matroid-web/src/a.test.ts',
    ' M matroid-web/src/a.js',
    ' M matroid-web/src/c.js',
    ' M matroid-web/src/old.test.ts',
    '?? matroid-web/src/b.test.ts',
    ' M package.json',
  ].join('\n');
  const changed = changedLines(before, after);
  // git status -z separates entries with NUL and does not quote paths.
  assert.deepEqual(changedLines('', '?? matroid-web/src/Ünï.tsx\0 M a.js\0'), [
    ['??', 'matroid-web/src/Ünï.tsx'],
    [' M', 'a.js'],
  ]);
  assert.deepEqual(changed[0], [' M', 'matroid-web/src/a.js']);
  assert.deepEqual(treeCheck(changed), ['the agent changed package.json, outside the frontend source and tests']);
  assert.deepEqual(planDeviations({ ...plan, changes: ['matroid-web/src/a.js', 'lib/src/d.ts'] }, changed), [
    'changed `matroid-web/src/c.js`, which the plan does not list',
    'changed `package.json`, which the plan does not list',
    'did not change `lib/src/d.ts`, which the plan lists',
    'changed the existing test `matroid-web/src/old.test.ts`',
  ]);
});

test('isTestPath and canWrite', () => {
  for (const p of [
    'test/controller/a.js',
    'matroid-web/src/__tests__/a.js',
    'lib/src/a.spec.ts',
    'x/a.test.tsx',
    'matroid-web/src/__tests__/__snapshots__/A.test.tsx.snap',
  ])
    assert.ok(isTestPath(p), p);
  for (const p of ['matroid-web/src/a.js', 'package.json', 'matroid-web/src/testing.ts', 'test/system/run.sh'])
    assert.ok(!isTestPath(p), p);
  assert.ok(canWrite('matroid-web/src/a.js') && canWrite('test/controller/a.js'));
  assert.ok(!canWrite('package.json') && !canWrite('.husky/pre-commit') && !canWrite('matroid-web/src/a.scss'));
});

test('confineTo with canWrite denies Write and Edit outside it, and Edit into node_modules', async () => {
  const root = await mkdtemp(join(tmpdir(), 'confine-'));
  await mkdir(join(root, 'node_modules', 'jest'), { recursive: true });
  const hook = confineTo(root, canWrite);
  const signal = new AbortController().signal;
  const denied = async (tool_name: string, file: string) => {
    const tool_input = { file_path: join(root, file) };
    const out = await hook({ hook_event_name: 'PreToolUse', tool_name, tool_input } as never, undefined, { signal });
    return 'hookSpecificOutput' in out && out.hookSpecificOutput?.hookEventName === 'PreToolUse'
      ? out.hookSpecificOutput.permissionDecision === 'deny'
      : false;
  };
  assert.equal(await denied('Edit', 'matroid-web/src/a.js'), false);
  assert.equal(await denied('Write', 'matroid-web/src/a.test.ts'), false);
  assert.equal(await denied('Read', 'package.json'), false);
  assert.equal(await denied('Edit', 'package.json'), true);
  assert.equal(await denied('Write', '.husky/pre-commit'), true);
  assert.equal(await denied('Edit', 'node_modules/jest/index.js'), true);
  // A workspace's node_modules is a hardlink into the clone too, and this path passes canWrite.
  assert.ok(canWrite('matroid-web/node_modules/x/__tests__/a.js'));
  assert.equal(await denied('Edit', 'matroid-web/node_modules/x/__tests__/a.js'), true);
  // Without canWrite, as for the Investigation agent, only node_modules and .git are off limits.
  const open = confineTo(root);
  const out = await open(
    {
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: join(root, 'package.json') },
    } as never,
    undefined,
    { signal },
  );
  assert.deepEqual(out, {});
});

test('sandbox denies writes to every node_modules, .git and the dist folders the stack runs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sandbox-'));
  await mkdir(join(root, 'node_modules'));
  await mkdir(join(root, 'matroid-web', 'node_modules'), { recursive: true });
  await mkdir(join(root, 'lib'));
  const box = sandbox(root);
  assert.equal(box.autoAllowBashIfSandboxed, true);
  assert.deepEqual(box.filesystem.denyWrite.sort(), [
    join(root, '.git'),
    join(root, 'common', 'dist'),
    join(root, 'lib', 'dist'),
    join(root, 'matroid-web', 'node_modules'),
    join(root, 'models', 'dist'),
    join(root, 'node_modules'),
    join(root, 'routes', 'dist'),
  ]);
});

// Summary-reporter output in the shape the clone printed for 20903's run 1 change.
const summary = (...fails: [string, string][]) =>
  [
    'Summary of all failing tests',
    ...fails.flatMap(([file, name]) => [`FAIL ${file} (6.8 s)`, `  ● ${name}`, '', '    expect(received)']),
    `Tests:       ${fails.length} failed, 1482 passed, 1490 total`,
  ].join('\n');
const related = (files: string[], at: number, output: string): At<Run> => ({
  command: `${RELATED_TESTS} ${files.join(' ')}`,
  isError: output.includes('failed'),
  output,
  at,
});
const tz: [string, string] = [
  'matroid-web/src/TimezoneSelector.test.tsx',
  '<TimezoneSelector /> › should match snapshot',
];
const grid: [string, string] = [
  'matroid-web/src/DetectionGridView.test.tsx',
  '<DetectionGridView /> › hides the detections',
];
const load: [string, string] = ['matroid-web/src/Multi.test.js', 'Test suite failed to run'];

test('failingTests reads each failing test with its file, and a file that failed to run', () => {
  assert.deepEqual(
    [...failingTests(summary(tz, load))],
    [`${tz[0]} › ${tz[1]}`, `${load[0]} › Test suite failed to run`],
  );
});

test('verifyRelated: a test that fails only after the change is a problem, one that failed before is a finding', () => {
  const src = ['matroid-web/src/helpers.js', 'matroid-web/src/Menu.tsx'];
  const runs = [related(src.slice(0, 1), 1, summary(tz, load)), related(src, 4, summary(tz, grid, load))];
  const out = verifyRelated(runs, [edit(src[0], 2), edit(src[1], 3)], src);
  assert.deepEqual(out.problems, [`${grid[0]} › ${grid[1]} fails after the change`]);
  assert.equal(out.found.length, 2);
});

test('verifyRelated: a new failure whose file then passes alone is only a finding', () => {
  const src = ['matroid-web/src/Menu.tsx'];
  const runs = [related(src, 1, summary()), related(src, 3, summary(grid)), jest(grid[0], true, 4)];
  const out = verifyRelated(runs, [edit(src[0], 2)], src);
  assert.deepEqual(out.problems, []);
  assert.equal(out.found.length, 1);
});

test('verifyRelated: the related run must come after the last edit and name every changed source file', () => {
  const src = ['matroid-web/src/helpers.js', 'matroid-web/src/Menu.tsx'];
  const missing = verifyRelated([related(src.slice(0, 1), 4, summary())], [edit(src[1], 3)], src);
  assert.equal(missing.problems.length, 1);
  const early = verifyRelated([related(src, 2, summary())], [edit(src[1], 3)], src);
  assert.equal(early.problems.length, 1);
  const ok = verifyRelated([related(src, 4, 'Tests:       9 passed, 9 total')], [edit(src[1], 3)], src);
  assert.deepEqual(ok, {
    problems: [],
    checks: ['every test related to the changed files passes'],
    proof: false,
    found: [],
  });
});
