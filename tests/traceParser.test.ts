import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractHtmlSnapshot } from '../src/traceParser';

/**
 * `yauzl` is mocked rather than fed real archives.
 *
 * The bug this module exists to defend against is a promise that never settles,
 * which wedges `onEnd` and hangs the whole run. Most of the branches that cause
 * that — an entry that is never matched on the second pass, a read stream that
 * errors, an archive that fails mid-scan — cannot be produced with a real zip
 * file. Faking the archive makes every one of them reachable and deterministic.
 *
 * Emission is asynchronous, matching yauzl. `traceParser` calls `readEntry()`
 * before it attaches its `entry`/`end`/`error` listeners, so a fake that emits
 * synchronously would drop those events and hang every test for the wrong
 * reason.
 */

type EntrySpec = { fileName: string; lastMod?: Date };

type ArchiveSpec = {
  entries?: EntrySpec[];
  /** `yauzl.open` reports an error instead of an archive. */
  openError?: boolean;
  /** `yauzl.open` succeeds but hands back no archive. */
  openNull?: boolean;
  /** The archive emits `error` while the scan pass is reading entries. */
  scanError?: boolean;
  /** `openReadStream` reports an error for the target entry. */
  readStreamError?: boolean;
  /** The entry opens, but the read stream then fails. */
  failRead?: boolean;
  /** `openReadStream` succeeds but hands back no stream. */
  nullStream?: boolean;
  /** The entry opens and stays open until the test pushes to it. */
  holdRead?: boolean;
};

/** Shared, mutable state. Hoisted so the mock factory can reach it. */
const state = vi.hoisted(() => ({
  archives: [] as ArchiveSpec[],
  instances: [] as { emit: (event: string, ...args: unknown[]) => boolean }[],
  heldStreams: [] as { push: (chunk: string | null) => boolean }[],
  /** Options each `yauzl.open` call received. */
  openOptions: [] as unknown[],
  openCalls: 0,
  readStreamCalls: 0,
  closeCalls: 0,
}));

vi.mock('yauzl', async () => {
  const { EventEmitter } = await import('node:events');
  const { Readable } = await import('node:stream');

  class FakeEntry {
    constructor(
      public fileName: string,
      private lastMod: Date
    ) {}
    getLastModDate(): Date {
      return this.lastMod;
    }
  }

  class FakeZipFile extends EventEmitter {
    index = 0;
    constructor(public spec: ArchiveSpec) {
      super();
    }
    close(): void {
      state.closeCalls++;
    }
    readEntry(): void {
      setImmediate(() => {
        if (this.spec.scanError) {
          this.emit('error', new Error('scan failed'));
          return;
        }
        const entries = this.spec.entries ?? [];
        if (this.index >= entries.length) {
          this.emit('end');
          return;
        }
        const entry = entries[this.index++];
        this.emit('entry', new FakeEntry(entry.fileName, entry.lastMod ?? new Date(0)));
      });
    }
    openReadStream(entry: FakeEntry, cb: (err: Error | null, stream?: Readable) => void): void {
      setImmediate(() => {
        state.readStreamCalls++;
        if (this.spec.readStreamError) {
          cb(new Error('openReadStream failed'));
          return;
        }
        if (this.spec.failRead) {
          cb(
            null,
            new Readable({
              read() {
                this.destroy(new Error('read failed'));
              },
            }) as Readable
          );
          return;
        }
        if (this.spec.nullStream) {
          cb(null, undefined);
          return;
        }
        if (this.spec.holdRead) {
          const held = new Readable({ read() {} });
          state.heldStreams.push(held as never);
          cb(null, held as Readable);
          return;
        }
        cb(null, Readable.from([Buffer.from(`<html>${entry.fileName}</html>`)]) as Readable);
      });
    }
  }

  const open = (
    _zipPath: string,
    options: unknown,
    cb: (err: Error | null, zipfile?: unknown) => void
  ): void => {
    const spec = state.archives[state.openCalls] ?? {};
    state.openCalls++;
    state.openOptions.push(options);
    setImmediate(() => {
      if (spec.openError) {
        cb(new Error('open failed'));
        return;
      }
      if (spec.openNull) {
        cb(null, undefined);
        return;
      }
      const zipfile = new FakeZipFile(spec);
      state.instances.push(zipfile);
      cb(null, zipfile);
    });
  };

  return { default: { open }, open };
});

const resetState = (): void => {
  state.archives = [];
  state.instances = [];
  state.heldStreams = [];
  state.openOptions = [];
  state.openCalls = 0;
  state.readStreamCalls = 0;
  state.closeCalls = 0;
};

/** Sentinel returned when a promise fails to settle. */
const HUNG = Symbol('hung');

/**
 * Resolves with the promise's value, or `HUNG` if it never settles.
 *
 * A hang is the failure mode worth testing for, and the default test timeout
 * would turn it into an opaque multi-second failure rather than an explicit
 * assertion.
 */
async function settles<T>(promise: Promise<T>, ms = 1000): Promise<T | typeof HUNG> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<typeof HUNG>((resolve) => {
    timer = setTimeout(() => resolve(HUNG), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

/** Yields until `predicate` holds, or throws once the event loop runs dry. */
async function waitFor(predicate: () => boolean, turns = 200): Promise<void> {
  for (let i = 0; i < turns; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('timed out waiting for condition');
}

describe('extractHtmlSnapshot', () => {
  let dir: string;
  let zipPath: string;
  let outputPath: string;

  beforeEach(() => {
    resetState();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-parser-'));
    zipPath = path.join(dir, 'trace.zip');
    outputPath = path.join(dir, 'snapshot.html');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const day = (n: number): Date => new Date(Date.UTC(2024, 0, n));

  /** Archives that find `a.html` on the scan pass and then extract it. */
  const extractable = (extra: Partial<ArchiveSpec> = {}): ArchiveSpec[] => [
    { entries: [{ fileName: 'resources/a.html', lastMod: day(1) }] },
    { entries: [{ fileName: 'resources/a.html', lastMod: day(1) }], ...extra },
  ];

  describe('finding the snapshot', () => {
    it('extracts the most recently modified snapshot', async () => {
      state.archives = [
        {
          entries: [
            { fileName: 'resources/older.html', lastMod: day(1) },
            { fileName: 'resources/newer.html', lastMod: day(9) },
          ],
        },
        { entries: [{ fileName: 'resources/newer.html', lastMod: day(9) }] },
      ];

      const result = await settles(extractHtmlSnapshot(zipPath, outputPath));

      expect(result).toBe(outputPath);
      expect(fs.readFileSync(outputPath, 'utf-8')).toContain('resources/newer.html');
      // Scanned once, then reopened to extract.
      expect(state.openCalls).toBe(2);
      expect(state.closeCalls).toBe(1);
    });

    it('keeps the first entry when two share a timestamp', async () => {
      state.archives = [
        {
          entries: [
            { fileName: 'resources/a.html', lastMod: day(3) },
            { fileName: 'resources/b.html', lastMod: day(3) },
          ],
        },
        { entries: [{ fileName: 'resources/a.html', lastMod: day(3) }] },
      ];

      expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBe(outputPath);
      expect(fs.readFileSync(outputPath, 'utf-8')).toContain('resources/a.html');
    });

    it('ignores html outside resources/ and non-html inside it', async () => {
      state.archives = [
        {
          entries: [
            { fileName: 'index.html', lastMod: day(5) },
            { fileName: 'resources/notes.txt', lastMod: day(5) },
          ],
        },
      ];

      expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBeUndefined();
      expect(state.openCalls).toBe(1);
      expect(fs.existsSync(outputPath)).toBe(false);
    });

    it('returns undefined for an empty archive', async () => {
      state.archives = [{}];

      expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBeUndefined();
    });
  });

  describe('settlement — the run must not hang', () => {
    it('resolves when the archive fails to open', async () => {
      state.archives = [{ openError: true }];

      expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBeUndefined();
    });

    it('resolves when open hands back no archive', async () => {
      state.archives = [{ openNull: true }];

      expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBeUndefined();
    });

    it('resolves when the scan pass errors', async () => {
      state.archives = [{ entries: [{ fileName: 'resources/a.html' }], scanError: true }];

      expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBeUndefined();
    });

    it('resolves when the reopen fails', async () => {
      state.archives = [
        { entries: [{ fileName: 'resources/a.html', lastMod: day(1) }] },
        { openError: true },
      ];

      expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBeUndefined();
    });

    it('resolves when the reopen hands back no archive', async () => {
      state.archives = [
        { entries: [{ fileName: 'resources/a.html', lastMod: day(1) }] },
        { openNull: true },
      ];

      expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBeUndefined();
    });

    it('resolves when the tracked entry is never matched on the reopen', async () => {
      // This is the hang: readEntry() walks off the end of the archive and
      // nothing settles the promise, so onEnd's Promise.all never resolves.
      state.archives = [
        { entries: [{ fileName: 'resources/a.html', lastMod: day(1) }] },
        { entries: [{ fileName: 'resources/b.html', lastMod: day(2) }] },
      ];

      expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBeUndefined();
    });

    it('resolves when openReadStream fails, and closes the archive', async () => {
      state.archives = extractable({ readStreamError: true });

      expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBeUndefined();
      expect(state.closeCalls).toBe(1);
    });

    it('resolves when openReadStream hands back no stream', async () => {
      // The guard is `err3 || !readStream`; only the first half is otherwise
      // exercised, so the null-stream half needs its own case.
      state.archives = extractable({ nullStream: true });

      expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBeUndefined();
      expect(state.closeCalls).toBe(1);
    });

    it('resolves when the read stream errors mid-read', async () => {
      // `.pipe()` does not forward source errors, so the read stream needs its
      // own handler or the promise hangs.
      state.archives = extractable({ failRead: true });

      expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBeUndefined();
      expect(state.closeCalls).toBe(1);
    });

    it('resolves when the output file cannot be written', async () => {
      state.archives = extractable();

      // A directory cannot be opened for writing.
      const result = await settles(extractHtmlSnapshot(zipPath, dir));

      expect(result).toBeUndefined();
      expect(state.closeCalls).toBe(1);
    });

    it('does not let end preempt a snapshot that is already extracting', async () => {
      state.archives = extractable({ holdRead: true });

      const promise = extractHtmlSnapshot(zipPath, outputPath);
      // Wait until the reopen has opened the entry, so `extracting` is set.
      await waitFor(() => state.readStreamCalls === 1);

      state.instances[1].emit('end');

      // Finish the write so the extraction can report success. A readable is
      // ended by pushing null; `end()` only exists on writable streams.
      state.heldStreams[0].push('<html>snapshot</html>');
      state.heldStreams[0].push(null);

      expect(await settles(promise)).toBe(outputPath);
    });

    it('settles once — the first outcome wins', async () => {
      state.archives = extractable({ holdRead: true });

      const promise = extractHtmlSnapshot(zipPath, outputPath);
      await waitFor(() => state.readStreamCalls === 1);

      // The archive errors while the write is still open. That settles the
      // promise, and the write finishing afterwards must not overwrite it.
      state.instances[1].emit('error', new Error('late failure'));

      state.heldStreams[0].push('<html>snapshot</html>');
      state.heldStreams[0].push(null);

      expect(await settles(promise)).toBeUndefined();
    });

    it('ignores an error emitted after extraction finished', async () => {
      state.archives = extractable();

      const result = await settles(extractHtmlSnapshot(zipPath, outputPath));
      expect(result).toBe(outputPath);

      state.instances[1].emit('error', new Error('trailing'));
      await waitFor(() => true);

      expect(result).toBe(outputPath);
    });
  });

  it('asks yauzl for lazy entries on both opens', async () => {
    state.archives = extractable();

    expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBe(outputPath);

    // Without lazyEntries yauzl buffers every entry up front, which for a large
    // trace.zip is a memory regression the extractor exists to avoid. The fake
    // archive ignores the options, so nothing else would notice if they changed.
    expect(state.openCalls).toBe(2);
    expect(state.openOptions).toEqual([{ lazyEntries: true }, { lazyEntries: true }]);
  });

  it('does not open a second archive when there is nothing to extract', async () => {
    state.archives = [{ entries: [{ fileName: 'readme.md' }] }];

    expect(await settles(extractHtmlSnapshot(zipPath, outputPath))).toBeUndefined();
    expect(state.openCalls).toBe(1);
  });
});
