import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { createLogger, format, transports } from 'winston';
import { ERROR, ESCALATE, MISSING, TO_TRIAGE, TRIAGING, VERIFIED, confineTo, getNextState, logModelBlocks, runUsage, toMessage } from './agent.ts';
import { pollOnce } from './github.ts';
import type { GitHub } from './github.ts';
import { issueLogger, log, step } from './log.ts';
import type { TriageFn, UpdateFn } from './types.ts';

log.silent = true;
const quiet = () => createLogger({ silent: true });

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
const poll = (fake: ReturnType<typeof fakeOctokit>, triageFn: TriageFn, updateFn: UpdateFn = update) => pollOnce(fake.octokit, triageFn, updateFn, quiet);
const claim = (n: number): Call[] => [['removeLabel', n, TO_TRIAGE], ['addLabels', n, TRIAGING]];
const finish = (n: number, label: string): Call[] => [['removeLabel', n, TRIAGING], ['addLabels', n, label]];

// Comment posting is turned off, so no case expects createComment.
const cases: [string, TriageFn, Call[]][] = [
  ['escalate', async () => ({ verdict: 'escalate', message: '' }), finish(1, ESCALATE)],
  ['root cause', async () => ({ verdict: 'root_cause', message: 'Root Cause Step: x' }), finish(1, VERIFIED)],
  ['missing info', async () => ({ verdict: 'missing_info', message: 'Missing information: x' }), finish(1, MISSING)],
  ['agent failure', async () => { throw new Error('boom'); }, finish(1, ERROR)],
  ['empty root cause', async () => ({ verdict: 'root_cause', message: ' ' }), finish(1, ERROR)],
];

for (const [name, triageFn, expected] of cases) {
  test(name, async () => {
    const fake = fakeOctokit([{ number: 1, title: 't', body: null, html_url: 'u' }, { number: 2, pull_request: {} }]);
    await poll(fake, triageFn);
    assert.deepEqual(fake.calls, [...claim(1), ...expected]);
  });
}

test('getNextState', () => {
  const table: [string, string | undefined, string | undefined, string][] = [
    [TO_TRIAGE, undefined, undefined, TRIAGING],
    [TRIAGING, 'escalate', '', ESCALATE],
    [TRIAGING, 'root_cause', 'why', VERIFIED],
    [TRIAGING, 'root_cause', ' ', ERROR],
    [TRIAGING, 'missing_info', 'what', MISSING],
    [TRIAGING, 'missing_info', '', ERROR],
    [TRIAGING, 'nonsense', 'x', ERROR],
    [TRIAGING, undefined, undefined, ERROR],
    [VERIFIED, 'root_cause', 'why', ERROR],
  ];
  for (const [current, verdict, message, next] of table) assert.equal(getNextState(current, verdict, message), next, `${current} ${verdict} ${message}`);
});

test('toMessage writes the comments', () => {
  assert.deepEqual(toMessage({ verdict: 'root_cause', root_cause: ' off by one in a.js:3 ' }, 'abc'),
    { verdict: 'root_cause', message: 'Root Cause Step: off by one in a.js:3\n\nChecked against commit abc.' });
  assert.deepEqual(toMessage({ verdict: 'missing_info', missing: '- steps to reproduce' }, 'abc'),
    { verdict: 'missing_info', message: `Missing information:\n- steps to reproduce\n\nAdd these details, then relabel this issue "${TO_TRIAGE}" to triage it again.` });
  assert.deepEqual(toMessage({ verdict: 'escalate' }, 'abc'), { verdict: 'escalate', message: '' });
  assert.deepEqual(toMessage({ verdict: 'root_cause', root_cause: ' ' }, 'abc'), { verdict: 'root_cause', message: '' });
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
  const lines = (await readFile(join(dir, '7.log'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.issue, l.message]), [[7, 'start first'], [7, 'end first'], [7, 'start second'], [7, 'end second']]);
  assert.equal(typeof lines[1].ms, 'number');
});

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({ write(chunk, _, done) { lines.push(JSON.parse(String(chunk))); done(); } });
  return { lines, logger: createLogger({ format: format.json(), transports: [new transports.Stream({ stream })] }) };
}

test('model output logs under <model>:<block type> with its tokens and model', () => {
  const { lines, logger } = capture();
  logModelBlocks(logger, {
    model: 'm',
    content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Read', input: { file_path: 'a.js' } }],
    usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 5, output_tokens: 7 },
  });
  const tag = '[m, 105 input tokens, 7 output tokens]';
  assert.deepEqual(lines.map((l) => [l.logger, l.message]), [['m:thinking', `hmm ${tag}`], ['m:text', `hi ${tag}`], ['m:tool_use', `Read {"file_path":"a.js"} ${tag}`]]);
});

test('runUsage tags each model the run used', () => {
  assert.equal(runUsage({ a: { inputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 3, outputTokens: 4 }, b: { inputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 6 } }),
    '[a, 6 input tokens, 4 output tokens] [b, 5 input tokens, 6 output tokens]');
});

test('the triage step end message carries the run usage', async () => {
  const { lines, logger } = capture();
  const fake = fakeOctokit([{ number: 1 }]);
  await pollOnce(fake.octokit, async () => ({ verdict: 'escalate', message: '', usage: '[m, 1 input tokens, 2 output tokens]' }), update, () => logger);
  assert.ok(lines.some((l) => l.message === 'end triage [m, 1 input tokens, 2 output tokens]'));
  assert.ok(lines.some((l) => l.message === 'end fetch comments'));
});

test('the agent gets the issue, its comments, the clone and the commit', async () => {
  let seen: unknown;
  const fake = fakeOctokit([{ number: 1, title: 't', body: null, html_url: 'u' }]);
  await poll(fake, async (...args) => { seen = args.slice(0, 3); return { verdict: 'escalate', message: '' }; });
  assert.deepEqual(seen,['/clone', { number: 1, title: 't', body: '', url: 'u', comments: [{ author: 'u', body: 'more' }] }, 'abc']);
});

test('a failed Triaging label goes to Error', async () => {
  const fake = fakeOctokit([{ number: 1 }]);
  const addLabels = fake.rest.issues.addLabels;
  fake.rest.issues.addLabels = async (args: Args) => {
    if (args.labels?.[0] === TRIAGING) throw new Error('github down');
    return addLabels(args);
  };
  await poll(fake, async () => ({ verdict: 'escalate', message: '' }));
  assert.deepEqual(fake.calls, [['removeLabel', 1, TO_TRIAGE], ...finish(1, ERROR)]);
});

test('a failed outcome label does not block the next issue', async () => {
  const fake = fakeOctokit([{ number: 1 }, { number: 3 }]);
  const addLabels = fake.rest.issues.addLabels;
  fake.rest.issues.addLabels = async (args: Args) => {
    if (args.issue_number === 1 && args.labels?.[0] === VERIFIED) throw new Error('github down');
    return addLabels(args);
  };
  await poll(fake, async () => ({ verdict: 'root_cause', message: 'x' }));
  assert.deepEqual(fake.calls, [...claim(1), ['removeLabel', 1, TRIAGING], ...claim(3), ...finish(3, VERIFIED)]);
});

test('a failed clone update leaves issues in To Triage', async () => {
  const fake = fakeOctokit([{ number: 1 }]);
  await poll(fake, async () => ({ verdict: 'escalate', message: '' }), async () => { throw new Error('fetch failed'); });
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
