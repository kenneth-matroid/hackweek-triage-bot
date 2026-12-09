import { join } from 'node:path';
import { createLogger, format, transports } from 'winston';
import type { Logger } from 'winston';

export type MakeLogger = (issueNumber: number) => Logger;

const LOG_DIR = join(import.meta.dirname, '..', 'logs');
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
export async function step<T>(logger: Logger, name: string, fn: () => Promise<T>, tag?: (out: T) => string | undefined): Promise<T> {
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
