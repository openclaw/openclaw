import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  publishEncodedSessionTranscriptArchive,
  resolveRegisteredSqliteTranscriptArchiveName,
  resolveSqliteArchiveTemporaryPath,
  resolveSqliteTranscriptArchivePath,
  writeTranscriptArchive,
} from "./session-accessor.sqlite-archive-artifact.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

function archiveInput() {
  const bytes = Buffer.from("retained transcript\n");
  return {
    archiveDirectory: tempDirs.make("openclaw-archive-publication-"),
    archiveName: "session.jsonl",
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

describe("registered transcript archive filenames", () => {
  const archive = {
    archiveDirectory: "archives",
    identityOwner: "registry",
    reason: "reset",
    nowMs: 1_700_000_000_000,
  } as const;

  it.each(["con", "NuL.txt", "COM1", "lpt².log", 'a"b', "a?b", "a\tb"])(
    "hashes a Windows-incompatible ID %j",
    (sessionId) => {
      const name = path.basename(resolveSqliteTranscriptArchivePath({ ...archive, sessionId }));
      const hash = createHash("sha256").update(sessionId).digest("hex");
      expect(name.startsWith(`session-${hash}.jsonl.reset.`)).toBe(true);
    },
  );

  it("only accepts a literal pending name for its own generation and encoding", () => {
    const row = {
      archiveDirectory: archive.archiveDirectory,
      createdAt: archive.nowMs,
      encoding: "identity",
      generation: "first",
      reason: archive.reason,
      sessionId: "cron:fixture",
    } as const;
    const name = resolveRegisteredSqliteTranscriptArchiveName(row);
    const literal = row.sessionId + name.slice(name.indexOf("."));
    const recover = (pendingName: string) =>
      resolveRegisteredSqliteTranscriptArchiveName({ ...row, pendingName });
    expect(recover(literal)).toBe(process.platform === "win32" ? name : literal);
    expect(recover(literal.replace(".first", ".other"))).toBe(name);
    expect(recover(`${literal}.zst`)).toBe(name);
    expect(recover(name)).toBe(name);
  });

  it.runIf(process.platform === "win32")("keeps a released basename after a drive change", () => {
    const row = {
      archiveDirectory: "E:\\archives",
      createdAt: archive.nowMs,
      encoding: "zstd",
      generation: "original",
      reason: archive.reason,
      sessionId: "C:fixture",
    } as const;
    const name = resolveRegisteredSqliteTranscriptArchiveName(row);
    const pendingName = "fixture" + name.slice(name.indexOf("."));
    expect(resolveRegisteredSqliteTranscriptArchiveName({ ...row, pendingName })).toBe(pendingName);
    expect(
      resolveRegisteredSqliteTranscriptArchiveName({
        ...row,
        pendingName: pendingName.slice(0, -4),
      }),
    ).toBe(name);
  });

  it.each(["cron-fixture", "NULL", "COM10", "notes.v2"])("keeps %s readable", (sessionId) => {
    const name = path.basename(resolveSqliteTranscriptArchivePath({ ...archive, sessionId }));
    expect(name.startsWith(`${sessionId}.jsonl.reset.`)).toBe(true);
  });

  it.each(["nested/cron:id", "nested\\cron:id", `nested/${"x".repeat(89)}`])(
    "rejects invalid literal paths in %s",
    (sessionId) => {
      expect(() => resolveSqliteTranscriptArchivePath({ ...archive, sessionId })).toThrow(
        "Cannot archive SQLite transcript outside",
      );
    },
  );

  it.each(["/", "\\"])("hashes an ID above 96 bytes before interpreting %s", (separator) => {
    const sessionId = `nested${separator}${"é".repeat(45)}`;
    const hash = createHash("sha256").update(sessionId).digest("hex");
    const name = path.basename(resolveSqliteTranscriptArchivePath({ ...archive, sessionId }));
    expect(name.startsWith(`session-${hash}.jsonl.reset.`)).toBe(true);
  });
});

describe("sqlite archive temporary filenames", () => {
  it.each(["tmp", "stage", "jsonl-stage"])(
    "bounds a %s temporary name inside the archive directory",
    (suffix) => {
      const archiveDirectory = tempDirs.make("openclaw-archive-temp-");
      const archivePath = path.join(archiveDirectory, `${"n".repeat(200)}.jsonl.reset.20260101T000000000Z`);
      const tempPath = resolveSqliteArchiveTemporaryPath(archivePath, suffix);

      expect(path.dirname(tempPath)).toBe(archiveDirectory);
      expect(path.basename(tempPath)).toMatch(new RegExp(`^\\.[0-9a-f-]{36}\\.${suffix}$`, "u"));
    },
  );
});

describe("encoded transcript archive publication", () => {
  it("verifies and reuses highly compressed archives against their source byte count", () => {
    const { archiveDirectory } = archiveInput();
    const content = "x".repeat(2 * 1024 * 1024);
    const input = { archiveDirectory, content, sessionId: "high-expansion" };
    const archivePath = writeTranscriptArchive(input);
    expect(
      zstdDecompressSync(fs.readFileSync(archivePath), {
        maxOutputLength: Buffer.byteLength(content),
      }).toString("utf8"),
    ).toBe(content);
    expect(writeTranscriptArchive(input)).toBe(archivePath);
  });

  it.each(["writeFileSync", "fsyncSync"] as const)(
    "cleans its unpublished temporary file when %s fails",
    (operation) => {
      const input = archiveInput();
      const failure = Object.assign(new Error("archive storage is full"), { code: "ENOSPC" });
      vi.spyOn(fs, operation).mockImplementationOnce(() => {
        throw failure;
      });

      expect(() => publishEncodedSessionTranscriptArchive(input)).toThrow(failure);
      expect(fs.readdirSync(input.archiveDirectory)).toEqual([]);

      const archivePath = publishEncodedSessionTranscriptArchive(input);
      expect(fs.readFileSync(archivePath)).toEqual(input.bytes);
      expect(fs.readdirSync(input.archiveDirectory)).toEqual([input.archiveName]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "publishes an archive whose name leaves no room for a derived temporary name",
    () => {
      const bytes = Buffer.from("retained transcript\n");
      const archiveName = `${"s".repeat(200)}.jsonl.deleted.20260101T000000000Z`;
      const input = {
        archiveDirectory: tempDirs.make("openclaw-archive-longname-"),
        archiveName,
        bytes,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };

      const archivePath = publishEncodedSessionTranscriptArchive(input);

      expect(path.basename(archivePath)).toBe(archiveName);
      expect(fs.readFileSync(archivePath)).toEqual(bytes);
      expect(fs.readdirSync(input.archiveDirectory)).toEqual([archiveName]);
    },
  );

  it("preserves a colliding temporary file that it did not create", () => {
    const input = archiveInput();
    const originalOpen = fs.openSync;
    const priorBytes = Buffer.from("another publisher's temporary bytes");
    let collisionPath = "";
    vi.spyOn(fs, "openSync").mockImplementationOnce((filePath, flags, mode) => {
      collisionPath = filePath.toString();
      fs.writeFileSync(filePath, priorBytes);
      return originalOpen(filePath, flags, mode);
    });

    expect(() => publishEncodedSessionTranscriptArchive(input)).toThrow(/EEXIST/);
    expect(fs.readFileSync(collisionPath)).toEqual(priorBytes);
    expect(fs.readdirSync(input.archiveDirectory)).toEqual([path.basename(collisionPath)]);
  });
});
