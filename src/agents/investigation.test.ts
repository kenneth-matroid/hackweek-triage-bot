import assert from 'node:assert/strict';
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Run } from '../types.ts';
import { CONFIDENCES, VERDICTS } from '../types.ts';
import {
  agentEnv,
  confineTo,
  isFrontendPath,
  isReproPath,
  RELATED_TESTS,
  repoPath,
  treeProblem,
  verdictSection,
  verifyRepro,
} from './investigation.ts';

test('isFrontendPath and isReproPath', () => {
  for (const p of [
    'routes/src/a.ts',
    'matroid-web/src/x/y.tsx',
    './common/src/a.js',
    'lib/src/a.jsx',
    'models/src/a.ts',
    'types/src/a.ts',
    'public/styles/site/_account.scss',
    './public/js/csrf.js',
    'public/on_prem_cdn_files/fonts.css',
  ])
    assert.ok(isFrontendPath(p), p);
  for (const p of [
    'routes/dist/a.js',
    'matroid-web/src/a.scss',
    'matroid-python/a.py',
    'src/a.ts',
    'test/controller/a.ts',
    '../routes/src/a.ts',
    'public/images/a.png',
    'public/../routes/dist/a.js',
  ])
    assert.ok(!isFrontendPath(p), p);
  assert.ok(isReproPath('test/controller/api/a.ts'));
  assert.ok(!isReproPath('test/routes/a.js'));
});

test('verifyRepro only counts a test that failed in a test', () => {
  const jest = (output: string, isError = true): Run[] => [
    { command: 'yarn jest --forceExit --silent matroid-web/src/a.test.ts', output, isError },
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
          command: 'timeout 300 yarn jest --forceExit --silent matroid-web/src/a.test.ts 2>&1 | tail -40',
          output: 'Tests: 1 failed',
          isError: true,
        },
      ],
      'matroid-web/src/a.test.ts',
      /no bare test command run/,
    ],
    [
      [
        {
          command: 'cd matroid-web && yarn jest --forceExit --silent matroid-web/src/a.test.ts',
          output: 'Tests: 1 failed',
          isError: true,
        },
      ],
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
  // What the browser check goes by: without a test to look for, only a changed file is a problem.
  assert.match(treeProblem(before, `${before} M matroid-web/src/a.ts\n`, undefined), /changed existing files/);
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
  assert.equal(await denied('Write', { file_path: join(root, 'common/node_modules/msw/index.js') }), true); // a workspace's
  assert.equal(await denied('Write', { file_path: join(root, '.git') }), true);
  // The worktree stack runs these outside the sandbox, and git status cannot see them.
  assert.equal(await denied('Write', { file_path: join(root, 'common/dist/index.js') }), true);
  assert.equal(await denied('Edit', { file_path: join(root, 'routes/dist/a.js') }), true);
  assert.equal(await denied('Read', { file_path: join(root, 'common/dist/index.js') }), false);
  assert.equal(await denied('Write', { file_path: join(root, 'common/distx/a.js') }), false);
  assert.equal(await denied('Write', { file_path: '/tmp/x.test.ts' }), true);
  assert.equal(await denied('Write', { file_path: join(root, 'link/x') }), true); // through a link to /etc/hostname
  assert.equal(await denied('Read', { file_path: join(root, 'missing.js') }), false);
  assert.equal(await denied('Bash', { command: 'yarn jest --forceExit --silent a.test.ts' }), false);
});

// Whether confineTo, for a fresh worktree, denies a Bash command.
async function bashDenied(command: string) {
  const hook = confineTo(await mkdtemp(join(tmpdir(), 'confine-')));
  const tool_input = { command };
  const out = await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input } as never, undefined, {
    signal: new AbortController().signal,
  });
  return 'hookSpecificOutput' in out && out.hookSpecificOutput?.hookEventName === 'PreToolUse'
    ? out.hookSpecificOutput.permissionDecision === 'deny'
    : false;
}

test('with DENY_GIT, confineTo denies git and a test run that is not bare, and no other command', async () => {
  process.env.DENY_GIT = '1';
  const table: [string, boolean][] = [
    ['yarn jest --forceExit --silent matroid-web/src/a/__tests__/A.test.tsx', false],
    // jest can hang at exit after its tests pass, and its console noise can push the Tests: line past the SDK's
    // output cap, so a run counts only with both flags.
    ['yarn jest matroid-web/src/a/__tests__/A.test.tsx', true],
    ['yarn jest --forceExit matroid-web/src/a/__tests__/A.test.tsx', true],
    [`${RELATED_TESTS} matroid-web/src/a.ts matroid-web/src/b.tsx`, false],
    [`${RELATED_TESTS} matroid-web/src/a.ts | tail`, true],
    ['yarn workspace @matroid/common test src/a.test.ts', false],
    ['yarn test-controller-one-ts routes/src/a.test.ts', false],
    ['  yarn jest --forceExit --silent matroid-web/src/a.test.tsx  ', false],
    ['yarn jest --forceExit --silent matroid-web/src/a.test.tsx 2>&1 | tail -30', true],
    ['yarn jest --forceExit --silent matroid-web/src/a.test.tsx > out.txt', true],
    ['timeout 60 yarn jest --forceExit --silent matroid-web/src/a.test.tsx', true],
    ['cd matroid-web && yarn jest --forceExit --silent src/a.test.tsx', true],
    ['yarn jest --forceExit --silent a.test.tsx; rm -rf x', true],
    ['yarn jest --forceExit --silent a.test.tsx b.test.tsx', true],
    ['yarn jest --forceExit --silent a.test.tsx --testNamePattern x', true],
    ['yarn jest', true],
    ['yarn workspace @matroid/routes test a.test.ts', true],
    ['npx jest matroid-web/src/a.test.tsx', true],
    ['yarn jest --forceExit --silent -u', true],
    ['yarn jest --forceExit --silent --coverage', true],
    ['yarn jest --forceExit --silent ../../etc/x.test.ts', true],
    ['yarn jest --forceExit --silent matroid-web/src/a-b+c.test.tsx', false],
    ['git log --oneline -8 -- matroid-web/src/a.tsx', true],
    ['git log -1', true],
    ['git show HEAD', true],
    ['cd matroid-web && git log', true],
    ['find . -name "*.tsx" -not -path "./.git/*"', true],
    ['yarn jest --forceExit --silent matroid-web/src/git/a.test.tsx', false],
    ['grep -rn digit .github .gitignore', false],
    ['grep -rn tool-tip matroid-web/src | head', false],
    [`node -p "require('antd/package.json').version"`, false],
  ];
  try {
    for (const [command, deny] of table) assert.equal(await bashDenied(command), deny, command);
  } finally {
    delete process.env.DENY_GIT;
  }
});

test('without DENY_GIT, confineTo lets the agent read git history', async () => {
  assert.equal(await bashDenied('git log --oneline -8 -- matroid-web/src/a.tsx'), false);
  assert.equal(await bashDenied('git blame -L 10,20 matroid-web/src/a.tsx'), false);
  assert.equal(await bashDenied('yarn jest matroid-web/src/a.test.tsx | tail'), true);
});

test('agentEnv passes only the allowlisted variables', () => {
  const env = agentEnv({
    PATH: '/bin',
    HOME: '/h',
    ANTHROPIC_API_KEY: 'k',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    GITHUB_PAT: 'p',
    GITHUB_TOKEN: 'g',
    AWS_SECRET_ACCESS_KEY: 'a',
    MATROID_CLIENT_SECRET: 'm',
  });
  assert.deepEqual(env, {
    PATH: '/bin',
    HOME: '/h',
    ANTHROPIC_API_KEY: 'k',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  });
});

test('the prompt lists every verdict in order, with every confidence under root_cause', () => {
  for (const browser of [false, true]) {
    const section = verdictSection(browser);
    const at = (s: string) => section.indexOf(s);
    const starts = VERDICTS.map((v) => at(`  - "${v}": `));
    assert.ok(starts.every((i) => i >= 0));
    assert.deepEqual(
      starts,
      starts.toSorted((a, b) => a - b),
    );
    assert.ok(CONFIDENCES.every((c) => at(`    - "${c}": `) > at('  - "root_cause": ')));
    assert.equal(section.includes('in the browser, or both'), browser);
  }
});
