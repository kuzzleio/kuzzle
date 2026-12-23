/**
 * A fake `node:fs`, holding only what a subject under test actually calls.
 *
 * It is a module-level singleton because `vi.mock`'s factory is hoisted above
 * everything a spec writes: the object the mocked module answers has to exist
 * before the first import, so tests reach for {@link resetFs} in a
 * `beforeEach` rather than building a new one.
 */
import { Readable, Writable } from "node:stream";

import { vi } from "vitest";

/**
 * Real streams, because the subject gzips through `stream/promises`
 * `pipeline`: a read stream with a few bytes in it, and a write stream that
 * discards them.
 */
const sourceStream = (): Readable => Readable.from([Buffer.from("core")]);
const sinkStream = (): Writable =>
  new Writable({ write: (_chunk, _encoding, done) => done() });

export const fs = {
  accessSync: vi.fn(),
  /** The real values, so a subject that ORs them gets a number. */
  constants: { R_OK: 4, W_OK: 2, X_OK: 1 },
  copyFileSync: vi.fn(),
  createReadStream: vi.fn(sourceStream),
  createWriteStream: vi.fn(sinkStream),
  existsSync: vi.fn(() => false),
  lstatSync: vi.fn(() => ({ isFile: () => true })),
  mkdirSync: vi.fn(),
  readdirSync: vi.fn((): string[] => []),
  readFileSync: vi.fn(),
  rmSync: vi.fn(),
  statSync: vi.fn(),
  unlinkSync: vi.fn(),
  writeFileSync: vi.fn(),
};

/** Puts every stub back to the behaviour declared above. */
export function resetFs(): void {
  for (const value of Object.values(fs)) {
    if (vi.isMockFunction(value)) {
      value.mockReset();
    }
  }

  fs.createReadStream.mockImplementation(sourceStream);
  fs.createWriteStream.mockImplementation(sinkStream);
  fs.existsSync.mockReturnValue(false);
  fs.lstatSync.mockReturnValue({ isFile: () => true });
  fs.readdirSync.mockReturnValue([]);
}
