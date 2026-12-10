import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { InvestigationAgent, isFrontendPath } from './agents/investigation.ts';
import { issueLogger } from './log.ts';
import type { Agent, Issue, TriageResult } from './types.ts';

export const TO_TRIAGE = 'TriageBot: To Triage';
export const TRIAGING = 'TriageBot: Triaging';
export const ERROR = 'TriageBot: Error';
export const ESCALATE = 'TriageBot: Escalate';
export const MISSING = 'TriageBot: Missing information on Issue';
export const VERIFIED = 'TriageBot: Verified';
export const REJECTED = 'TriageBot: Rejected';

export const REJECTED_MESSAGE =
  'The current iteration of the TriageBot will not attempt any issue requiring backend changes.';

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
    const test = result.testSource
      ? `\n\n<details><summary>${result.repro_test}</summary>\n\n\`\`\`\n${result.testSource}\n\`\`\`\n</details>`
      : '';
    return `Root Cause Step: ${quiet(rootCause)}\n\nReproduced by \`${result.repro_test}\`, which fails on commit ${sha}:\n\n\`\`\`\n${result.failure?.trim()}\n\`\`\`${test}`;
  }
  if (next === ESCALATE && rootCause) {
    return `Unverified lead, needs a person.\n\nRoot Cause Step: ${quiet(rootCause)}\n\nConfidence: ${result.confidence ?? 'not given'}. Not verified: ${quiet(result.reason)}. Checked against commit ${sha}.`;
  }
  return '';
}

// The comment for an issue whose media the bot could not read. The issue goes to Error and the agent does not run.
export function mediaErrorComment(failures: { url: string; reason: string }[]): string {
  return `TriageBot could not read some of the media on this issue, so it did not triage it.

${failures.map((f) => `- ${f.url}: ${quiet(f.reason)}`).join('\n')}

TriageBot can read:
- images attached to the issue or a comment on GitHub (PNG, JPEG, GIF, WebP)
- videos attached to the issue or a comment on GitHub (MP4, MOV, WebM), up to 200 MB
- public Loom share links (https://www.loom.com/share/...)

It cannot read private Looms. Links to YouTube, Vimeo or Google Drive are ignored. Fix or replace the media above, then relabel this issue "${TO_TRIAGE}" to triage it again.`;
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
  const sha = (await promisify(execFile)('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
  const logger = issueLogger(issue.number);
  try {
    logger.info('result', await getAgent(state).askAgent(dir, issue, sha, logger));
  } finally {
    logger.end();
  }
}
