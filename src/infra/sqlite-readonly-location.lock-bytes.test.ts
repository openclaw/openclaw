import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareSqliteReadOnlyLocationSyncInProcess } from "./sqlite-readonly-location.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

it("copies and verifies a snapshot without reading the main database lock bytes", () => {
  const lockStart = 0x4000_0000;
  const lockLength = 512;
  const size = lockStart + 4096;
  const root = tempDirs.make("openclaw-readonly-lock-bytes-");
  const sourcePath = path.join(root, "source.sqlite");
  fs.writeFileSync(sourcePath, "SQLite format 3\0", { mode: 0o600 });
  fs.truncateSync(sourcePath, size);
  const source = fs.openSync(sourcePath, "r+");
  try {
    fs.writeSync(source, Buffer.alloc(lockLength, 0xff), 0, lockLength, lockStart);
    fs.writeSync(source, Buffer.from([42]), 0, 1, lockStart + lockLength);
  } finally {
    fs.closeSync(source);
  }
  const sourceStat = fs.statSync(sourcePath, { bigint: true });
  const readSync = fs.readSync;
  vi.spyOn(fs, "readSync").mockImplementation(
    (
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offsetOrOptions?: number | fs.ReadOptions,
      length?: number,
      position?: fs.ReadPosition | null,
    ) => {
      const options =
        typeof offsetOrOptions === "number"
          ? { offset: offsetOrOptions, length, position }
          : offsetOrOptions;
      const start = options?.position;
      const count = options?.length ?? buffer.byteLength - (options?.offset ?? 0);
      if (
        typeof start === "number" &&
        start < lockStart + lockLength &&
        start + count > lockStart
      ) {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (stat.dev === sourceStat.dev && stat.ino === sourceStat.ino) {
          throw Object.assign(new Error("resource busy or locked, read"), { code: "EBUSY" });
        }
      }
      return readSync(fd, buffer, options);
    },
  );
  const prepared = prepareSqliteReadOnlyLocationSyncInProcess(sourcePath, root);
  try {
    const copy = fs.openSync(prepared.location, "r");
    try {
      const bytes = Buffer.alloc(lockLength + 1);
      expect(fs.readSync(copy, bytes, 0, bytes.length, lockStart)).toBe(bytes.length);
      expect(bytes.subarray(0, lockLength)).toEqual(Buffer.alloc(lockLength));
      expect(bytes[lockLength]).toBe(42);
      expect(fs.fstatSync(copy).size).toBe(size);
    } finally {
      fs.closeSync(copy);
    }
  } finally {
    expect(prepared.cleanup()).toBe(true);
  }
});
