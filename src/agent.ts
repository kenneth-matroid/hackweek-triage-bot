import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { HookCallback, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from 'winston';
import type { Issue, TriageResult, Verdict } from './types.ts';

export const TO_TRIAGE = 'TriageBot: To Triage';
export const TRIAGING = 'TriageBot: Triaging';
export const ERROR = 'TriageBot: Error';
export const ESCALATE = 'TriageBot: Escalate';
export const MISSING = 'TriageBot: Missing information on Issue';
export const VERIFIED = 'TriageBot: Verified';

const TIMEOUT_MS = 10 * 60_000;

// Decides every label move. To Triage is claimed into Triaging. Triaging goes to its outcome, which needs a
// comment for Verified and Missing information. A thrown triage (no verdict), an unusable verdict or any
// other current state goes to Error.
export function getNextState(currentState: string, verdict?: string, message = ''): string {
  if (currentState === TO_TRIAGE) return TRIAGING;
  if (currentState !== TRIAGING) return ERROR;
  if (verdict === 'escalate') return ESCALATE;
  if (!message.trim()) return ERROR;
  if (verdict === 'root_cause') return VERIFIED;
  if (verdict === 'missing_info') return MISSING;
  return ERROR;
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

// Turns the agent's raw output into the comment to post. Empty when there is nothing to say.
export function toMessage({ verdict, root_cause, missing }: Verdict, sha: string): TriageResult {
  if (verdict === 'root_cause' && root_cause?.trim()) {
    return { verdict, message: `Root Cause Step: ${root_cause.trim()}\n\nChecked against commit ${sha}.` };
  }
  if (verdict === 'missing_info' && missing?.trim()) {
    return { verdict, message: `Missing information:\n${missing.trim()}\n\nAdd these details, then relabel this issue "${TO_TRIAGE}" to triage it again.` };
  }
  return { verdict, message: '' };
}

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { enum: ['escalate', 'missing_info', 'root_cause'] },
    root_cause: { type: 'string' },
    missing: { type: 'string' },
  },
  required: ['verdict'],
  additionalProperties: false,
};

// Denies any Read, Grep or Glob that reaches outside the clone. allowedTools alone approves every path.
export function confineTo(root: string): HookCallback {
  const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } });
  const escapes = (glob: unknown) => typeof glob === 'string' && (isAbsolute(glob) || glob.split(/[\\/]/).includes('..'));
  return async (hookInput) => {
    const { tool_name, tool_input } = hookInput as PreToolUseHookInput;
    const input = (tool_input ?? {}) as { file_path?: unknown; path?: unknown; glob?: unknown; pattern?: unknown };
    // Grep's pattern is a regex, so only Glob's pattern and Grep's glob filter are checked as paths.
    if (escapes(input.glob) || (tool_name === 'Glob' && escapes(input.pattern))) return deny('glob must stay inside the repository');
    const target = input.file_path ?? input.path;
    if (target === undefined) return {};
    try {
      const rel = relative(root, await realpath(resolve(root, String(target))));
      if (rel.startsWith('..') || isAbsolute(rel)) return deny('path is outside the repository');
    } catch {
      return deny('path does not exist');
    }
    return {};
  };
}

// Asks a read-only agent, confined to dir, for a verdict and the comment that goes with it. The agent never talks to GitHub.
export async function askAgent(dir: string, issue: Issue, sha: string, logger: Logger): Promise<TriageResult> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const root = await realpath(dir);
  const { GITHUB_TOKEN, ...env } = process.env;
  const comments = issue.comments.map((c) => `<comment author="${c.author}">\n${c.body}\n</comment>`).join('\n');
  const prompt = `Root cause the GitHub issue below against the repository in the current directory.

Return verdict "missing_info" if the issue lacks something you need to find the cause, such as steps to reproduce,
the error message or where it happens. Put what the reporter should add in missing, as a short list.
Return verdict "escalate" if the issue has enough information but you cannot pin down a root cause with confidence.
Otherwise return verdict "root_cause" and put the root cause in root_cause, with file paths and line numbers.

<issue number="${issue.number}" url="${issue.url}">
<title>${issue.title}</title>
<body>
${issue.body}
</body>
<comments>
${comments}
</comments>
</issue>`;

  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), TIMEOUT_MS);
  try {
    for await (const msg of query({
      prompt,
      options: {
        cwd: root,
        env,
        model: 'claude-opus-5-5',
        // Adaptive thinking is the default, but its text can be omitted. Summarized returns it so we can log it.
        thinking: { type: 'adaptive', display: 'summarized' },
        tools: ['Read', 'Grep', 'Glob'],
        allowedTools: ['Read', 'Grep', 'Glob'],
        permissionMode: 'dontAsk',
        settingSources: [],
        maxTurns: 100,
        abortController,
        // The sandbox only covers shell commands, and the agent has none, so these two settings are
        // what keep Read, Grep and Glob (and any later Write or Edit) inside the clone.
        settings: { permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true } },
        // Writes default to the working directory (plus a per-user temp directory). Needs bubblewrap and socat on Linux,
        // or every run fails and the issue goes to Error.
        sandbox: { enabled: true, allowUnsandboxedCommands: false, filesystem: { denyRead: ['/'], allowRead: [root] } },
        hooks: { PreToolUse: [{ hooks: [confineTo(root)], onFailure: 'block' }] },
        outputFormat: { type: 'json_schema', schema: VERDICT_SCHEMA },
      },
    })) {
      if (msg.type === 'assistant') logModelBlocks(logger, msg.message);
      if (msg.type !== 'result') continue;
      if (msg.subtype !== 'success') throw new Error(`agent ended with ${msg.subtype}: ${msg.errors.join('; ')}`);
      return { ...toMessage((msg.structured_output ?? {}) as Verdict, sha), usage: runUsage(msg.modelUsage) };
    }
    throw new Error('agent returned no result');
  } finally {
    clearTimeout(timer);
  }
}
