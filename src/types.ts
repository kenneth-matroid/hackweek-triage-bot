import type { Logger } from 'winston';
export type Issue = {
  number: number;
  title: string;
  body: string;
  url: string;
  comments: { author?: string; body: string }[];
};
export type Confidence = 'high' | 'medium' | 'low';
// The agent's raw structured output.
export type Verdict = {
  verdict: 'escalate' | 'missing_info' | 'root_cause' | 'backend';
  root_cause?: string;
  missing?: string;
  confidence?: Confidence;
  // The test the agent wrote and ran to reproduce the bug, relative to the repository root.
  repro_test?: string;
  // The files a fix would change, relative to the repository root.
  fix_files?: string[];
};
// One Bash command the agent ran and what came back.
export type Run = { command: string; output: string; isError: boolean };
// What the bot made of the agent's reproduction.
export type Repro = { verified: boolean; reason: string; failure?: string; testSource?: string };
// What a triage function returns: the agent's verdict, the bot's own check of its reproduction and the run's usage tag.
export type TriageResult = Verdict & Repro & { usage?: string };
export type Image = { mediaType: 'image/jpeg'; data: string };
// The issue's attachments, keyed by the URL as written in the issue: the images to show, or why there are none.
export type Media = Map<string, { caption: string; images: Image[] } | { note: string }>;
export type TriageFn = (dir: string, issue: Issue, sha: string, logger: Logger) => Promise<TriageResult>;
export type UpdateFn = () => Promise<{ dir: string; sha: string }>;
// Checks out a worktree for one issue and returns its path and how to remove it.
export type WorktreeFn = (issue: number, sha: string) => Promise<{ dir: string; remove: () => Promise<void> }>;
// The base class every agent extends. pollOnce gets one for a state from getAgent and calls askAgent.
export abstract class Agent {
  abstract askAgent(dir: string, issue: Issue, sha: string, logger: Logger): Promise<TriageResult>;
}
