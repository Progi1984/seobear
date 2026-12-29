import { closeSync, existsSync, ftruncateSync, openSync, readFileSync, readSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Page } from '../page/parse';
import { UsageError } from '../utils/target';
import { VERSION } from '../utils/version';
import type { Checked } from './crawler';

/** Bulky fields, read back from the disk when a rule needs them. */
const HEAVY = ['text', 'mainText', 'linkableText', 'blocks', 'jsonLd'] as const;
type Heavy = Pick<Page, (typeof HEAVY)[number]>;
type Light = Omit<Page, keyof Heavy>;

type Line =
  | { type: 'crawl'; version: string; key: string }
  | { type: 'content'; value: Heavy }
  | { type: 'page'; url: string; at: number; length: number; savedAt: string; value: Light }
  | { type: 'check'; url: string; value: Checked };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Whether a line can be used. A page always follows its content, whose place it gives. */
function isLine(line: unknown, previous: { type: string; at: number; length: number }): line is Line {
  if (!isObject(line)) return false;
  const { type, url, value } = line;
  if (type === 'content') return isObject(value);
  if (type === 'check') return typeof url === 'string' && isObject(value);
  return type === 'page' && typeof url === 'string' && typeof line.savedAt === 'string'
    && previous.type === 'content' && line.at === previous.at && line.length === previous.length
    && isObject(value) && [value.links, value.images, value.resources].every(Array.isArray);
}

const READ_SIZE = 1024 * 1024;
const NEWLINE = 10;

/** Failures that may not last: a resumed crawl tries these again. */
const isTemporary = (status: number | undefined) => status === undefined || status === 429 || status >= 500;

/** From this many pages without a lasting answer, and this share of them, the site was probably down. */
const OUTAGE_PAGES = 10;
const OUTAGE_SHARE = 0.1;

function isRunning(pid: number): boolean {
  // In a container, every run may have the same number.
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Two crawls that write to the same file would damage it. */
function lock(file: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      return writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt) throw new UsageError(`Cannot write ${file}: ${(error as Error).message}`);
    }
    let pid = NaN;
    try {
      pid = Number(readFileSync(file, 'utf8'));
    } catch {
      // Released in the meantime.
    }
    if (isRunning(pid)) {
      throw new UsageError(`${file.replace(/\.lock$/, '')} is used by another crawl (process ${pid}). If it is not, delete ${file}`);
    }
    // Left by a crawl that was killed.
    rmSync(file, { force: true });
  }
}

/**
 * Pages of a crawl on the disk, one JSON value per line. Writes are synchronous
 * and only append: whatever stops the crawl, every complete line can be used.
 */
export class PageStore {
  private readonly fd: number;
  private end = 0;
  private readonly saved = new Map<string, { at: number; length: number }>();
  private readonly checks = new Map<string, Checked>();
  private last?: { at: number; value: Heavy };
  private readonly strings = new Map<string, string>();
  /** Pages found in the file, and the date of the oldest one. */
  resumed = 0;
  oldest?: string;
  /** Pages read by this run, and those that could not be. */
  private added = 0;
  private failed = 0;

  private constructor(readonly file: string, private readonly keep: boolean, key: string) {
    if (keep) lock(`${file}.lock`);
    const exists = keep && existsSync(file);
    try {
      // Pages may come from a private site: only the user can read the file.
      this.fd = openSync(file, exists ? 'r+' : 'wx+', 0o600);
    } catch (error) {
      this.unlock();
      throw new UsageError(`Cannot write ${file}: ${(error as Error).message}`);
    }
    try {
      if (exists) this.load(key);
      if (!this.end) this.append({ type: 'crawl', version: VERSION, key });
    } catch (error) {
      closeSync(this.fd);
      this.unlock();
      throw error;
    }
  }

  private unlock(): void {
    if (this.keep) rmSync(`${this.file}.lock`, { force: true });
  }

  /** Temporary store, deleted by `close`. */
  static temporary(): PageStore {
    const store = new PageStore(join(tmpdir(), `seobear-${randomBytes(8).toString('hex')}.jsonl`), false, '');
    // An open file can be deleted, except on Windows: nothing is left behind, even after a crash.
    if (process.platform !== 'win32') rmSync(store.file, { force: true });
    return store;
  }

  /** Store kept until `close(true)`. `key` tells crawls apart. */
  static resumable(file: string, key: string): PageStore {
    return new PageStore(file, true, key);
  }

  private append(line: Line): { at: number; length: number } {
    const buffer = Buffer.from(`${JSON.stringify(line)}\n`);
    const at = this.end;
    try {
      for (let done = 0; done < buffer.length;) done += writeSync(this.fd, buffer, done, buffer.length - done, at + done);
    } catch (error) {
      const advice = this.keep ? 'Free some space, then run the same command' : 'Free some space, or set TMPDIR to a folder of another disk';
      throw new Error(`Cannot save the pages in ${dirname(this.file)}: ${(error as Error).message}. ${advice}`, { cause: error });
    }
    this.end += buffer.length;
    return { at, length: buffer.length };
  }

  private read<T extends Line>({ at, length }: { at: number; length: number }): T {
    const buffer = Buffer.allocUnsafe(length);
    for (let done = 0; done < length;) {
      const count = readSync(this.fd, buffer, done, length - done, at + done);
      if (!count) throw new Error(`${this.file} was cut during the crawl`);
      done += count;
    }
    return JSON.parse(buffer.toString('utf8')) as T;
  }

  private load(key: string): void {
    const chunk = Buffer.allocUnsafe(READ_SIZE);
    let pending: Buffer[] = [];
    let position = 0;
    let start = 0;
    const refuse = (reason: string): never => {
      throw new UsageError(`${this.file} ${reason}. Use another file, or delete it to start again`);
    };
    let previous = { type: '', at: 0, length: 0 };
    const accept = (text: string) => {
      let line: unknown;
      try {
        line = JSON.parse(text);
      } catch {
        return refuse(start === 0 ? 'is not a crawl in progress' : 'is damaged');
      }
      if (start === 0) {
        if (!isObject(line) || line.type !== 'crawl') return refuse('is not a crawl in progress');
        if (line.version !== VERSION) return refuse(`comes from seobear ${String(line.version)}`);
        if (line.key !== key) return refuse('belongs to a crawl of another site or with other options');
        return;
      }
      if (!isLine(line, previous)) return refuse('is damaged');
      const place = { at: start, length: Buffer.byteLength(text) + 1 };
      previous = { type: line.type, ...place };
      if (line.type === 'page') {
        this.saved.set(line.url, place);
        if (!this.oldest || line.savedAt < this.oldest) this.oldest = line.savedAt;
      } else if (line.type === 'check') {
        this.checks.set(line.url, line.value);
      }
    };
    for (let count = readSync(this.fd, chunk, 0, READ_SIZE, 0); count; count = readSync(this.fd, chunk, 0, READ_SIZE, position)) {
      let from = 0;
      for (let i = chunk.indexOf(NEWLINE); i !== -1 && i < count; i = chunk.indexOf(NEWLINE, from)) {
        accept(Buffer.concat([...pending, chunk.subarray(from, i)]).toString('utf8'));
        pending = [];
        from = i + 1;
        start = position + from;
      }
      if (from < count) pending.push(Buffer.from(chunk.subarray(from, count)));
      position += count;
    }
    // Nothing complete: never overwrite a file that is something else.
    if (!start && position) refuse('is not a crawl in progress');
    // The last line was being written when the crawl stopped.
    ftruncateSync(this.fd, start);
    this.end = start;
    this.resumed = this.saved.size;
  }

  /** One copy of each string: menus repeat the same links on every page. */
  private share(value: string): string {
    const known = this.strings.get(value);
    if (known !== undefined) return known;
    this.strings.set(value, value);
    return value;
  }

  private slim(light: Light, place: { at: number; length: number }): Page {
    for (const link of light.links) {
      link.url = this.share(link.url);
      link.text = this.share(link.text);
    }
    for (const image of light.images) image.src = this.share(image.src);
    light.resources = light.resources.map((url) => this.share(url));
    const page = light as Page;
    for (const field of HEAVY) {
      Object.defineProperty(page, field, {
        enumerable: true,
        // Rules often read several fields of a page in a row.
        get: () => {
          if (this.last?.at !== place.at) this.last = { at: place.at, value: this.read<Extract<Line, { type: 'content' }>>(place).value };
          return this.last.value[field];
        },
      });
    }
    return page;
  }

  has = (url: string): boolean => this.saved.has(url);

  /** Page saved by the crawl being resumed. */
  get(url: string): Page | undefined {
    const place = this.saved.get(url);
    if (!place) return undefined;
    const { value, at, length } = this.read<Extract<Line, { type: 'page' }>>(place);
    return this.slim(value, { at, length });
  }

  /** Moves the bulky part of a page to the disk. */
  add(url: string, page: Page): Page {
    const heavy = {} as Record<string, unknown>;
    const light = { ...page } as Record<string, unknown>;
    for (const field of HEAVY) {
      heavy[field] = page[field];
      delete light[field];
    }
    // Session cookies have no use here and must not stay on the disk.
    const headers = { ...page.headers };
    delete headers['set-cookie'];
    light.headers = headers;
    const value = light as unknown as Light;
    let place: { at: number; length: number };
    try {
      place = this.append({ type: 'content', value: heavy as unknown as Heavy });
    } catch (error) {
      // Structured data nested thousands of times cannot be written: such a page stays in memory.
      if (error instanceof RangeError) return page;
      throw error;
    }
    // A page that the browser could not render may work next time.
    const isFinal = !isTemporary(page.status) && !page.renderError;
    if (isTemporary(page.status)) this.failed++;
    else this.added++;
    if (this.keep && isFinal) this.append({ type: 'page', url, ...place, savedAt: new Date().toISOString(), value });
    return this.slim(value, place);
  }

  /** Counts a page that gave no answer at all. */
  addFailure(): void {
    this.failed++;
  }

  /**
   * So many pages failed that the site was probably down. Not when a resumed crawl
   * reads nothing more: these failures last, and the next crawl must start afresh.
   */
  get isOutage(): boolean {
    if (this.resumed && !this.added) return false;
    return this.failed >= OUTAGE_PAGES && this.failed >= OUTAGE_SHARE * (this.resumed + this.added + this.failed);
  }

  get failures(): number {
    return this.failed;
  }

  getCheck = (url: string): Checked | undefined => this.checks.get(url);

  addCheck(url: string, value: Checked): void {
    if (this.keep && !isTemporary(value.status)) this.append({ type: 'check', url, value });
  }

  /** Pages cannot be read any more. A resumable file is only deleted when the work is done. */
  close(done: boolean): void {
    closeSync(this.fd);
    if (done || !this.keep) this.delete();
    this.unlock();
  }

  delete(): void {
    rmSync(this.file, { force: true });
  }
}
