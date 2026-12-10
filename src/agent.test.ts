import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ERROR,
  ESCALATE,
  getNextState,
  MISSING,
  mediaErrorComment,
  REJECTED,
  REJECTED_MESSAGE,
  TO_TRIAGE,
  TRIAGING,
  toComment,
  VERIFIED,
} from './agent.ts';
import { result, verified } from './testing.ts';
import type { TriageResult } from './types.ts';

test('getNextState', () => {
  const table: [string, TriageResult | undefined, string][] = [
    [TO_TRIAGE, undefined, TRIAGING],
    [TRIAGING, result({}), ESCALATE],
    [TRIAGING, verified, VERIFIED],
    [TRIAGING, { ...verified, verified: false }, ESCALATE],
    [TRIAGING, { ...verified, confidence: 'medium' }, ESCALATE],
    [TRIAGING, { ...verified, confidence: undefined }, ESCALATE],
    [TRIAGING, { ...verified, fix_files: [] }, ESCALATE],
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
    toComment({ ...verified, confidence: 'medium', verified: false, reason: 'a.test.ts passed' }, ESCALATE, 'abc'),
    'Unverified lead, needs a person.\n\nRoot Cause Step: off by one in a.js:3\n\nConfidence: medium. Not verified: a.test.ts passed. Checked against commit abc.',
  );
  assert.equal(toComment(result({}), ESCALATE, 'abc'), '');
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
