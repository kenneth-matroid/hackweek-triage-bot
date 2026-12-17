import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { HookCallback, PreToolUseHookInput, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from 'winston';
import { BROWSER_TOOLS, confineBrowser, openBrowser, verifyBrowserRepro } from '../browser.ts';
import { logModelBlocks, runUsage, step } from '../log.ts';
import type { Block } from '../media.ts';
import { collectMedia, interleave, mergeText } from '../media.ts';
import type {
  BrowserCall,
  Confidence,
  Issue,
  Media,
  Repro,
  Run,
  TriageResult,
  Verdict,
  VerdictName,
} from '../types.ts';
import { Agent, CONFIDENCES, VERDICTS } from '../types.ts';

// ponytail: 30 minutes is a guess for a run that also drives the browser. Tune it from the issue logs.
const TIMEOUT_MS = 30 * 60_000;

// The only commands the agent may run. Each takes the test file to run.
export const TEST_COMMANDS = [
  'yarn jest --forceExit --silent',
  'yarn workspace @matroid/common test',
  'yarn workspace @matroid/lib test',
  'yarn workspace @matroid/models test',
  'yarn test-controller-one-ts',
];

// Runs every matroid-web test that imports one of the given files. The Implementer runs it before and after its change
// to catch a test the change breaks elsewhere. The summary reporter and no stack traces keep the output under the SDK's
// cut for a failing Bash result (about 10 KB). ponytail: many failures still get cut; add a JSON reporter file if so.
export const RELATED_TESTS = 'yarn jest --forceExit --silent --reporters=summary --noStackTrace --findRelatedTests';

// ponytail: the sandbox cannot reach Mongo yet, so controller tests fail in their setup, verifyRepro rejects that,
// and routes/src issues end in can't repro. Point this at a bridge the sandbox can reach once one works.
export const TEST_MONGO_URI = 'mongodb://localhost:27017/triage_controller_test?directConnection=true';

// The only variables the agent gets. Its test commands inherit them and can print them, so the rest of the bot's
// environment (GitHub, AWS, CircleCI, Docker Hub, matroid client secrets) stays out. The Anthropic ones run the agent
// itself, so a test can still print ANTHROPIC_API_KEY; a Claude login needs only HOME.
const AGENT_ENV = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CONFIG_DIR',
  // Set to 1 or true in the bot's environment to run both agents without Claude's auto memory.
  'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
];

export function agentEnv(from: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(AGENT_ENV.flatMap((k) => (from[k] === undefined ? [] : [[k, from[k]]])));
}

const run = promisify(execFile);

// Turns a path the agent gave into one relative to the worktree root, or undefined if it leaves the worktree.
export function repoPath(root: string, path: string): string | undefined {
  const rel = posix.normalize((isAbsolute(path) ? relative(root, path) : path).replaceAll('\\', '/'));
  return rel === '.' || rel.startsWith('../') || rel === '..' || isAbsolute(rel) ? undefined : rel;
}

// Frontend source the bot will attempt: code under each workspace's src, and code and stylesheets under public.
// A fix touching anything else is rejected.
export function isFrontendPath(path: string) {
  const p = path.replace(/^\.\//, '');
  return (
    !path.split('/').includes('..') &&
    (/^(routes|matroid-web|common|lib|models|types)\/src\/.+\.(js|ts|jsx|tsx)$/.test(p) ||
      /^public\/.+\.(js|ts|jsx|tsx|scss|css)$/.test(p))
  );
}

// Where a reproduction test may live: frontend source, or the controller tests that cover routes/src.
export function isReproPath(path: string) {
  return isFrontendPath(path) || /^test\/controller\/.+\.(js|ts)$/.test(path.replace(/^\.\//, ''));
}

// A failure in test setup says nothing about the bug, so it never counts as a reproduction.
export const SETUP_FAILURE =
  /Test suite failed to run|"(before|after) (all|each)" hook|Timeout of \d+ms exceeded|Exceeded timeout of \d+ ?ms|Cannot find module|SyntaxError/;
// jest prints "Tests: 1 failed", mocha prints "1 failing".
export const TEST_FAILURE = /Tests:\s+\d+ failed|\b\d+ failing\b/;

// Decides from the agent's own test runs whether it reproduced the bug: the last run of its test must have failed,
// and failed in a test, not in setup. The model's claim of high confidence is not enough.
// The last run of the test at path, by one of TEST_COMMANDS with nothing before or after it. A wrapper or a pipe
// (timeout, | tail) changes the exit status the bot reads, so such a run never counts.
export function lastBareRun<R extends Run>(runs: R[], path: string): R | undefined {
  const [top, ...rest] = path.replace(/^\.\//, '').split('/');
  // A workspace command takes the path relative to its own workspace, such as src/a.test.ts for common/src/a.test.ts,
  // and runs no other workspace's file. The rest take the path from the repository root.
  const forms = TEST_COMMANDS.flatMap((c) => {
    const ws = c.match(/^yarn workspace @matroid\/(\w+) test$/)?.[1];
    if (!ws) return [`${c} ${[top, ...rest].join('/')}`];
    return ws === top ? [`${c} ${rest.join('/')}`] : [];
  });
  return runs.findLast((r) => forms.includes(r.command.trim()));
}

export function verifyRepro(runs: Run[], reproTest: string | undefined): Repro {
  if (!reproTest || !isReproPath(reproTest))
    return { verified: false, reason: 'no reproduction test in the frontend source or controller tests' };
  const run = lastBareRun(runs, reproTest);
  if (!run) return { verified: false, reason: `the bot found no bare test command run of ${reproTest}` };
  const failure = run.output.slice(-1500);
  if (!run.isError) return { verified: false, reason: `${reproTest} passed`, failure };
  if (SETUP_FAILURE.test(run.output))
    return { verified: false, reason: `${reproTest} failed in test setup, not in a test`, failure };
  if (!TEST_FAILURE.test(run.output))
    return { verified: false, reason: `${reproTest} exited with an error but reported no failing test`, failure };
  return { verified: true, reason: `${reproTest} fails on this commit`, failure };
}

// Compares git status before and after the agent ran. The agent may only add files, and its test must be one of them,
// so a test that already existed or a change to existing code cannot pass as a reproduction. Empty when the tree is fine.
export function treeProblem(before: string, after: string, reproTest: string | undefined): string {
  const seen = new Set(before.split('\n'));
  const changes = after.split('\n').filter((l) => l && !seen.has(l));
  const changed = changes.filter((l) => !l.startsWith('?? ')).map((l) => l.slice(3));
  if (changed.length) return `the agent changed existing files: ${changed.join(', ')}`;
  if (reproTest && !changes.includes(`?? ${reproTest}`)) return `${reproTest} is not a file the agent added`;
  return '';
}

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { enum: [...VERDICTS] },
    root_cause: { type: 'string' },
    not_in_code: { type: 'string' },
    escalate: { type: 'string' },
    browser_steps: { type: 'string' },
    browser_evidence: { type: 'string' },
    missing: { type: 'string' },
    confidence: { enum: [...CONFIDENCES] },
    repro_test: { type: 'string' },
    fix_files: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict'],
  additionalProperties: false,
};

// Built server code that nodemon in the worktree stack runs, outside the sandbox. dist is gitignored, so no check of
// the tree after the run would see a change there.
const STACK_DIST = ['routes', 'common', 'models', 'lib'].map((ws) => `${ws}/dist`);

// The SDK sandbox for the agent's commands in the worktree at root. It denies writes to .git, to STACK_DIST and to the
// root node_modules and each workspace's own, all hardlinked into the clone. Any command it runs is approved.
export const sandbox = (root: string) => ({
  enabled: true,
  autoAllowBashIfSandboxed: true,
  allowUnsandboxedCommands: false,
  filesystem: {
    denyRead: ['/'],
    allowRead: [
      root,
      '/usr',
      '/bin',
      '/lib',
      '/lib64',
      '/etc',
      dirname(dirname(process.execPath)),
      join(homedir(), '.npm-global'),
    ],
    denyWrite: [
      ...['.', ...readdirSync(root)].map((d) => join(root, d, 'node_modules')).filter(existsSync),
      ...STACK_DIST.map((d) => join(root, d)),
      join(root, '.git'),
    ],
  },
});

// Resolves links in the longest part of the path that exists, so a file Write is about to create is checked too.
async function realpathExisting(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) throw new Error('no existing ancestor');
    return join(await realpathExisting(parent), basename(path));
  }
}

// A test run the bot can count: one of TEST_COMMANDS and one path, with nothing before or after it. Built from
// TEST_COMMANDS, so adding a command stays a one-line change. The path class leaves out whitespace and every shell
// metacharacter, and the path may not start with a dash (a flag) or hold "..". lastBareRun still decides which runs
// count; this only tells apart runs that never can.
export const BARE_TEST = new RegExp(
  `^(${TEST_COMMANDS.map((c) => c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')}) (?!-)(?!.*\\.\\.)[\\w@./+-]+$`,
);
// RELATED_TESTS with one or more paths and nothing else.
export const RELATED_TEST = new RegExp(`^${RELATED_TESTS.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}( [\\w@./+-]+)+$`);
// A command that runs tests, or mentions a runner. A plain grep for "jest" is caught too; the Grep tool covers that.
const RUNS_TESTS = /\bjest\b|\bmocha\b|\btest-controller|\byarn( workspace \S+)? test\b/;
const NOT_BARE =
  'Run a test as one of these commands with one test path and nothing else: `yarn jest --forceExit --silent <path>`, ' +
  '`yarn workspace @matroid/<common|lib|models> test <path>`, `yarn test-controller-one-ts <path>`. No pipe, ' +
  'redirect, cd, timeout, other flag or second command. The bot reads the exit status of that exact command and ignores ' +
  'any other run.';
// git, or a path into .git. The sandbox mounts the main repo's .git for a worktree, so git shows every branch's
// history. The live bot wants git log and blame; the eval sets DENY_GIT=1, since later branches hold the fixes. Read on
// each call so tests can set it.
const GIT = /\bgit\b/;
const denyGit = () => ['1', 'true'].includes(process.env.DENY_GIT ?? '');
const NO_GIT =
  'git is not available: work from the code at this commit with Read, Grep and Glob. Do not run git or name .git in a ' +
  'command, not even to exclude it from a search.';

// Denies any Read, Grep, Glob, Write or Edit that reaches outside the worktree, and any Write or Edit into a node_modules at
// any depth, whose files are hardlinks into the clone, into .git or into STACK_DIST. With canWrite, a Write or Edit must
// also pass it, given the path relative to the worktree root. allowedTools alone approves every path. The sandbox
// approves any Bash command (autoAllowBashIfSandboxed); this denies only a test run that is not bare (BARE_TEST),
// which the bot would throw away, and with DENY_GIT on, git. That stops casual use, not a script.
export function confineTo(root: string, canWrite?: (path: string) => boolean): HookCallback {
  const deny = (reason: string) => ({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse' as const,
      permissionDecision: 'deny' as const,
      permissionDecisionReason: reason,
    },
  });
  const escapes = (glob: unknown) =>
    typeof glob === 'string' && (isAbsolute(glob) || glob.split(/[\\/]/).includes('..'));
  return async (hookInput) => {
    const { tool_name, tool_input } = hookInput as PreToolUseHookInput;
    // TODO: consider hiding test results aside from result if context becomes an issue
    if (tool_name === 'Bash') {
      const command = String((tool_input as { command?: unknown } | undefined)?.command ?? '').trim();
      if (BARE_TEST.test(command) || RELATED_TEST.test(command)) return {};
      if (denyGit() && GIT.test(command)) return deny(NO_GIT);
      return RUNS_TESTS.test(command) ? deny(NOT_BARE) : {};
    }
    const input = (tool_input ?? {}) as { file_path?: unknown; path?: unknown; glob?: unknown; pattern?: unknown };
    // Grep's pattern is a regex, so only Glob's pattern and Grep's glob filter are checked as paths.
    if (escapes(input.glob) || (tool_name === 'Glob' && escapes(input.pattern)))
      return deny('glob must stay inside the repository');
    const target = input.file_path ?? input.path;
    if (target === undefined) return {};
    const rel = relative(root, await realpathExisting(resolve(root, String(target))));
    if (rel.startsWith('..') || isAbsolute(rel)) return deny('path is outside the repository');
    const parts = rel.split(/[\\/]/);
    // Every node_modules, the root's and each workspace's, is hardlinked into the clone. .git decides which git config
    // the bot's own git commands read.
    const kept = parts.includes('node_modules') ? 'node_modules' : parts[0] === '.git' ? '.git' : '';
    if (tool_name !== 'Write' && tool_name !== 'Edit') return {};
    if (kept) return deny(`${kept} is not the agent's to write`);
    if (STACK_DIST.some((d) => rel === d || rel.startsWith(`${d}/`)))
      return deny(`${rel} is built output the worktree stack runs`);
    if (canWrite && !canWrite(rel)) return deny(`${rel} is not a file you may change`);
    return {};
  };
}

// What each confidence means. A Record over Confidence, so a confidence added to CONFIDENCES without its text fails tsc.
const confidencePrompts = (browser: boolean): Record<Confidence, string> => ({
  high: `you reproduced the bug on this commit with a failing unit test${browser ? ', in the browser, or both' : ''}.`,
  medium: 'you found the lines that cause the bug but did not reproduce it.',
  low: 'you have a plausible cause and nothing that confirms it.',
});

// When to return each verdict. A Record over VerdictName, so a verdict added to VERDICTS without its text fails tsc.
const verdictPrompts = (browser: boolean): Record<VerdictName, string> => ({
  backend: 'a fix needs a file outside the frontend source above. Put the files in fix_files and stop.',
  missing_info:
    'the issue lacks something you need to find the cause or to tell which code it means, such as steps to ' +
    'reproduce, the error message or where it happens. Put what the reporter should add in missing, as a short ' +
    'list. Do not ask for a screenshot or recording the issue already has. If you find no plausible cause, this is ' +
    'the verdict: say what would point you to it.',
  not_in_code:
    'the code shows the reported behavior cannot happen on this commit: the feature does not exist, or the code ' +
    'already handles the case. Put what the code does instead in not_in_code, with file paths and line numbers.',
  escalate:
    'the issue asks for a decision only a person can make: an open or scoping question ("should we...?"), a ' +
    'product or permission decision, new infrastructure or a service rework, or any version upgrade. Put why in ' +
    'escalate. Do not escalate a bug, even one whose fix might grow: reproduce it.',
  root_cause: `otherwise, with the root cause in root_cause (file paths and line numbers) and an honest confidence:
${CONFIDENCES.map((c) => `    - "${c}": ${confidencePrompts(browser)[c]}`).join('\n')}
    The root cause is why the bad value exists, not only the line that fails on it. When a lookup returns undefined or
    the wrong value, find where that collection is written and check that its keys match how this code reads it.
    If confidence is not "high", say in root_cause which part is inferred. The bot checks each reproduction against
    your own tool calls, and an issue where none holds is labelled "can't repro".`,
});

// The verdict list of the prompt, in VERDICTS order.
export const verdictSection = (browser: boolean) =>
  VERDICTS.map((v) => `  - "${v}": ${verdictPrompts(browser)[v]}`).join('\n');

// The rules for an agent's browser on the worktree stack at url. The Implementer's prompt has them too.
export const browserRules = (url: string, issue: number) => `  - Open only ${url}. Other origins are blocked.
  - To classify or upload an image, use browser_file_upload with a media file from this worktree, such as
    matroid-node/test/test-files/dog.jpg. Other files are blocked.
  - Work from browser_snapshot, not screenshots. Use browser_find on list pages instead of a full snapshot.
  - Take test data from the UI. Do not guess ids or URLs you have not seen on a page.
  - The stack shares its database with other people. Only look, or create new objects whose names start with
    "triagebot-${issue}". Never edit or delete anything you did not create.
  - Read browser_console_messages (level "error") and browser_network_requests (filtered by the /api/ path) without a
    filename, so the output comes back to you.
  - If a page load fails right after a blocked one, retry it once.`;

// The browser section of the prompt, for an agent that has the worktree stack at url.
const browserPrompt = (url: string, issue: number) => `
  This commit's web app runs at ${url}, and the browser is already signed in. Reproduce there with the
  mcp__playwright__browser_* tools when the bug is something a user sees in the app. Do both a unit test and the
  browser when both apply.
${browserRules(url, issue)}
  - Put the steps you took in browser_steps. Put in browser_evidence one string copied exactly from a browser result
    that shows the bug and would not be there if it were fixed, such as a console error, a failed request line or
    the wrong text on the page. Never use text you typed. When browser_hover or browser_click fails because another
    element covers the target, copy the error's "... intercepts pointer events" line. No other error result counts. A
    bug that shows only visually, with no text to quote, does not count as reproduced in the browser.
`;

// Root causes an issue. Asks an agent, confined to the worktree at dir, for a verdict, then checks its reproduction
// from the test runs and browser calls it made. The agent never talks to GitHub. The issue's images, videos and Looms
// are fetched by bot code with GITHUB_PAT and go into the prompt where their links were. With url, the worktree
// stack, and a QA account, the bot signs in and the agent gets a browser confined to that origin. agentEnv keeps
// PLAYWRIGHT_* out of the agent's environment.
export class InvestigationAgent extends Agent {
  async askAgent(dir: string, issue: Issue, sha: string, logger: Logger, url?: string): Promise<TriageResult> {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const root = await realpath(dir);
    const { GITHUB_PAT } = process.env;
    // A failed attachment throws a MediaError before the agent runs, and handleIssue reports it on the issue. Without a
    // token, as in some experiment runs, there is no media.
    const media: Media = GITHUB_PAT
      ? await step(logger, 'fetch media', () => collectMedia(issue, GITHUB_PAT, logger))
      : new Map();
    // The agent gets a browser only with the worktree stack and a QA account to sign in with.
    // ponytail: a failed git command between here and the try leaves the session file in its temp dir.
    const opened = url ? await openBrowser(url, issue.number, logger) : undefined;
    const browser = opened?.origin;
    const server = opened?.server;
    const prompt = `Root cause the GitHub issue below against the repository in the current directory, a matroid worktree at commit ${sha}.

  First work out which files a fix would change and list them in fix_files, relative to the repository root.
  The bot only handles fixes to .js, .ts, .jsx and .tsx files under routes/src, matroid-web/src, common/src,
  lib/src, models/src and types/src, and to .js, .ts, .jsx, .tsx, .scss and .css files under public.

  Then pick one verdict:
${verdictSection(!!browser)}

  To reproduce with a unit test, when the bug is in code a test can reach, write one new test file with the Write
  tool, next to the code it tests (for routes/src, under test/controller/), and run only that file with one of these commands, passing the path:
  - matroid-web/src: yarn jest --forceExit --silent <path from the repository root>
  - common/src, lib/src, models/src: yarn workspace @matroid/<common|lib|models> test <path from the workspace>
  - routes/src: yarn test-controller-one-ts <path from the repository root>
  Run it from the repository root exactly in that form, with nothing before or after it: no cd, timeout, pipe or
  redirect. Any other way of running a test is denied. The bot reads the exit status of that exact command and ignores any other run. It counts only if it fails
  on an assertion: a failure in test setup (a hook, a timeout, a missing module) does not count. Put its path in
  repro_test.
${browser ? browserPrompt(browser, issue.number) : ''}
  Do not change existing files and do not fix the bug.
${
  media.size
    ? `
  Images and video frames attached to the issue appear in place of their link, after a marker such as
  [attachment 1: ...]. Use them for the steps to reproduce and for what the reporter saw on screen.
`
    : ''
}
  <issue number="${issue.number}" url="${issue.url}">
  <title>${issue.title}</title>
  <body>
  `;
    // The issue text with each attachment's images where its link was. With no images this is one text block, sent
    // as a plain string as before.
    const numbers = new Map<string, number>();
    const text = (t: string): Block => ({ type: 'text', text: t });
    const content = mergeText([
      text(prompt),
      ...interleave(issue.body, media, numbers),
      text('\n  </body>\n  <comments>\n  '),
      ...issue.comments.flatMap((c, i) => [
        text(`${i ? '\n' : ''}<comment author="${c.author}">\n`),
        ...interleave(c.body, media, numbers),
        text('\n</comment>'),
      ]),
      text('\n  </comments>\n  </issue>'),
    ]);
    logger.info('prompt', { images: content.filter((b) => b.type === 'image').length, attachments: numbers.size });
    async function* oneMessage(): AsyncIterable<SDKUserMessage> {
      yield {
        type: 'user',
        message: { role: 'user', content: content as SDKUserMessage['message']['content'] },
        parent_tool_use_id: null,
      };
    }
    const input = content.length === 1 && content[0].type === 'text' ? content[0].text : oneMessage();

    // The bot reads the tree with this git dir afterwards, never with the worktree's .git file, which the agent could replace.
    const gitDir = (await run('git', ['-C', root, 'rev-parse', '--absolute-git-dir'])).stdout.trim();
    const status = async () =>
      (
        await run(
          'git',
          [`--git-dir=${gitDir}`, `--work-tree=${root}`, 'status', '--porcelain', '--untracked-files=all'],
          { maxBuffer: 64 * 1024 * 1024 },
        )
      ).stdout;
    const before = await status();
    const runs: Run[] = [];
    const browserCalls: BrowserCall[] = [];
    // The Bash and browser calls the agent made, by tool use id, until their results come back.
    const calls = new Map<string, { tool: string; input: Record<string, unknown> }>();
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), TIMEOUT_MS);
    try {
      for await (const msg of query({
        prompt: input,
        options: {
          cwd: root,
          env: {
            ...agentEnv(process.env),
            TEST_MONGO_URI,
            BASH_DEFAULT_TIMEOUT_MS: '600000',
            BASH_MAX_TIMEOUT_MS: '600000',
          },
          model: 'claude-opus-5-5',
          // Adaptive thinking is the default, but its text can be omitted. Summarized returns it so we can log it.
          thinking: { type: 'adaptive', display: 'summarized' },
          tools: ['Read', 'Grep', 'Glob', 'Write', 'Bash'],
          allowedTools: [
            'Read',
            'Grep',
            'Glob',
            'Write',
            ...TEST_COMMANDS.map((c) => `Bash(${c} *)`),
            ...(server ? BROWSER_TOOLS : []),
          ],
          // Without this the claude.ai connectors load even with no settings, about 120 tools the agent never needs.
          strictMcpConfig: true,
          mcpServers: server ? { playwright: server } : {},
          permissionMode: 'dontAsk',
          settingSources: [],
          maxTurns: 100,
          abortController,
          // These two settings and confineTo keep Read, Grep, Glob and Write inside the worktree.
          settings: {
            permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true },
          },
          // The sandbox confines the test commands: no network, writes only in the worktree outside node_modules, reads
          // only the worktree and what the shell, Node and yarn need. Needs bubblewrap and socat on Linux, or every run fails.
          // ponytail: the Node and yarn paths are this machine's; move them to config if the bot runs elsewhere.
          sandbox: sandbox(root),
          hooks: {
            PreToolUse: [
              { hooks: [confineTo(root)], onFailure: 'block' },
              ...(browser ? [{ hooks: [confineBrowser(browser, root)], onFailure: 'block' as const }] : []),
            ],
          },
          outputFormat: { type: 'json_schema', schema: VERDICT_SCHEMA },
        },
      })) {
        if (msg.type === 'assistant') {
          logModelBlocks(logger, msg.message);
          for (const b of msg.message.content)
            if (b.type === 'tool_use' && (b.name === 'Bash' || b.name.startsWith('mcp__playwright__')))
              calls.set(b.id, { tool: b.name, input: (b.input ?? {}) as Record<string, unknown> });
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
            if (call?.tool === 'Bash') runs.push({ command: String(call.input.command ?? ''), output, isError });
            else if (call) browserCalls.push({ ...call, output, isError });
          }
        }
        if (msg.type !== 'result') continue;
        if (msg.subtype !== 'success') throw new Error(`agent ended with ${msg.subtype}: ${msg.errors.join('; ')}`);
        const raw = (msg.structured_output ?? {}) as Verdict;
        // A path outside the worktree stays as given, so it fails the frontend check.
        const verdict: Verdict = {
          ...raw,
          repro_test: raw.repro_test && repoPath(root, raw.repro_test),
          fix_files: raw.fix_files?.map((f) => repoPath(root, f) ?? f),
        };
        const repro: Repro = verifyRepro(runs, verdict.repro_test);
        const after = await status();
        const problem = treeProblem(before, after, verdict.repro_test);
        if (repro.verified && problem) Object.assign(repro, { verified: false, reason: problem });
        // The worktree is removed after triage, so the test text goes into the result and the issue log.
        const testPath = verdict.repro_test && join(root, verdict.repro_test);
        if (testPath && existsSync(testPath)) repro.testSource = (await readFile(testPath, 'utf8')).slice(0, 8000);
        // A changed file also voids the browser check: the agent changed code the stack may serve. A repro_test the
        // agent did not add changes nothing the stack serves, so it only voids the unit test.
        const changed = treeProblem(before, after, undefined);
        const browserRepro = browser
          ? changed
            ? { verified: false, reason: changed }
            : verifyBrowserRepro(browserCalls, browser, verdict.browser_evidence)
          : undefined;
        logger.info('repro check', {
          ...repro,
          repro_test: verdict.repro_test,
          tree: problem,
          browser: browserRepro,
          runs: runs.map((r) => ({ command: r.command, isError: r.isError })),
          browserCalls: browserCalls.map((c) => ({ tool: c.tool, isError: c.isError })),
        });
        // The session lets the Spec agent pick up where this run stopped.
        return {
          ...verdict,
          ...repro,
          browser: browserRepro,
          session: msg.session_id,
          usage: runUsage(msg.modelUsage),
        };
      }
      throw new Error('agent returned no result');
    } finally {
      clearTimeout(timer);
      await opened?.close();
    }
  }
}
