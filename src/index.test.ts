import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { createLogger, format, transports } from 'winston';
import {
  CANT_REPRO,
  ERROR,
  ESCALATE,
  getNextState,
  MISSING,
  mediaErrorComment,
  NOT_IN_CODE,
  REJECTED,
  REJECTED_MESSAGE,
  TO_TRIAGE,
  TRIAGING,
  toComment,
  VERIFIED,
} from './agent.ts';
import {
  confineTo,
  isFrontendPath,
  isReproPath,
  repoPath,
  treeProblem,
  verdictSection,
  verifyRepro,
} from './agents/investigation.ts';
import { BROWSER_TOOLS, confineBrowser, verifyBrowserRepro } from './browser.ts';
import type { GitHub } from './github.ts';
import { pollOnce } from './github.ts';
import { issueLogger, log, logModelBlocks, runUsage, step } from './log.ts';
import { collectMedia, findMedia, interleave, MediaError, mergeText, signPlaylist } from './media.ts';
import type { BrowserCall, Media, Run, TriageFn, TriageResult, UpdateFn, WorktreeFn } from './types.ts';
import { CONFIDENCES, VERDICTS } from './types.ts';

log.silent = true;
const quiet = () => createLogger({ silent: true });

type Args = { issue_number: number; labels?: string[]; body?: string; name?: string };
type Call = [string, number, string | undefined];

function fakeOctokit(issues: object[]) {
  const calls: Call[] = [];
  const rec = (name: string) => async (args: Args) =>
    void calls.push([name, args.issue_number, args.labels?.[0] ?? args.body ?? args.name]);
  const removeLabel = async (args: Args) => {
    await rec('removeLabel')(args);
    if (
      args.name === TRIAGING &&
      !calls.some(([n, i, l]) => n === 'addLabels' && i === args.issue_number && l === TRIAGING)
    ) {
      throw Object.assign(new Error('Label does not exist'), { status: 404 });
    }
  };
  const rest = {
    issues: {
      listForRepo: 'list',
      listComments: 'comments',
      addLabels: rec('addLabels'),
      createComment: rec('createComment'),
      removeLabel,
    },
  };
  const paginate = async (fn: string) => (fn === 'list' ? issues : [{ user: { login: 'u' }, body: 'more' }]);
  return { calls, rest, octokit: { rest, paginate } as unknown as GitHub };
}

const result = (r: Partial<TriageResult>): TriageResult => ({
  verdict: 'escalate',
  verified: false,
  reason: 'no run',
  ...r,
});
const verified = result({
  verdict: 'root_cause',
  root_cause: 'off by one in a.js:3',
  confidence: 'high',
  verified: true,
  reason: 'fails',
  repro_test: 'matroid-web/src/a.test.ts',
  fix_files: ['matroid-web/src/a.js'],
  failure: 'Tests: 1 failed',
});
const unverified = result({ ...verified, verified: false, reason: 'a.test.ts passed' });
const missing = result({ verdict: 'missing_info', missing: '- logs' });
const inBrowser = result({
  ...unverified,
  browser: { verified: true, reason: 'seen' },
  browser_steps: '1. open /detectors',
  browser_evidence: 'TypeError: x is undefined',
});
const notInCode = result({ verdict: 'not_in_code', not_in_code: 'a.js:3 already checks for null' });
const decide = result({ verdict: 'escalate', escalate: 'should we drop IE?' });

const update = async () => ({ dir: '/clone', sha: 'abc' });
const worktree: WorktreeFn = async (n) => ({ dir: `/wt-${n}`, remove: async () => {} });
const poll = (
  fake: ReturnType<typeof fakeOctokit>,
  triageFn: TriageFn,
  updateFn: UpdateFn = update,
  worktreeFn: WorktreeFn = worktree,
) => pollOnce(fake.octokit, updateFn, worktreeFn, quiet, () => ({ askAgent: triageFn }));
const claim = (n: number): Call[] => [
  ['removeLabel', n, TO_TRIAGE],
  ['addLabels', n, TRIAGING],
];
const finish = (n: number, label: string): Call[] => [
  ['removeLabel', n, TRIAGING],
  ['addLabels', n, label],
];
const comment = (n: number, body: string): Call => ['createComment', n, body];

const mediaFailures = [
  {
    url: 'https://www.loom.com/share/0123456789abcdef0123456789abcdef',
    reason: 'no video in the share page, the Loom may be private',
  },
];
const cases: [string, TriageFn, Call[]][] = [
  ['escalate', async () => result({}), finish(1, ESCALATE)],
  [
    'escalate with a reason',
    async () => decide,
    [comment(1, toComment(decide, ESCALATE, 'abc')), ...finish(1, ESCALATE)],
  ],
  [
    'not in code',
    async () => notInCode,
    [comment(1, toComment(notInCode, NOT_IN_CODE, 'abc')), ...finish(1, NOT_IN_CODE)],
  ],
  [
    'root cause reproduced in the browser',
    async () => inBrowser,
    [comment(1, toComment(inBrowser, VERIFIED, 'abc')), ...finish(1, VERIFIED)],
  ],
  [
    'verified root cause',
    async () => verified,
    [comment(1, toComment(verified, VERIFIED, 'abc')), ...finish(1, VERIFIED)],
  ],
  [
    'unverified root cause',
    async () => unverified,
    [comment(1, toComment(unverified, CANT_REPRO, 'abc')), ...finish(1, CANT_REPRO)],
  ],
  ['missing info', async () => missing, [comment(1, toComment(missing, MISSING, 'abc')), ...finish(1, MISSING)]],
  [
    'backend',
    async () => result({ verdict: 'backend', fix_files: ['matroid-python/x.py'] }),
    [comment(1, REJECTED_MESSAGE), ...finish(1, REJECTED)],
  ],
  [
    'agent failure',
    async () => {
      throw new Error('boom');
    },
    finish(1, ERROR),
  ],
  ['empty root cause', async () => result({ ...verified, root_cause: ' ' }), finish(1, ERROR)],
  [
    'media failure',
    async () => {
      throw new MediaError(mediaFailures);
    },
    [comment(1, mediaErrorComment(mediaFailures)), ...finish(1, ERROR)],
  ],
];

for (const [name, triageFn, expected] of cases) {
  test(name, async () => {
    const fake = fakeOctokit([
      { number: 1, title: 't', body: null, html_url: 'u' },
      { number: 2, pull_request: {} },
    ]);
    await poll(fake, triageFn);
    assert.deepEqual(fake.calls, [...claim(1), ...expected]);
  });
}

test('the prompt lists every verdict in order, with every confidence under root_cause', () => {
  for (const browser of [false, true]) {
    const section = verdictSection(browser);
    const at = (s: string) => section.indexOf(s);
    assert.deepEqual(
      VERDICTS.map((v) => at(`  - "${v}": `)),
      VERDICTS.map((v) => at(`  - "${v}": `)).toSorted((a, b) => a - b),
    );
    assert.ok(VERDICTS.every((v) => at(`  - "${v}": `) >= 0));
    assert.ok(CONFIDENCES.every((c) => at(`    - "${c}": `) > at('  - "root_cause": ')));
    assert.equal(section.includes('in the browser, or both'), browser);
  }
});

test('getNextState', () => {
  const table: [string, TriageResult | undefined, string][] = [
    [TO_TRIAGE, undefined, TRIAGING],
    [TRIAGING, result({}), ESCALATE],
    [TRIAGING, verified, VERIFIED],
    [TRIAGING, { ...verified, verified: false }, CANT_REPRO],
    [TRIAGING, { ...verified, verified: false, browser: { verified: false, reason: 'r' } }, CANT_REPRO],
    [TRIAGING, { ...verified, verified: false, browser: { verified: true, reason: 'r' } }, VERIFIED],
    [TRIAGING, { ...inBrowser, confidence: 'medium' }, CANT_REPRO],
    [TRIAGING, { ...verified, confidence: 'medium' }, CANT_REPRO],
    [TRIAGING, { ...verified, confidence: undefined }, CANT_REPRO],
    [TRIAGING, { ...verified, fix_files: [] }, CANT_REPRO],
    [TRIAGING, notInCode, NOT_IN_CODE],
    [TRIAGING, result({ verdict: 'not_in_code', not_in_code: ' ' }), ERROR],
    [TRIAGING, decide, ESCALATE],
    [TRIAGING, { ...verified, root_cause: ' ' }, ERROR],
    [TRIAGING, { ...verified, fix_files: ['matroid-web/src/a.js', 'k8s/x.yaml'] }, REJECTED],
    [TRIAGING, { ...verified, fix_files: ['matroid-web/src/style.scss'] }, REJECTED],
    [TRIAGING, result({ verdict: 'backend' }), REJECTED],
    [TRIAGING, result({ verdict: 'missing_info', missing: 'what' }), MISSING],
    [TRIAGING, result({ verdict: 'missing_info', missing: '' }), ERROR],
    [TRIAGING, result({ verdict: 'nonsense' as never }), ERROR],
    [TRIAGING, undefined, ERROR],
    [VERIFIED, verified, ERROR],
  ];
  for (const [current, r, next] of table)
    assert.equal(getNextState(current, r), next, `${current} ${JSON.stringify(r)}`);
});

test('isFrontendPath and isReproPath', () => {
  for (const p of [
    'routes/src/a.ts',
    'matroid-web/src/x/y.tsx',
    './common/src/a.js',
    'lib/src/a.jsx',
    'models/src/a.ts',
    'types/src/a.ts',
  ])
    assert.ok(isFrontendPath(p), p);
  for (const p of [
    'routes/dist/a.js',
    'matroid-web/src/a.scss',
    'matroid-python/a.py',
    'src/a.ts',
    'test/controller/a.ts',
    '../routes/src/a.ts',
  ])
    assert.ok(!isFrontendPath(p), p);
  assert.ok(isReproPath('test/controller/api/a.ts'));
  assert.ok(!isReproPath('test/routes/a.js'));
});

test('verifyRepro only counts a test that failed in a test', () => {
  const jest = (output: string, isError = true): Run[] => [
    { command: 'yarn jest matroid-web/src/a.test.ts', output, isError },
  ];
  assert.equal(verifyRepro(jest('Tests:       1 failed, 1 total'), 'matroid-web/src/a.test.ts').verified, true);
  assert.equal(
    verifyRepro(
      [
        {
          command: 'yarn test-controller-one-ts test/controller/a.ts',
          output: '0 passing\n  1 failing\n  1) a\n AssertionError',
          isError: true,
        },
      ],
      'test/controller/a.ts',
    ).verified,
    true,
  );
  // Workspace commands take the path from the workspace.
  assert.equal(
    verifyRepro(
      [{ command: 'yarn workspace @matroid/common test src/a.test.ts', output: 'Tests: 1 failed', isError: true }],
      'common/src/a.test.ts',
    ).verified,
    true,
  );
  const cases: [Run[], string | undefined, RegExp][] = [
    [jest('Tests: 1 passed', false), 'matroid-web/src/a.test.ts', /passed/],
    [jest('Test suite failed to run\nCannot find module x'), 'matroid-web/src/a.test.ts', /setup/],
    [
      jest('0 passing (15s)\n1 failing\n1) "before all" hook in "{root}":\nError: Timeout of 15000ms exceeded.'),
      'matroid-web/src/a.test.ts',
      /setup/,
    ],
    [jest('bwrap: execvp /usr/bin/zsh: No such file or directory'), 'matroid-web/src/a.test.ts', /no failing test/],
    [jest('Tests: 1 failed'), 'matroid-web/src/b.test.ts', /no bare test command run/],
    [
      [{ command: 'echo matroid-web/src/a.test.ts', output: 'Tests: 1 failed', isError: true }],
      'matroid-web/src/a.test.ts',
      /no bare test command run/,
    ],
    // A pipe hides jest's exit status, so a wrapped run never counts.
    [
      [
        {
          command: 'timeout 300 yarn jest matroid-web/src/a.test.ts 2>&1 | tail -40',
          output: 'Tests: 1 failed',
          isError: true,
        },
      ],
      'matroid-web/src/a.test.ts',
      /no bare test command run/,
    ],
    [
      [{ command: 'cd matroid-web && yarn jest matroid-web/src/a.test.ts', output: 'Tests: 1 failed', isError: true }],
      'matroid-web/src/a.test.ts',
      /no bare test command run/,
    ],
    [jest('Tests: 1 failed'), 'matroid-python/a_test.py', /no reproduction test/],
    [jest('Tests: 1 failed'), undefined, /no reproduction test/],
  ];
  for (const [runs, path, reason] of cases) {
    const r = verifyRepro(runs, path);
    assert.equal(r.verified, false, `${path} ${runs[0].output}`);
    assert.match(r.reason, reason);
  }
  // The last run of the test decides.
  assert.equal(
    verifyRepro([...jest('Tests: 1 failed'), ...jest('Tests: 1 passed', false)], 'matroid-web/src/a.test.ts').verified,
    false,
  );
});

test('toComment writes the comment for each outcome', () => {
  const v = toComment({ ...verified, testSource: 'it("x")' }, VERIFIED, 'abc');
  assert.match(
    v,
    /^Root Cause Step: off by one in a\.js:3\n\nReproduced by `matroid-web\/src\/a\.test\.ts`, which fails on commit abc:/,
  );
  assert.match(v, /it\("x"\)/);
  assert.equal(
    toComment(result({ verdict: 'missing_info', missing: ' - steps ' }), MISSING, 'abc'),
    `Missing information:\n- steps\n\nAdd these details, then relabel this issue "${TO_TRIAGE}" to triage it again.`,
  );
  assert.equal(toComment(result({ verdict: 'backend' }), REJECTED, 'abc'), REJECTED_MESSAGE);
  assert.equal(
    toComment({ ...verified, confidence: 'medium', verified: false, reason: 'a.test.ts passed' }, CANT_REPRO, 'abc'),
    'Could not reproduce, needs a person.\n\nRoot Cause Step: off by one in a.js:3\n\nConfidence: medium. Unit test: a.test.ts passed. Browser: not run. Checked against commit abc.',
  );
  assert.match(
    toComment({ ...inBrowser, browser: { verified: false, reason: 'no page loaded' } }, CANT_REPRO, 'abc'),
    /Browser: no page loaded\./,
  );
  assert.equal(toComment(result({}), ESCALATE, 'abc'), '');
  assert.equal(toComment(decide, ESCALATE, 'abc'), 'Needs a person to decide: should we drop IE?');
  assert.match(
    toComment(notInCode, NOT_IN_CODE, 'abc'),
    /^Can not find this issue in the code at commit abc\.\n\na\.js:3 already/,
  );
  // A browser-only reproduction has no test block, and a unit-test-only one has no browser block.
  const b = toComment(inBrowser, VERIFIED, 'abc');
  assert.match(
    b,
    /Reproduced in the browser on commit abc:\n\n1\. open \/detectors\n\nEvidence:\n\n```\nTypeError: x is undefined\n```$/,
  );
  assert.ok(!b.includes('Reproduced by'));
  assert.ok(!v.includes('in the browser'));
  const both = toComment({ ...inBrowser, verified: true }, VERIFIED, 'abc');
  assert.ok(both.includes('Reproduced by') && both.includes('in the browser'));
  // Nobody gets pinged from prose, and code keeps its @ so imports still copy.
  const pinged = toComment(
    { ...verified, root_cause: 'ask @kenneth', testSource: "import x from '@matroid/common';" },
    VERIFIED,
    'abc',
  );
  assert.ok(!pinged.includes('@kenneth'));
  assert.ok(pinged.includes("'@matroid/common'"));
});

test('repoPath keeps agent paths inside the worktree', () => {
  assert.equal(repoPath('/wt', 'matroid-web/src/a.ts'), 'matroid-web/src/a.ts');
  assert.equal(repoPath('/wt', './common/src/a.ts'), 'common/src/a.ts');
  assert.equal(repoPath('/wt', '/wt/routes/src/a.ts'), 'routes/src/a.ts');
  assert.equal(repoPath('/wt', 'routes/src/../../x.ts'), 'x.ts'); // inside the worktree, and not frontend
  assert.equal(repoPath('/wt', 'routes/../../x.ts'), undefined);
  assert.equal(repoPath('/wt', 'routes/src/../a.ts'), 'routes/a.ts');
  assert.equal(repoPath('/wt', '/etc/passwd'), undefined);
  assert.equal(repoPath('/wt', '.'), undefined);
  assert.ok(!isFrontendPath('routes/src/../../x.ts'));
});

test('treeProblem only accepts a newly added test', () => {
  const before = ' M public/version.json\n?? local.env\n';
  assert.equal(treeProblem(before, `${before}?? matroid-web/src/a.test.ts\n`, 'matroid-web/src/a.test.ts'), '');
  assert.match(
    treeProblem(
      before,
      `${before} M matroid-web/src/a.ts\n?? matroid-web/src/a.test.ts\n`,
      'matroid-web/src/a.test.ts',
    ),
    /changed existing files: matroid-web\/src\/a\.ts/,
  );
  assert.match(treeProblem(before, before, 'matroid-web/src/old.test.ts'), /not a file the agent added/);
  assert.equal(treeProblem(before, before, undefined), '');
});

test('issueLogger appends step start and end to <issue>.log', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logs-'));
  for (const name of ['first', 'second']) {
    const logger = issueLogger(7, dir);
    logger.remove(logger.transports[0]); // keep the console quiet
    await step(logger, name, async () => {});
    const done = once(logger.transports[0], 'finish');
    logger.end();
    await done;
  }
  const lines = (await readFile(join(dir, '7.log'), 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    lines.map((l) => [l.issue, l.message]),
    [
      [7, 'start first'],
      [7, 'end first'],
      [7, 'start second'],
      [7, 'end second'],
    ],
  );
  assert.equal(typeof lines[1].ms, 'number');
});

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _, done) {
      lines.push(JSON.parse(String(chunk)));
      done();
    },
  });
  return { lines, logger: createLogger({ format: format.json(), transports: [new transports.Stream({ stream })] }) };
}

test('model output logs under <model>:<block type> with its tokens and model', () => {
  const { lines, logger } = capture();
  logModelBlocks(logger, {
    model: 'm',
    content: [
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: 'hi' },
      { type: 'tool_use', name: 'Read', input: { file_path: 'a.js' } },
    ],
    usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 5, output_tokens: 7 },
  });
  const tag = '[m, 105 input tokens, 7 output tokens]';
  assert.deepEqual(
    lines.map((l) => [l.logger, l.message]),
    [
      ['m:thinking', `hmm ${tag}`],
      ['m:text', `hi ${tag}`],
      ['m:tool_use', `Read {"file_path":"a.js"} ${tag}`],
    ],
  );
});

test('runUsage tags each model the run used', () => {
  assert.equal(
    runUsage({
      a: { inputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 3, outputTokens: 4 },
      b: { inputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 6 },
    }),
    '[a, 6 input tokens, 4 output tokens] [b, 5 input tokens, 6 output tokens]',
  );
});

test('the triage step end message carries the run usage', async () => {
  const { lines, logger } = capture();
  const fake = fakeOctokit([{ number: 1 }]);
  await pollOnce(
    fake.octokit,
    update,
    worktree,
    () => logger,
    () => ({ askAgent: async () => result({ usage: '[m, 1 input tokens, 2 output tokens]' }) }),
  );
  assert.ok(lines.some((l) => l.message === 'end triage [m, 1 input tokens, 2 output tokens]'));
  assert.ok(lines.some((l) => l.message === 'end fetch comments'));
});

test('the agent gets the issue, its comments, its own worktree and the commit', async () => {
  let seen: unknown;
  const fake = fakeOctokit([{ number: 1, title: 't', body: null, html_url: 'u' }]);
  await poll(fake, async (...args) => {
    seen = args.slice(0, 3);
    return result({});
  });
  assert.deepEqual(seen, [
    '/wt-1',
    { number: 1, title: 't', body: '', url: 'u', comments: [{ author: 'u', body: 'more' }] },
    'abc',
  ]);
});

test('the agent gets the worktree stack URL', async () => {
  let seen: unknown;
  const fake = fakeOctokit([{ number: 1 }]);
  await poll(
    fake,
    async (...args) => {
      seen = args[4];
      return result({});
    },
    update,
    async () => ({ dir: '/wt', url: 'https://wt-triage-1.x.test', remove: async () => {} }),
  );
  assert.equal(seen, 'https://wt-triage-1.x.test');
});

const origin = 'https://wt-triage-1.10.0.0.1.test';
const call = (tool: string, input: object, output = '', isError = false): BrowserCall => ({
  tool: `mcp__playwright__browser_${tool}`,
  input: input as Record<string, unknown>,
  output,
  isError,
});

test('verifyBrowserRepro needs the evidence in a browser result after a page of the origin loaded', () => {
  const evidence = 'TypeError: x is undefined';
  const nav = call('navigate', { url: `${origin}/detectors` }, 'Page URL: ...');
  const seen = call('console_messages', { level: 'error' }, `[ERROR] ${evidence} at a.js:3`);
  assert.equal(verifyBrowserRepro([nav, seen], origin, evidence).verified, true);
  assert.equal(verifyBrowserRepro([nav, seen], origin, undefined).verified, false);
  assert.equal(verifyBrowserRepro([nav, seen], origin, 'Type').verified, false); // too short to mean anything
  assert.equal(verifyBrowserRepro([seen, nav], origin, evidence).verified, false); // before the page loaded
  assert.equal(verifyBrowserRepro([{ ...nav, isError: true }, seen], origin, evidence).verified, false);
  assert.equal(verifyBrowserRepro([nav, { ...seen, isError: true }], origin, evidence).verified, false);
  const other = call('navigate', { url: 'https://wt-triage-12.10.0.0.1.test/' });
  assert.equal(verifyBrowserRepro([other, seen], origin, evidence).verified, false);
  // Indented YAML and a rewrapped copy still match.
  const yaml = call('snapshot', {}, '- alert:\n    TypeError: x is\n    undefined');
  assert.equal(verifyBrowserRepro([nav, yaml], origin, 'TypeError: x is\nundefined').verified, true);
  const typed = call('type', { ref: 'e1', text: evidence });
  assert.equal(verifyBrowserRepro([nav, typed, call('snapshot', {}, evidence)], origin, evidence).verified, false);
});

test('confineBrowser keeps the browser on the worktree origin', async () => {
  const hook = confineBrowser(origin);
  const decide = async (tool: string, input: object) => {
    const out = (await hook({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input } as never, undefined, {
      signal: new AbortController().signal,
    })) as { hookSpecificOutput?: { permissionDecision?: string } };
    return out.hookSpecificOutput?.permissionDecision ?? 'allow';
  };
  const nav = 'mcp__playwright__browser_navigate';
  assert.equal(await decide(nav, { url: `${origin}/detectors?x=1` }), 'allow');
  assert.equal(await decide(nav, { url: 'https://wt-triage-12.10.0.0.1.test/' }), 'deny');
  assert.equal(await decide(nav, { url: `${origin}.evil.com/` }), 'deny');
  assert.equal(await decide(nav, { url: 'file:///etc/passwd' }), 'deny');
  assert.equal(await decide(nav, { url: 'not a url' }), 'deny');
  assert.equal(await decide('mcp__playwright__browser_tabs', { action: 'new', url: 'https://example.com' }), 'deny');
  assert.equal(await decide('mcp__playwright__browser_take_screenshot', { filename: '/home/x/a.png' }), 'deny');
  assert.equal(await decide('mcp__playwright__browser_take_screenshot', {}), 'allow');
  assert.equal(await decide('mcp__playwright__browser_evaluate', { function: '() => 1' }), 'deny');
  assert.equal(await decide('mcp__other__thing', {}), 'deny');
  assert.equal(await decide('Read', { file_path: '/etc/passwd' }), 'allow'); // confineTo's job
  assert.ok(!BROWSER_TOOLS.some((t) => /evaluate|run_code|file_upload|tracing|video/.test(t)));
});

test('the worktree is removed after triage, even when the agent fails', async () => {
  const events: string[] = [];
  const worktreeFn: WorktreeFn = async (n, sha) => {
    events.push(`add ${n} ${sha}`);
    return { dir: '/wt', remove: async () => void events.push('remove') };
  };
  const fake = fakeOctokit([{ number: 1 }]);
  await poll(
    fake,
    async () => {
      events.push('triage');
      throw new Error('boom');
    },
    update,
    worktreeFn,
  );
  assert.deepEqual(events, ['add 1 abc', 'triage', 'remove']);
  assert.deepEqual(fake.calls, [...claim(1), ...finish(1, ERROR)]);
});

test('a failed worktree goes to Error without running the agent', async () => {
  let ran = false;
  const fake = fakeOctokit([{ number: 1 }]);
  await poll(
    fake,
    async () => {
      ran = true;
      return result({});
    },
    update,
    async () => {
      throw new Error('compose did not come up');
    },
  );
  assert.equal(ran, false);
  assert.deepEqual(fake.calls, [...claim(1), ...finish(1, ERROR)]);
});

test('a failed Triaging label goes to Error', async () => {
  const fake = fakeOctokit([{ number: 1 }]);
  const addLabels = fake.rest.issues.addLabels;
  fake.rest.issues.addLabels = async (args: Args) => {
    if (args.labels?.[0] === TRIAGING) throw new Error('github down');
    return addLabels(args);
  };
  await poll(fake, async () => result({}));
  assert.deepEqual(fake.calls, [['removeLabel', 1, TO_TRIAGE], ...finish(1, ERROR)]);
});

test('a failed outcome label does not block the next issue', async () => {
  const fake = fakeOctokit([{ number: 1 }, { number: 3 }]);
  const addLabels = fake.rest.issues.addLabels;
  fake.rest.issues.addLabels = async (args: Args) => {
    if (args.issue_number === 1 && args.labels?.[0] === VERIFIED) throw new Error('github down');
    return addLabels(args);
  };
  await poll(fake, async () => verified);
  const body = toComment(verified, VERIFIED, 'abc');
  assert.deepEqual(fake.calls, [
    ...claim(1),
    comment(1, body),
    ['removeLabel', 1, TRIAGING],
    ...claim(3),
    comment(3, body),
    ...finish(3, VERIFIED),
  ]);
});

test('a failed clone update leaves issues in To Triage', async () => {
  const fake = fakeOctokit([{ number: 1 }]);
  await poll(
    fake,
    async () => result({}),
    async () => {
      throw new Error('fetch failed');
    },
  );
  assert.deepEqual(fake.calls, []);
});

test('confineTo keeps tools inside the worktree and out of node_modules', async () => {
  const root = await mkdtemp(join(tmpdir(), 'confine-'));
  await writeFile(join(root, 'a.js'), '');
  await symlink('/etc/hostname', join(root, 'link'));
  const hook = confineTo(root);
  const signal = new AbortController().signal;
  const denied = async (tool_name: string, tool_input: object) => {
    const out = await hook({ hook_event_name: 'PreToolUse', tool_name, tool_input } as never, undefined, { signal });
    return (
      'hookSpecificOutput' in out &&
      out.hookSpecificOutput?.hookEventName === 'PreToolUse' &&
      out.hookSpecificOutput.permissionDecision === 'deny'
    );
  };
  assert.equal(await denied('Read', { file_path: join(root, 'a.js') }), false);
  assert.equal(await denied('Grep', { pattern: '../x|/abs' }), false);
  assert.equal(await denied('Read', { file_path: '/proc/self/environ' }), true);
  assert.equal(await denied('Read', { file_path: join(root, '../../etc/passwd') }), true);
  assert.equal(await denied('Read', { file_path: join(root, 'link') }), true);
  assert.equal(await denied('Grep', { pattern: 'x', path: '/etc' }), true);
  assert.equal(await denied('Grep', { pattern: 'x', glob: '../**' }), true);
  assert.equal(await denied('Glob', { pattern: '/etc/*' }), true);
  assert.equal(await denied('Glob', { pattern: '**/*.js', path: '/home' }), true);
  await mkdir(join(root, 'node_modules', 'jest'), { recursive: true });
  assert.equal(await denied('Write', { file_path: join(root, 'src/__tests__/new.test.ts') }), false); // a new file in a new folder
  assert.equal(await denied('Write', { file_path: join(root, 'node_modules/jest/index.js') }), true);
  assert.equal(await denied('Write', { file_path: join(root, '.git') }), true);
  assert.equal(await denied('Write', { file_path: '/tmp/x.test.ts' }), true);
  assert.equal(await denied('Write', { file_path: join(root, 'link/x') }), true); // through a link to /etc/hostname
  assert.equal(await denied('Read', { file_path: join(root, 'missing.js') }), false);
  assert.equal(await denied('Bash', { command: 'yarn jest a.test.ts' }), false);
});

const IMG = 'https://github.com/user-attachments/assets/5e24a65d-f935-421c-a689-70d279256dd3';
const VID = 'https://github.com/user-attachments/assets/77e45a8b-f428-41e5-a67a-d0ea3fc3df7c';
const OLD = 'https://github.com/matroid/matroid/assets/1234/0a1b2c3d-0000-4000-8000-000000000000';
const LOOM_URL = 'https://www.loom.com/share/017808a484e04f65ac34924c86bfb9bb';

test('findMedia lists attachments once, in order, and the video links it cannot fetch', () => {
  const body = `<img width="304" alt="image" src="${IMG}" />\nsee ${VID}\n![shot](${OLD})\nhttps://github.com/matroid/matroid/pull/21513`;
  const comment = `again ${IMG} and ${LOOM_URL}?sid=1, also https://youtu.be/abc and https://drive.google.com/file/d/x/view`;
  assert.deepEqual(findMedia([body, comment]), {
    media: [IMG, VID, OLD, LOOM_URL],
    skipped: ['https://youtu.be/abc', 'https://drive.google.com/file/d/x/view'],
  });
});

test('signPlaylist makes every segment an absolute URL with the signed query string', () => {
  const playlist = '#EXTM3U\n#EXTINF:4,\nvideo-0.ts\n#EXTINF:4,\nsub/video-1.ts\n';
  assert.equal(
    signPlaylist(playlist, 'https://luna.loom.com/id/x/hls/mediaplaylist.m3u8', 'Policy=p&Signature=s'),
    '#EXTM3U\n#EXTINF:4,\nhttps://luna.loom.com/id/x/hls/video-0.ts?Policy=p&Signature=s\n#EXTINF:4,\nhttps://luna.loom.com/id/x/hls/sub/video-1.ts?Policy=p&Signature=s\n',
  );
});

test('interleave puts each attachment where its link was, numbered across body and comments', () => {
  const img = (data: string) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } });
  const media: Media = new Map<
    string,
    { caption: string; images: { mediaType: 'image/jpeg'; data: string }[] } | { note: string }
  >([
    [IMG, { caption: 'image', images: [{ mediaType: 'image/jpeg', data: 'A' }] }],
    [
      VID,
      {
        caption: 'video, 2 frames in order, one every 1.0 s',
        images: [
          { mediaType: 'image/jpeg', data: 'V1' },
          { mediaType: 'image/jpeg', data: 'V2' },
        ],
      },
    ],
    [LOOM_URL, { note: 'not loaded: no video in the share page, the Loom may be private' }],
  ]);
  const numbers = new Map<string, number>();
  const body = interleave(`before <img alt="x" src="${IMG}" /> middle ![v](${VID}) after`, media, numbers);
  assert.deepEqual(mergeText(body), [
    { type: 'text', text: `before [attachment 1: ${IMG}, image]` },
    img('A'),
    { type: 'text', text: ` middle [attachment 2: ${VID}, video, 2 frames in order, one every 1.0 s]` },
    img('V1'),
    img('V2'),
    { type: 'text', text: ' after' },
  ]);
  assert.deepEqual(mergeText(interleave(`same ${IMG}, then ${LOOM_URL}`, media, numbers)), [
    {
      type: 'text',
      text: `same [attachment 1 again: ${IMG}, shown above], then [attachment 3: ${LOOM_URL}, not loaded: no video in the share page, the Loom may be private]`,
    },
  ]);
  assert.deepEqual(mergeText(interleave('no links here', media, numbers)), [{ type: 'text', text: 'no links here' }]);
  assert.deepEqual(
    mergeText([{ type: 'text', text: 'a' }, ...interleave('', new Map(), new Map()), { type: 'text', text: 'b' }]),
    [{ type: 'text', text: 'ab' }],
  );
});

test('mediaErrorComment lists each failure and the media the bot can read', () => {
  const body = mediaErrorComment([
    { url: 'https://github.com/user-attachments/assets/x', reason: 'HTTP 404 from @someone' },
  ]);
  assert.match(body, /^TriageBot could not read some of the media on this issue/);
  assert.ok(body.includes('- https://github.com/user-attachments/assets/x: HTTP 404 from @\u200dsomeone'));
  for (const kind of [
    'images attached',
    'videos attached',
    'public Loom share links',
    `relabel this issue "${TO_TRIAGE}"`,
  ])
    assert.ok(body.includes(kind), kind);
});

test('collectMedia retries each attachment once, then throws a MediaError naming every one it could not read', async () => {
  const realFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (url: string) => {
    fetched.push(String(url));
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    const issue = {
      number: 1,
      title: 't',
      url: 'u',
      body: `${IMG} and https://youtu.be/abc`,
      comments: [{ body: LOOM_URL }],
    };
    const err = await collectMedia(issue, 'token', quiet(), 0).catch((e) => e);
    assert.ok(err instanceof MediaError);
    assert.deepEqual(err.failures, [
      { url: IMG, reason: 'HTTP 404' },
      { url: LOOM_URL, reason: 'HTTP 404' },
    ]);
    assert.deepEqual(fetched, [IMG, IMG, LOOM_URL, LOOM_URL]); // the YouTube link is only logged
    assert.equal((await collectMedia({ ...issue, body: 'no media', comments: [] }, 'token', quiet(), 0)).size, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('collectMedia keeps an attachment that loads on the retry', async () => {
  const realFetch = globalThis.fetch;
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  );
  let calls = 0;
  globalThis.fetch = (async () =>
    ++calls === 1
      ? new Response(null, { status: 502 })
      : new Response(png, { headers: { 'content-type': 'image/png' } })) as typeof fetch;
  try {
    const media = await collectMedia({ number: 1, title: 't', url: 'u', body: IMG, comments: [] }, 'token', quiet(), 0);
    assert.equal(calls, 2);
    const item = media.get(IMG);
    assert.ok(item && 'images' in item && item.images.length === 1 && item.images[0].mediaType === 'image/jpeg');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// Maps a recorded octokit call to the line NO_WRITES logs in its place.
const wouldLine = ([fn, , arg]: Call) => [
  fn === 'createComment'
    ? 'NO_WRITES: would comment'
    : `NO_WRITES: would ${fn === 'addLabels' ? 'add' : 'remove'} label ${arg}`,
  arg,
];

test('NO_WRITES logs every write instead of making it, for each outcome', async () => {
  process.env.NO_WRITES = '1';
  try {
    for (const [i, [name, triageFn, expected]] of cases.entries()) {
      const n = 100 + i; // writes off triages an issue once per process, so each case needs its own number
      const { lines, logger } = capture();
      const fake = fakeOctokit([{ number: n, title: 't', body: null, html_url: 'u' }]);
      await pollOnce(
        fake.octokit,
        update,
        worktree,
        () => logger,
        () => ({ askAgent: triageFn }),
      );
      assert.deepEqual(fake.calls, [], name);
      const would = lines
        .filter((l) => String(l.message).startsWith('NO_WRITES:'))
        .map((l) => [l.message, (l.labels as string[] | undefined)?.[0] ?? l.name ?? l.body]);
      assert.deepEqual(would, [...claim(1), ...expected].map(wouldLine), name);
    }
  } finally {
    delete process.env.NO_WRITES;
  }
});

test('NO_WRITES triages an issue once per process', async () => {
  process.env.NO_WRITES = 'true';
  try {
    let runs = 0;
    const fake = fakeOctokit([{ number: 200, title: 't', body: null, html_url: 'u' }]);
    for (let i = 0; i < 2; i++)
      await poll(fake, async () => {
        runs++;
        return result({});
      });
    assert.equal(runs, 1);
    assert.deepEqual(fake.calls, []);
  } finally {
    delete process.env.NO_WRITES;
  }
});
