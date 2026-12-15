import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  CANT_REPRO,
  ERROR,
  ESCALATE,
  type getAgent,
  IMPLEMENTATION_FAILED,
  IMPLEMENTING,
  implementedComment,
  implementFailedComment,
  MISSING,
  mediaErrorComment,
  NOT_IN_CODE,
  PR_OPENED,
  REJECTED,
  REJECTED_MESSAGE,
  SPECCING,
  specComment,
  specOutsideComment,
  TO_IMPLEMENT,
  TO_TRIAGE,
  TRIAGING,
  toComment,
  VERIFIED,
} from './agent.ts';
import type { GitHub } from './github.ts';
import { commitFix, handleIssue, pollOnce } from './github.ts';
import { log } from './log.ts';
import { MediaError } from './media.ts';
import { capture, decide, inBrowser, notInCode, quiet, result, specced, verified } from './testing.ts';
import type { ImplementFn, ImplementResult, TriageFn, TriageResult, UpdateFn, WorktreeFn } from './types.ts';

const run = promisify(execFile);

log.silent = true;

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
    repos: { get: async () => ({ data: { default_branch: 'master' } }) },
  };
  const paginate = async (fn: string) => (fn === 'list' ? issues : [{ user: { login: 'u' }, body: 'more' }]);
  return { calls, rest, octokit: { rest, paginate } as unknown as GitHub };
}

const unverified = result({ ...verified, verified: false, reason: 'a.test.ts passed' });
const missing = result({ verdict: 'missing_info', missing: '- logs' });

const update = async () => ({ dir: '/clone', sha: 'abc' });
const worktree: WorktreeFn = async (n) => ({ dir: `/wt-${n}`, remove: async () => {} });
// A Spec agent that adds no spec, so a Verified issue goes to Speccing and back.
const noSpec: TriageFn = async (...args) => args[5] as TriageResult;
// An Implementer that stops, so an issue that reaches To Implement ends in Implementation Failed.
const blocked: ImplementResult = {
  status: 'blocked',
  blocked_reason: 'the plan cannot work',
  problems: [],
  checks: [],
  found: [],
  paths: [],
  gitDir: '/nowhere',
};
const stops: ImplementFn = async () => blocked;
// The fake getAgent: the Spec agent for Verified, the Implementer for To Implement, the triage function for To Triage.
const agents = (triageFn: TriageFn, specFn: TriageFn = noSpec, implementFn: ImplementFn = stops) =>
  ((state: string) => ({
    askAgent: state === VERIFIED ? specFn : state === TO_IMPLEMENT ? implementFn : triageFn,
  })) as typeof getAgent;
const poll = (
  fake: ReturnType<typeof fakeOctokit>,
  triageFn: TriageFn,
  updateFn: UpdateFn = update,
  worktreeFn: WorktreeFn = worktree,
  specFn: TriageFn = noSpec,
  implementFn: ImplementFn = stops,
) => pollOnce(fake.octokit, updateFn, worktreeFn, quiet, agents(triageFn, specFn, implementFn));
const claim = (n: number): Call[] => [
  ['removeLabel', n, TO_TRIAGE],
  ['addLabels', n, TRIAGING],
];
const finish = (n: number, label: string): Call[] => [
  ['removeLabel', n, TRIAGING],
  ['addLabels', n, label],
];
// The label moves of the spec step, ending in the given label.
const specStep = (n: number, label: string): Call[] => [
  ['removeLabel', n, VERIFIED],
  ['addLabels', n, SPECCING],
  ['removeLabel', n, SPECCING],
  ['addLabels', n, label],
];
const comment = (n: number, body: string): Call => ['createComment', n, body];

const mediaFailures = [
  {
    url: 'https://www.loom.com/share/0123456789abcdef0123456789abcdef',
    reason: 'no video in the share page, the Loom may be private',
  },
];
const outside = { ...specced, spec: { ...specced.spec, changes: [{ file: 'k8s/x.yaml', note: 'n' }] } } as TriageResult;
const cases: [string, TriageFn, Call[], TriageFn?][] = [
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
    [comment(1, toComment(inBrowser, VERIFIED, 'abc')), ...finish(1, VERIFIED), ...specStep(1, VERIFIED)],
  ],
  [
    'verified root cause',
    async () => verified,
    [comment(1, toComment(verified, VERIFIED, 'abc')), ...finish(1, VERIFIED), ...specStep(1, VERIFIED)],
  ],
  [
    'verified root cause with a spec',
    async () => verified,
    [
      comment(1, toComment(verified, VERIFIED, 'abc')),
      ...finish(1, VERIFIED),
      ['removeLabel', 1, VERIFIED],
      ['addLabels', 1, SPECCING],
      comment(1, specComment(specced, 'abc')),
      ['removeLabel', 1, SPECCING],
      ['addLabels', 1, TO_IMPLEMENT],
      ['removeLabel', 1, TO_IMPLEMENT],
      ['addLabels', 1, IMPLEMENTING],
      comment(1, implementFailedComment(blocked)),
      ['removeLabel', 1, IMPLEMENTING],
      ['addLabels', 1, IMPLEMENTATION_FAILED],
    ],
    async () => specced,
  ],
  [
    'verified root cause whose spec changes a file outside the frontend',
    async () => verified,
    [
      comment(1, toComment(verified, VERIFIED, 'abc')),
      ...finish(1, VERIFIED),
      ['removeLabel', 1, VERIFIED],
      ['addLabels', 1, SPECCING],
      comment(1, specOutsideComment(outside)),
      ['removeLabel', 1, SPECCING],
      ['addLabels', 1, VERIFIED],
    ],
    async () => outside,
  ],
  [
    'verified root cause whose spec step fails',
    async () => verified,
    [comment(1, toComment(verified, VERIFIED, 'abc')), ...finish(1, VERIFIED), ...specStep(1, VERIFIED)],
    async () => {
      throw new Error('boom');
    },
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

for (const [name, triageFn, expected, specFn] of cases) {
  test(name, async () => {
    const fake = fakeOctokit([
      { number: 1, title: 't', body: null, html_url: 'u' },
      { number: 2, pull_request: {} },
    ]);
    await poll(fake, triageFn, update, worktree, specFn);
    assert.deepEqual(fake.calls, [...claim(1), ...expected]);
  });
}

test('the triage step end message carries the run usage', async () => {
  const { lines, logger } = capture();
  const fake = fakeOctokit([{ number: 1 }]);
  await pollOnce(
    fake.octokit,
    update,
    worktree,
    () => logger,
    agents(async () => result({ usage: '[m, 1 input tokens, 2 output tokens]' })),
  );
  assert.ok(lines.some((l) => l.message === 'end triage [m, 1 input tokens, 2 output tokens]'));
  assert.ok(lines.some((l) => l.message === 'end fetch comments'));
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

test('a failed Speccing label leaves the issue Verified', async () => {
  const fake = fakeOctokit([{ number: 1 }]);
  const addLabels = fake.rest.issues.addLabels;
  fake.rest.issues.addLabels = async (args: Args) => {
    if (args.labels?.[0] === SPECCING) throw new Error('github down');
    return addLabels(args);
  };
  let specs = 0;
  await poll(
    fake,
    async () => verified,
    update,
    worktree,
    async () => {
      specs++;
      return specced;
    },
  );
  assert.equal(specs, 0);
  assert.deepEqual(fake.calls.slice(-3), [
    ['removeLabel', 1, VERIFIED],
    ['removeLabel', 1, SPECCING],
    ['addLabels', 1, VERIFIED],
  ]);
});

test('a failed spec comment sends the issue back to Verified', async () => {
  const fake = fakeOctokit([{ number: 1 }]);
  const createComment = fake.rest.issues.createComment;
  fake.rest.issues.createComment = async (args: Args) => {
    if (args.body?.startsWith('<GENERATED_PLAN>')) throw new Error('github down');
    return createComment(args);
  };
  await poll(
    fake,
    async () => verified,
    update,
    worktree,
    async () => specced,
  );
  assert.deepEqual(fake.calls, [
    ...claim(1),
    comment(1, toComment(verified, VERIFIED, 'abc')),
    ...finish(1, VERIFIED),
    ...specStep(1, VERIFIED),
  ]);
});

test('the Spec agent runs only for a Verified issue, with the investigation result, before the worktree goes', async () => {
  const events: string[] = [];
  const worktreeFn: WorktreeFn = async () => ({
    dir: '/wt',
    url: 'https://wt',
    remove: async () => void events.push('remove'),
  });
  const specFn: TriageFn = async (dir, issue, sha, _logger, url, prior) => {
    events.push(`spec ${dir} ${issue.number} ${sha} ${url} ${prior === verified}`);
    throw new Error('boom');
  };
  await poll(fakeOctokit([{ number: 1 }]), async () => verified, update, worktreeFn, specFn);
  assert.deepEqual(events, ['spec /wt 1 abc https://wt true', 'remove']);
  events.length = 0;
  await poll(fakeOctokit([{ number: 1 }]), async () => unverified, update, worktreeFn, specFn);
  assert.deepEqual(events, ['remove']);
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
    ...specStep(3, VERIFIED),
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
    for (const [i, [name, triageFn, expected, specFn]] of cases.entries()) {
      const n = 100 + i; // writes off triages an issue once per process, so each case needs its own number
      const { lines, logger } = capture();
      const fake = fakeOctokit([{ number: n, title: 't', body: null, html_url: 'u' }]);
      await pollOnce(fake.octokit, update, worktree, () => logger, agents(triageFn, specFn));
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

// A repo like a matroid worktree: hooks in .husky, which the agent could write, and core.hooksPath pointing there. Each
// hook leaves a marker if it runs. Pushes to the matroid URL go to a local bare repo instead of GitHub.
async function hookedRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'triage-commit-'));
  const bare = join(dir, 'remote.git');
  const wt = join(dir, 'wt');
  await mkdir(join(wt, '.husky'), { recursive: true });
  const git = (...args: string[]) => run('git', ['-C', wt, ...args]);
  await run('git', ['init', '-q', '--bare', bare]);
  await git('init', '-q');
  await git('config', 'user.email', 't@example.com');
  await git('config', 'user.name', 't');
  await writeFile(join(wt, 'a.js'), '1');
  await writeFile(join(wt, 'b.js'), '1');
  await git('add', '.');
  await git('commit', '-qm', 'init');
  for (const hook of ['pre-commit', 'commit-msg', 'pre-push'])
    await writeFile(join(wt, '.husky', hook), `#!/bin/sh\ntouch "${dir}/${hook}-ran"\n`, { mode: 0o755 });
  await git('config', 'core.hooksPath', '.husky');
  await git('config', `url.${bare}.insteadOf`, 'https://github.com/matroid/matroid.git');
  await writeFile(join(wt, 'a.js'), '2');
  await writeFile(join(wt, 'b.js'), '2');
  await writeFile(join(wt, 'new.test.js'), 't');
  return { dir, wt, bare, gitDir: join(wt, '.git'), git };
}
// A gh on PATH that records how it was called, the body file and which attached files exist, then prints a PR URL. With
// GH_FAKE_FAIL it still prints the URL but exits 1, as gh does when an upload fails after the PR is created.
async function fakeGh() {
  const dir = await mkdtemp(join(tmpdir(), 'triage-gh-fake-'));
  await writeFile(
    join(dir, 'gh'),
    `#!/bin/sh
{ echo "token=$GH_TOKEN"; for a in "$@"; do echo "$a"; done; } > "${dir}/args"
cp body.md "${dir}/body.md"
for a in "$@"; do case "$a" in --attach=*) [ -f "\${a#--attach=}" ] && echo "\${a#--attach=}" >> "${dir}/attached";; esac; done
echo https://github.com/matroid/matroid/pull/9
[ -z "$GH_FAKE_FAIL" ]
`,
    { mode: 0o755 },
  );
  const read = (f: string) => readFile(join(dir, f), 'utf8').catch(() => '');
  return { dir, read };
}

const ranHooks = (dir: string) =>
  ['pre-commit', 'commit-msg', 'pre-push'].filter((h) => existsSync(join(dir, `${h}-ran`)));

test('commitFix commits only the given paths, with no hook', async () => {
  const repo = await hookedRepo();
  await commitFix(repo.gitDir, repo.wt, ['a.js', 'new.test.js'], 'Fix it\n\nFixes #1');
  assert.deepEqual(ranHooks(repo.dir), []);
  const { stdout: files } = await repo.git('show', '--name-only', '--format=%an <%ae>%n%s', 'HEAD');
  assert.equal(files.trim(), 'TriageBot <triagebot@users.noreply.github.com>\nFix it\n\na.js\nnew.test.js');
  // b.js was changed but not checked, so it stays out of the commit.
  assert.equal((await repo.git('status', '--porcelain', '--untracked-files=no')).stdout, ' M b.js\n');
});

const fixedIt: ImplementResult = {
  status: 'done',
  pr_title: 'Show the last row',
  pr_body: 'Loops to length.',
  problems: [],
  checks: ['`a.test.js` passes'],
  found: [],
  paths: ['a.js', 'new.test.js'],
  gitDir: '',
};
// The label and comment calls of an issue that is triaged, specced and handed to the Implementer.
const toImplement = (n: number): Call[] => [
  comment(n, toComment(verified, VERIFIED, 'abc')),
  ...finish(n, VERIFIED),
  ['removeLabel', n, VERIFIED],
  ['addLabels', n, SPECCING],
  comment(n, specComment(specced, 'abc')),
  ['removeLabel', n, SPECCING],
  ['addLabels', n, TO_IMPLEMENT],
  ['removeLabel', n, TO_IMPLEMENT],
  ['addLabels', n, IMPLEMENTING],
];

test('a fix that passes every check is committed, pushed and opened as a draft PR with its screenshots', async () => {
  const repo = await hookedRepo();
  const shots = join(repo.dir, 'shots');
  await mkdir(shots);
  await writeFile(join(shots, 'page-1.png'), 'png');
  await writeFile(join(shots, 'video-1.webm'), 'webm');
  const testing = {
    dir: shots,
    cases: [{ title: 'Last row shows', file: 'page-1.png' }, { title: 'Empty' }],
    video: 'video-1.webm',
  };
  const impl = { ...fixedIt, gitDir: repo.gitDir, testing };
  const fake = fakeOctokit([{ number: 1, title: 't', body: null, html_url: 'u' }]);
  const gh = await fakeGh();
  const env = {
    GITHUB_PAT: process.env.GITHUB_PAT,
    GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT,
    PATH: process.env.PATH,
  };
  process.env.GITHUB_PAT = 'test-token';
  process.env.GIT_TERMINAL_PROMPT = '0';
  process.env.PATH = `${gh.dir}:${process.env.PATH}`;
  try {
    const worktreeFn: WorktreeFn = async () => ({ dir: repo.wt, remove: async () => {} });
    await poll(
      fake,
      async () => verified,
      update,
      worktreeFn,
      async () => specced,
      async () => impl,
    );
  } finally {
    Object.assign(process.env, env);
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
  }
  assert.deepEqual(fake.calls, [
    ...claim(1),
    ...toImplement(1),
    comment(1, implementedComment(impl, 'https://github.com/matroid/matroid/pull/9')),
    ['removeLabel', 1, IMPLEMENTING],
    ['addLabels', 1, PR_OPENED],
  ]);
  assert.deepEqual(ranHooks(repo.dir), []);
  const { stdout } = await run('git', [
    '--git-dir',
    repo.bare,
    'show',
    '--name-only',
    '--format=%s%n%b',
    'triagebot/issue-1-abc',
  ]);
  assert.equal(stdout.replace(/\n+/g, '\n').trim(), 'Show the last row\nFixes #1\na.js\nnew.test.js');
  assert.deepEqual((await gh.read('args')).trim().split('\n'), [
    'token=test-token',
    'pr',
    'create',
    '--repo=matroid/matroid',
    '--draft',
    '--head=triagebot/issue-1-abc',
    '--base=master',
    '--title=Show the last row',
    '--body-file=body.md',
    '--attach=./page-1.png',
    '--attach=./video-1.webm',
  ]);
  // The body references the screenshot by the path it is attached with, relative to the body file.
  assert.equal(await gh.read('attached'), './page-1.png\n./video-1.webm\n');
  assert.ok((await gh.read('body.md')).includes('![Playwright run](./video-1.webm)'));
  assert.ok(
    (await gh.read('body.md')).includes(
      '| 1. Last row shows | ![case 1](./page-1.png) |\n| 2. Empty | No screenshot |',
    ),
  );
});

test('a PR that opens with a failed screenshot upload is still PR Opened', async () => {
  const repo = await hookedRepo();
  const impl = { ...fixedIt, gitDir: repo.gitDir, testing: { dir: repo.dir, cases: [] } };
  const fake = fakeOctokit([{ number: 1, title: 't', body: null, html_url: 'u' }]);
  const gh = await fakeGh();
  const env = { GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT, PATH: process.env.PATH, GH_FAKE_FAIL: undefined };
  process.env.GIT_TERMINAL_PROMPT = '0';
  process.env.PATH = `${gh.dir}:${process.env.PATH}`;
  process.env.GH_FAKE_FAIL = '1';
  try {
    const worktreeFn: WorktreeFn = async () => ({ dir: repo.wt, remove: async () => {} });
    await poll(
      fake,
      async () => verified,
      update,
      worktreeFn,
      async () => specced,
      async () => impl,
    );
  } finally {
    Object.assign(process.env, env);
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
  }
  assert.deepEqual(fake.calls.slice(-3), [
    comment(1, implementedComment(impl, 'https://github.com/matroid/matroid/pull/9')),
    ['removeLabel', 1, IMPLEMENTING],
    ['addLabels', 1, PR_OPENED],
  ]);
});

test('NO_WRITES commits but only logs the push and the PR', async () => {
  const repo = await hookedRepo();
  const { lines, logger } = capture();
  const fake = fakeOctokit([{ number: 300, title: 't', body: null, html_url: 'u' }]);
  process.env.NO_WRITES = '1';
  try {
    const worktreeFn: WorktreeFn = async () => ({ dir: repo.wt, remove: async () => {} });
    const impl = { ...fixedIt, gitDir: repo.gitDir };
    await pollOnce(
      fake.octokit,
      update,
      worktreeFn,
      () => logger,
      agents(
        async () => verified,
        async () => specced,
        async () => impl,
      ),
    );
  } finally {
    delete process.env.NO_WRITES;
  }
  assert.deepEqual(fake.calls, []);
  const would = lines.filter((l) => String(l.message).startsWith('NO_WRITES:')).map((l) => l.message);
  assert.deepEqual(would.slice(-5), [
    'NO_WRITES: would push triagebot/issue-300-abc',
    'NO_WRITES: would create pull request',
    'NO_WRITES: would comment',
    'NO_WRITES: would remove label TriageBot: Implementing',
    'NO_WRITES: would add label TriageBot: PR Opened',
  ]);
  assert.equal((await repo.git('log', '-1', '--format=%s')).stdout.trim(), 'Show the last row');
  assert.equal((await run('git', ['--git-dir', repo.bare, 'branch'])).stdout, '');
});

test('a fix that fails a check is not pushed and goes to Implementation Failed', async () => {
  const fake = fakeOctokit([{ number: 1, title: 't', body: null, html_url: 'u' }]);
  const impl = { ...fixedIt, problems: ['a.test.js did not pass in a bare run after the last edit'] };
  await poll(
    fake,
    async () => verified,
    update,
    worktree,
    async () => specced,
    async () => impl,
  );
  assert.deepEqual(fake.calls, [
    ...claim(1),
    ...toImplement(1),
    comment(1, implementFailedComment(impl)),
    ['removeLabel', 1, IMPLEMENTING],
    ['addLabels', 1, IMPLEMENTATION_FAILED],
  ]);
});

test('an Implementer that throws goes to Error with no PR', async () => {
  const fake = fakeOctokit([{ number: 1, title: 't', body: null, html_url: 'u' }]);
  const boom = async () => {
    throw new Error('boom');
  };
  await poll(
    fake,
    async () => verified,
    update,
    worktree,
    async () => specced,
    boom,
  );
  assert.deepEqual(fake.calls, [
    ...claim(1),
    ...toImplement(1),
    ['removeLabel', 1, IMPLEMENTING],
    ['addLabels', 1, ERROR],
  ]);
});

test('a fix that passed every check but could not be committed says so on the issue and goes to Error', async () => {
  const fake = fakeOctokit([{ number: 1, title: 't', body: null, html_url: 'u' }]);
  const worktreeFn: WorktreeFn = async () => ({ dir: tmpdir(), remove: async () => {} });
  // Done, but the git dir does not exist, so the commit fails.
  await poll(
    fake,
    async () => verified,
    update,
    worktreeFn,
    async () => specced,
    async () => ({ ...fixedIt, gitDir: '/nowhere' }),
  );
  const last = fake.calls.slice(-3);
  assert.deepEqual(fake.calls.slice(0, -3), [...claim(1), ...toImplement(1)]);
  assert.equal(last[0][0], 'createComment');
  assert.ok(
    String(last[0][2]).startsWith(
      'TriageBot implemented the fix plan above and every check held, but it could not open the PR: ',
    ),
  );
  assert.ok(String(last[0][2]).includes('`triagebot/issue-1-abc`'));
  assert.deepEqual(last.slice(1), [
    ['removeLabel', 1, IMPLEMENTING],
    ['addLabels', 1, ERROR],
  ]);
});

test('the Implementer gets the plan just posted, the same worktree and URL, before the worktree goes', async () => {
  const events: string[] = [];
  const worktreeFn: WorktreeFn = async () => ({
    dir: '/wt',
    url: 'https://wt',
    remove: async () => void events.push('remove'),
  });
  const implementFn: ImplementFn = async (dir, issue, sha, _logger, url) => {
    const last = issue.comments.at(-1);
    events.push(`implement ${dir} ${sha} ${url} ${last?.author} ${last?.body === specComment(specced, 'abc')}`);
    return blocked;
  };
  await poll(
    fakeOctokit([{ number: 1 }]),
    async () => verified,
    update,
    worktreeFn,
    async () => specced,
    implementFn,
  );
  assert.deepEqual(events, ['implement /wt abc https://wt TriageBot true', 'remove']);
  // No usable spec, no Implementer.
  events.length = 0;
  await poll(fakeOctokit([{ number: 1 }]), async () => verified, update, worktreeFn, noSpec, implementFn);
  assert.deepEqual(events, ['remove']);
});

// The eval passes an octokit whose paginate returns nothing, so the agent sees the issue without its comments.
test('handleIssue returns the label the issue ends in', async () => {
  const fake = fakeOctokit([]);
  const noComments = { rest: fake.rest, paginate: async () => [] } as unknown as GitHub;
  const issue = { number: 7, title: 't', body: 'b', html_url: 'u' };
  const rejected = result({ verdict: 'backend', fix_files: ['k8s/x.yaml'] });
  const table: [TriageFn, TriageFn, string][] = [
    [async () => rejected, noSpec, REJECTED],
    [async () => verified, noSpec, VERIFIED],
    [async () => verified, async () => specced, IMPLEMENTATION_FAILED],
  ];
  for (const [triageFn, specFn, label] of table) {
    let comments: unknown;
    const seen: TriageFn = async (...args) => {
      comments = args[1].comments;
      return triageFn(...args);
    };
    const end = await handleIssue(noComments, seen, specFn, stops, worktree, { issue, sha: 'abc' }, quiet);
    assert.equal(end, label);
    assert.deepEqual(comments, []);
  }
});

test('handleIssue returns PR Opened for a fix committed with writes off', async () => {
  const repo = await hookedRepo();
  const fake = fakeOctokit([]);
  const worktreeFn: WorktreeFn = async () => ({ dir: repo.wt, remove: async () => {} });
  const impl: ImplementFn = async () => ({ ...fixedIt, gitDir: repo.gitDir });
  const issue = { number: 301, title: 't', body: null, html_url: 'u' };
  process.env.NO_WRITES = '1';
  try {
    const end = await handleIssue(
      fake.octokit,
      async () => verified,
      async () => specced,
      impl,
      worktreeFn,
      { issue, sha: 'abc' },
      quiet,
    );
    assert.equal(end, PR_OPENED);
  } finally {
    delete process.env.NO_WRITES;
  }
});
