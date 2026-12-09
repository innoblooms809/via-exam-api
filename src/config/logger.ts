/**
 * The server's log: the console, and daily log files.
 *
 *   <LOG_DIR>/combined-YYYY-MM-DD.log   every line of that day (JSON, one line each)
 *   <LOG_DIR>/error-YYYY-MM-DD.log      only the errors of that day
 *
 * Settings (.env, see .env.example): LOG_LEVEL, LOG_SAVE, LOG_DIR (default "logs"), LOG_KEEP_DAYS
 * (default 14: a day's files are deleted 14 days after that day; 0 keeps them all) and
 * LOG_MAX_FILE_MB (default 100: past it a day's file gets nothing more that day, so an error
 * that repeats endlessly can't fill the disk). The API and `npm run worker` share the files.
 *
 * If the console the server was started from goes away (its window closed), writing to it fails
 * with EPIPE. That error used to be logged... to the console, which failed again, in a loop that
 * wrote gigabytes. Now the console is simply left out and the files keep everything.
 */
import fs from 'fs';
import path from 'path';
import winston from 'winston';
import Transport from 'winston-transport';
import config, { settingProblems } from './config';

const MESSAGE = Symbol.for('message');
const LOG_NAMES = ['combined', 'error'];

/** The local date as YYYY-MM-DD: a day's file is named by the server's own calendar. */
export const localDay = (when: Date = new Date()): string => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
};

/**
 * Deletes <dir>/<name>-YYYY-MM-DD.log files dated more than `keepDays` days before `today`
 * (keepDays 14 keeps today's and the 14 days before it). 0 keeps everything. Returns the names
 * of the files deleted. Other files in the folder are never touched.
 */
export const removeOldLogFiles = (dir: string, names: string[], keepDays: number, today: Date = new Date()): string[] => {
  if (!(keepDays > 0)) return [];
  const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() - keepDays);
  const oldest = localDay(cutoff);
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const file of files) {
    const match = /^(.+)-(\d{4}-\d{2}-\d{2})\.log$/.exec(file);
    if (!match || !names.includes(match[1]) || match[2] >= oldest) continue;
    try {
      fs.unlinkSync(path.join(dir, file));
      removed.push(file);
    } catch {
      // The other process (API or worker) deleted it first, or it can't be deleted now: next day.
    }
  }
  return removed;
};

interface DailyFileOptions {
  dir: string;
  name: string;
  keepDays: number;
  maxBytes: number;
  level?: string;
  format?: winston.Logform.Format;
  /** Told (on a later tick) which old files were deleted when a new day's file was opened. */
  onRemoved?: (files: string[]) => void;
}

/** A winston transport writing one file per day, <dir>/<name>-YYYY-MM-DD.log. A log file never breaks a request. */
export class DailyFileTransport extends Transport {
  private readonly options: DailyFileOptions;
  private day = '';
  private stream: fs.WriteStream | null = null;
  private bytes = 0;
  private full = false;
  private lastProblemDay = '';
  private retryAt = 0;

  constructor(options: DailyFileOptions) {
    super({ level: options.level, format: options.format });
    this.options = options;
  }

  /** The file a given day's lines go to. */
  fileFor(day: string): string {
    return path.join(this.options.dir, `${this.options.name}-${day}.log`);
  }

  log(info: any, next: () => void): void {
    setImmediate(() => this.emit('logged', info));
    try {
      const day = localDay();
      if (day !== this.day || (!this.stream && Date.now() >= this.retryAt)) this.open(day);
      const line = `${info[MESSAGE]}\n`;
      const size = Buffer.byteLength(line);
      if (this.stream && !this.full) {
        if (this.options.maxBytes > 0 && this.bytes + size > this.options.maxBytes) {
          this.full = true;
          this.stream.write(
            `${JSON.stringify({
              level: 'warn',
              message: `${path.basename(this.fileFor(day))} reached LOG_MAX_FILE_MB (${Math.round(this.options.maxBytes / 1048576)} MB): nothing more is written to it today. The console still shows every line.`,
              timestamp: new Date().toISOString(),
            })}\n`,
          );
        } else {
          this.stream.write(line);
          this.bytes += size;
        }
      }
    } catch (err) {
      this.problem(err);
    }
    next();
  }

  close(): void {
    this.stream?.end();
    this.stream = null;
  }

  private open(day: string): void {
    this.stream?.end();
    this.stream = null;
    this.day = day;
    this.full = false;
    fs.mkdirSync(this.options.dir, { recursive: true });
    const file = this.fileFor(day);
    try {
      this.bytes = fs.statSync(file).size; // the other process may have written today's file already
    } catch {
      this.bytes = 0;
    }
    if (this.options.maxBytes > 0 && this.bytes >= this.options.maxBytes) this.full = true;
    const stream = fs.createWriteStream(file, { flags: 'a' });
    stream.on('error', (err) => {
      if (this.stream === stream) this.stream = null;
      this.retryAt = Date.now() + 60_000; // tried again a minute later
      this.problem(err);
    });
    this.stream = stream;
    const removed = removeOldLogFiles(this.options.dir, [this.options.name], this.options.keepDays);
    if (removed.length && this.options.onRemoved) setImmediate(() => this.options.onRemoved?.(removed));
  }

  /** A log file that can't be written (disk full, no permission): said once a day, on stderr only. */
  private problem(err: unknown): void {
    const day = localDay();
    if (this.lastProblemDay === day) return;
    this.lastProblemDay = day;
    try {
      process.stderr.write(`[logger] ${this.options.name} log file can't be written: ${(err as Error)?.message || err}\n`);
    } catch {
      // no console either
    }
  }
}

const enumerateErrorFormat = winston.format((info) => {
  if (info instanceof Error) {
    // An Error's message isn't enumerable, so the JSON files used to leave it out: make it a plain
    // property holding the stack (which starts with the message).
    Object.defineProperty(info, 'message', { value: info.stack || info.message, enumerable: true, writable: true, configurable: true });
  }
  return info;
});

const consoleFormat = winston.format.combine(
  enumerateErrorFormat(),
  config.env === 'development' ? winston.format.colorize() : winston.format.uncolorize(),
  winston.format.splat(),
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.printf(({ level, message, timestamp }) => `[${timestamp}] ${level}: ${message}`)
);

const fileJsonFormat = winston.format.combine(enumerateErrorFormat(), winston.format.timestamp(), winston.format.json());

const settings = config.logs;
const logDir = path.resolve(process.cwd(), settings.dir);
const defaultDir = path.resolve(process.cwd(), 'logs');
try {
  fs.mkdirSync(defaultDir, { recursive: true }); // queue.log is written there too
} catch {
  // a log folder that can't be made is reported by the file itself
}
const writeFiles = settings.save && config.env !== 'test';

const consoleTransport = new winston.transports.Console({
  stderrLevels: ['error'],
  format: consoleFormat,
});

const fileTransports = writeFiles
  ? [
      new DailyFileTransport({
        dir: logDir,
        name: 'error',
        level: 'error',
        format: fileJsonFormat,
        keepDays: settings.keepDays,
        maxBytes: settings.maxFileMb * 1048576,
        onRemoved: (files) => logger.info(`[Logs] Deleted ${files.length} error log file(s) older than ${settings.keepDays} days (LOG_KEEP_DAYS).`),
      }),
      new DailyFileTransport({
        dir: logDir,
        name: 'combined',
        format: fileJsonFormat,
        keepDays: settings.keepDays,
        maxBytes: settings.maxFileMb * 1048576,
        onRemoved: (files) => logger.info(`[Logs] Deleted ${files.length} log file(s) older than ${settings.keepDays} days (LOG_KEEP_DAYS).`),
      }),
    ]
  : [];

const logger = winston.createLogger({
  level: settings.level,
  // Here, not only per transport: each transport formats a plain copy of the entry, which is no
  // longer an Error, so `logger.error(err)` would reach the files without its message.
  format: enumerateErrorFormat(),
  transports: [consoleTransport, ...fileTransports],
});

// A console that went away: leave it out instead of failing (and logging the failure) forever.
let consoleGone = false;
const onConsoleError = (err: NodeJS.ErrnoException) => {
  if (consoleGone) return;
  consoleGone = true;
  consoleTransport.silent = true;
  setImmediate(() =>
    logger.warn(`[Logs] The console can't be written to (${err?.code || err?.message || err}): from now on log lines go to the log files only.`),
  );
};
process.stdout.on('error', onConsoleError);
process.stderr.on('error', onConsoleError);
// A transport error must not become an uncaught exception that is logged through the same transport.
logger.on('error', () => undefined);

if (config.env !== 'test') {
  const keep = settings.keepDays > 0 ? `kept ${settings.keepDays} days (LOG_KEEP_DAYS)` : 'kept forever (LOG_KEEP_DAYS=0)';
  const cap = settings.maxFileMb > 0 ? `at most ${settings.maxFileMb} MB a day each (LOG_MAX_FILE_MB)` : 'no size limit (LOG_MAX_FILE_MB=0)';
  logger.info(
    writeFiles
      ? `[Logs] Log files: ${path.join(logDir, 'combined-YYYY-MM-DD.log')} and error-YYYY-MM-DD.log, ${keep}, ${cap}; level ${settings.level}.`
      : `[Logs] No log files (LOG_SAVE=false); level ${settings.level}.`,
  );
  for (const problem of settingProblems) logger.warn(`[Config] ${problem}`);
  // The old logger's single files grew without end. They are no longer written (once the API and
  // the worker run this version); delete them when nothing in them is needed any more.
  for (const name of LOG_NAMES) {
    const old = path.join(defaultDir, `${name}.log`);
    try {
      const { size } = fs.statSync(old);
      if (size > 0) {
        logger.warn(`[Logs] ${old} (${(size / 1073741824).toFixed(1)} GB) is from the old logger and no longer written: delete it when you no longer need it.`);
      }
    } catch {
      // not there: nothing to say
    }
  }
}

export default logger;
