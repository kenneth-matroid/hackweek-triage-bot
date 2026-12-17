import { realpath } from 'node:fs/promises';
import type { Logger } from 'winston';
import { logModelBlocks, runUsage } from '../log.ts';
import type { FileNote, Issue, Spec, TriageResult } from '../types.ts';
import { Agent } from '../types.ts';
import { agentEnv, confineTo, repoPath } from './investigation.ts';

// ponytail: ten minutes and thirty turns are guesses for a step that only reads. Tune them from the issue logs.
const TIMEOUT_MS = 10 * 60_000;

// An object schema whose keys are all required strings.
export const strings = (...keys: string[]) => ({
  type: 'object',
  properties: Object.fromEntries(keys.map((k) => [k, { type: 'string' }])),
  required: keys,
  additionalProperties: false,
});

const SPEC_SCHEMA = {
  type: 'object',
  properties: {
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
  },
  required: ['spec', 'design_notes'],
  additionalProperties: false,
};

// The agent's spec with its change and test paths made relative to the worktree root, or undefined when it has the wrong shape:
// the model's output is not checked against the type, and the comment code would throw on a missing string.
export function cleanSpec(root: string, spec: Spec | undefined): Spec | undefined {
  const list = (l: unknown, ...keys: string[]) =>
    Array.isArray(l) && l.every((o) => !!o && keys.every((k) => typeof o[k] === 'string'));
  if (typeof spec?.goal !== 'string') return;
  if (!list(spec.changes, 'file', 'note') || !list(spec.tests, 'file', 'note')) return;
  if (!list(spec.playwright, 'title', 'steps', 'expected')) return;
  const relative = (l: FileNote[]) => l.map((n) => ({ ...n, file: repoPath(root, n.file) ?? n.file }));
  return { ...spec, changes: relative(spec.changes), tests: relative(spec.tests) };
}

// What the Spec agent is asked, as the next message of the investigation's session. The steps follow how we spec by
// hand: define the issue, answer the open questions, weigh the smallest diff against the biggest swing, dig for what
// the pick breaks. prior says which reproduction the bot verified, so the agent does not go by its own belief.
// Without a browser the agent walked no page, so it writes no Playwright cases.
export const specPrompt = (prior: TriageResult) => `
  The bot checked your reproduction and it held${
    prior.verified ? `: ${prior.repro_test} fails on this commit` : ''
  }${prior.browser?.verified ? `${prior.verified ? ', and' : ':'} the browser showed your evidence` : ''}. Now spec
  out the fix. Do not run tests or use the browser, which are no longer available. Work from what you already read and
  walked, and read more code only where you need it.

  Nobody will answer questions, so take the most reasonable answer to each one and move on. Prefer the simplest design
  that removes the root cause. Spend at most ten tool calls.
  1. Define the issue. Put in spec.goal, in one or two sentences, what the app does now, why (which value is wrong and
     where it comes from), and what it does once fixed.
  2. List what the issue leaves open: the correct behavior where it does not say, what a caller or the public API
     sees, and what is left out. Answer each one yourself.
  3. Write two options: the smallest diff, and the biggest swing (the fix if you could rework the code around it).
     Pick the smallest diff unless it only hides the symptom or leaves the same bug in another caller. A guard that
     skips, defaults or replaces a bad value hides the symptom, unless step 1 shows the app should expect that value.
  4. Dig once with Grep for what your pick breaks: other callers of the code you change, tests that assert the
     current behavior, and selectors under test/system/pom when markup changes.
  5. Fill the rest of spec. Paths are relative to the repository root.
     - changes: one entry per file the fix changes, with what changes and why. You listed
       ${JSON.stringify(prior.fix_files ?? [])} as the files a fix would change. Your pick may need a different list.
       Every file must be a .js, .ts, .jsx or .tsx file under routes/src, matroid-web/src, common/src, lib/src,
       models/src or types/src, or a .js, .ts, .jsx, .tsx, .scss or .css file under public, or the bot drops the spec.
     - tests: ${
       prior.verified
         ? `leave out ${prior.repro_test}, the bot adds it.`
         : 'no unit test reproduced the bug, so first one new unit test to write and what it asserts.'
     } Then the existing tests that cover the code you change.
     - playwright: ${
       prior.browser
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

// Specs out the fix for a Verified issue. Resumes the investigation's SDK session, so the agent still has the code it
// read and the pages it walked, and returns the investigation's result with spec and design_notes added. It can only
// read: no Bash, no Write and no browser, so it cannot change the worktree or the stack. A different tool list and
// schema than the investigation's means the conversation is written to the prompt cache again, once.
export class SpecAgent extends Agent {
  async askAgent(
    dir: string,
    _issue: Issue,
    _sha: string,
    logger: Logger,
    _url?: string,
    prior?: TriageResult,
  ): Promise<TriageResult> {
    if (!prior?.session) throw new Error('no investigation session to resume');
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const root = await realpath(dir);
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), TIMEOUT_MS);
    try {
      for await (const msg of query({
        prompt: specPrompt(prior),
        options: {
          resume: prior.session,
          cwd: root,
          env: agentEnv(process.env),
          model: 'claude-opus-5-5',
          thinking: { type: 'adaptive', display: 'summarized' },
          tools: ['Read', 'Grep', 'Glob'],
          allowedTools: ['Read', 'Grep', 'Glob'],
          strictMcpConfig: true,
          mcpServers: {},
          permissionMode: 'dontAsk',
          settingSources: [],
          maxTurns: 30,
          abortController,
          // These two settings and confineTo keep Read, Grep and Glob inside the worktree.
          settings: {
            permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true },
          },
          hooks: { PreToolUse: [{ hooks: [confineTo(root)], onFailure: 'block' }] },
          outputFormat: { type: 'json_schema', schema: SPEC_SCHEMA },
        },
      })) {
        if (msg.type === 'assistant') logModelBlocks(logger, msg.message);
        if (msg.type !== 'result') continue;
        if (msg.subtype !== 'success') throw new Error(`agent ended with ${msg.subtype}: ${msg.errors.join('; ')}`);
        const out = (msg.structured_output ?? {}) as { spec?: Spec; design_notes?: unknown };
        return {
          ...prior,
          spec: cleanSpec(root, out.spec),
          design_notes: typeof out.design_notes === 'string' ? out.design_notes : undefined,
          // ponytail: the SDK reports usage for the whole resumed session, so this tag includes the investigation's
          // tokens. Subtract the investigation's counts if the spec step's own cost matters.
          usage: runUsage(msg.modelUsage),
        };
      }
      throw new Error('agent returned no result');
    } finally {
      clearTimeout(timer);
    }
  }
}
