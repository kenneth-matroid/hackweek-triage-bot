import type { Logger } from 'winston';
export type Issue = { number: number; title: string; body: string; url: string; comments: { author?: string; body: string }[] };
// The agent's raw structured output.
export type Verdict = { verdict: 'escalate' | 'missing_info' | 'root_cause'; root_cause?: string; missing?: string };
// What a triage function returns: the verdict and the comment to post, empty for none.
export type TriageResult = { verdict: Verdict['verdict']; message: string };
export type TriageFn = (dir: string, issue: Issue, sha: string, logger: Logger) => Promise<TriageResult>;
export type UpdateFn = () => Promise<{ dir: string; sha: string }>;
