import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createInertRuntime } from "../cli/test-runtime-mock.js";
import { makeBackupResult } from "../infra/backup-create.test-support.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { backupCreateCommand } from "./backup.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const {
  createBackupArchiveMock,
  createBackupArchiveWithIntegrityReceiptsMock,
  verifyCreatedBackupArchiveMock,
  recordBackupRunOutcomeMock,
} = vi.hoisted(() => ({
  createBackupArchiveMock: vi.fn(),
  createBackupArchiveWithIntegrityReceiptsMock: vi.fn(),
  verifyCreatedBackupArchiveMock: vi.fn(),
  recordBackupRunOutcomeMock: vi.fn(),
}));

vi.mock("../infra/backup-create.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/backup-create.js")>()),
  createBackupArchive: createBackupArchiveMock,
  createBackupArchiveWithIntegrityReceipts: createBackupArchiveWithIntegrityReceiptsMock,
}));

vi.mock("./backup-verify.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./backup-verify.js")>()),
  verifyCreatedBackupArchive: verifyCreatedBackupArchiveMock,
}));

// mock-isolation: Archive settlement uses a controlled outcome; routing has real-ledger coverage.
vi.mock("../cli/local-state-owner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/local-state-owner.js")>()),
  runWithLocalStateOwner: recordBackupRunOutcomeMock,
}));

describe("backupCreateCommand verification", () => {
  const roots = useAutoCleanupTempDirTracker(afterEach);
  beforeEach(() => {
    createBackupArchiveMock.mockReset();
    createBackupArchiveWithIntegrityReceiptsMock.mockReset();
    verifyCreatedBackupArchiveMock.mockReset();
    recordBackupRunOutcomeMock.mockReset();
    vi.stubEnv("OPENCLAW_STATE_DIR", roots.make("backup-verify-"));
    const databasePath = resolveOpenClawStateSqlitePath();
    mkdirSync(path.dirname(databasePath), { recursive: true });
    writeFileSync(databasePath, "", { flag: "wx" });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("formats created archives with included and skipped paths", async () => {
    createBackupArchiveMock.mockResolvedValue(
      makeBackupResult({
        verified: true,
        skippedVolatileCount: 3,
        assets: [
          {
            kind: "state",
            sourcePath: "/state",
            archivePath: "archive/state",
            displayPath: "~/.openclaw",
          },
        ],
        skipped: [
          {
            kind: "workspace",
            sourcePath: "/workspace",
            displayPath: "~/Projects/openclaw",
            reason: "covered",
            coveredBy: "~/.openclaw",
          },
        ],
      }),
    );
    const runtime = createTestRuntime();
    await backupCreateCommand(runtime);
    expect(runtime.log).toHaveBeenCalledExactlyOnceWith(
      [
        "Backup archive: /tmp/openclaw-backup.tar.gz",
        "Included 1 path:",
        "- state: ~/.openclaw",
        "Skipped 1 path:",
        "- workspace: ~/Projects/openclaw (covered by ~/.openclaw)",
        "Created /tmp/openclaw-backup.tar.gz",
        "Skipped 3 volatile files (live sessions, cron logs, queues, managed runtime paths, sockets, pid/tmp).",
        "Archive verification: passed",
      ].join("\n"),
    );
  });

  it("verifies the archive and settles outcome recording before reporting completion", async () => {
    createBackupArchiveWithIntegrityReceiptsMock.mockResolvedValue({
      result: makeBackupResult({ verified: false }),
      receipts: new Map(),
    });
    verifyCreatedBackupArchiveMock.mockResolvedValue({
      ok: true,
      archivePath: "/tmp/openclaw-backup.tar.gz",
    });

    const recording = createDeferred();
    const recordingStarted = createDeferred();
    recordBackupRunOutcomeMock.mockImplementationOnce(() => {
      recordingStarted.resolve();
      return recording.promise;
    });
    const runtime = createTestRuntime();
    const pending = backupCreateCommand(runtime, { verify: true });
    await recordingStarted.promise;
    expect(runtime.log).not.toHaveBeenCalled();
    recording.resolve();
    const result = await pending;
    expect(runtime.log).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Archive verification: passed"),
    );

    expect(result.verified).toBe(true);
    expect(verifyCreatedBackupArchiveMock).toHaveBeenCalledExactlyOnceWith(
      "/tmp/openclaw-backup.tar.gz",
      new Map(),
      expect.any(Function),
    );
  });

  it("keeps progress on stderr for JSON backups without exposing source paths", async () => {
    createBackupArchiveMock.mockImplementation(async (options) => {
      options.onProgress({ stage: "sqlite-source-integrity", phase: "start", bytes: 4096 });
      return makeBackupResult({ verified: true });
    });
    const runtime = createInertRuntime(vi);
    await backupCreateCommand(runtime, { json: true });

    expect(runtime.error).toHaveBeenCalledWith(
      "Backup progress: stage=sqlite-source-integrity phase=start bytes=4096",
    );
    expect(runtime.log).not.toHaveBeenCalled();
    expect(runtime.writeJson).toHaveBeenCalledOnce();
  });

  it("does not claim completion when both backup and outcome recording fail", async () => {
    const backupError = new Error("snapshot failed");
    createBackupArchiveMock.mockRejectedValue(backupError);
    recordBackupRunOutcomeMock.mockRejectedValue(new Error("café\x1b[31m\nrecord failed"));
    const runtime = createTestRuntime();

    await expect(backupCreateCommand(runtime)).rejects.toBe(backupError);

    expect(runtime.error).toHaveBeenCalledWith(
      "Warning: the backup outcome could not be recorded: café\\nrecord failed",
    );
  });
});
