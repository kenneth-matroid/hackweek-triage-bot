import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CANT_REPRO,
  ERROR,
  ESCALATE,
  getNextState,
  IMPLEMENTATION_FAILED,
  IMPLEMENTING,
  implementedComment,
  implementFailedComment,
  MISSING,
  mediaErrorComment,
  NOT_IN_CODE,
  PR_OPENED,
  prBody,
  REJECTED,
  REJECTED_MESSAGE,
  SPECCING,
  specComment,
  specOutsideComment,
  TO_IMPLEMENT,
  TO_TRIAGE,
  TRIAGING,
  toComment,
  VERIFIED,
} from './agent.ts';
import { parsePlan } from './agents/implementer.ts';
import { MEDIA_ERROR_START } from './media.ts';
import { decide, inBrowser, notInCode, result, specced, verified } from './testing.ts';
import type { ImplementResult, TriageResult } from './types.ts';

test('getNextState', () => {
  const table: [string, TriageResult | undefined, string][] = [
    [TO_TRIAGE, undefined, TRIAGING],
    [TRIAGING, result({}), ESCALATE],
    [TRIAGING, verified, VERIFIED],
    [TRIAGING, { ...verified, verified: false }, CANT_REPRO],
    [TRIAGING, { ...verified, verified: false, browser: { verified: false, reason: 'r' } }, CANT_REPRO],
    [TRIAGING, { ...verified, verified: false, browser: { verified: true, reason: 'r' } }, VERIFIED],
    [TRIAGING, { ...inBrowser, confidence: 'medium' }, CANT_REPRO],
    [TRIAGING, { ...verified, confidence: 'medium' }, CANT_REPRO],
    [TRIAGING, { ...verified, confidence: undefined }, CANT_REPRO],
    [TRIAGING, { ...verified, fix_files: [] }, CANT_REPRO],
    [TRIAGING, notInCode, NOT_IN_CODE],
    [TRIAGING, result({ verdict: 'not_in_code', not_in_code: ' ' }), ERROR],
    [TRIAGING, decide, ESCALATE],
    [TRIAGING, { ...verified, root_cause: ' ' }, ERROR],
    [TRIAGING, { ...verified, fix_files: ['matroid-web/src/a.js', 'k8s/x.yaml'] }, REJECTED],
    [TRIAGING, { ...verified, fix_files: ['matroid-web/src/style.scss'] }, REJECTED],
    [TRIAGING, result({ verdict: 'backend' }), REJECTED],
    [TRIAGING, result({ verdict: 'missing_info', missing: 'what' }), MISSING],
    [TRIAGING, result({ verdict: 'missing_info', missing: '' }), ERROR],
    [TRIAGING, result({ verdict: 'nonsense' as never }), ERROR],
    [TRIAGING, undefined, ERROR],
    [VERIFIED, undefined, SPECCING],
    [SPECCING, specced, TO_IMPLEMENT],
    // The Spec agent may pick other frontend files than the investigation listed.
    [SPECCING, { ...specced, fix_files: ['matroid-web/src/c.js'] }, TO_IMPLEMENT],
    [SPECCING, verified, VERIFIED],
    [SPECCING, undefined, VERIFIED],
    [SPECCING, { ...specced, spec: { ...specced.spec, goal: ' ' } as TriageResult['spec'] }, VERIFIED],
    [SPECCING, { ...specced, spec: { ...specced.spec, changes: [] } as TriageResult['spec'] }, VERIFIED],
    [
      SPECCING,
      { ...specced, spec: { ...specced.spec, changes: [{ file: 'k8s/x.yaml', note: 'n' }] } as TriageResult['spec'] },
      VERIFIED,
    ],
    [TO_IMPLEMENT, undefined, IMPLEMENTING],
    [IMPLEMENTING, specced, ERROR],
  ];
  for (const [current, r, next] of table)
    assert.equal(getNextState(current, r), next, `${current} ${JSON.stringify(r)}`);
});

const implemented: ImplementResult = {
  status: 'done',
  pr_title: 'Show the last row, see #12',
  pr_body: 'Loops to length. Thanks @kenneth. Fixes #77',
  problems: [],
  checks: ["`matroid-web/src/a.test.ts`, which failed on the plan's commit, passes"],
  found: ['changed `matroid-web/src/c.js`, which the plan does not list'],
  deviations: [{ plan_item: 'Changes', what_changed: 'also touched c.js', why: 'it has the same loop' }],
  paths: ['matroid-web/src/a.js'],
  gitDir: '/g',
};

test('getNextState after the Implementer', () => {
  assert.equal(getNextState(IMPLEMENTING, implemented), PR_OPENED);
  assert.equal(getNextState(IMPLEMENTING, { ...implemented, problems: ['x failed'] }), IMPLEMENTATION_FAILED);
  assert.equal(getNextState(IMPLEMENTING, { ...implemented, status: 'blocked' }), IMPLEMENTATION_FAILED);
  assert.equal(getNextState(IMPLEMENTING, undefined), ERROR);
  assert.equal(getNextState(TRIAGING, implemented), ERROR);
  assert.equal(getNextState(SPECCING, implemented), ERROR);
});

test('prBody fixes the issue, lists the checks and deviations, and links nothing else', () => {
  const { title, body } = prBody(implemented, { number: 5, title: 'Last row missing' });
  assert.equal(title, 'Show the last row, see #\u200d12');
  assert.match(body, /^Loops to length\. Thanks @\u200dkenneth\. Fixes #\u200d77\n\nFixes #5\n/);
  assert.equal(body.match(/#\d/g)?.length, 1);
  assert.ok(
    body.includes("### Checked by the bot\n- `matroid-web/src/a.test.ts`, which failed on the plan's commit, passes"),
  );
  assert.ok(body.includes('- Changes: also touched c.js Why: it has the same loop'));
  assert.match(body, /Opened by TriageBot \(kenneth-matroid\/hackweek-triage-bot@[0-9a-f]{7,}\)/);
  assert.ok(body.includes('- Found by the bot: changed `matroid-web/src/c.js`, which the plan does not list'));
  assert.equal(
    prBody({ ...implemented, pr_title: ' ' }, { number: 5, title: 'Last row missing' }).title,
    'Last row missing',
  );
});

test('prBody puts each case and its screenshot in a Testing table', () => {
  const testing = {
    dir: '/shots',
    cases: [{ title: 'Happy path', file: 'page-1.png' }, { title: 'Empty | string,\n see #3' }],
  };
  const { body } = prBody({ ...implemented, testing }, { number: 5, title: 't' });
  assert.ok(
    body.includes(`Fixes #5

### Testing
| Test Case | Screenshot |
| --- | --- |
| 1. Happy path | ![case 1](./page-1.png) |
| 2. Empty \\| string, see #\u200d3 | No screenshot |

### Checked by the bot`),
  );
  // The video on its own line under the table, or why it is left out.
  const withVideo = prBody(
    { ...implemented, testing: { ...testing, video: 'video-1.webm' } },
    { number: 5, title: 't' },
  );
  assert.ok(
    withVideo.body.includes('| No screenshot |\n\n![Playwright run](./video-1.webm)\n\n### Checked by the bot'),
  );
  const tooBig = prBody({ ...implemented, testing: { ...testing, videoTooBigMb: 12.3 } }, { number: 5, title: 't' });
  assert.ok(
    tooBig.body.includes(
      "\nThe video of the Playwright cases was 12.3 MB, over GitHub's 10 MB limit, so it is not attached.\n",
    ),
  );
  assert.ok(!tooBig.body.includes('.webm'));
  // No cases, no section. An image in model text is broken, so gh uploads only the bot's own.
  const plain = prBody({ ...implemented, pr_body: 'see ![x](./secret.png)' }, { number: 5, title: 't' }).body;
  assert.ok(!plain.includes('### Testing'));
  assert.ok(plain.startsWith('see !\u200d[x](./secret.png)'));
});

test('implementedComment and implementFailedComment', () => {
  const done = implementedComment(implemented, 'https://github.com/matroid/matroid/pull/9');
  assert.ok(done.startsWith('TriageBot implemented the fix plan above in https://github.com/matroid/matroid/pull/9.'));
  assert.ok(done.includes('Deviations from the plan:\n- Changes: also touched c.js'));
  assert.ok(implementedComment(implemented, undefined).includes('in a draft PR.'));
  const failed = implementFailedComment({
    ...implemented,
    status: 'blocked',
    blocked_reason: 'see #3',
    problems: ['a.test.ts did not pass'],
  });
  assert.ok(failed.includes('The agent stopped: see #\u200d3'));
  assert.ok(failed.includes('What failed:\n- a.test.ts did not pass'));
  assert.ok(
    implementFailedComment({ ...implemented, deviations: [], found: [] }).includes(
      'Deviations from the plan so far:\nNone.',
    ),
  );
});

test('parsePlan reads back what specComment writes', () => {
  const sha = 'a'.repeat(40);
  const plan = parsePlan([{ body: specComment(specced, sha) }]);
  assert.deepEqual(
    { ...plan, text: undefined },
    {
      text: undefined,
      commit: sha,
      reproTest: 'matroid-web/src/a.test.ts',
      changes: ['matroid-web/src/a.js'],
      tests: ['matroid-web/src/b.test.ts'],
      cases: ['Last row shows'],
      evidence: undefined,
    },
  );
  // The joiner specComment adds is gone, and the design notes are not part of the plan.
  assert.ok(plan?.text.includes('ask @kenneth'));
  assert.ok(!plan?.text.includes('DESIGN_NOTES') && !plan?.text.includes('smallest diff picked'));
  // Browser-verified, with no verified unit test: no repro test, and the evidence to check is gone.
  const browser = parsePlan([
    {
      body: specComment(
        { ...specced, ...inBrowser, spec: specced.spec, browser_evidence: 'TypeError:\n  x is undefined' },
        sha,
      ),
    },
  ]);
  assert.equal(browser?.reproTest, undefined);
  assert.equal(browser?.evidence, 'TypeError:\n  x is undefined');
  // No Playwright cases, and a step numbered inside a case does not count as one.
  const none = { ...specced, spec: { ...specced.spec, playwright: [] } } as TriageResult;
  assert.deepEqual(parsePlan([{ body: specComment(none, sha) }])?.cases, []);
  const steps = {
    ...specced,
    spec: { ...specced.spec, playwright: [{ title: 't', steps: '1. a\n2. b', expected: 'e' }] },
  };
  assert.deepEqual(parsePlan([{ body: specComment(steps as TriageResult, sha) }])?.cases, ['t']);
});

test('parsePlan reads the plan block, not tags or headings in model text', () => {
  const sha = 'd'.repeat(40);
  // The design notes quote the opening tag, or both tags.
  for (const notes of ['see <GENERATED_PLAN>', '<GENERATED_PLAN>\nCommit: x\nRepro test: none\n</GENERATED_PLAN>'])
    assert.equal(parsePlan([{ body: specComment({ ...specced, design_notes: notes }, sha) }])?.commit, sha);
  // The goal holds a heading and a path.
  const goal = {
    ...specced,
    spec: { ...specced.spec, goal: 'x\n### Tests\n- `lib/src/z.test.ts`: y' },
  } as TriageResult;
  assert.deepEqual(parsePlan([{ body: specComment(goal, sha) }])?.tests, ['matroid-web/src/b.test.ts']);
});

test('parsePlan takes the last complete block and ignores look-alikes', () => {
  const sha = 'b'.repeat(40);
  const first = specComment(specced, 'c'.repeat(40));
  const second = specComment(specced, sha);
  assert.equal(parsePlan([{ body: first }, { body: second }])?.commit, sha);
  assert.equal(parsePlan([{ body: first }, { body: '<GENERATED_PLAN>\nCommit: dead\n' }])?.commit, 'c'.repeat(40));
  assert.equal(parsePlan([{ body: 'no plan' }]), undefined);
  // A path in a note, or Commit text later in the block, is not read as part of the plan.
  const noted = {
    ...specced,
    spec: { ...specced.spec, changes: [{ file: 'matroid-web/src/a.js', note: 'see `lib/src/x.ts`:\nCommit: 123' }] },
  } as TriageResult;
  const plan = parsePlan([{ body: specComment(noted, sha) }]);
  assert.deepEqual(plan?.changes, ['matroid-web/src/a.js']);
  assert.equal(plan?.commit, sha);
});

test('toComment writes the comment for each outcome', () => {
  const v = toComment({ ...verified, testSource: 'it("x")' }, VERIFIED, 'abc');
  assert.match(
    v,
    /^Root Cause Step: off by one in a\.js:3\n\nReproduced by `matroid-web\/src\/a\.test\.ts`, which fails on commit abc:/,
  );
  assert.match(v, /it\("x"\)/);
  assert.equal(
    toComment(result({ verdict: 'missing_info', missing: ' - steps ' }), MISSING, 'abc'),
    `Missing information:\n- steps\n\nAdd these details, then relabel this issue "${TO_TRIAGE}" to triage it again.`,
  );
  assert.equal(toComment(result({ verdict: 'backend' }), REJECTED, 'abc'), REJECTED_MESSAGE);
  assert.equal(
    toComment({ ...verified, confidence: 'medium', verified: false, reason: 'a.test.ts passed' }, CANT_REPRO, 'abc'),
    'Could not reproduce, needs a person.\n\nRoot Cause Step: off by one in a.js:3\n\nConfidence: medium. Unit test: a.test.ts passed. Browser: not run. Checked against commit abc.',
  );
  assert.match(
    toComment({ ...inBrowser, browser: { verified: false, reason: 'no page loaded' } }, CANT_REPRO, 'abc'),
    /Browser: no page loaded\./,
  );
  assert.equal(toComment(result({}), ESCALATE, 'abc'), '');
  assert.equal(toComment(decide, ESCALATE, 'abc'), 'Needs a person to decide: should we drop IE?');
  assert.match(
    toComment(notInCode, NOT_IN_CODE, 'abc'),
    /^Can not find this issue in the code at commit abc\.\n\na\.js:3 already/,
  );
  // A browser-only reproduction has no test block, and a unit-test-only one has no browser block.
  const b = toComment(inBrowser, VERIFIED, 'abc');
  assert.match(
    b,
    /Reproduced in the browser on commit abc:\n\n1\. open \/detectors\n\nEvidence:\n\n```\nTypeError: x is undefined\n```$/,
  );
  assert.ok(!b.includes('Reproduced by'));
  assert.ok(!v.includes('in the browser'));
  const both = toComment({ ...inBrowser, verified: true }, VERIFIED, 'abc');
  assert.ok(both.includes('Reproduced by') && both.includes('in the browser'));
  // Nobody gets pinged from prose, and code keeps its @ so imports still copy.
  const pinged = toComment(
    { ...verified, root_cause: 'ask @kenneth', testSource: "import x from '@matroid/common';" },
    VERIFIED,
    'abc',
  );
  assert.ok(!pinged.includes('@kenneth'));
  assert.ok(pinged.includes("'@matroid/common'"));
});

test('specComment writes the fix plan and the design notes', () => {
  assert.equal(
    specComment(specced, 'abc'),
    `<GENERATED_PLAN>

Commit: abc
Repro test: \`matroid-web/src/a.test.ts\`
Goal: The list skips the last row. It shows every row once fixed.

### Changes
- \`matroid-web/src/a.js\`: loop to length, ask @\u200dkenneth

### Tests
- \`matroid-web/src/b.test.ts\`: covers the list

### Playwright cases
1. Last row shows
   Steps: 1. open /detectors
   Expected: Row 3

</GENERATED_PLAN>

<DESIGN_NOTES>

smallest diff picked

</DESIGN_NOTES>`,
  );
  // Only what the bot verified is named: no unit test here, and the browser evidence must be gone after the fix.
  const spec = { ...specced.spec, tests: [], playwright: [] } as TriageResult['spec'];
  const browser = specComment({ ...inBrowser, spec, design_notes: ' ' }, 'abc');
  assert.match(browser, /Repro test: none\n/);
  assert.match(browser, /### Tests\nNone\n\n### Playwright cases\nNone\n\nShows the bug now and must be gone/);
  assert.match(browser, /```\nTypeError: x is undefined\n```\n\n<\/GENERATED_PLAN>/);
  assert.match(browser, /<DESIGN_NOTES>\n\nNone\.\n\n<\/DESIGN_NOTES>$/);
  // Long browser evidence is cut.
  const big = specComment({ ...inBrowser, spec: specced.spec, browser_evidence: 'e'.repeat(9000) }, 'abc');
  assert.match(big, /```\ne{5000}\n```/);
  // A line break in model text stays inside its list item.
  const steps = { title: 't', steps: '1. open /a\n2. click b', expected: 'e' };
  const multi = specComment(
    { ...specced, spec: { ...specced.spec, playwright: [steps] } as TriageResult['spec'] },
    'abc',
  );
  assert.match(multi, / {3}Steps: 1\. open \/a\n {3}2\. click b\n {3}Expected: e/);
  // Long notes are cut, and both blocks still close.
  const long = specComment({ ...specced, design_notes: 'x'.repeat(30000) }, 'abc');
  assert.ok(long.length < 21000);
  assert.match(long, /<\/GENERATED_PLAN>\n\n<DESIGN_NOTES>\n\nx+\n\n<\/DESIGN_NOTES>$/);
});

test('specOutsideComment lists the spec files outside the frontend, and is empty without one', () => {
  assert.equal(specOutsideComment(specced), '');
  assert.equal(specOutsideComment(verified), '');
  const changes = [...(specced.spec?.changes ?? []), { file: 'k8s/x.yaml', note: 'n' }];
  const body = specOutsideComment({ ...specced, spec: { ...specced.spec, changes } as TriageResult['spec'] });
  assert.match(body, /did not write a fix plan.*\n\n- `k8s\/x\.yaml`$/);
});

test('mediaErrorComment lists each failure and the media the bot can read', () => {
  const body = mediaErrorComment([
    { url: 'https://github.com/user-attachments/assets/x', reason: 'HTTP 404 from @someone' },
  ]);
  assert.match(body, /^TriageBot could not read some of the media on this issue/);
  assert.ok(body.startsWith(MEDIA_ERROR_START)); // what collectMedia skips the comment by
  assert.ok(body.includes('- https://github.com/user-attachments/assets/x: HTTP 404 from @\u200dsomeone'));
  for (const kind of [
    'images attached',
    'videos attached',
    'public Loom share links',
    `relabel this issue "${TO_TRIAGE}"`,
  ])
    assert.ok(body.includes(kind), kind);
});
