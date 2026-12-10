// Helpers shared by the test files. Not a test file itself: the name stays off node --test's default globs.
import { Writable } from 'node:stream';
import { createLogger, format, transports } from 'winston';
import type { TriageResult } from './types.ts';

export const quiet = () => createLogger({ silent: true });

export const result = (r: Partial<TriageResult>): TriageResult => ({
  verdict: 'escalate',
  verified: false,
  reason: 'no run',
  ...r,
});
export const verified = result({
  verdict: 'root_cause',
  root_cause: 'off by one in a.js:3',
  confidence: 'high',
  verified: true,
  reason: 'fails',
  repro_test: 'matroid-web/src/a.test.ts',
  fix_files: ['matroid-web/src/a.js'],
  failure: 'Tests: 1 failed',
});
// A root cause whose unit test passed but whose browser reproduction the bot confirmed.
export const inBrowser = result({
  ...verified,
  verified: false,
  reason: 'a.test.ts passed',
  browser: { verified: true, reason: 'seen' },
  browser_steps: '1. open /detectors',
  browser_evidence: 'TypeError: x is undefined',
});
// A verified root cause that also carries a spec for the fix.
export const specced = result({
  ...verified,
  spec: {
    goal: 'The list skips the last row. It shows every row once fixed.',
    changes: [{ file: 'matroid-web/src/a.js', note: 'loop to length, ask @kenneth' }],
    tests: [{ file: 'matroid-web/src/b.test.ts', note: 'covers the list' }],
    playwright: [{ title: 'Last row shows', steps: '1. open /detectors', expected: 'Row 3' }],
  },
  design_notes: 'smallest diff picked',
});
export const notInCode = result({ verdict: 'not_in_code', not_in_code: 'a.js:3 already checks for null' });
export const decide = result({ verdict: 'escalate', escalate: 'should we drop IE?' });

// A logger that keeps each JSON line it writes.
export function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _, done) {
      lines.push(JSON.parse(String(chunk)));
      done();
    },
  });
  return { lines, logger: createLogger({ format: format.json(), transports: [new transports.Stream({ stream })] }) };
}
