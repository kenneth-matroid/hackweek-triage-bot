import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  HookCallback,
  McpStdioServerConfig,
  PreToolUseHookInput,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from 'winston';
import { BROWSER_TOOLS, confineBrowser, login, playwrightServer, qaAccount, verifyBrowserRepro } from '../browser.ts';
import { LOG_DIR, logModelBlocks, runUsage, step } from '../log.ts';
import type { Block } from '../media.ts';
import { collectMedia, interleave, mergeText } from '../media.ts';
import type {
  BrowserCall,
  Confidence,
  Issue,
  Media,
  Repro,
  Run,
  Spec,
  TriageResult,
  Verdict,
  VerdictName,
} from '../types.ts';
import { Agent, CONFIDENCES, VERDICTS } from '../types.ts';

// ponytail: 30 minutes is a guess for a run that also drives the browser. Tune it from the issue logs.
const TIMEOUT_MS = 30 * 60_000;

// The only commands the agent may run. Each takes the test file to run.
const TEST_COMMANDS = [
  'yarn jest',
  'yarn workspace @matroid/common test',
  'yarn workspace @matroid/lib test',
  'yarn workspace @matroid/models test',
  'yarn test-controller-one-ts',
];

// ponytail: the sandbox cannot reach Mongo yet, so controller tests fail in their setup, verifyRepro rejects that,
// and routes/src issues end in Escalate. Point this at a bridge the sandbox can reach once one works.
const TEST_MONGO_URI = 'mongodb://localhost:27017/triage_controller_test?directConnection=true';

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

// The agent's spec with its change paths made relative to the worktree root, or undefined when it has the wrong shape:
// the model's output is not checked against the type, and the comment code would throw on a missing string.
export function cleanSpec(root: string, spec: Spec | undefined): Spec | undefined {
  const lists = [spec?.changes, spec?.tests, spec?.playwright];
  const strings = (o: unknown) => !!o && Object.values(o).every((v) => typeof v === 'string');
  if (typeof spec?.goal !== 'string' || !lists.every((l) => Array.isArray(l) && l.every(strings))) return;
  if (!spec.changes.every((c) => c.file) || !spec.tests.every((t) => t.file)) return;
  return { ...spec, changes: spec.changes.map((c) => ({ ...c, file: repoPath(root, c.file) ?? c.file })) };
}

// Frontend source the bot will attempt. A fix touching anything else is rejected.
export function isFrontendPath(path: string) {
  return (
    !path.split('/').includes('..') &&
    /^(routes|matroid-web|common|lib|models|types)\/src\/.+\.(js|ts|jsx|tsx)$/.test(path.replace(/^\.\//, ''))
  );
}

// Where a reproduction test may live: frontend source, or the controller tests that cover routes/src.
export function isReproPath(path: string) {
  return isFrontendPath(path) || /^test\/controller\/.+\.(js|ts)$/.test(path.replace(/^\.\//, ''));
}

// A failure in test setup says nothing about the bug, so it never counts as a reproduction.
const SETUP_FAILURE =
  /Test suite failed to run|"(before|after) (all|each)" hook|Timeout of \d+ms exceeded|Exceeded timeout of \d+ ?ms|Cannot find module|SyntaxError/;
// jest prints "Tests: 1 failed", mocha prints "1 failing".
const TEST_FAILURE = /Tests:\s+\d+ failed|\b\d+ failing\b/;

// Decides from the agent's own test runs whether it reproduced the bug: the last run of its test must have failed,
// and failed in a test, not in setup. The model's claim of high confidence is not enough.
export function verifyRepro(runs: Run[], reproTest: string | undefined): Repro {
  if (!reproTest || !isReproPath(reproTest))
    return { verified: false, reason: 'no reproduction test in the frontend source or controller tests' };
  // Workspace commands take the path relative to the workspace, such as src/a.test.ts for common/src/a.test.ts.
  const names = [reproTest.replace(/^\.\//, ''), reproTest.replace(/^\.\//, '').split('/').slice(1).join('/')];
  // Only the bare command counts: a wrapper or a pipe (timeout, | tail) changes the exit status the bot reads.
  const run = runs.findLast((r) => TEST_COMMANDS.some((c) => names.some((n) => r.command.trim() === `${c} ${n}`)));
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

// An object schema whose keys are all required strings.
const strings = (...keys: string[]) => ({
  type: 'object',
  properties: Object.fromEntries(keys.map((k) => [k, { type: 'string' }])),
  required: keys,
  additionalProperties: false,
});

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { enum: [...VERDICTS] },
    root_cause: { type: 'string' },
    not_in_code: { type: 'string' },
    escalate: { type: 'string' },
    browser_steps: { type: 'string' },
    browser_evidence: { type: 'string' },
    spec: {
      type: 'object',
      properties: {
        goal: { type: 'string' },
        changes: { type: 'array', items: strings('file', 'note') },
        tests: { type: 'array', items: strings('file', 'note') },
        playwright: { type: 'array', items: strings('title', 'steps', 'expected') },
      },
      required: ['goal', 'changes', 'tests', 'playwright'],
      additionalProperties: false,
    },
    design_notes: { type: 'string' },
    missing: { type: 'string' },
    confidence: { enum: [...CONFIDENCES] },
    repro_test: { type: 'string' },
    fix_files: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict'],
  additionalProperties: false,
};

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

// Denies any Read, Grep, Glob or Write that reaches outside the worktree, and any Write into node_modules, whose
// files are hardlinks into the clone. allowedTools alone approves every path.
export function confineTo(root: string): HookCallback {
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
    if (tool_name === 'Bash') return {}; // the sandbox confines commands
    const input = (tool_input ?? {}) as { file_path?: unknown; path?: unknown; glob?: unknown; pattern?: unknown };
    // Grep's pattern is a regex, so only Glob's pattern and Grep's glob filter are checked as paths.
    if (escapes(input.glob) || (tool_name === 'Glob' && escapes(input.pattern)))
      return deny('glob must stay inside the repository');
    const target = input.file_path ?? input.path;
    if (target === undefined) return {};
    const rel = relative(root, await realpathExisting(resolve(root, String(target))));
    if (rel.startsWith('..') || isAbsolute(rel)) return deny('path is outside the repository');
    const top = rel.split(/[\\/]/)[0];
    // node_modules is hardlinked into the clone. .git decides which git config the bot's own git commands read.
    if (tool_name === 'Write' && (top === 'node_modules' || top === '.git'))
      return deny(`${top} is not the agent's to write`);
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
    If confidence is not "high", say in root_cause which part is inferred. The bot checks each reproduction against
    your own tool calls, and an issue where none holds is labelled "can't repro".`,
});

// The verdict list of the prompt, in VERDICTS order.
export const verdictSection = (browser: boolean) =>
  VERDICTS.map((v) => `  - "${v}": ${verdictPrompts(browser)[v]}`).join('\n');

// The spec section of the prompt. The steps follow how we spec by hand: define the issue, answer the open questions,
// weigh the smallest diff against the biggest swing, dig for what the pick breaks. Without a browser the agent walked
// no page, so it writes no Playwright cases.
export const specPrompt = (browser: boolean) => `
  If confidence is "high", also spec out the fix. Nobody will answer questions, so take the most reasonable answer to
  each one and move on. Prefer the simplest design that removes the root cause. Spend at most ten more tool calls.
  1. Define the issue. Put in spec.goal, in one or two sentences, what the app does now and what it does once fixed.
  2. List what the issue leaves open: the correct behavior where it does not say, what a caller or the public API
     sees, and what is left out. Answer each one yourself.
  3. Write two options: the smallest diff, and the biggest swing (the fix if you could rework the code around it).
     Pick the smallest diff unless it only hides the symptom or leaves the same bug in another caller. If your pick
     changes which files a fix touches, change fix_files to match.
  4. Dig once with Grep for what your pick breaks: other callers of the code you change, tests that assert the
     current behavior, and selectors under test/system/pom when markup changes.
  5. Fill the rest of spec. Paths are relative to the repository root.
     - changes: one entry per file in fix_files, every one of them and no other file, with what changes and why.
     - tests: leave out repro_test, the bot adds it. If no unit test of yours failed on an assertion, add one new
       unit test to write and what it asserts. Then the existing tests that cover the code you change.
     - playwright: ${
       browser
         ? `the fewest cases that would fail if the fix were wrong. Case 1 is the flow from the issue. Add a
       second only if the dig found another screen that the same change affects. Never more than two, and none if the
       bug does not show in the app. Use only pages and steps you walked in this run. expected is the exact text on
       the page once fixed, copied from the source that renders it.`
         : 'an empty list.'
     }
  6. Put in design_notes one line each for: every question from step 2 with your answer, ending in "(check)" when a
     person should confirm it; both options from step 3 and why you picked one; every dig finding with file and line
     and whether the spec handles it; everything you left out. The spec must stand alone without these notes.
`;

// The browser section of the prompt, for an agent that has the worktree stack at url.
const browserPrompt = (url: string, issue: number) => `
  This commit's web app runs at ${url}, and the browser is already signed in. Reproduce there with the
  mcp__playwright__browser_* tools when the bug is something a user sees in the app. Do both a unit test and the
  browser when both apply.
  - Open only ${url}. Other origins are blocked.
  - Work from browser_snapshot, not screenshots. Use browser_find on list pages instead of a full snapshot.
  - Take test data from the UI. Do not guess ids or URLs you have not seen on a page.
  - The stack shares its database with other people. Only look, or create new objects whose names start with
    "triagebot-${issue}". Never edit or delete anything you did not create.
  - Read browser_console_messages (level "error") and browser_network_requests (filtered by the /api/ path) without a
    filename, so the output comes back to you.
  - If a page load fails right after a blocked one, retry it once.
  - Put the steps you took in browser_steps. Put in browser_evidence one string copied exactly from a browser result
    that shows the bug and would not be there if it were fixed, such as a console error, a failed request line or
    the wrong text on the page. Never use text you typed. A bug that shows only visually, with no text to quote, does
    not count as reproduced in the browser.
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
    const account = url ? qaAccount() : undefined;
    if (url && !account) logger.warn('no QA account in PLAYWRIGHT_EMAIL and PLAYWRIGHT_PASS, so no browser');
    const browser = url && account ? new URL(url).origin : undefined;
    const prompt = `Root cause the GitHub issue below against the repository in the current directory, a matroid worktree at commit ${sha}.

  First work out which files a fix would change and list them in fix_files, relative to the repository root.
  The bot only handles fixes to .js, .ts, .jsx and .tsx files under routes/src, matroid-web/src, common/src,
  lib/src, models/src and types/src.

  Then pick one verdict:
${verdictSection(!!browser)}

  To reproduce with a unit test, when the bug is in code a test can reach, write one new test file with the Write
  tool, next to the code it tests (for routes/src, under test/controller/), and run only that file with one of these commands, passing the path:
  - matroid-web/src: yarn jest <path from the repository root>
  - common/src, lib/src, models/src: yarn workspace @matroid/<common|lib|models> test <path from the workspace>
  - routes/src: yarn test-controller-one-ts <path from the repository root>
  Run it from the repository root exactly in that form, with nothing before or after it: no cd, timeout, pipe or
  redirect. The bot reads the exit status of that exact command and ignores any other run. It counts only if it fails
  on an assertion: a failure in test setup (a hook, a timeout, a missing module) does not count. Put its path in
  repro_test.
${browser ? browserPrompt(browser, issue.number) : ''}${specPrompt(!!browser)}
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
    let browserDir: string | undefined;
    try {
      // The session file and the server config stay outside the worktree. The MCP output goes beside the issue log.
      let server: McpStdioServerConfig | undefined;
      if (browser && account) {
        browserDir = await mkdtemp(join(tmpdir(), 'triage-browser-'));
        const dir = browserDir;
        await step(logger, 'sign in to the stack', () => login(browser, dir, account));
        const outDir = join(LOG_DIR, String(issue.number));
        await mkdir(outDir, { recursive: true });
        server = await playwrightServer(browser, dir, outDir);
      }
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
          sandbox: {
            enabled: true,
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
              denyWrite: [join(root, 'node_modules'), join(root, '.git')],
            },
          },
          hooks: {
            PreToolUse: [
              { hooks: [confineTo(root)], onFailure: 'block' },
              ...(browser ? [{ hooks: [confineBrowser(browser)], onFailure: 'block' as const }] : []),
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
          spec: cleanSpec(root, raw.spec),
          design_notes: typeof raw.design_notes === 'string' ? raw.design_notes : undefined,
        };
        const repro: Repro = verifyRepro(runs, verdict.repro_test);
        const problem = treeProblem(before, await status(), verdict.repro_test);
        if (repro.verified && problem) Object.assign(repro, { verified: false, reason: problem });
        // The worktree is removed after triage, so the test text goes into the result and the issue log.
        const testPath = verdict.repro_test && join(root, verdict.repro_test);
        if (testPath && existsSync(testPath)) repro.testSource = (await readFile(testPath, 'utf8')).slice(0, 8000);
        // A tree problem also voids the browser check: the agent changed code the stack may serve.
        const browserRepro = browser
          ? problem
            ? { verified: false, reason: problem }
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
        return { ...verdict, ...repro, browser: browserRepro, usage: runUsage(msg.modelUsage) };
      }
      throw new Error('agent returned no result');
    } finally {
      clearTimeout(timer);
      if (browserDir) await rm(browserDir, { recursive: true, force: true });
    }
  }
}
