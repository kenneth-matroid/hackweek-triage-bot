import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { issueLogger, logModelBlocks, runUsage, step } from './log.ts';
import { capture } from './testing.ts';

test('issueLogger appends step start and end to <issue>.log', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logs-'));
  for (const name of ['first', 'second']) {
    const logger = issueLogger(7, dir);
    logger.remove(logger.transports[0]); // keep the console quiet
    await step(logger, name, async () => {});
    const done = once(logger.transports[0], 'finish');
    logger.end();
    await done;
  }
  const lines = (await readFile(join(dir, '7.log'), 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    lines.map((l) => [l.issue, l.message]),
    [
      [7, 'start first'],
      [7, 'end first'],
      [7, 'start second'],
      [7, 'end second'],
    ],
  );
  assert.equal(typeof lines[1].ms, 'number');
});

test('model output logs under <model>:<block type> with its tokens and model', () => {
  const { lines, logger } = capture();
  logModelBlocks(logger, {
    model: 'm',
    content: [
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: 'hi' },
      { type: 'tool_use', name: 'Read', input: { file_path: 'a.js' } },
    ],
    usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 5, output_tokens: 7 },
  });
  const tag = '[m, 105 input tokens, 7 output tokens]';
  assert.deepEqual(
    lines.map((l) => [l.logger, l.message]),
    [
      ['m:thinking', `hmm ${tag}`],
      ['m:text', `hi ${tag}`],
      ['m:tool_use', `Read {"file_path":"a.js"} ${tag}`],
    ],
  );
});

test('runUsage tags each model the run used', () => {
  assert.equal(
    runUsage({
      a: { inputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 3, outputTokens: 4 },
      b: { inputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 6 },
    }),
    '[a, 6 input tokens, 4 output tokens] [b, 5 input tokens, 6 output tokens]',
  );
});
