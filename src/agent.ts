import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { HookCallback, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from 'winston';
import { issueLogger } from './log.ts';
import { Agent } from './types.ts';
import type { Issue, Repro, Run, TriageResult, Verdict } from './types.ts';

export const TO_TRIAGE = 'TriageBot: To Triage';
export const TRIAGING = 'TriageBot: Triaging';
export const ERROR = 'TriageBot: Error';
export const ESCALATE = 'TriageBot: Escalate';
export const MISSING = 'TriageBot: Missing information on Issue';
export const VERIFIED = 'TriageBot: Verified';
export const REJECTED = 'TriageBot: Rejected';

export const REJECTED_MESSAGE = 'The current iteration of the TriageBot will not attempt any issue requiring backend changes.';

const TIMEOUT_MS = 20 * 60_000;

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

const run = promisify(execFile);

// Turns a path the agent gave into one relative to the worktree root, or undefined if it leaves the worktree.
export function repoPath(root: string, path: string): string | undefined {
  const rel = posix.normalize((isAbsolute(path) ? relative(root, path) : path).replaceAll('\\', '/'));
  return rel === '.' || rel.startsWith('../') || rel === '..' || isAbsolute(rel) ? undefined : rel;
}

// Frontend source the bot will attempt. A fix touching anything else is rejected.
export function isFrontendPath(path: string) {
  return !path.split('/').includes('..') && /^(routes|matroid-web|common|lib|models|types)\/src\/.+\.(js|ts|jsx|tsx)$/.test(path.replace(/^\.\//, ''));
}

// Where a reproduction test may live: frontend source, or the controller tests that cover routes/src.
export function isReproPath(path: string) {
  return isFrontendPath(path) || /^test\/controller\/.+\.(js|ts)$/.test(path.replace(/^\.\//, ''));
}

// A failure in test setup says nothing about the bug, so it never counts as a reproduction.
const SETUP_FAILURE = /Test suite failed to run|"(before|after) (all|each)" hook|Timeout of \d+ms exceeded|Exceeded timeout of \d+ ?ms|Cannot find module|SyntaxError/;
// jest prints "Tests: 1 failed", mocha prints "1 failing".
const TEST_FAILURE = /Tests:\s+\d+ failed|\b\d+ failing\b/;

// Decides from the agent's own test runs whether it reproduced the bug: the last run of its test must have failed,
// and failed in a test, not in setup. The model's claim of high confidence is not enough.
export function verifyRepro(runs: Run[], reproTest: string | undefined): Repro {
  if (!reproTest || !isReproPath(reproTest)) return { verified: false, reason: 'no reproduction test in the frontend source or controller tests' };
  // Workspace commands take the path relative to the workspace, such as src/a.test.ts for common/src/a.test.ts.
  const names = [reproTest.replace(/^\.\//, ''), reproTest.replace(/^\.\//, '').split('/').slice(1).join('/')];
  // Only the bare command counts: a wrapper or a pipe (timeout, | tail) changes the exit status the bot reads.
  const run = runs.findLast((r) => TEST_COMMANDS.some((c) => names.some((n) => r.command.trim() === `${c} ${n}`)));
  if (!run) return { verified: false, reason: `the bot found no bare test command run of ${reproTest}` };
  const failure = run.output.slice(-1500);
  if (!run.isError) return { verified: false, reason: `${reproTest} passed`, failure };
  if (SETUP_FAILURE.test(run.output)) return { verified: false, reason: `${reproTest} failed in test setup, not in a test`, failure };
  if (!TEST_FAILURE.test(run.output)) return { verified: false, reason: `${reproTest} exited with an error but reported no failing test`, failure };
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

// Decides every label move. To Triage is claimed into Triaging. Triaging goes to the outcome of the agent's result.
// A fix outside the frontend is Rejected. A root cause is Verified only when the agent said high and the bot confirmed
// its failing test; any other root cause goes to Escalate. No result, an unusable one or any other current state goes
// to Error.
export function getNextState(currentState: string, result?: TriageResult): string {
  if (currentState === TO_TRIAGE) return TRIAGING;
  if (currentState !== TRIAGING || !result) return ERROR;
  const { verdict, fix_files = [] } = result;
  if (verdict === 'backend' || fix_files.some((f) => !isFrontendPath(f))) return REJECTED;
  if (verdict === 'escalate') return ESCALATE;
  if (verdict === 'missing_info') return result.missing?.trim() ? MISSING : ERROR;
  if (verdict !== 'root_cause' || !result.root_cause?.trim()) return ERROR;
  return result.confidence === 'high' && result.verified && fix_files.length > 0 ? VERIFIED : ESCALATE;
}

// Model text must not mention anyone, so every @ in prose gets a zero-width joiner. Code blocks are left alone: they
// ping no one, and a joiner would break imports such as @matroid/common.
const quiet = (text: string) => text.replaceAll('@', '@\u200d');

// Writes the comment for the label the issue is moving to. Empty when there is nothing to say.
export function toComment(result: TriageResult, next: string, sha: string): string {
  const rootCause = result.root_cause?.trim() ?? '';
  if (next === REJECTED) return REJECTED_MESSAGE;
  if (next === MISSING) {
    return `Missing information:\n${quiet(result.missing?.trim() ?? '')}\n\nAdd these details, then relabel this issue "${TO_TRIAGE}" to triage it again.`;
  }
  if (next === VERIFIED) {
    const test = result.testSource ? `\n\n<details><summary>${result.repro_test}</summary>\n\n\`\`\`\n${result.testSource}\n\`\`\`\n</details>` : '';
    return `Root Cause Step: ${quiet(rootCause)}\n\nReproduced by \`${result.repro_test}\`, which fails on commit ${sha}:\n\n\`\`\`\n${result.failure?.trim()}\n\`\`\`${test}`;
  }
  if (next === ESCALATE && rootCause) {
    return `Unverified lead, needs a person.\n\nRoot Cause Step: ${quiet(rootCause)}\n\nConfidence: ${result.confidence ?? 'not given'}. Not verified: ${quiet(result.reason)}. Checked against commit ${sha}.`;
  }
  return '';
}

// "[model, N input tokens, M output tokens]". Input counts cache reads and writes too.
export const usageTag = (model: string, input: number, output: number) => `[${model}, ${input} input tokens, ${output} output tokens]`;

type ApiUsage = { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
type ModelMessage = { model: string; content: { type: string; [key: string]: unknown }[]; usage?: ApiUsage | null };

// Logs each content block of one model message under the logger name <model>:<block type>, such as
// claude-opus-5-5:thinking, claude-opus-5-5:text or claude-opus-5-5:tool_use, with the message's usage appended.
export function logModelBlocks(logger: Logger, { model, content, usage }: ModelMessage) {
  const u = usage ?? {};
  const tag = usageTag(model, (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), u.output_tokens ?? 0);
  for (const block of content) {
    const text = block.type === 'thinking' ? block.thinking : block.type === 'text' ? block.text
      : block.type === 'tool_use' ? `${block.name} ${JSON.stringify(block.input)}` : JSON.stringify(block);
    logger.child({ logger: `${model}:${block.type}` }).info(`${String(text)} ${tag}`);
  }
}

// Totals for the whole run, one tag per model the run used.
export const runUsage = (modelUsage: Record<string, { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }>) =>
  Object.entries(modelUsage).map(([model, u]) => usageTag(model, u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens, u.outputTokens)).join(' ');

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { enum: ['escalate', 'missing_info', 'root_cause', 'backend'] },
    root_cause: { type: 'string' },
    missing: { type: 'string' },
    confidence: { enum: ['high', 'medium', 'low'] },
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
  const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } });
  const escapes = (glob: unknown) => typeof glob === 'string' && (isAbsolute(glob) || glob.split(/[\\/]/).includes('..'));
  return async (hookInput) => {
    const { tool_name, tool_input } = hookInput as PreToolUseHookInput;
    if (tool_name === 'Bash') return {}; // the sandbox confines commands
    const input = (tool_input ?? {}) as { file_path?: unknown; path?: unknown; glob?: unknown; pattern?: unknown };
    // Grep's pattern is a regex, so only Glob's pattern and Grep's glob filter are checked as paths.
    if (escapes(input.glob) || (tool_name === 'Glob' && escapes(input.pattern))) return deny('glob must stay inside the repository');
    const target = input.file_path ?? input.path;
    if (target === undefined) return {};
    const rel = relative(root, await realpathExisting(resolve(root, String(target))));
    if (rel.startsWith('..') || isAbsolute(rel)) return deny('path is outside the repository');
    const top = rel.split(/[\\/]/)[0];
    // node_modules is hardlinked into the clone. .git decides which git config the bot's own git commands read.
    if (tool_name === 'Write' && (top === 'node_modules' || top === '.git')) return deny(`${top} is not the agent's to write`);
    return {};
  };
}

// Root causes an issue. Asks an agent, confined to the worktree at dir, for a verdict, then checks its reproduction
// from the test runs it made. The agent never talks to GitHub.
export class InvestigationAgent extends Agent {
  async askAgent(dir: string, issue: Issue, sha: string, logger: Logger): Promise<TriageResult> {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const root = await realpath(dir);
    const { GITHUB_TOKEN, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, ...env } = process.env;
    const comments = issue.comments.map((c) => `<comment author="${c.author}">\n${c.body}\n</comment>`).join('\n');
    const prompt = `Root cause the GitHub issue below against the repository in the current directory, a matroid worktree at commit ${sha}.

  First work out which files a fix would change and list them in fix_files, relative to the repository root.
  The bot only handles fixes to .js, .ts, .jsx and .tsx files under routes/src, matroid-web/src, common/src,
  lib/src, models/src and types/src. If a fix needs any other file, return verdict "backend" with fix_files and stop.

  Return verdict "missing_info" if the issue lacks something you need to find the cause, such as steps to reproduce,
  the error message or where it happens. Put what the reporter should add in missing, as a short list.
  Return verdict "escalate" only if you cannot find any plausible cause.
  Otherwise return verdict "root_cause", with the root cause in root_cause (file paths and line numbers) and an honest
  confidence:
  - "high": you wrote a unit test that fails on this commit because of the bug, ran it, and saw it fail on an
    assertion. Put its path in repro_test.
  - "medium": you found the lines that cause the bug but did not reproduce it.
  - "low": you have a plausible cause and nothing that confirms it.
  If confidence is not "high", say in root_cause which part is inferred. Do not claim "high" without the failing run:
  the bot checks your test run, and a failure in test setup (a hook, a timeout, a missing module) does not count.

  To reproduce, write one new test file with the Write tool, next to the code it tests (for routes/src, under
  test/controller/), and run only that file with one of these commands, passing the path:
  - matroid-web/src: yarn jest <path from the repository root>
  - common/src, lib/src, models/src: yarn workspace @matroid/<common|lib|models> test <path from the workspace>
  - routes/src: yarn test-controller-one-ts <path from the repository root>
  Run it from the repository root exactly in that form, with nothing before or after it: no cd, timeout, pipe or
  redirect. The bot reads the exit status of that exact command and ignores any other run.
  Do not change existing files and do not fix the bug.

  <issue number="${issue.number}" url="${issue.url}">
  <title>${issue.title}</title>
  <body>
  ${issue.body}
  </body>
  <comments>
  ${comments}
  </comments>
  </issue>`;

    // The bot reads the tree with this git dir afterwards, never with the worktree's .git file, which the agent could replace.
    const gitDir = (await run('git', ['-C', root, 'rev-parse', '--absolute-git-dir'])).stdout.trim();
    const status = async () => (await run('git', [`--git-dir=${gitDir}`, `--work-tree=${root}`, 'status', '--porcelain', '--untracked-files=all'], { maxBuffer: 64 * 1024 * 1024 })).stdout;
    const before = await status();
    const runs: Run[] = [];
    const commands = new Map<string, string>();
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), TIMEOUT_MS);
    try {
      for await (const msg of query({
        prompt,
        options: {
          cwd: root,
          env: { ...env, TEST_MONGO_URI, BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '600000' },
          model: 'claude-opus-5-5',
          // Adaptive thinking is the default, but its text can be omitted. Summarized returns it so we can log it.
          thinking: { type: 'adaptive', display: 'summarized' },
          tools: ['Read', 'Grep', 'Glob', 'Write', 'Bash'],
          allowedTools: ['Read', 'Grep', 'Glob', 'Write', ...TEST_COMMANDS.map((c) => `Bash(${c} *)`)],
          permissionMode: 'dontAsk',
          settingSources: [],
          maxTurns: 100,
          abortController,
          // These two settings and confineTo keep Read, Grep, Glob and Write inside the worktree.
          settings: { permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true } },
          // The sandbox confines the test commands: no network, writes only in the worktree outside node_modules, reads
          // only the worktree and what the shell, Node and yarn need. Needs bubblewrap and socat on Linux, or every run fails.
          // ponytail: the Node and yarn paths are this machine's; move them to config if the bot runs elsewhere.
          sandbox: {
            enabled: true,
            allowUnsandboxedCommands: false,
            filesystem: {
              denyRead: ['/'],
              allowRead: [root, '/usr', '/bin', '/lib', '/lib64', '/etc', dirname(dirname(process.execPath)), join(homedir(), '.npm-global')],
              denyWrite: [join(root, 'node_modules'), join(root, '.git')],
            },
          },
          hooks: { PreToolUse: [{ hooks: [confineTo(root)], onFailure: 'block' }] },
          outputFormat: { type: 'json_schema', schema: VERDICT_SCHEMA },
        },
      })) {
        if (msg.type === 'assistant') {
          logModelBlocks(logger, msg.message);
          for (const b of msg.message.content) if (b.type === 'tool_use' && b.name === 'Bash') commands.set(b.id, String((b.input as { command?: unknown }).command ?? ''));
        }
        if (msg.type === 'user' && Array.isArray(msg.message.content)) {
          for (const b of msg.message.content) {
            if (b.type !== 'tool_result' || !commands.has(b.tool_use_id)) continue;
            const output = typeof b.content === 'string' ? b.content : (b.content ?? []).map((c: { type: string; text?: string }) => c.text ?? '').join('\n');
            runs.push({ command: commands.get(b.tool_use_id)!, output, isError: b.is_error === true });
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
        const problem = treeProblem(before, await status(), verdict.repro_test);
        if (repro.verified && problem) Object.assign(repro, { verified: false, reason: problem });
        // The worktree is removed after triage, so the test text goes into the result and the issue log.
        const testPath = verdict.repro_test && join(root, verdict.repro_test);
        if (testPath && existsSync(testPath)) repro.testSource = (await readFile(testPath, 'utf8')).slice(0, 8000);
        logger.info('repro check', { ...repro, repro_test: verdict.repro_test, tree: problem, runs: runs.map((r) => ({ command: r.command, isError: r.isError })) });
        return { ...verdict, ...repro, usage: runUsage(msg.modelUsage) };
      }
      throw new Error('agent returned no result');
    } finally {
      clearTimeout(timer);
    }
  }
}

// The agent that handles issues in each state.
const AGENTS: Record<string, Agent> = { [TO_TRIAGE]: new InvestigationAgent() };

export function getAgent(state: string): Agent {
  const agent = AGENTS[state];
  if (!agent) throw new Error(`no agent for state ${state}`);
  return agent;
}

// Runs the agent for a state on test data, for experiments. It never touches GitHub. issue.json holds an Issue
// (comments may be left out) and the log goes to stdout and logs/<issue number>.log. The agent writes tests and
// runs them in dir, so pass a worktree with node_modules that you can throw away, never the bot's clone.
// Usage: node src/agent.ts <worktree dir> <issue.json> [state, default To Triage]
if (import.meta.main) {
  const [dir, file, state = TO_TRIAGE] = process.argv.slice(2);
  if (!dir || !file) {
    console.error('Usage: node src/agent.ts <worktree dir> <issue.json> [state]');
    process.exit(1);
  }
  const issue: Issue = { comments: [], ...JSON.parse(await readFile(file, 'utf8')) };
  const sha = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
  const logger = issueLogger(issue.number);
  try {
    logger.info('result', await getAgent(state).askAgent(dir, issue, sha, logger));
  } finally {
    logger.end();
  }
}
