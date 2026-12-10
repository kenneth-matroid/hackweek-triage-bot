import { join } from 'node:path';
import type { Logger } from 'winston';
import { createLogger, format, transports } from 'winston';

export type MakeLogger = (issueNumber: number) => Logger;

export const LOG_DIR = join(import.meta.dirname, '..', 'logs');
const fmt = format.combine(format.timestamp(), format.json());

export const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

// Logs that are not about one issue, such as the poll and the clone update. Stdout only.
export const log = createLogger({ format: fmt, transports: [new transports.Console()] });

// Logs to stdout and appends to logs/<issueNumber>.log, so a retriaged issue keeps its history in one file.
export function issueLogger(issueNumber: number, dir = LOG_DIR) {
  return createLogger({
    format: fmt,
    defaultMeta: { issue: issueNumber },
    transports: [new transports.Console(), new transports.File({ filename: join(dir, `${issueNumber}.log`) })],
  });
}

// Logs the start and end of one step, with how long it took. tag appends to the end message, such as a
// model step's tokens and model. A failure is logged and rethrown.
export async function step<T>(
  logger: Logger,
  name: string,
  fn: () => Promise<T>,
  tag?: (out: T) => string | undefined,
): Promise<T> {
  const started = Date.now();
  logger.info(`start ${name}`);
  try {
    const out = await fn();
    const suffix = tag?.(out);
    logger.info(suffix ? `end ${name} ${suffix}` : `end ${name}`, { ms: Date.now() - started });
    return out;
  } catch (err) {
    logger.error(`failed ${name}`, { ms: Date.now() - started, error: message(err) });
    throw err;
  }
}

// "[model, N input tokens, M output tokens]". Input counts cache reads and writes too.
export const usageTag = (model: string, input: number, output: number) =>
  `[${model}, ${input} input tokens, ${output} output tokens]`;

type ApiUsage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};
type ModelMessage = { model: string; content: { type: string; [key: string]: unknown }[]; usage?: ApiUsage | null };

// Logs each content block of one model message under the logger name <model>:<block type>, such as
// claude-opus-5-5:thinking, claude-opus-5-5:text or claude-opus-5-5:tool_use, with the message's usage appended.
export function logModelBlocks(logger: Logger, { model, content, usage }: ModelMessage) {
  const u = usage ?? {};
  const tag = usageTag(
    model,
    (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
    u.output_tokens ?? 0,
  );
  for (const block of content) {
    const text =
      block.type === 'thinking'
        ? block.thinking
        : block.type === 'text'
          ? block.text
          : block.type === 'tool_use'
            ? `${block.name} ${JSON.stringify(block.input)}`
            : JSON.stringify(block);
    logger.child({ logger: `${model}:${block.type}` }).info(`${String(text)} ${tag}`);
  }
}

// Totals for the whole run, one tag per model the run used.
export const runUsage = (
  modelUsage: Record<
    string,
    { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }
  >,
) =>
  Object.entries(modelUsage)
    .map(([model, u]) =>
      usageTag(model, u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens, u.outputTokens),
    )
    .join(' ');
