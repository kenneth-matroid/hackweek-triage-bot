import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { confineTo } from './agent.ts';
import { ERROR, ESCALATE, MISSING, TO_TRIAGE, TRIAGING, VERIFIED, pollOnce } from './github.ts';
import type { GitHub } from './github.ts';
import type { TriageFn, Verdict } from './types.ts';

type Args = { issue_number: number; labels?: string[]; body?: string; name?: string };
type Call = [string, number, string | undefined];

function fakeOctokit(issues: object[]) {
  const calls: Call[] = [];
  const rec = (name: string) => async (args: Args) => void calls.push([name, args.issue_number, args.labels?.[0] ?? args.body ?? args.name]);
  const removeLabel = async (args: Args) => {
    await rec('removeLabel')(args);
    if (args.name === TRIAGING && !calls.some(([n, i, l]) => n === 'addLabels' && i === args.issue_number && l === TRIAGING)) {
      throw Object.assign(new Error('Label does not exist'), { status: 404 });
    }
  };
  const rest = { issues: { listForRepo: 'list', listComments: 'comments', addLabels: rec('addLabels'), createComment: rec('createComment'), removeLabel } };
  const paginate = async (fn: string) => (fn === 'list' ? issues : [{ user: { login: 'u' }, body: 'more' }]);
  return { calls, rest, octokit: { rest, paginate } as unknown as GitHub };
}

const update = async () => ({ dir: '/clone', sha: 'abc' });
const claim = (n: number): Call[] => [['removeLabel', n, TO_TRIAGE], ['addLabels', n, TRIAGING]];
const finish = (n: number, label: string): Call[] => [['removeLabel', n, TRIAGING], ['addLabels', n, label]];

const cases: [string, TriageFn, Call[]][] = [
  ['escalate', async () => ({ verdict: 'escalate' as const }), finish(1, ESCALATE)],
  ['root cause', async () => ({ verdict: 'root_cause' as const, root_cause: 'off by one in a.js:3' }),
    [['createComment', 1, 'Root Cause Step: off by one in a.js:3\n\nChecked against commit abc.'], ...finish(1, VERIFIED)]],
  ['missing info', async () => ({ verdict: 'missing_info' as const, missing: '- steps to reproduce' }),
    [['createComment', 1, `Missing information:\n- steps to reproduce\n\nAdd these details, then relabel this issue "${TO_TRIAGE}" to triage it again.`], ...finish(1, MISSING)]],
  ['agent failure', async () => { throw new Error('boom'); }, finish(1, ERROR)],
  ['empty root cause', async () => ({ verdict: 'root_cause' as const, root_cause: ' ' }), finish(1, ERROR)],
];

for (const [name, triageFn, expected] of cases) {
  test(name, async () => {
    const fake = fakeOctokit([{ number: 1, title: 't', body: null, html_url: 'u' }, { number: 2, pull_request: {} }]);
    await pollOnce(fake.octokit, triageFn, update);
    assert.deepEqual(fake.calls, [...claim(1), ...expected]);
  });
}

test('the agent gets the issue, its comments and the clone', async () => {
  let seen: unknown;
  const fake = fakeOctokit([{ number: 1, title: 't', body: null, html_url: 'u' }]);
  await pollOnce(fake.octokit, async (...args) => { seen = args; return { verdict: 'escalate' }; }, update);
  assert.deepEqual(seen, ['/clone', { number: 1, title: 't', body: '', url: 'u', comments: [{ author: 'u', body: 'more' }] }]);
});

test('a failed Triaging label goes to Error', async () => {
  const fake = fakeOctokit([{ number: 1 }]);
  const addLabels = fake.rest.issues.addLabels;
  fake.rest.issues.addLabels = async (args: Args) => {
    if (args.labels?.[0] === TRIAGING) throw new Error('github down');
    return addLabels(args);
  };
  await pollOnce(fake.octokit, async () => ({ verdict: 'escalate' as const }), update);
  assert.deepEqual(fake.calls, [['removeLabel', 1, TO_TRIAGE], ...finish(1, ERROR)]);
});

test('a failed comment goes to Error and does not block the next issue', async () => {
  const fake = fakeOctokit([{ number: 1 }, { number: 3 }]);
  const createComment = fake.rest.issues.createComment;
  fake.rest.issues.createComment = async (args: Args) => {
    if (args.issue_number === 1) throw new Error('github down');
    return createComment(args);
  };
  await pollOnce(fake.octokit, async () => ({ verdict: 'root_cause' as const, root_cause: 'x' }), update);
  assert.deepEqual(fake.calls, [...claim(1), ...finish(1, ERROR), ...claim(3), ['createComment', 3, 'Root Cause Step: x\n\nChecked against commit abc.'], ...finish(3, VERIFIED)]);
});

test('a failed clone update leaves issues in To Triage', async () => {
  const fake = fakeOctokit([{ number: 1 }]);
  await pollOnce(fake.octokit, async () => ({ verdict: 'escalate' }), async () => { throw new Error('fetch failed'); });
  assert.deepEqual(fake.calls, []);
});

test('confineTo keeps tools inside the clone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'confine-'));
  await writeFile(join(root, 'a.js'), '');
  await symlink('/etc/hostname', join(root, 'link'));
  const hook = confineTo(root);
  const signal = new AbortController().signal;
  const denied = async (tool_name: string, tool_input: object) => {
    const out = await hook({ hook_event_name: 'PreToolUse', tool_name, tool_input } as never, undefined, { signal });
    return 'hookSpecificOutput' in out && out.hookSpecificOutput?.hookEventName === 'PreToolUse' && out.hookSpecificOutput.permissionDecision === 'deny';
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
});
