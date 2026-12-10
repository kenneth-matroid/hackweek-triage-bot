import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CANT_REPRO,
  ERROR,
  ESCALATE,
  MISSING,
  mediaErrorComment,
  NOT_IN_CODE,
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
import { pollOnce } from './github.ts';
import { log } from './log.ts';
import { MediaError } from './media.ts';
import { capture, decide, inBrowser, notInCode, quiet, result, specced, verified } from './testing.ts';
import type { TriageFn, TriageResult, UpdateFn, WorktreeFn } from './types.ts';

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
// The fake getAgent: the Spec agent for Verified, the triage function for To Triage.
const agents =
  (triageFn: TriageFn, specFn: TriageFn = noSpec) =>
  (state: string) => ({ askAgent: state === VERIFIED ? specFn : triageFn });
const poll = (
  fake: ReturnType<typeof fakeOctokit>,
  triageFn: TriageFn,
  updateFn: UpdateFn = update,
  worktreeFn: WorktreeFn = worktree,
  specFn: TriageFn = noSpec,
) => pollOnce(fake.octokit, updateFn, worktreeFn, quiet, agents(triageFn, specFn));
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
    () => ({ askAgent: async () => result({ usage: '[m, 1 input tokens, 2 output tokens]' }) }),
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
