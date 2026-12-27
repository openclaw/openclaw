import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import {
  publishEncodedSessionTranscriptArchive,
  publishRegisteredTranscriptArchive,
  resolveRegisteredSqliteTranscriptArchiveName,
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

  it.each(["EACCES", "EPERM", "EXDEV"] as const)(
    "publishes the staged archive when link is refused with %s",
    async (code) => {
      const input = archiveInput();
      let staged: fs.BigIntStats | undefined;
      vi.spyOn(fs, "linkSync").mockImplementation((source) => {
        staged = fs.lstatSync(source, { bigint: true });
        throw Object.assign(new Error(`${code}: link refused`), { code });
      });

      const archivePath = await publishRegisteredTranscriptArchive(input);

      const published = fs.statSync(archivePath, { bigint: true });
      expect([published.dev, published.ino]).toEqual([staged?.dev, staged?.ino]);
      expect(fs.readFileSync(archivePath)).toEqual(input.bytes);
      expect(fs.readdirSync(input.archiveDirectory)).toEqual([input.archiveName]);
    },
  );

  it("removes the staging file when link fails for another reason", async () => {
    const input = archiveInput();
    const failure = Object.assign(new Error("archive storage is full"), { code: "ENOSPC" });
    vi.spyOn(fs, "linkSync").mockImplementation(() => {
      throw failure;
    });

    await expect(publishRegisteredTranscriptArchive(input)).rejects.toBe(failure);
    expect(fs.readdirSync(input.archiveDirectory)).toEqual([]);
  });

  it("preserves a colliding temporary file that it did not create", async () => {
    const input = archiveInput();
    const originalOpen = fs.openSync;
    const priorBytes = Buffer.from("another publisher's temporary bytes");
    let collisionPath = "";
    vi.spyOn(fs, "openSync").mockImplementationOnce((filePath, flags, mode) => {
      collisionPath = filePath.toString();
      fs.writeFileSync(filePath, priorBytes);
      return originalOpen(filePath, flags, mode);
    });

    await expect(publishRegisteredTranscriptArchive(input)).rejects.toThrow(/EEXIST/);
    expect(fs.readFileSync(collisionPath)).toEqual(priorBytes);
    expect(fs.readdirSync(input.archiveDirectory)).toEqual([path.basename(collisionPath)]);
  });

  it.each(["different file", "unknown Windows identity"] as const)(
    "keeps a replacement at the staging name (%s)",
    async (replacement) => {
      const input = archiveInput();
      let occupied = "";
      vi.spyOn(fs, "linkSync").mockImplementationOnce((source, target) => {
        occupied = source.toString();
        fs.renameSync(source, target);
        fs.writeFileSync(occupied, "new occupant", { flag: "wx" });
        if (replacement === "unknown Windows identity") {
          const current = fs.lstatSync(occupied, { bigint: true });
          mockProcessPlatform("win32");
          vi.spyOn(fs, "lstatSync").mockReturnValueOnce(
            Object.assign(current, { dev: 0n, ino: 0n }),
          );
        }
      });
      const archivePath = await publishRegisteredTranscriptArchive(input);
      expect(fs.readFileSync(archivePath)).toEqual(input.bytes);
      expect(fs.readFileSync(occupied, "utf8")).toBe("new occupant");
    },
  );

  it.each(["matching", "different"] as const)(
    "preserves a competing archive with %s bytes when a hard link is refused",
    async (contents) => {
      const input = archiveInput();
      const archivePath = path.join(input.archiveDirectory, input.archiveName);
      const priorBytes =
        contents === "matching" ? input.bytes : Buffer.from("concurrent archive bytes");
      let winner: fs.BigIntStats | undefined;
      vi.spyOn(fs, "linkSync").mockImplementationOnce(() => {
        fs.writeFileSync(archivePath, priorBytes, { flag: "wx" });
        winner = fs.statSync(archivePath, { bigint: true });
        throw Object.assign(new Error("link refused"), { code: "EACCES" });
      });

      const publication = publishRegisteredTranscriptArchive(input);
      if (contents === "matching") {
        await expect(publication).resolves.toBe(archivePath);
      } else {
        await expect(publication).rejects.toThrow(/verification failed/);
      }
      const published = fs.statSync(archivePath, { bigint: true });
      expect([published.dev, published.ino]).toEqual([winner?.dev, winner?.ino]);
      expect(fs.readFileSync(archivePath)).toEqual(priorBytes);
      expect(fs.readdirSync(input.archiveDirectory)).toEqual([input.archiveName]);
    },
  );
});
