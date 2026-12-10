import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inBrowser, verified } from '../testing.ts';
import type { Spec } from '../types.ts';
import { cleanSpec, SpecAgent, specPrompt } from './spec.ts';

test('cleanSpec makes change paths relative and drops a spec of the wrong shape', () => {
  const spec: Spec = { goal: 'g', changes: [{ file: '/wt/routes/src/a.ts', note: 'n' }], tests: [], playwright: [] };
  assert.deepEqual(cleanSpec('/wt', spec), { ...spec, changes: [{ file: 'routes/src/a.ts', note: 'n' }] });
  assert.equal(cleanSpec('/wt', undefined), undefined);
  assert.equal(cleanSpec('/wt', { ...spec, goal: undefined } as unknown as Spec), undefined);
  assert.equal(cleanSpec('/wt', { ...spec, changes: 'a.ts' } as unknown as Spec), undefined);
  assert.equal(cleanSpec('/wt', { ...spec, changes: [{ note: 'n' }] } as unknown as Spec), undefined);
  assert.equal(cleanSpec('/wt', { ...spec, tests: [{ file: 'a.test.ts' }] } as unknown as Spec), undefined);
  assert.equal(cleanSpec('/wt', { ...spec, playwright: [{ title: 1 }] } as unknown as Spec), undefined);
});

test('cleanSpec makes test paths relative too', () => {
  const spec: Spec = {
    goal: 'g',
    changes: [],
    tests: [{ file: '/wt/matroid-web/src/b.test.ts', note: 'n' }],
    playwright: [],
  };
  assert.equal(cleanSpec('/wt', spec)?.tests[0].file, 'matroid-web/src/b.test.ts');
});

test('the spec prompt says what the bot verified and asks for Playwright cases only with a browser', () => {
  const unit = specPrompt(verified);
  assert.match(unit, /it held: matroid-web\/src\/a\.test\.ts fails on this commit\. Now spec/);
  assert.match(unit, /- tests: leave out matroid-web\/src\/a\.test\.ts, the bot adds it\./);
  assert.match(unit, /- playwright: an empty list\./);
  assert.match(unit, /You listed\n\s+\["matroid-web\/src\/a\.js"\] as the files a fix would change/);
  const browser = specPrompt(inBrowser);
  assert.match(browser, /it held: the browser showed your evidence\. Now spec/);
  assert.match(browser, /- tests: no unit test reproduced the bug, so first one new unit test to write/);
  assert.match(browser, /- playwright: the fewest cases/);
});

test('the Spec agent needs the investigation session', async () => {
  const run = new SpecAgent().askAgent('/wt', { number: 1 } as never, 'abc', {} as never, undefined, verified);
  await assert.rejects(run, /no investigation session/);
});
