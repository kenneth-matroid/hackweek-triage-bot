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
  TO_TRIAGE,
  TRIAGING,
  toComment,
  VERIFIED,
} from './agent.ts';
import { decide, inBrowser, notInCode, result, verified } from './testing.ts';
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
    [VERIFIED, verified, ERROR],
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

test('mediaErrorComment lists each failure and the media the bot can read', () => {
  const body = mediaErrorComment([
    { url: 'https://github.com/user-attachments/assets/x', reason: 'HTTP 404 from @someone' },
  ]);
  assert.match(body, /^TriageBot could not read some of the media on this issue/);
  assert.ok(body.includes('- https://github.com/user-attachments/assets/x: HTTP 404 from @\u200dsomeone'));
  for (const kind of [
    'images attached',
    'videos attached',
    'public Loom share links',
    `relabel this issue "${TO_TRIAGE}"`,
  ])
    assert.ok(body.includes(kind), kind);
});
