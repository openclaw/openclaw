// Backup create/verify tests cover archive creation, runtime output, and verification failure handling.
import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { makeBackupResult } from "../infra/backup-create.test-support.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { backupCreateCommand } from "./backup.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("node:fs") & { default: typeof import("node:fs") }
  >();
  const overrides = { existsSync: vi.fn(actual.existsSync) };
  return { ...actual, ...overrides, default: { ...actual.default, ...overrides } };
});
const { existsSync: nativeExistsSync } = await vi.importActual<typeof import("node:fs")>("node:fs");

const createBackupArchiveMock = vi.hoisted(() => vi.fn());
const verifyBackupArchiveMock = vi.hoisted(() => vi.fn());
const writeRuntimeJsonMock = vi.hoisted(() => vi.fn());
const recordBackupRunOutcomeMock = vi.hoisted(() => vi.fn());

vi.mock("../infra/backup-create.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/backup-create.js")>()),
  createBackupArchive: createBackupArchiveMock,
}));

vi.mock("./backup-verify.js", () => ({
  verifyBackupArchive: verifyBackupArchiveMock,
}));

vi.mock("../runtime.js", async () => {
  const actual = await vi.importActual<typeof import("../runtime.js")>("../runtime.js");
  return {
    ...actual,
    writeRuntimeJson: writeRuntimeJsonMock,
  };
});

// mock-isolation: Archive settlement uses a controlled outcome; routing has real-ledger coverage.
vi.mock("../cli/local-state-owner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/local-state-owner.js")>()),
  runWithLocalStateOwner: recordBackupRunOutcomeMock,
}));

describe("backupCreateCommand verification", () => {
  beforeEach(() => {
    createBackupArchiveMock.mockReset();
    verifyBackupArchiveMock.mockReset();
    writeRuntimeJsonMock.mockReset();
    recordBackupRunOutcomeMock.mockReset();
    const databasePath = resolveOpenClawStateSqlitePath();
    vi.mocked(existsSync)
      .mockReset()
      .mockImplementation((value) => value === databasePath || nativeExistsSync(value));
  });

  afterEach(() => vi.restoreAllMocks());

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
    createBackupArchiveMock.mockResolvedValue(makeBackupResult({ verified: false }));
    verifyBackupArchiveMock.mockResolvedValue({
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
    expect(verifyBackupArchiveMock).toHaveBeenCalledExactlyOnceWith(
      "/tmp/openclaw-backup.tar.gz",
      [],
      expect.any(Function),
    );
  });

  it("keeps progress on stderr for JSON backups without exposing source paths", async () => {
    const warnings = [
      "SQLite file archived as opaque bytes without a live snapshot or integrity checks: /state/browser.sqlite",
      "SQLite file archived as opaque bytes without a live snapshot or integrity checks: /state/browser.sqlite-wal",
      "SQLite file archived as opaque bytes without a live snapshot or integrity checks: /state/browser.sqlite-shm",
      "Skipped unresolvable opaque SQLite link: /state/loop.sqlite",
    ];
    const result = makeBackupResult({ verified: true, warnings: [...warnings] });
    createBackupArchiveMock.mockImplementation(async (options) => {
      options.onProgress({ stage: "sqlite-source-integrity", phase: "start", bytes: 4096 });
      return result;
    });
    const runtime = createTestRuntime();
    await backupCreateCommand(runtime, { json: true });

    expect(runtime.error).toHaveBeenCalledWith(
      "Backup progress: stage=sqlite-source-integrity phase=start bytes=4096",
    );
    expect(runtime.log).not.toHaveBeenCalled();
    expect(writeRuntimeJsonMock).toHaveBeenCalledExactlyOnceWith(
      runtime,
      makeBackupResult({ verified: true, warnings }),
    );
  });

  it("summarizes copied SQLite file entries and keeps skipped links and other warnings visible", async () => {
    const paths = [
      ...Array.from({ length: 171 }, (_, index) => `/state/private-${index}.sqlite`),
      "/state/private-0.sqlite-wal",
      "/state/private-0.sqlite-shm",
    ];
    const skippedLink = "Skipped unresolvable opaque SQLite link: /state/loop.sqlite";
    const vanishedEntry = "Skipped vanished entry (ENOENT): /state/missing.json";
    const warnings = [
      ...paths.map(
        (sourcePath) =>
          `SQLite file archived as opaque bytes without a live snapshot or integrity checks: ${sourcePath}`,
      ),
      skippedLink,
      vanishedEntry,
    ];
    const finishedWrite = {
      stage: "archive-write",
      phase: "done",
      bytes: 3 * 1024 ** 3,
      outputBytes: 1.5 * 1024 ** 3,
    };
    createBackupArchiveMock.mockImplementation(async (options) => {
      options.onProgress({ ...finishedWrite, outputBytes: 4096 });
      options.onProgress(finishedWrite);
      return makeBackupResult({ warnings });
    });
    verifyBackupArchiveMock.mockImplementation(async (_archive, _requiredSnapshots, report) => {
      report({ stage: "verify-sqlite-integrity", phase: "done" });
    });
    const runtime = createTestRuntime();
    const onProgress = vi.fn();

    await backupCreateCommand(runtime, { verify: true, onProgress });

    const output = runtime.log.mock.calls[0]?.[0];
    expect(output).toContain(
      "Archived 173 SQLite-related file entries without database consistency checks.",
    );
    expect(output).toContain("--json");
    expect(output).toContain("Archive size: 1.50 GiB");
    expect(output).toContain("Archive verification: passed");
    expect(output).toContain("SQLite snapshot integrity checks: passed (1 image checked)");
    expect(output).toContain(skippedLink);
    expect(output).toContain(vanishedEntry);
    expect(output).not.toContain("/state/private-");
    expect(onProgress).toHaveBeenCalledWith(finishedWrite);
  });

  it.each([
    { dryRun: false, status: "Archive verification: skipped (use --verify)" },
    { dryRun: true, status: "Dry run only; archive was not written." },
  ])("reports $status with an empty warning list", async ({ dryRun, status }) => {
    createBackupArchiveMock.mockResolvedValue(makeBackupResult({ dryRun, warnings: [] }));
    const runtime = createTestRuntime();

    await backupCreateCommand(runtime, { dryRun, verify: dryRun });

    const output = runtime.log.mock.calls[0]?.[0];
    expect(output).toContain(status);
    expect(output).not.toContain("without database consistency checks");
    expect(output).not.toContain("SQLite snapshot integrity checks: passed");
    expect(verifyBackupArchiveMock).not.toHaveBeenCalled();
  });

  it("does not print a success summary when archive verification fails after a SQLite check", async () => {
    const verificationError = new Error("Managed SQLite snapshot failed verification");
    createBackupArchiveMock.mockResolvedValue(makeBackupResult());
    verifyBackupArchiveMock.mockImplementation(async (_archive, _requiredSnapshots, report) => {
      report({ stage: "verify-sqlite-integrity", phase: "done" });
      throw verificationError;
    });
    const runtime = createTestRuntime();

    await expect(backupCreateCommand(runtime, { verify: true, onProgress: vi.fn() })).rejects.toBe(
      verificationError,
    );

    expect(runtime.log).not.toHaveBeenCalled();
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
