import { execFile, execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { ImplementerAgent } from './agents/implementer.ts';
import { InvestigationAgent, isFrontendPath } from './agents/investigation.ts';
import { SpecAgent } from './agents/spec.ts';
import { issueLogger } from './log.ts';
import { MEDIA_ERROR_START } from './media.ts';
import type { Agent, FileNote, ImplementResult, Issue, TriageResult, VerdictName } from './types.ts';

export const TO_TRIAGE = 'TriageBot: To Triage';
export const TRIAGING = 'TriageBot: Triaging';
export const ERROR = 'TriageBot: Error';
export const ESCALATE = 'TriageBot: Escalate';
export const MISSING = 'TriageBot: Missing information on Issue';
export const VERIFIED = 'TriageBot: Verified';
export const SPECCING = 'TriageBot: Speccing';
export const TO_IMPLEMENT = 'TriageBot: To Implement';
export const IMPLEMENTING = 'TriageBot: Implementing';
export const PR_OPENED = 'TriageBot: PR Opened';
export const IMPLEMENTATION_FAILED = 'TriageBot: Implementation Failed';
export const REJECTED = 'TriageBot: Rejected';
export const NOT_IN_CODE = 'TriageBot: can not find issue in code';
export const CANT_REPRO = "TriageBot: can't repro";

export const REJECTED_MESSAGE =
  'The current iteration of the TriageBot will not attempt any issue requiring backend changes.';

// Decides every label move. To Triage is claimed into Triaging. Triaging goes to the outcome of the agent's result.
// A fix outside the frontend is Rejected. A root cause is Verified only when the agent said high and the bot confirmed
// its failing unit test or its browser reproduction; any other root cause is can't repro. Escalate is for decisions
// only a person can make. Verified is claimed into Speccing, as To Triage is into Triaging. Speccing goes to To
// Implement when the Spec agent returned a usable spec, and back to Verified when it did not: the reproduction still
// holds. To Implement is claimed into Implementing, which goes to PR Opened when the Implementer finished and every
// check of the bot held, and to Implementation Failed when not. No result, an unusable one or any other current state
// goes to Error.
export function getNextState(currentState: string, result?: TriageResult | ImplementResult): string {
  if (currentState === TO_TRIAGE) return TRIAGING;
  if (currentState === VERIFIED) return SPECCING;
  if (currentState === TO_IMPLEMENT) return IMPLEMENTING;
  if (currentState === IMPLEMENTING) {
    if (!result || !('problems' in result)) return ERROR;
    return result.status === 'done' && !result.problems.length ? PR_OPENED : IMPLEMENTATION_FAILED;
  }
  if (result && 'problems' in result) return ERROR;
  if (currentState === SPECCING) return result && usableSpec(result) ? TO_IMPLEMENT : VERIFIED;
  if (currentState !== TRIAGING || !result) return ERROR;
  if (result.fix_files?.some((f) => !isFrontendPath(f))) return REJECTED;
  // The model's output is not checked against the type, so a verdict it made up goes to Error.
  return Object.hasOwn(NEXT_STATE, result.verdict) ? NEXT_STATE[result.verdict](result) : ERROR;
}

// The label each verdict moves to. A Record over VerdictName, so a verdict added to VERDICTS without a label move fails
// tsc.
const NEXT_STATE: Record<VerdictName, (result: TriageResult) => string> = {
  backend: () => REJECTED,
  escalate: () => ESCALATE,
  not_in_code: (r) => (r.not_in_code?.trim() ? NOT_IN_CODE : ERROR),
  missing_info: (r) => (r.missing?.trim() ? MISSING : ERROR),
  root_cause: (r) => {
    if (!r.root_cause?.trim()) return ERROR;
    const reproduced = r.verified || r.browser?.verified;
    return r.confidence === 'high' && reproduced && r.fix_files?.length ? VERIFIED : CANT_REPRO;
  },
};

// A spec the implementing agent can act on: a goal, at least one change, and every changed file frontend source. The
// spec's own file list is checked here, since the Spec agent may pick a fix that needs other files than fix_files.
// cleanSpec already checked the shape.
export const usableSpec = ({ spec }: TriageResult) =>
  !!spec?.goal.trim() && spec.changes.length > 0 && spec.changes.every((c) => isFrontendPath(c.file));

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
  if (next === NOT_IN_CODE) {
    return `Can not find this issue in the code at commit ${sha}.\n\n${quiet(result.not_in_code?.trim() ?? '')}\n\nIf this still happens, add what you saw and where, then relabel this issue "${TO_TRIAGE}" to triage it again.`;
  }
  if (next === ESCALATE && result.escalate?.trim()) return `Needs a person to decide: ${quiet(result.escalate.trim())}`;
  if (next === VERIFIED) {
    const parts = [`Root Cause Step: ${quiet(rootCause)}`];
    if (result.verified) {
      const test = result.testSource
        ? `\n\n<details><summary>${result.repro_test}</summary>\n\n\`\`\`\n${result.testSource}\n\`\`\`\n</details>`
        : '';
      parts.push(
        `Reproduced by \`${result.repro_test}\`, which fails on commit ${sha}:\n\n\`\`\`\n${result.failure?.trim()}\n\`\`\`${test}`,
      );
    }
    if (result.browser?.verified) {
      parts.push(
        `Reproduced in the browser on commit ${sha}:\n\n${quiet(result.browser_steps?.trim() ?? '')}\n\nEvidence:\n\n\`\`\`\n${result.browser_evidence?.trim()}\n\`\`\``,
      );
    }
    return parts.join('\n\n');
  }
  if (next === CANT_REPRO && rootCause) {
    const browser = result.browser ? quiet(result.browser.reason) : 'not run';
    return `Could not reproduce, needs a person.\n\nRoot Cause Step: ${quiet(rootCause)}\n\nConfidence: ${result.confidence ?? 'not given'}. Unit test: ${quiet(result.reason)}. Browser: ${browser}. Checked against commit ${sha}.`;
  }
  return '';
}

// A blank line inside each tag, so GitHub renders the Markdown between them.
const block = (tag: string, text: string) => `<${tag}>\n\n${text}\n\n</${tag}>`;
// Paths stay as they are, in backticks. Only prose is quieted, so whoever reads a path back has no joiner to strip.
// Later lines of model text are indented, so a line break does not end the list item it is in.
const inItem = (text: string) => quiet(text.trim()).replaceAll('\n', '\n   ');
const fileNotes = (list: FileNote[]) => list.map((n) => `- \`${n.file}\`: ${inItem(n.note)}`).join('\n') || 'None';

// Writes the spec comment for an issue moving to To Implement: the fix plan, then the agent's decision log. The two
// tags are the contract with the implementing agent, which reads only the plan block. The bot writes every line that
// rests on its own checks: the commit, the repro test and the browser evidence. getNextState decides whether there is
// a usable spec; this only renders it. The notes are cut so a long log cannot push the plan block past GitHub's limit.
export function specComment(result: TriageResult, sha: string): string {
  const spec = result.spec ?? { goal: '', changes: [], tests: [], playwright: [] };
  const cases = spec.playwright
    .map((c, i) => `${i + 1}. ${inItem(c.title)}\n   Steps: ${inItem(c.steps)}\n   Expected: ${inItem(c.expected)}`)
    .join('\n');
  const plan = [
    `Commit: ${sha}\nRepro test: ${result.verified ? `\`${result.repro_test}\`` : 'none'}\nGoal: ${quiet(spec.goal.trim())}`,
    `### Changes\n${fileNotes(spec.changes)}`,
    `### Tests\n${fileNotes(spec.tests)}`,
    `### Playwright cases\n${cases || 'None'}`,
    ...(result.browser?.verified
      ? [
          `Shows the bug now and must be gone after the fix:\n\n\`\`\`\n${result.browser_evidence?.trim().slice(0, 5000)}\n\`\`\``,
        ]
      : []),
  ].join('\n\n');
  const notes = quiet(result.design_notes?.trim().slice(0, 20000) || 'None.');
  return `${block('GENERATED_PLAN', plan)}\n\n${block('DESIGN_NOTES', notes)}`;
}

// The comment for an issue that stays Verified because the spec's fix changes files outside the frontend source, or
// '' for any other spec. Without it the issue reads as a frontend fix that only lacks a plan.
export function specOutsideComment({ spec }: TriageResult): string {
  const outside = spec?.changes.map((c) => c.file).filter((f) => !isFrontendPath(f)) ?? [];
  if (!outside.length) return '';
  return `TriageBot did not write a fix plan. The fix it would spec changes files outside the frontend source, so a person has to take it from here:\n\n${outside.map((f) => `- \`${f}\``).join('\n')}`;
}

// Model text in a PR must not close or link other issues either, so every # before a digit gets a zero-width joiner.
// Its images are broken the same way, so the PR's only images are the bot's. gh uploads only the files it is given
// with --attach, so an image in model text would only show as a broken link.
const noRefs = (text: string) =>
  quiet(text)
    .replace(/#(?=\d)/g, '#\u200d')
    .replaceAll('![', '!\u200d[');

// The PR's Testing table: each plan case and the screenshot the bot accepted for it, then the video of the cases or why
// it is left out. Each file is a path relative to the body file, which gh pr create --attach uploads and rewrites. Titles are model text, so a | or line break cannot end the
// cell. Empty when the plan has no cases.
function testing(r: ImplementResult): string {
  if (!r.testing?.cases.length) return '';
  const rows = r.testing.cases.map(({ title, file }, i) => {
    const cell = noRefs(`${i + 1}. ${title}`)
      .replace(/\s+/g, ' ')
      .replaceAll('|', '\\|');
    return `| ${cell} | ${file ? `![case ${i + 1}](./${file})` : 'No screenshot'} |`;
  });
  const { video, videoTooBigMb } = r.testing;
  // On its own line, so GitHub shows the uploaded video as a player.
  const end = video
    ? `\n![Playwright run](./${video})\n`
    : videoTooBigMb
      ? `\nThe video of the Playwright cases was ${videoTooBigMb} MB, over GitHub's 10 MB limit, so it is not attached.\n`
      : '';
  return `\n### Testing\n| Test Case | Screenshot |\n| --- | --- |\n${rows.join('\n')}\n${end}`;
}

// The deviations, the agent's and those the bot found itself, as a Markdown list.
function deviations(r: ImplementResult): string {
  const own = (r.deviations ?? []).map(
    (d) => `- ${noRefs(d.plan_item.trim())}: ${noRefs(d.what_changed.trim())} Why: ${noRefs(d.why.trim())}`,
  );
  const found = r.found.map((f) => `- Found by the bot: ${f}`);
  return [...own, ...found].join('\n') || 'None.';
}
const list = (items: string[]) => items.map((i) => `- ${i}`).join('\n') || 'None.';

// The triage-bot commit this process runs, read once at start so a later pull does not change it.
function botSha(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}
const BOT_SHA = botSha();

// The title and body of the draft PR for a fix that passed every check. Fixes # links it to the issue and closes the
// issue on merge.
export function prBody(r: ImplementResult, issue: { number: number; title: string }) {
  const title = noRefs((r.pr_title?.trim() || issue.title).slice(0, 200));
  const body = `${noRefs(r.pr_body?.trim() || 'No description from the agent.')}

Fixes #${issue.number}
${testing(r)}
### Checked by the bot
${list(r.checks)}

### Deviations from the plan
${deviations(r)}

Opened by TriageBot (kenneth-matroid/hackweek-triage-bot@${BOT_SHA}) from the fix plan on the issue. The Playwright
results are what the agent reported; the bot only checked that the cases were walked after the last edit and that the
bug's evidence no longer shows.`;
  // GitHub rejects a body over 65536 characters, and by then the branch is pushed.
  return { title, body: body.slice(0, 60000) };
}

// The comment on the issue once its draft PR is open, or would be with writes off.
export function implementedComment(r: ImplementResult, prUrl: string | undefined): string {
  return `TriageBot implemented the fix plan above in ${prUrl ?? 'a draft PR'}.

Checked by the bot:
${list(r.checks)}

Deviations from the plan:
${deviations(r)}`;
}

// The comment for an issue whose implementation did not pass. Nothing was pushed.
export function implementFailedComment(r: ImplementResult): string {
  const stopped =
    r.status === 'blocked' ? `The agent stopped: ${noRefs(r.blocked_reason?.trim() || 'no reason given')}\n\n` : '';
  return `TriageBot could not implement the fix plan above, so it opened no PR. A person has to take it from here.

${stopped}What failed:
${list(r.problems.map(noRefs))}

What held:
${list(r.checks)}

Deviations from the plan so far:
${deviations(r)}`;
}

// The comment for an issue whose fix passed every check but whose commit, push or PR failed. The issue goes to Error.
export function prFailedComment(branch: string, error: string): string {
  return `TriageBot implemented the fix plan above and every check held, but it could not open the PR: ${noRefs(error)}

If the branch \`${branch}\` was pushed, delete it before relabeling this issue, or the next push fails.`;
}

// The comment for an issue whose media the bot could not read. The issue goes to Error and the agent does not run.
export function mediaErrorComment(failures: { url: string; reason: string }[]): string {
  return `${MEDIA_ERROR_START}, so it did not triage it.

${failures.map((f) => `- ${f.url}: ${quiet(f.reason)}`).join('\n')}

TriageBot can read:
- images attached to the issue or a comment on GitHub (PNG, JPEG, GIF, WebP)
- videos attached to the issue or a comment on GitHub (MP4, MOV, WebM), up to 200 MB
- public Loom share links (https://www.loom.com/share/...)

It cannot read private Looms. Links to YouTube, Vimeo or Google Drive are ignored. Fix or replace the media above, then relabel this issue "${TO_TRIAGE}" to triage it again.`;
}

// The agent that handles issues in each state. The Implementer returns another result type, so it has its own overload.
const AGENTS: Record<string, Agent> = { [TO_TRIAGE]: new InvestigationAgent(), [VERIFIED]: new SpecAgent() };
const IMPLEMENTER = new ImplementerAgent();

export function getAgent(state: typeof TO_IMPLEMENT): Agent<ImplementResult>;
export function getAgent(state: string): Agent;
export function getAgent(state: string): Agent | Agent<ImplementResult> {
  if (state === TO_IMPLEMENT) return IMPLEMENTER;
  const agent = AGENTS[state];
  if (!agent) throw new Error(`no agent for state ${state}`);
  return agent;
}

// Runs the agent for a state on test data, for experiments. It never touches GitHub. issue.json holds an Issue
// (comments may be left out) and the log goes to stdout and logs/<issue number>.log. The agent writes tests and
// runs them in dir, so pass a worktree with node_modules that you can throw away, never the bot's clone.
// Pass the worktree's stack URL (https://wt-<slug>.<DNS_NAME>.test) to give the agent a browser. A To Triage result
// that would be Verified also goes through the Spec agent, as in the bot, and logs a second result, and one with a usable
// spec goes on to the Implementer with the plan it would post. To Implement runs only the Implementer, on an issue.json
// whose comments hold a plan. The Implementer edits dir; nothing is committed or pushed.
// Usage: node src/agent.ts <worktree dir> <issue.json> [state, default To Triage] [stack url]
if (import.meta.main) {
  const [dir, file, state = TO_TRIAGE, url] = process.argv.slice(2);
  if (!dir || !file) {
    console.error('Usage: node src/agent.ts <worktree dir> <issue.json> [state] [stack url]');
    process.exit(1);
  }
  const issue: Issue = { comments: [], ...JSON.parse(await readFile(file, 'utf8')) };
  const sha = (await promisify(execFile)('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
  const logger = issueLogger(issue.number);
  try {
    let toImplement = state === TO_IMPLEMENT ? issue : undefined;
    if (!toImplement) {
      const result = await getAgent(state).askAgent(dir, issue, sha, logger, url);
      logger.info('result', result);
      if (state === TO_TRIAGE && getNextState(TRIAGING, result) === VERIFIED) {
        const specced = await getAgent(VERIFIED).askAgent(dir, issue, sha, logger, url, result);
        const next = getNextState(SPECCING, specced);
        logger.info('result', { ...specced, next });
        const plan = { author: 'TriageBot', body: specComment(specced, sha) };
        if (next === TO_IMPLEMENT) toImplement = { ...issue, comments: [...issue.comments, plan] };
      }
    }
    if (toImplement) {
      const done = await getAgent(TO_IMPLEMENT).askAgent(dir, toImplement, sha, logger, url);
      logger.info('result', { ...done, next: getNextState(IMPLEMENTING, done) });
    }
  } finally {
    logger.end();
  }
}
