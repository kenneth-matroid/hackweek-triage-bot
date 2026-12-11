import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CANT_REPRO,
  ERROR,
  ESCALATE,
  getNextState,
  MISSING,
  mediaErrorComment,
  NOT_IN_CODE,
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
import { MEDIA_ERROR_START } from './media.ts';
import { decide, inBrowser, notInCode, result, specced, verified } from './testing.ts';
import type { TriageResult } from './types.ts';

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
    [TO_IMPLEMENT, specced, ERROR],
  ];
  for (const [current, r, next] of table)
    assert.equal(getNextState(current, r), next, `${current} ${JSON.stringify(r)}`);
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
