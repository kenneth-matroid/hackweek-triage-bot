export type Issue = { number: number; title: string; body: string; url: string; comments: { author?: string; body: string }[] };
export type Verdict = { verdict: 'escalate' | 'missing_info' | 'root_cause'; root_cause?: string; missing?: string };
export type TriageFn = (dir: string, issue: Issue) => Promise<Verdict>;
export type UpdateFn = () => Promise<{ dir: string; sha: string }>;
