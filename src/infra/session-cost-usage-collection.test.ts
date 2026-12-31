import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { resolveSqliteTranscriptArchivePath } from "../config/sessions/session-accessor.sqlite-archive-artifact.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import {
  listUsageCountedTranscriptSources,
  resolveUsageCostTranscriptFiles,
  type UsageCostCollectionAccess,
} from "./session-cost-usage-collection.js";

afterEach(() => vi.restoreAllMocks());

const access: UsageCostCollectionAccess = {
  listSqliteMetadataStores: () => [],
  resolveSqliteStorePath: (_agentId, storePath) => storePath,
  readSqliteArchives: async () => [],
  listSqliteInstances: async () => [],
  readSqliteStats: async () => [],
};

it("resolves the SQLite store once for all matching usage sources", async () => {
  vi.spyOn(fs.promises, "readdir").mockResolvedValue([]);
  const storePath = "sessions.json";
  const resolved = path.join("data", "agent.sqlite");
  const resolveSqliteStorePath = vi.fn(access.resolveSqliteStorePath).mockReturnValue(resolved);
  const options = {
    ...access,
    storePath,
    sessionsDir: "sessions",
    resolveSqliteStorePath,
    listSqliteInstances: async () => [
      { agentId: "main", sessionId: "a:1", updatedAtMs: 12, generation: "first" },
      { agentId: "other", sessionId: "foreign", updatedAtMs: 15 },
      { agentId: "main", sessionId: "old", updatedAtMs: 9 },
      { agentId: "main", sessionId: "b", updatedAtMs: 10, generation: null },
    ],
  };

  const sources = await listUsageCountedTranscriptSources("MAIN", { ...options, minMtimeMs: 10 });
  expect(resolveSqliteStorePath).toHaveBeenCalledExactlyOnceWith("main", storePath);
  const marker = (sessionId: string) =>
    formatSqliteSessionFileMarker({ agentId: "main", sessionId, storePath: resolved });
  expect(sources).toEqual([
    {
      kind: "sqlite",
      sourcePath: marker("a:1"),
      sessionId: "a:1",
      mtimeMs: 12,
      generation: "first",
    },
    { kind: "sqlite", sourcePath: marker("b"), sessionId: "b", mtimeMs: 10, generation: null },
  ]);

  resolveSqliteStorePath.mockClear();
  await expect(
    listUsageCountedTranscriptSources("main", { ...options, minMtimeMs: 13 }),
  ).resolves.toEqual([]);
  expect(resolveSqliteStorePath).not.toHaveBeenCalled();
});

it("treats a removed selected transcript as absent", async () => {
  vi.spyOn(fs.promises, "stat").mockRejectedValueOnce(
    Object.assign(new Error("missing"), { code: "ENOENT" }),
  );
  await expect(
    resolveUsageCostTranscriptFiles(["/synthetic/removed.jsonl"], access),
  ).resolves.toEqual([undefined]);
});

it("keeps the deferred winner when retention removes the requested archive after stat", () =>
  withTempDir("usage-retention-", async (dir) => {
    const sessionId = "a".repeat(97);
    const archive = {
      archiveDirectory: dir,
      sessionId,
      reason: "deleted" as const,
      nowMs: 1_700_000_000_000,
    };
    const requested = resolveSqliteTranscriptArchivePath({ ...archive, identityOwner: "filename" });
    const winner = resolveSqliteTranscriptArchivePath({ ...archive, identityOwner: "registry" });
    expect(winner).not.toBe(requested);
    await fs.promises.writeFile(requested, "old");
    const snapshot = await fs.promises.stat(requested);
    await fs.promises.unlink(requested);
    await fs.promises.writeFile(winner, "current");
    const stat = vi.spyOn(fs.promises, "stat").mockResolvedValueOnce(snapshot);

    const files = await resolveUsageCostTranscriptFiles([requested], {
      ...access,
      archiveScope: {
        agentId: "main",
        storePath: path.join(dir, "sessions.json"),
        includePrimaryAliases: true,
      },
      deferredArchives: new Map([[requested, winner]]),
      listSqliteMetadataStores: (storePath) => [storePath],
      readSqliteArchives: async (agentId, _storePath, names) =>
        names.map((archiveName) => ({ archiveName, agentId, sessionId })),
    });
    expect(stat).toHaveBeenNthCalledWith(1, requested);
    expect(files).toMatchObject([{ sourcePath: winner, filePath: winner, sessionId }]);
  }));

it.each(["winner", "alias"])(
  "uses the newer inventory when a deferred archive returns as the %s after stat",
  (restored) =>
    withTempDir("usage-return-", async (dir) => {
      const archive = path.join(dir, "session.jsonl.reset.2026-08-26T12-00-00.000Z");
      const primary = path.join(dir, "session.jsonl");
      await fs.promises.writeFile(archive, "old");
      await fs.promises.writeFile(primary, "current");
      const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
      const snapshot = await fs.promises.stat(archive);
      const stat = vi.spyOn(fs.promises, "stat");
      if (restored === "winner") {
        stat.mockResolvedValueOnce(snapshot);
      }
      stat.mockRejectedValueOnce(missing);
      const missingArchivePaths = new Map<string, string | undefined>();
      const files = await resolveUsageCostTranscriptFiles([archive], {
        ...access,
        archiveScope: {
          agentId: "main",
          storePath: path.join(dir, "sessions.json"),
          includePrimaryAliases: true,
        },
        deferredArchives: new Map([[archive, primary]]),
        missingArchivePaths,
      });
      expect(files).toMatchObject([{ sourcePath: primary, aliases: [archive] }]);
      expect(missingArchivePaths.size).toBe(0);
    }),
);

it.each(["EACCES", "EIO", "ENOTDIR"])(
  "preserves a selected transcript storage failure (%s)",
  async (code) => {
    const error = Object.assign(new Error(code), { code });
    vi.spyOn(fs.promises, "stat").mockRejectedValueOnce(error);
    await expect(
      resolveUsageCostTranscriptFiles(["/synthetic/unreadable.jsonl"], access),
    ).rejects.toBe(error);
  },
);
