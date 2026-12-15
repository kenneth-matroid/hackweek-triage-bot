import type { Logger } from 'winston';
export type Issue = {
  number: number;
  title: string;
  body: string;
  url: string;
  comments: { author?: string; body: string }[];
};
// The verdicts and confidences the agent can return. The types, the output schema, the prompt and getNextState all
// come from these lists, and a verdict or confidence without its prompt text or label move fails tsc. The prompt lists
// them in this order, so root_cause, the "otherwise" case, stays last.
export const VERDICTS = ['backend', 'missing_info', 'not_in_code', 'escalate', 'root_cause'] as const;
export type VerdictName = (typeof VERDICTS)[number];
export const CONFIDENCES = ['high', 'medium', 'low'] as const;
export type Confidence = (typeof CONFIDENCES)[number];
// The agent's raw structured output.
export type Verdict = {
  verdict: VerdictName;
  root_cause?: string;
  // Why the code shows the reported behavior cannot happen, with file:line.
  not_in_code?: string;
  // Why a person has to decide.
  escalate?: string;
  missing?: string;
  confidence?: Confidence;
  // The test the agent wrote and ran to reproduce the bug, relative to the repository root.
  repro_test?: string;
  // The files a fix would change, relative to the repository root.
  fix_files?: string[];
  // The steps the agent took in the browser, and a string copied from a browser result that shows the bug.
  browser_steps?: string;
  browser_evidence?: string;
  // The spec for the fix, which the Spec agent adds to a Verified result, and the decisions behind it. The notes are
  // for people, never for the implementing agent.
  spec?: Spec;
  design_notes?: string;
};
// A file and one line about it.
export type FileNote = { file: string; note: string };
// The fix as the implementing agent will read it. Every file in changes is frontend source.
export type Spec = {
  goal: string;
  changes: FileNote[];
  tests: FileNote[];
  playwright: { title: string; steps: string; expected: string }[];
};
// One Bash command the agent ran and what came back.
export type Run = { command: string; output: string; isError: boolean };
// What the bot made of the agent's reproduction.
export type Repro = { verified: boolean; reason: string; failure?: string; testSource?: string };
// One Playwright MCP call the agent made and what came back.
export type BrowserCall = { tool: string; input: Record<string, unknown>; output: string; isError: boolean };
// What a triage function returns: the agent's verdict, the bot's own check of its unit test and of its browser
// reproduction, the SDK session of the run and its usage tag. verified is the unit test's; browser is undefined when
// no browser ran.
export type TriageResult = Verdict &
  Repro & { browser?: { verified: boolean; reason: string }; session?: string; usage?: string };
export type Image = { mediaType: 'image/jpeg'; data: string };
// The issue's attachments, keyed by the URL as written in the issue: the images to show, or why there are none.
export type Media = Map<string, { caption: string; images: Image[] } | { note: string }>;
// url is the worktree stack's origin; without it the agent gets no browser. prior is the result of the agent that
// ran before this one on the issue.
export type TriageFn = (
  dir: string,
  issue: Issue,
  sha: string,
  logger: Logger,
  url?: string,
  prior?: TriageResult,
) => Promise<TriageResult>;
export type UpdateFn = () => Promise<{ dir: string; sha: string }>;
// Checks out a worktree for one issue and returns its path and how to remove it.
export type WorktreeFn = (
  issue: number,
  sha: string,
) => Promise<{ dir: string; url?: string; remove: () => Promise<void> }>;
// The fix plan from the last complete <GENERATED_PLAN> block in an issue's comments, as specComment writes it.
// text is the block the implementing agent reads; the rest is what the bot checks the work against.
export type Plan = {
  text: string;
  commit: string;
  // The verified failing test, or undefined when the plan says none.
  reproTest?: string;
  changes: string[];
  tests: string[];
  // The titles of the plan's Playwright cases, in order.
  cases: string[];
  // Browser text that showed the bug and must be gone after the fix, when the bot verified it.
  evidence?: string;
};
// The implementing agent's raw structured output.
export type ImplementVerdict = {
  status: 'done' | 'blocked';
  blocked_reason?: string;
  pr_title?: string;
  pr_body?: string;
  // The test files the agent ran after its last edit, relative to the repository root.
  tests_run?: string[];
  // screenshot is the file name a browser_take_screenshot result gave, after the case passed.
  playwright?: { case: number; passed: boolean; observed: string; screenshot?: string }[];
  deviations?: { plan_item: string; what_changed: string; why: string }[];
};
// What an implement function returns: the agent's verdict and the bot's own checks of its work. The work may be pushed
// only when status is done and problems is empty.
export type ImplementResult = ImplementVerdict & {
  // The bot's checks that failed.
  problems: string[];
  // The bot's checks that held, for the PR body.
  checks: string[];
  // Where the bot found the work differs from the plan, next to the agent's own deviations.
  found: string[];
  // The paths to commit, relative to the worktree root.
  paths: string[];
  // The worktree's git dir, read before the agent ran.
  gitDir: string;
  // The plan's cases for the PR's Testing table, each with the screenshot the bot accepted, a file name in dir, and the
  // video of the cases: its file name in dir, or its size in MB when it was too big to attach. Unset when the plan has
  // no cases.
  testing?: { dir: string; cases: { title: string; file?: string }[]; video?: string; videoTooBigMb?: number };
  usage?: string;
};
export type ImplementFn = (
  dir: string,
  issue: Issue,
  sha: string,
  logger: Logger,
  url?: string,
) => Promise<ImplementResult>;
// The base class every agent extends. pollOnce gets one for a state from getAgent and calls askAgent. R is what the
// agent returns: a triage result for the Investigation and Spec agents, an implement result for the Implementer.
export abstract class Agent<R = TriageResult> {
  abstract askAgent(
    dir: string,
    issue: Issue,
    sha: string,
    logger: Logger,
    url?: string,
    prior?: TriageResult,
  ): Promise<R>;
}
