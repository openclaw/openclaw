import "./sessions-files.mocks.test-support.js";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { DEFAULT_WORKER_PENDING_TASKS } from "@openclaw/worker-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as identityFile from "../../agents/identity-file.js";
import { registerAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import * as transcriptAnchors from "../../config/sessions/session-transcript-anchor-read.js";
import type { FsSafeWorkspaceObservationReply } from "../../infra/fs-safe-copy-worker-contract.js";
import * as filesystemWorker from "../../infra/fs-safe-filesystem-worker.js";
import { root as openSafeRoot } from "../../infra/fs-safe.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import {
  readMainDatabasePosixLocks,
  readSqliteShmPosixLocks,
} from "../../infra/sqlite-posix-locks.test-support.js";
import { WorkerTaskError, WorkerTaskPool } from "../../infra/worker-task-pool.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { sessionMutationForbiddenError } from "../session-mutation-authorization-error.js";
import { sessionsFilesHandlers } from "./sessions-files.js";
import {
  allowFileNameSearchToFinish,
  assistantToolCall,
  TEXT_PREVIEW_FIXTURES,
  useSqliteSession,
  visibleMessageEvent,
  createSessionFilesHandlerInvoker,
  createSessionFilesClient,
  createSessionFileDownloadClient,
  createVisibleMessagesMock,
  expectError,
  expectOkPayload,
  hashContent,
  prepareSessionFilesTest,
  removeWorkspaceFixture,
  writeWorkspaceFile,
} from "./sessions-files.test-support.js";
import type { GatewayClient } from "./types.js";
import * as workspaceFiles from "./workspace-files.js";
import * as workspaceFs from "./workspace-fs.js";

const { sessionFilesMocks } = await import("./sessions-files.mocks.test-support.js");

const openPathMocks = vi.hoisted(() => ({
  execOpenPath: vi.fn(),
}));
const hoisted = { ...sessionFilesMocks, ...openPathMocks };

vi.mock("./open-path.js", async () => {
  const actual = await vi.importActual<typeof import("./open-path.js")>("./open-path.js");
  return { ...actual, execOpenPath: openPathMocks.execOpenPath };
});

const sessionKey = "agent:main:main";
const retryClientController = new AbortController();
const retryClient: GatewayClient = {
  connId: "session-files-retry-test",
  connectionSignal: retryClientController.signal,
  connect: {
    minProtocol: 1,
    maxProtocol: 1,
    scopes: ["operator.admin"],
    client: { id: "test", version: "test", platform: "test", mode: "test" },
    caps: [GATEWAY_CLIENT_CAPS.SESSION_FILE_STAT_RETRY],
  },
};
const invoke = createSessionFilesHandlerInvoker(sessionsFilesHandlers);
const files = createSessionFilesClient(invoke, () => ({ sessionKey }));
const saveFile = (
  name: string,
  content: string,
  original: string | Buffer,
  context?: Record<string, unknown>,
) =>
  files.request(
    "set",
    {
      path: name,
      content,
      expectedHash: createHash("sha256").update(original).digest("hex"),
    },
    context,
  );
const workspacePath = (...parts: string[]) => path.join(workspaceRoot, ...parts);
const readWorkspace = (...parts: string[]) => fs.readFileSync(workspacePath(...parts), "utf8");
const writeWorkspace = (name: string, content: string) =>
  writeWorkspaceFile(workspaceRoot, name, content);
async function expectFile(name: string, expected: Record<string, unknown>) {
  expect((await files.ok("get", name)).file).toMatchObject(expected);
}
const expectText = (name: string, content: string, extra: Record<string, unknown> = {}) =>
  expectFile(name, {
    content,
    contentEncoding: "utf8",
    hash: hashContent(content),
    mimeType: "text/plain",
    path: name,
    previewKind: "text",
    ...extra,
  });
const browserKinds = (entries: Record<string, unknown>[]) =>
  entries.map((entry) => [entry.path, entry.kind, entry.sessionKind]);
const errorType = async (operation: Parameters<typeof files.error>[0], name: string) =>
  (await files.error(operation, name)).details.type;
const inspectsWorkspaceDirectory = ({ type }: { type: string }) =>
  type === "inspect-workspace-directory";
const probesWorkspaceFile = ({ type }: { type: string }) => type === "probe-workspace-file";
const workerCommandPath = (command: unknown) => (command as { path?: string }).path ?? "";

const outsideDirs = useAutoCleanupTempDirTracker(afterEach);
const outsideFile = () => path.join(outsideDirs.make("session-files-outside-"), "outside.txt");

const mockVisibleMessages = createVisibleMessagesMock(hoisted.readDelta);

let workspaceRoot: string;
beforeEach(() => {
  workspaceRoot = prepareSessionFilesTest(hoisted, mockVisibleMessages);
  setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  removeWorkspaceFixture(workspaceRoot);
});

describe("sessions.files RPC handlers", () => {
  function mockSession(
    entry: Record<string, unknown>,
    agentId = "main",
    storePath = workspacePath(".sessions.json"),
  ) {
    hoisted.loadSessionEntry.mockReturnValue({
      agentId,
      canonicalKey: `agent:${agentId}:main`,
      cfg: {},
      storePath,
      entry,
    });
  }

  function mockDeviceFolderSession() {
    const deviceRoot = outsideDirs.make("session-files-device-");
    writeWorkspace("notes.txt", "GATEWAY");
    fs.writeFileSync(path.join(deviceRoot, "notes.txt"), "DEVICE");
    mockSession({
      sessionId: "device-session",
      deviceFolder: { deviceId: "paired-device", path: deviceRoot },
      spawnedCwd: workspaceRoot,
      spawnedWorkspaceDir: workspaceRoot,
    });
    return deviceRoot;
  }

  it("stats bare filenames by exact match and preserves request order", async () => {
    writeWorkspace("src/duplicate.txt", "one");
    writeWorkspace("ui/duplicate.txt", "two");
    writeWorkspace(".git/unique.txt", "ignored");
    writeWorkspace("src/unique.txt", "visible");
    writeWorkspace("src/original.txt", "linked");
    fs.linkSync(workspacePath("src/original.txt"), workspacePath("ui/hardlink.txt"));
    using _ = allowFileNameSearchToFinish();
    const paths = [
      "unique.txt",
      "missing.txt",
      "duplicate.txt",
      "package.json",
      "unique.txt",
      "hardlink.txt",
    ];
    expect(
      await files.ok("stat", { files: paths.map((filePath) => ({ path: filePath })) }),
    ).toEqual({
      sessionKey,
      files: paths.map((filePath, index) => ({
        path: filePath,
        status: ["file", "missing", "missing", "file", "file", "missing"][index],
      })),
    });
  });

  it("keeps an unresolved bare link unknown when vendored directories are skipped", async () => {
    writeWorkspace("src/report.txt", "visible match");
    writeWorkspace("node_modules/demo/report.txt", "excluded match");
    expect(await files.ok("stat", { files: [{ path: "report.txt" }] })).toEqual({
      sessionKey,
      files: [{ path: "report.txt", status: "unknown" }],
    });
  });

  it("leaves bare names unknown when a directory reply exceeds the search deadline", async () => {
    const run = filesystemWorker.runFsSafeFilesystemTask;
    const release = createDeferred();
    using worker = vi.spyOn(filesystemWorker, "runFsSafeFilesystemTask");
    worker.mockImplementation(async (command, options) => {
      if (inspectsWorkspaceDirectory(command)) {
        await release.promise;
        throw new Error("Directory observation failed after the search deadline");
      }
      return run(command, options);
    });
    try {
      expect(await files.ok("stat", { files: [{ path: "readme.md" }] })).toEqual({
        sessionKey,
        files: [{ path: "readme.md", status: "unknown" }],
      });
      expect(
        worker.mock.calls.filter(([command]) => inspectsWorkspaceDirectory(command)),
      ).toHaveLength(1);
    } finally {
      release.resolve();
    }
  });

  it.each([
    ["overloaded", "sync"],
    ["unavailable", "async"],
  ] as const)(
    "marks direct and matched links unknown when the filesystem worker refuses (%s, %s)",
    async (code, mode) => {
      writeWorkspace("src/unique.txt", "visible");
      using _ = allowFileNameSearchToFinish();
      using platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      void platform;
      const run = filesystemWorker.runFsSafeFilesystemTask;
      using worker = vi.spyOn(filesystemWorker, "runFsSafeFilesystemTask");
      worker.mockImplementation((command, options) => {
        const pathValue = workerCommandPath(command);
        if (
          probesWorkspaceFile(command) &&
          (pathValue.endsWith("package.json") || pathValue.endsWith(path.join("src", "unique.txt")))
        ) {
          const error = new WorkerTaskError("filesystem worker is temporarily unavailable", code);
          if (mode === "sync") {
            throw error;
          }
          return Promise.reject(error);
        }
        return run(command, options);
      });
      expect(
        await files.ok(
          "stat",
          {
            files: [{ path: "package.json" }, { path: "unique.txt" }],
          },
          undefined,
          { client: retryClient },
        ),
      ).toEqual({
        sessionKey,
        files: [
          { path: "package.json", status: "unknown", retryable: true },
          { path: "unique.txt", status: "unknown", retryable: true },
        ],
      });
      expect(
        worker.mock.calls.some(
          ([command]) =>
            probesWorkspaceFile(command) &&
            workerCommandPath(command).endsWith(path.join("src", "unique.txt")),
        ),
      ).toBe(true);
    },
  );

  it("omits retry markers for clients without the stat retry capability", async () => {
    writeWorkspace("package.json", "{}");
    using _ = allowFileNameSearchToFinish();
    const run = filesystemWorker.runFsSafeFilesystemTask;
    using worker = vi.spyOn(filesystemWorker, "runFsSafeFilesystemTask");
    worker.mockImplementation((command, options) => {
      if (probesWorkspaceFile(command) && workerCommandPath(command).endsWith("package.json")) {
        throw new WorkerTaskError("filesystem worker is temporarily unavailable", "overloaded");
      }
      return run(command, options);
    });
    expect(await files.ok("stat", { files: [{ path: "package.json" }] })).toEqual({
      sessionKey,
      files: [{ path: "package.json", status: "unknown" }],
    });
  });

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "keeps live SQLite locks when the stat handler probes a workspace database",
    async () => {
      const name = "openclaw.sqlite";
      const databasePath = workspacePath(name);
      const database = openNodeSqliteDatabase(databasePath);
      try {
        database.exec(
          "PRAGMA journal_mode=WAL; CREATE TABLE entry(id); INSERT INTO entry(id) VALUES(1)",
        );
        const held = readMainDatabasePosixLocks(databasePath);
        const shmHeld = readSqliteShmPosixLocks(`${databasePath}-shm`);
        expect(held.length).toBeGreaterThan(0);
        expect(shmHeld.length).toBeGreaterThan(0);
        const result = await files.ok("stat", { files: [{ path: name }] }, undefined, {
          client: retryClient,
        });
        expect(result.files).toEqual([{ path: name, status: "file" }]);
        expect(readMainDatabasePosixLocks(databasePath)).toEqual(held);
        expect(readSqliteShmPosixLocks(`${databasePath}-shm`)).toEqual(shmHeld);
      } finally {
        database.close();
      }
    },
  );

  it.each([
    ["omitted", undefined, 1800],
    ["shorter", 100, 0],
    ["longer", 3000, 2800],
  ] as const)(
    "applies the %s session file probe budget through the stat handler",
    async (_label, budgetMs, minimumMs) => {
      writeWorkspace("package.json", "{}");
      using _ = allowFileNameSearchToFinish();
      const run = filesystemWorker.runFsSafeFilesystemTask;
      using worker = vi
        .spyOn(filesystemWorker, "runFsSafeFilesystemTask")
        .mockImplementation(async (command, options) => {
          if (probesWorkspaceFile(command)) {
            return new Promise<never>(() => {});
          }
          return run(command, options);
        });
      void worker;
      const started = Date.now();
      const context =
        budgetMs === undefined
          ? undefined
          : {
              getRuntimeConfig: () => ({
                agents: { entries: { main: {} } },
                timeouts: { "gateway.session-file-stat-probe": budgetMs },
              }),
            };
      const result = await files.ok("stat", { files: [{ path: "package.json" }] }, context, {
        client: retryClient,
      });
      const elapsed = Date.now() - started;
      expect(result.files).toEqual([{ path: "package.json", status: "unknown", retryable: true }]);
      expect(worker.mock.calls.some(([command]) => probesWorkspaceFile(command))).toBe(true);
      if (budgetMs === 100) {
        expect(elapsed).toBeLessThan(1500);
      } else {
        expect(elapsed).toBeGreaterThanOrEqual(minimumMs);
      }
    },
  );

  it("serializes observations for one busy workspace while allowing another workspace", async () => {
    const workspace = outsideDirs.make("session-files-probe-busy-");
    const other = outsideDirs.make("session-files-probe-other-");
    const resolvers: Array<(reply: unknown) => void> = [];
    using run = vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementation(
      (_input, _options) =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    void run;
    const command = (key: string, name: string) => ({
      type: "probe-workspace-file" as const,
      nativeMode: getFsSafeNativeConfig().mode,
      rootDir: key,
      path: name,
      workspaceKey: path.resolve(key),
    });
    const first = filesystemWorker.runFsSafeFilesystemTask(command(workspace, "a.txt"));
    const second = filesystemWorker.runFsSafeFilesystemTask(command(workspace, "b.txt"));
    const third = filesystemWorker.runFsSafeFilesystemTask(command(other, "c.txt"));
    expect(resolvers).toHaveLength(2);
    try {
      resolvers[0]!({ type: "probe-workspace-file", unknown: true });
      resolvers[1]!({ type: "probe-workspace-file", unknown: true });
      await expect(first).resolves.toEqual({ type: "probe-workspace-file", unknown: true });
      await expect(third).resolves.toEqual({ type: "probe-workspace-file", unknown: true });
      for (let index = 0; index < 10 && resolvers.length < 3; index++) {
        await Promise.resolve();
      }
      expect(resolvers).toHaveLength(3);
      resolvers[2]!({ type: "probe-workspace-file", unknown: true });
      await expect(second).resolves.toEqual({ type: "probe-workspace-file", unknown: true });
    } finally {
      for (const resolve of resolvers) {
        resolve({ type: "probe-workspace-file", unknown: true });
      }
    }
  });

  it("bounds waiting workspace probes at the observation admission limit", async () => {
    const workspace = outsideDirs.make("session-files-probe-bounded-");
    const reply = { type: "probe-workspace-file" as const };
    using run = vi
      .spyOn(WorkerTaskPool.prototype, "run")
      .mockImplementation(() => Promise.resolve(reply));
    void run;
    const command = (name: string) => ({
      type: "probe-workspace-file" as const,
      nativeMode: getFsSafeNativeConfig().mode,
      rootDir: workspace,
      path: name,
      workspaceKey: path.resolve(workspace),
    });
    const admitted = Array.from({ length: DEFAULT_WORKER_PENDING_TASKS }, (_, index) =>
      filesystemWorker.runFsSafeFilesystemTask(command(`f${index}.txt`)),
    );
    await expect(
      filesystemWorker.runFsSafeFilesystemTask(command("overflow.txt")),
    ).rejects.toMatchObject({ code: "overloaded" });
    const replies = await Promise.all(admitted);
    expect(replies.filter((entry) => entry.type === "probe-workspace-file")).toHaveLength(
      DEFAULT_WORKER_PENDING_TASKS,
    );
  });

  it("keeps a link retryable when one candidate is missing and a later probe refuses", async () => {
    writeWorkspace("packages/app/src/alternate.md", "nested");
    mockSession({
      sessionId: "sess-two-candidates",
      sessionFile: "sess-two-candidates.jsonl",
      spawnedCwd: workspacePath("packages/app"),
      spawnedWorkspaceDir: workspaceRoot,
    });
    const missingReply: FsSafeWorkspaceObservationReply = {
      type: "probe-workspace-file",
    };
    const probePaths: string[] = [];
    const originalRun = Reflect.get(WorkerTaskPool.prototype, "run") as WorkerTaskPool<
      unknown,
      unknown
    >["run"];
    using worker = vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementation(async function (
      this: WorkerTaskPool<unknown, unknown>,
      input,
      options,
    ) {
      const command = typeof input === "function" ? await input() : input;
      if (
        command &&
        typeof command === "object" &&
        command !== null &&
        "type" in command &&
        command.type === "probe-workspace-file" &&
        "path" in command &&
        typeof command.path === "string"
      ) {
        const pathValue = command.path;
        probePaths.push(pathValue);
        if (pathValue.endsWith(path.join("packages", "app", "src", "alternate.md"))) {
          return missingReply;
        }
        if (pathValue.endsWith(path.join("src", "alternate.md"))) {
          throw new WorkerTaskError("filesystem worker is temporarily unavailable", "overloaded");
        }
      }
      return originalRun.call(this, command, options);
    });
    void worker;
    expect(
      await files.ok("stat", { files: [{ path: "src/alternate.md" }] }, undefined, {
        client: retryClient,
      }),
    ).toEqual({
      sessionKey,
      files: [{ path: "src/alternate.md", status: "unknown", retryable: true }],
    });
    expect(probePaths).toHaveLength(2);
    expect(probePaths[0]).toMatch(/packages[\\/]app[\\/]src[\\/]alternate\.md$/u);
  });

  it("keeps one probe admission key when a managed checkout supplies a backing read root", async () => {
    const logicalRoot = outsideDirs.make("managed-checkout-");
    const readRoot = outsideDirs.make("managed-projection-");
    writeWorkspaceFile(readRoot, "docs/status.md", "ok");
    using worker = vi.spyOn(filesystemWorker, "runFsSafeFilesystemTask");
    const result = await workspaceFiles.getSessionWorkspaceFile({
      root: logicalRoot,
      fileRoot: logicalRoot,
      readRoot,
      files: [{ path: "docs/status.md", kind: "read" }],
      path: "docs/status.md",
      includeContent: false,
      admitRead: true,
      probeDeadline: performance.timeOrigin + performance.now() + 5_000,
      assertCurrent: () => {},
      authorizeHostRead: async () => false,
    });
    const probes = worker.mock.calls
      .map(([command]) => command)
      .filter((command) => probesWorkspaceFile(command));
    expect(probes).toHaveLength(1);
    expect(probes[0]).toMatchObject({
      type: "probe-workspace-file",
      rootDir: readRoot,
      workspaceKey: path.resolve(logicalRoot),
    });
    expect(result.file?.missing).toBe(false);
  });

  it("bounds directory reads and keeps synchronous workspace I/O off the Gateway thread", async () => {
    const stateDir = outsideDirs.make("session-files-state-");
    mockSession(
      { sessionId: "bounded-stat", spawnedCwd: workspaceRoot },
      "main",
      path.join(stateDir, "sessions.sqlite"),
    );
    for (let index = 0; index < 80; index++) {
      writeWorkspace(`tree-${index}/report.txt`, "entry");
    }
    using worker = vi.spyOn(filesystemWorker, "runFsSafeFilesystemTask");
    using lstat = vi.spyOn(fs, "lstatSync");
    using stat = vi.spyOn(fs, "statSync");
    using readdir = vi.spyOn(fs, "readdirSync");
    using open = vi.spyOn(fs, "openSync");
    using realpath = vi.spyOn(fs.realpathSync, "native");
    expect(
      await files.ok("stat", {
        files: [{ path: "absent.txt" }, { path: "package.json" }],
      }),
    ).toEqual({
      sessionKey,
      files: [
        { path: "absent.txt", status: "unknown" },
        { path: "package.json", status: "file" },
      ],
    });
    const directories = worker.mock.calls.filter(([command]) =>
      inspectsWorkspaceDirectory(command),
    );
    expect(directories.length).toBeGreaterThan(0);
    expect(directories.length).toBeLessThanOrEqual(32);
    for (const calls of [
      lstat.mock.calls,
      stat.mock.calls,
      readdir.mock.calls,
      open.mock.calls,
      realpath.mock.calls,
    ]) {
      expect(calls.filter(([file]) => String(file).startsWith(workspaceRoot))).toEqual([]);
    }
  });

  it("leaves historical bare-name misses unknown without searching either workspace", async () => {
    const priorRoot = outsideDirs.make("session-files-prior-");
    writeWorkspaceFile(priorRoot, "prior.txt", "historical");
    writeWorkspaceFile(priorRoot, "nested/name.txt", "historical nested");
    writeWorkspace("name.txt", "current");
    const storePath = workspacePath(".sessions.json");
    mockSession({
      sessionId: "historical-stat",
      spawnedCwd: workspaceRoot,
      worktree: { id: "checkout" },
      priorWorkspace: {
        sessionId: "historical-stat",
        worktreeId: "checkout",
        workspaceDir: priorRoot,
        fileRoot: priorRoot,
        through: { generation: "before-checkout", maxSeq: 1 },
      },
    });
    using anchors = vi.spyOn(transcriptAnchors, "readSessionTranscriptAnchorsAsync");
    anchors.mockResolvedValue({
      anchors: [
        {
          agentId: "main",
          sessionKey,
          sessionId: "historical-stat",
          storePath,
          entryId: "old",
          rawSeq: 1,
          generation: "before-checkout",
          effectiveParentId: null,
          activeMessagePosition: 0,
        },
      ],
    });
    using worker = vi.spyOn(filesystemWorker, "runFsSafeFilesystemTask");
    expect(
      await files.ok("stat", {
        files: [
          { path: "prior.txt", messageEntryId: "old" },
          { path: "name.txt", messageEntryId: "old" },
        ],
      }),
    ).toEqual({
      sessionKey,
      files: [
        { path: "prior.txt", status: "file" },
        { path: "name.txt", status: "unknown" },
      ],
    });
    expect(worker.mock.calls.some(([command]) => inspectsWorkspaceDirectory(command))).toBe(false);
  });

  it("stops the bare-name search when authority changes after the first directory read", async () => {
    using _ = allowFileNameSearchToFinish();
    const run = filesystemWorker.runFsSafeFilesystemTask;
    let directories = 0;
    using worker = vi.spyOn(filesystemWorker, "runFsSafeFilesystemTask");
    worker.mockImplementation(async (command, options) => {
      const result = await run(command, options);
      if (inspectsWorkspaceDirectory(command)) {
        directories++;
      }
      return result;
    });
    expect(
      await files.error("stat", { files: [{ path: "readme.md" }] }, undefined, {
        sessionMutationCommitGuard: () => {
          if (directories) {
            throw sessionMutationForbiddenError("Reader lost access");
          }
        },
      }),
    ).toMatchObject({ code: "FORBIDDEN", message: "Reader lost access" });
    expect(directories).toBe(1);
  });

  it("rechecks session read authority when a queued probe is dispatched", async () => {
    writeWorkspace("package.json", "{}");
    let lostAccess = false;
    const queued = createDeferred();
    let dispatchQueued: (() => void) | undefined;
    const originalRun = Reflect.get(WorkerTaskPool.prototype, "run") as WorkerTaskPool<
      unknown,
      unknown
    >["run"];
    using poolRun = vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementation(function (
      this: WorkerTaskPool<unknown, unknown>,
      input,
      options,
    ) {
      if (typeof input === "function") {
        return new Promise((resolve, reject) => {
          dispatchQueued = () => {
            try {
              Promise.resolve(input()).then(resolve, reject);
            } catch (error) {
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          };
          queued.resolve();
        });
      }
      return originalRun.call(this, input, options);
    });
    void poolRun;
    const pending = files.request("stat", { files: [{ path: "package.json" }] }, undefined, {
      sessionMutationCommitGuard: () => {
        if (lostAccess) {
          throw sessionMutationForbiddenError("Reader lost access");
        }
      },
    });
    await queued.promise;
    expect(dispatchQueued).toBeDefined();
    lostAccess = true;
    dispatchQueued!();
    expect(expectError(await pending)).toMatchObject({
      code: "FORBIDDEN",
      message: "Reader lost access",
    });
  });

  it.each(["set", "reveal"] as const)(
    "refuses device-folder %s without touching either host's files",
    async (operation) => {
      const deviceRoot = mockDeviceFolderSession();
      const request = {
        set: { path: "notes.txt", content: "WRONG HOST", expectedHash: hashContent("GATEWAY") },
        reveal: {},
      }[operation];
      const error = await files.error(operation, request);
      expect(error.details).toMatchObject({ type: "device_folder_files_unavailable" });
      expect(readWorkspace("notes.txt")).toBe("GATEWAY");
      expect(fs.readFileSync(path.join(deviceRoot, "notes.txt"), "utf8")).toBe("DEVICE");
    },
  );

  it.each(["list", "get", "assets"] as const)(
    "reads device-folder %s only on the device, never the Gateway copy",
    async (operation) => {
      mockDeviceFolderSession();
      const request = {
        list: { path: "notes.txt" },
        get: { path: "notes.txt" },
        assets: { path: "notes.txt", refs: [] },
      }[operation];
      // No device runs this session here, so the read fails instead of falling back.
      await expect(files.request(operation, request)).rejects.toThrow("offline");
      expect(readWorkspace("notes.txt")).toBe("GATEWAY");
    },
  );

  function fixedStoreConfig() {
    return {
      session: { store: path.join(workspaceRoot, "shared.sqlite"), scope: "global" },
      agents: {
        ownership: "explicit",
        defaults: { sessionStore: { agentId: "ops" } },
        entries: { ops: {}, research: {} },
      },
    } as const;
  }

  it("returns no workspace listing while the session checkout is pending", async () => {
    mockSession({ sessionId: "sess-pending", pendingWorktree: { titleSource: "New checkout" } });
    mockVisibleMessages([]);

    expect(await files.ok("list")).toEqual({
      sessionKey,
      files: [],
    });
  });

  it("uses the persisted fixed-store owner for a bare session workspace", async () => {
    const cfg = fixedStoreConfig();
    setRuntimeConfigSnapshot(cfg);
    hoisted.loadSessionEntry.mockReturnValue({
      agentId: "ops",
      canonicalKey: "global",
      cfg,
      storePath: cfg.session.store,
      entry: { sessionId: "sess-owned-global" },
    });
    hoisted.resolveAgentWorkspaceDir.mockImplementation((_cfg: unknown, agentId: string) =>
      agentId === "ops" ? workspaceRoot : path.join(workspaceRoot, "wrong-research"),
    );

    const payload = await files.ok(
      "list",
      { sessionKey: "global" },
      { getRuntimeConfig: () => cfg },
    );
    expect(payload.root).toBe(workspaceRoot);
  });

  it("rejects a foreign agent before a bare fixed-store workspace write", async () => {
    const cfg = fixedStoreConfig();
    setRuntimeConfigSnapshot(cfg);

    const error = await files.error(
      "set",
      {
        sessionKey: "global",
        agentId: "research",
        path: "ui/chat.ts",
        content: "foreign write\n",
        expectedHash: hashContent("export const chat = true;\n"),
      },
      { getRuntimeConfig: () => cfg },
    );

    expect(error).toMatchObject({
      code: "INVALID_REQUEST",
      message: 'agent "research" does not match session key agent "ops"',
    });
    expect(readWorkspace("ui/chat.ts")).toBe("export const chat = true;\n");
  });

  it.each(["runs remotely", "exec node", "No workspace root"])(
    "refuses to reveal: %s",
    async (reason) => {
      if (reason === "No workspace root") {
        hoisted.resolveAgentWorkspaceDir.mockReturnValue(undefined);
        mockSession({ sessionId: "sess-main", sessionFile: "sess-main.jsonl" });
      } else if (reason === "exec node") {
        mockSession({ sessionId: "sess-main", spawnedCwd: workspaceRoot, execNode: "build-mac" });
      }
      const context =
        reason === "runs remotely"
          ? {
              workerSessionPlacementService: {
                getMany: () => new Map([["sess-main", { state: "active" }]]),
              },
            }
          : {};
      const payload = await files.ok("reveal", {}, context);
      if (reason === "No workspace root") {
        expect(payload).toEqual({
          ok: false,
          error: "No workspace root is available for this session.",
        });
      } else {
        expect(payload).toMatchObject({
          ok: false,
          path: workspaceRoot,
          error: expect.stringContaining(reason),
        });
      }
      expect(hoisted.execOpenPath).not.toHaveBeenCalled();
    },
  );

  it("returns opener failures as successful RPC results", async () => {
    hoisted.execOpenPath.mockRejectedValueOnce(new Error("xdg-open: no method available"));
    const payload = await files.ok("reveal", {}, { logGateway: { warn: vi.fn() } });

    expect(payload).toMatchObject({
      ok: false,
      path: workspaceRoot,
      error: expect.stringContaining("headless environment"),
    });
  });

  it("prefers the spawned workspace root over a nested spawned cwd", async () => {
    writeWorkspace("packages/app/src/readme.md", "# Nested read me\n");
    writeWorkspace("packages/shared/config.ts", "export const shared = true;\n");
    mockSession({
      sessionId: "sess-main",
      sessionFile: "sess-main.jsonl",
      spawnedCwd: workspacePath("packages/app"),
      spawnedWorkspaceDir: workspaceRoot,
    });
    mockVisibleMessages([
      assistantToolCall("read", { path: "src/readme.md" }),
      assistantToolCall("read", { path: "../shared/config.ts" }),
    ]);

    const payload = await files.ok("list");

    expect(payload).toMatchObject({
      root: workspaceRoot,
      files: [
        { missing: false, path: "../shared/config.ts" },
        { missing: false, path: "src/readme.md" },
      ],
    });
    expect(browserKinds(payload.browser.entries)).toEqual([
      ["packages", "directory", "read"],
      ["src", "directory", undefined],
      ["ui", "directory", undefined],
      ["package.json", "file", undefined],
    ]);

    for (const [name, expected] of [
      [
        "src/readme.md",
        { content: "# Nested read me\n", workspacePath: "packages/app/src/readme.md" },
      ],
      [workspacePath("src/readme.md"), { content: "# Read me\n", workspacePath: "src/readme.md" }],
      ["packages/app/src/readme.md", { content: "# Nested read me\n" }],
      ["packages//app/src/readme.md", { workspacePath: "packages/app/src/readme.md" }],
      ["../shared/config.ts", { content: "export const shared = true;\n" }],
      ["packages/shared/config.ts", { content: "export const shared = true;\n" }],
    ] as const) {
      await expectFile(name, expected);
    }
  });

  it("round-trips listed folders beginning with two dots", async () => {
    writeWorkspace("..notes/readme.md", "# Notes\n");
    const root = await files.ok("list");
    const selected = root.browser.entries.find(
      (entry: Record<string, unknown>) => entry.name === "..notes",
    );
    const folder = await files.ok("list", { path: selected.path });
    expect(folder.browser).toMatchObject({
      path: "..notes",
      parentPath: "",
      entries: [{ path: "..notes/readme.md", kind: "file" }],
    });
    await expectFile(folder.browser.entries[0].path, { content: "# Notes\n" });
  });

  it("lists the admitted local root without a separate metadata probe", async () => {
    mockVisibleMessages([]);
    const stat = vi.spyOn(workspaceFs, "statWorkspacePath");
    try {
      const payload = await files.ok("list");
      expect(browserKinds(payload.browser.entries)).toEqual([
        ["src", "directory", undefined],
        ["ui", "directory", undefined],
        ["package.json", "file", undefined],
      ]);
      expect(stat).not.toHaveBeenCalled();
    } finally {
      stat.mockRestore();
    }
  });

  it("reports where a slow file listing spends its time", async () => {
    mockVisibleMessages([]);
    const events: Array<{ operation: string; phaseDurationsMs: Record<string, number> }> = [];
    const listener = (event: unknown) => events.push(event as (typeof events)[number]);
    const stages = channel("openclaw.gateway.request.stages");
    const list = workspaceFiles.listSessionWorkspaceFiles;
    const slowList = vi
      .spyOn(workspaceFiles, "listSessionWorkspaceFiles")
      .mockImplementation(async (...args) => {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 60);
        });
        return await list(...args);
      });
    const logGateway = { warn: vi.fn(), isEnabled: () => true };
    stages.subscribe(listener);
    try {
      expectOkPayload(await invoke("sessions.files.list", { sessionKey }, { logGateway }));
    } finally {
      stages.unsubscribe(listener);
      slowList.mockRestore();
    }
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event?.operation).toBe("sessions.files.list");
    expect(Object.keys(event?.phaseDurationsMs ?? {}).toSorted()).toEqual([
      "detail.touchedFiles",
      "detail.workspaceAccess",
      "detail.workspaceList",
      "load",
      "read",
      "root",
      "scopedRead",
      "send",
    ]);
    expect(event!.phaseDurationsMs["detail.workspaceList"]).toBeGreaterThanOrEqual(50);
    const slowest = Object.entries(event!.phaseDurationsMs)
      .filter(([phase]) => !phase.startsWith("detail."))
      .toSorted(([, a], [, b]) => b - a)[0];
    expect(slowest?.[0]).toBe("read");
    expect(slowest?.[1]).toBeGreaterThanOrEqual(50);
  });

  it.each([
    { cwd: "", prefix: "" },
    { cwd: "ui", prefix: "../" },
  ])("omits existing directories from file activity with cwd '$cwd'", async ({ cwd, prefix }) => {
    writeWorkspace(".cache/note.txt", "cached note\n");
    fs.symlinkSync(
      outsideDirs.make("session-files-directory-"),
      workspacePath("cache-link"),
      "dir",
    );
    mockSession({
      sessionId: "sess-directories",
      spawnedCwd: workspacePath(cwd),
      spawnedWorkspaceDir: workspaceRoot,
    });
    mockVisibleMessages(
      [
        prefix || ".",
        `${prefix}.cache`,
        `${prefix}ui`,
        workspacePath("src"),
        `${prefix}src/readme.md`,
        `${prefix}missing.txt`,
        `${prefix}cache-link`,
      ].map((filePath) => assistantToolCall("read", { path: filePath })),
    );

    const payload = await files.ok("list");
    expect(payload.files).toEqual([
      expect.objectContaining({ path: `${prefix}cache-link`, kind: "read", missing: true }),
      expect.objectContaining({ path: `${prefix}missing.txt`, kind: "read", missing: true }),
      expect.objectContaining({ path: `${prefix}src/readme.md`, kind: "read", missing: false }),
    ]);
    expect(payload.browser.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: ".cache", kind: "directory" }),
        expect.objectContaining({ path: "src", kind: "directory" }),
        expect.objectContaining({ path: "ui", kind: "directory" }),
      ]),
    );
    expect((await files.ok("list", { path: ".cache" })).browser).toMatchObject({
      path: ".cache",
      entries: [{ path: ".cache/note.txt", kind: "file" }],
    });
    expect(await errorType("get", `${prefix}.cache`)).toBe("session_file_not_found");
  });

  it("keeps directories first and excludes symlinks from the browser entry cap", async () => {
    for (let index = 0; index < 250; index += 1) {
      const name = `a-${String(index).padStart(3, "0")}.txt`;
      writeWorkspace(`exact/${name}`, "");
      writeWorkspace(`mixed/${name}`, "");
    }
    writeWorkspace("mixed/zzz-dir/note.txt", "nested\n");
    for (const dir of ["exact", "mixed"]) {
      fs.symlinkSync(workspacePath("package.json"), workspacePath(dir, "00-link-file"));
      fs.symlinkSync(workspacePath("src"), workspacePath(dir, "00-link-dir"), "dir");
    }

    const exact = await files.ok("list", { path: "exact" });
    expect(exact.browser.entries).toHaveLength(250);
    expect(exact.browser).not.toHaveProperty("truncated");
    expect(exact.browser.entries.at(-1)).toMatchObject({ path: "exact/a-249.txt", kind: "file" });

    const mixed = await files.ok("list", { path: "mixed" });
    expect(mixed.browser).toMatchObject({ truncated: true });
    expect(mixed.browser.entries).toHaveLength(250);
    expect(mixed.browser.entries[0]).toMatchObject({ path: "mixed/zzz-dir", kind: "directory" });
    expect(mixed.browser.entries).not.toContainEqual(
      expect.objectContaining({ name: expect.stringMatching(/^00-link-/) }),
    );
  });

  it("truncates broad workspace searches by visited entries, not only by matches", async () => {
    for (let index = 0; index < 5_025; index += 1) {
      writeWorkspace(`bulk-${String(index).padStart(4, "0")}.txt`, "");
    }
    writeWorkspace("zz-tail-needle.ts", "");

    const payload = await files.ok("list", { search: "needle" });

    expect(payload.browser).toMatchObject({ search: "needle", truncated: true, entries: [] });
  });

  it.each(["dist", ".git/objects"])(
    "marks excluded content, but not repository metadata, incomplete (%s)",
    async (excluded) => {
      writeWorkspace("src/REPORT.md", "# Source report\n");
      writeWorkspace(`${excluded}/REPORT.md`, "# Excluded report\n");
      const { browser } = await files.ok("list", { search: "REPORT.md" });
      expect(browser).toMatchObject({ search: "REPORT.md", entries: [{ path: "src/REPORT.md" }] });
      if (excluded === "dist") {
        expect(browser.truncated).toBe(true);
      } else {
        expect(browser).not.toHaveProperty("truncated");
      }
    },
  );

  it.each([
    ["München", "Mu\u0308nchen.md"],
    ["Mu\u0308nchen", "München.md"],
    ["Σ", "ΕΛΕΓΧΟΣ/README.md"],
    ["σ", "ΕΛΕΓΧΟΣ/README.md"],
    ["ς", "ΕΛΕΓΧΟΣ/README.md"],
    ["ς", "σ/README.md"],
  ])(
    "finds case- and canonically equivalent workspace paths without rewriting them (%s)",
    async (query, filename) => {
      writeWorkspace(filename, "# Canonically equivalent filename\n");

      const { browser } = await files.ok("list", { search: query });

      expect(browser.entries).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: filename })]),
      );
    },
  );

  it.runIf(process.platform === "linux")(
    "reports non-UTF-8 filenames during workspace browse",
    async () => {
      const invalidPath = Buffer.concat([
        Buffer.from(path.join(workspaceRoot, "ui") + path.sep),
        Buffer.from([0xff]),
      ]);
      fs.writeFileSync(invalidPath, "unaddressable file");

      await expect(files.request("list", { path: "ui" })).rejects.toMatchObject({
        code: "invalid-path",
        message: 'Cannot list workspace directory "ui": directory entry name is not valid UTF-8',
      });
      expect(readWorkspace("ui/vite.config.ts")).toBe("export default {};\n");
      expect(fs.readFileSync(invalidPath, "utf8")).toBe("unaddressable file");
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "rejects an unreadable regular file like preview",
    async () => {
      const name = "real/denied.txt";
      writeWorkspace(name, "denied");
      fs.chmodSync(workspacePath(name), 0);
      expect(await errorType("get", name)).toBe("session_file_not_found");
      expect((await files.ok("stat", { files: [{ path: name }] })).files).toEqual([
        { path: name, status: "missing" },
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "matches preview for contained symlink paths",
    async () => {
      writeWorkspace("real/file.txt", "contents");
      fs.symlinkSync("real", workspacePath("alias"), "dir");
      fs.symlinkSync("file.txt", workspacePath("real/link.txt"));
      const paths = ["alias/file.txt", "real/link.txt"];
      for (const name of paths) {
        expect(await errorType("get", name)).toBe("session_file_not_found");
      }
      const result = await files.ok("stat", { files: paths.map((name) => ({ path: name })) });
      expect(result.files).toEqual(paths.map((name) => ({ path: name, status: "missing" })));
    },
  );

  it("stops a contents search once the same client searches again", async () => {
    for (let index = 0; index < 100; index++) {
      writeWorkspace(`notes/d${String(index).padStart(3, "0")}/note.md`, "nothing here\n");
    }
    writeWorkspace("notes/zz/plan.md", "move the launch review to March\n");
    const client = {} as never;
    const search = { sessionKey, path: "", search: "launch review", contents: true };
    let newer: ReturnType<typeof invoke> | undefined;
    const older = invoke(
      "sessions.files.list",
      search,
      {},
      {
        client,
        sessionMutationCommitGuard: () => {
          newer ??= invoke("sessions.files.list", search, {}, { client });
        },
      },
    );
    expect(expectOkPayload(await older).browser).toBeUndefined();
    expect(
      expectOkPayload(await newer!).browser.entries.map((entry: { path: string }) => entry.path),
    ).toEqual(["notes/zz/plan.md"]);
  });

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "keeps live SQLite locks when a contents search reads a workspace database",
    async () => {
      writeWorkspace("notes/plan.md", "move the launch review to March\n");
      const databasePath = workspacePath("openclaw.sqlite");
      const database = openNodeSqliteDatabase(databasePath);
      try {
        database.exec(
          "PRAGMA journal_mode=WAL; CREATE TABLE entry(note); INSERT INTO entry(note) VALUES('launch review')",
        );
        const held = readMainDatabasePosixLocks(databasePath);
        const shmHeld = readSqliteShmPosixLocks(`${databasePath}-shm`);
        expect(held.length).toBeGreaterThan(0);
        expect(shmHeld.length).toBeGreaterThan(0);
        const result = await files.ok("list", {
          path: "",
          search: "launch review",
          contents: true,
        });
        expect(result.browser.entries.map((entry: { path: string }) => entry.path)).toEqual([
          "notes/plan.md",
        ]);
        expect(readMainDatabasePosixLocks(databasePath)).toEqual(held);
        expect(readSqliteShmPosixLocks(`${databasePath}-shm`)).toEqual(shmHeld);
      } finally {
        database.close();
      }
    },
  );

  it("gives each folder of a contents search the configured probe budget", async () => {
    writeWorkspace("notes/plan.md", "move the launch review to March\n");
    writeWorkspace("ideas/list.md", "launch review notes\n");
    const run = filesystemWorker.runFsSafeFilesystemTask;
    using worker = vi
      .spyOn(filesystemWorker, "runFsSafeFilesystemTask")
      .mockImplementation(async (command, options) => {
        if (command.type === "search-workspace-text") {
          return new Promise<never>(() => {});
        }
        return run(command, options);
      });
    const started = Date.now();
    const result = await files.ok(
      "list",
      { path: "", search: "launch review", contents: true },
      {
        getRuntimeConfig: () => ({
          agents: { entries: { main: {} } },
          timeouts: { "gateway.session-file-stat-probe": 100 },
        }),
      },
    );
    expect(Date.now() - started).toBeLessThan(1500);
    expect(result.browser).toMatchObject({ entries: [], truncated: true });
    expect(
      worker.mock.calls.filter(([command]) => command.type === "search-workspace-text"),
    ).toHaveLength(2);
  });

  it("returns no text matches once session access is lost during a contents search", async () => {
    writeWorkspace("notes/plan.md", "move the launch review to March\n");
    const search = { path: "", search: "launch review", contents: true };
    let checks = 0;
    const counted = await files.ok("list", search, undefined, {
      sessionMutationCommitGuard: () => {
        checks++;
      },
    });
    expect(counted.browser.entries.map((entry: { path: string }) => entry.path)).toEqual([
      "notes/plan.md",
    ]);
    let check = 0;
    const error = await files.error("list", search, undefined, {
      sessionMutationCommitGuard: () => {
        if (++check === checks) {
          throw sessionMutationForbiddenError("Reader lost access");
        }
      },
    });
    expect(error).toMatchObject({ code: "FORBIDDEN", message: "Reader lost access" });
  });

  it("does not follow symlinked parent directories for file previews", async () => {
    const outsideDir = outsideDirs.make("session-files-parent-");
    writeWorkspaceFile(outsideDir, "secret.txt", "linked parent outside\n");
    fs.symlinkSync(outsideDir, path.join(workspaceRoot, "linked-dir"), "dir");

    expect(await errorType("get", "linked-dir/secret.txt")).toBe("session_file_not_found");
  });

  it("does not browse paths outside the session workspace root", async () => {
    const payload = await files.ok("list", { path: "../" });

    expect(payload.root).toBe(workspaceRoot);
    expect(payload.browser).toBeUndefined();
  });

  it("does not derive a workspace root from transcript cwd", async () => {
    const transcriptCwd = outsideDirs.make("session-files-transcript-");
    writeWorkspaceFile(transcriptCwd, "secret.txt", "transcript cwd secret\n");
    writeWorkspace(
      "custom-sessions/sess-main.jsonl",
      `${JSON.stringify({ cwd: transcriptCwd })}\n`,
    );
    mockSession(
      { sessionId: "sess-main", sessionFile: "sess-main.jsonl" },
      "main",
      workspacePath("custom-sessions/sessions.json"),
    );
    mockVisibleMessages([assistantToolCall("read", { path: "secret.txt" })]);
    const listPayload = await files.ok("list");

    expect(listPayload).toMatchObject({
      root: workspaceRoot,
      browser: expect.any(Object),
      files: [{ missing: true, path: "secret.txt" }],
    });
    expect(await errorType("get", "secret.txt")).toBe("session_file_not_found");
  });

  it("refreshes committed identity bytes after a pending pre-write read", async () => {
    const identityPath = workspacePath("IDENTITY.md");
    const original = "- Name: Before\n";
    const replacement = "- Name: After\n";
    writeWorkspace("IDENTITY.md", original);
    const captured = createDeferred();
    const release = createDeferred();
    const joined = createDeferred();
    let firstRead = true;
    const worker = vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementation(async () => {
      const snapshot = identityFile.readIdentityFileSnapshot({ identityPath });
      if (firstRead) {
        firstRead = false;
        captured.resolve();
        await release.promise;
      }
      return snapshot;
    });
    const loadIdentity = identityFile.loadAgentIdentityFromWorkspaceAsync;
    let identityLoads = 0;
    const load = vi
      .spyOn(identityFile, "loadAgentIdentityFromWorkspaceAsync")
      .mockImplementation((workspace) => {
        const pending = loadIdentity(workspace);
        if (++identityLoads === 2) {
          joined.resolve();
        }
        return pending;
      });
    const staleRead = identityFile.loadAgentIdentityFromWorkspaceAsync(workspaceRoot);
    let publication: Promise<identityFile.AgentIdentityFile | null> | undefined;
    const broadcast = vi.fn(() => {
      publication = identityFile.loadAgentIdentityFromWorkspaceAsync(workspaceRoot);
    });
    let save: ReturnType<typeof invoke> | undefined;
    try {
      await awaitGateBeforeSettlement(captured.promise, staleRead, "identity read was not started");
      save = saveFile(identityPath, replacement, original, { broadcast });
      await awaitGateBeforeSettlement(joined.promise, save, "identity read was not joined");
      expect(fs.readFileSync(identityPath, "utf8")).toBe(replacement);
      expect(broadcast).not.toHaveBeenCalled();
      release.resolve();
      expectOkPayload(await save);
      expect(broadcast).toHaveBeenCalledExactlyOnceWith("agent.identity.changed", {
        agentId: "main",
      });
      expect(await staleRead).toEqual({ name: "Before" });
      expect(await publication).toEqual({ name: "After" });
    } finally {
      release.resolve();
      await Promise.allSettled([staleRead, ...(save ? [save] : [])]);
      load.mockRestore();
      worker.mockRestore();
    }
  });

  it.each(["nested", "project", "conflict"] as const)(
    "does not invalidate agent identity for a %s file save",
    async (variant) => {
      const name = variant === "nested" ? "ui/IDENTITY.md" : "IDENTITY.md";
      const original = "- Name: Before\n";
      writeWorkspace(name, original);
      if (variant === "project") {
        hoisted.resolveAgentWorkspaceDir.mockReturnValue(workspacePath("agent"));
      }
      const broadcast = vi.fn();
      const calls = await saveFile(
        name,
        "- Name: After\n",
        variant === "conflict" ? "stale" : original,
        { broadcast },
      );
      if (variant === "conflict") {
        expect(expectError(calls).details.type).toBe("session_file_conflict");
        expect(readWorkspace(name)).toBe(original);
      } else {
        expectOkPayload(calls);
        expect(readWorkspace(name)).toBe("- Name: After\n");
      }
      expect(broadcast).not.toHaveBeenCalled();
    },
  );

  it("allows only one concurrent save across nested workspace aliases", async () => {
    const original = "export default {};\n";
    const firstSession = hoisted.loadSessionEntry();
    const nestedKey = "agent:main:nested";
    const nestedSession = {
      ...firstSession,
      canonicalKey: nestedKey,
      entry: { ...firstSession.entry, sessionId: "nested", spawnedCwd: workspacePath("ui") },
    };
    hoisted.loadSessionEntry.mockImplementation((key: string) =>
      key === nestedKey ? nestedSession : firstSession,
    );
    const [first, second] = await Promise.all([
      saveFile("ui/vite.config.ts", "export default { first: true };\n", original),
      files.request("set", {
        sessionKey: nestedKey,
        path: "./vite.config.ts",
        content: "export default { second: true };\n",
        expectedHash: hashContent(original),
      }),
    ]);

    const calls = [...first, ...second];
    expect(calls.filter((call) => call?.ok)).toHaveLength(1);
    const conflict = expectError(calls.filter((call) => !call.ok));
    expect(conflict.details).toMatchObject({ type: "session_file_conflict" });
    const content = readWorkspace("ui/vite.config.ts");
    expect(["export default { first: true };\n", "export default { second: true };\n"]).toContain(
      content,
    );
    expect(conflict.details.currentHash).toBe(hashContent(content));
    const saved = expectOkPayload(calls.filter((call) => call.ok));
    expect(saved.file.hash).toBe(hashContent(content));
    expect(saved.file.content).toBeUndefined();
  });

  it("rejects oversized replacement content before allocating an encoded Buffer", async () => {
    const content = "é".repeat(128 * 1024 + 1);
    const bufferFrom = vi.spyOn(Buffer, "from");
    try {
      const error = expectError(
        await saveFile("ui/vite.config.ts", content, "export default {};\n"),
      );

      expect(error.details).toMatchObject({
        maxPreviewBytes: 256 * 1024,
        path: "ui/vite.config.ts",
        size: 256 * 1024 + 2,
        type: "session_file_too_large",
      });
      expect(error.details).not.toHaveProperty("root");
      expect(error.details).not.toHaveProperty("source");
      expect(bufferFrom).not.toHaveBeenCalled();
    } finally {
      bufferFrom.mockRestore();
    }
  });

  it("round-trips a UTF-8 BOM through get and set", async () => {
    const original = "\uFEFFexport default {};\n";
    writeWorkspaceFile(workspaceRoot, "bom.ts", original);

    const preview = await files.ok("get", "bom.ts");
    expect(preview.file.content).toBe(original);
    expect(preview.file.hash).toBe(hashContent(original));

    const next = "\uFEFFexport default { bom: true };\n";
    await files.ok("set", {
      path: "bom.ts",
      content: next,
      expectedHash: preview.file.hash,
    });
    const bytes = fs.readFileSync(path.join(workspaceRoot, "bom.ts"));
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.toString("utf8")).toBe(next);
  });

  it("keeps a missing home reference missing when a literal ~ folder has the same path", async () => {
    const project = path.basename(workspaceRoot);
    writeWorkspaceFile(workspaceRoot, `~/${project}/report.txt`, "literal\n");
    await withEnvAsync(
      { HOME: path.dirname(workspaceRoot), OPENCLAW_HOME: path.dirname(workspaceRoot) },
      async () => {
        expect(await errorType("get", `~/${project}/report.txt`)).toBe("session_file_not_found");
        expect((await files.ok("get", `./~/${project}/report.txt`)).file.content).toBe("literal\n");
        writeWorkspaceFile(workspaceRoot, "report.txt", "home\n");
        expect((await files.ok("get", `~/${project}/report.txt`)).file.content).toBe("home\n");
      },
    );
  });

  it("reads a home document's assets from home, and a literal ~ document's beside it", async () => {
    const project = path.basename(workspaceRoot);
    const html = '<link rel="stylesheet" href="style.css">';
    writeWorkspaceFile(workspaceRoot, "docs/index.html", html);
    writeWorkspaceFile(workspaceRoot, "docs/style.css", "home\n");
    writeWorkspaceFile(workspaceRoot, `~/${project}/docs/index.html`, html);
    writeWorkspaceFile(workspaceRoot, `~/${project}/docs/style.css`, "literal\n");
    await withEnvAsync(
      { HOME: path.dirname(workspaceRoot), OPENCLAW_HOME: path.dirname(workspaceRoot) },
      async () => {
        const css = async (document: string) =>
          (await files.ok("assets", { path: document, refs: ["style.css"] })).assets.map(
            (asset: { content: string }) => Buffer.from(asset.content, "base64").toString(),
          );
        expect(await css(`~/${project}/docs/index.html`)).toEqual(["home\n"]);
        expect(await css(`./~/${project}/docs/index.html`)).toEqual(["literal\n"]);
      },
    );
  });

  it("saves a literal ~ folder file without writing its home sibling", async () => {
    writeWorkspaceFile(workspaceRoot, "report.txt", "same\n");
    writeWorkspaceFile(workspaceRoot, "~/report.txt", "same\n");
    await withEnvAsync({ HOME: workspaceRoot, OPENCLAW_HOME: workspaceRoot }, async () => {
      const preview = await files.ok("get", "./~/report.txt");
      expect(preview.file.workspacePath).toBe("./~/report.txt");

      const saved = await files.ok("set", {
        path: preview.file.workspacePath,
        content: "edited\n",
        expectedHash: preview.file.hash,
      });

      expect(saved.file.workspacePath).toBe("./~/report.txt");
    });
    expect(fs.readFileSync(path.join(workspaceRoot, "~", "report.txt"), "utf8")).toBe("edited\n");
    expect(fs.readFileSync(path.join(workspaceRoot, "report.txt"), "utf8")).toBe("same\n");
  });

  it.each([
    ["NUL replacement", "ui/vite.config.ts", "before\0after", "export default {};\n"],
    [
      "binary target",
      "logo.png",
      "text\n",
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
    ],
  ] as const)(
    "rejects an unsafe %s without changing the file",
    async (_label, name, content, original) => {
      fs.writeFileSync(workspacePath(name), original);
      const error = expectError(await saveFile(name, content, original));
      expect(error.details).toMatchObject({ path: name, type: "session_file_unsafe" });
      expect(fs.readFileSync(workspacePath(name))).toEqual(Buffer.from(original));
    },
  );

  it("registers session assets and rejects more than 64 references before loading files", async () => {
    const empty = await files.ok("assets", { path: "index.html", refs: [] });
    expect(empty).toEqual({ assets: [] });
    const error = await files.error("assets", {
      path: "index.html",
      refs: Array.from({ length: 65 }, (_, index) => `image-${index}.png`),
    });
    expect(error.code).toBe("INVALID_REQUEST");
  });
});

describe("sessions.files preview formats", () => {
  const remoteDirs = useAutoCleanupTempDirTracker(afterEach);
  let releaseRemote: (() => void) | undefined;

  afterEach(() => {
    releaseRemote?.();
    releaseRemote = undefined;
  });

  it("browses and previews the workspace owner's files without exposing a local copy or unsafe edits", async () => {
    const remote = remoteDirs.make("session-remote-preview-");
    fs.writeFileSync(path.join(workspaceRoot, "result.json"), "Gateway decoy");
    fs.symlinkSync("result.json", path.join(remote, "result-link.json"));
    fs.writeFileSync(path.join(remote, "result.json"), '{"total":46}');
    fs.writeFileSync(path.join(remote, "large.txt"), "x".repeat(256 * 1024 + 1));
    const owner = await openSafeRoot(remote, { symlinks: "reject" });
    let includeFileTypes = true;
    let denyLegacyChild = false;
    const ownerPath = (filePath: string) => path.relative(workspaceRoot, filePath);
    const readFile = vi.fn(
      async ({ filePath, maxBytes }: { filePath: string; maxBytes?: number }) =>
        (await owner.read(ownerPath(filePath), { maxBytes })).buffer,
    );
    releaseRemote = registerAgentWorkspaceAccess(workspaceRoot, {
      bridge: {
        readFile,
        writeFile: async () => {
          throw new Error("Unexpected non-CAS write");
        },
        stat: async ({ filePath }) => {
          if (denyLegacyChild && ownerPath(filePath) === "result.json") {
            throw Object.assign(new Error("node denied file stat"), { code: "PERMISSION_DENIED" });
          }
          const stat = fs.lstatSync(path.join(remote, ownerPath(filePath)), {
            throwIfNoEntry: false,
          });
          if (!stat) {
            return null;
          }
          if (stat.isSymbolicLink()) {
            throw Object.assign(new Error("node rejected symlink"), { code: "SYMLINK_REDIRECT" });
          }
          return {
            type: stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other",
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          };
        },
        readDirectory: async ({ filePath }) =>
          (await owner.list(ownerPath(filePath), { withFileTypes: true })).map((entry) => ({
            name: entry.name,
            isDirectory: entry.isDirectory,
            isFile: includeFileTypes ? entry.isFile : undefined,
            size: entry.size,
            mtimeMs: entry.mtimeMs,
          })),
      },
    });
    const payload = await files.ok("get", "result.json");
    expect(payload.file).toMatchObject({
      content: '{"total":46}',
      previewKind: "text",
      missing: false,
    });
    expect(payload.file.hash).toBeUndefined();
    for (includeFileTypes of [true, false]) {
      const listed = await files.ok("list");
      expect(listed.browser.entries.map((entry: { name: string }) => entry.name)).toEqual([
        "large.txt",
        "result.json",
      ]);
      expect(listed.gitCheckout).toBeUndefined();
    }
    denyLegacyChild = true;
    await expect(files.request("list")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    denyLegacyChild = false;
    const reveal = await files.ok("reveal");
    expect(reveal).toMatchObject({ ok: false, error: expect.stringContaining("remote host") });
    expect((await files.error("get", "large.txt")).details).toMatchObject({
      type: "session_file_too_large",
      root: payload.root,
      size: 256 * 1024 + 1,
    });
    await expect(saveFile("result.json", "changed", '{"total":46}')).rejects.toThrow(
      "conflict-safe editing",
    );
    expect(readWorkspace("result.json")).toBe("Gateway decoy");
    releaseRemote();
    await expect(files.request("get", "result.json")).rejects.toThrow("stopped or not ready");
  });

  it("reports the preview limit when a remote file grows between stat and fetch", async () => {
    releaseRemote = registerAgentWorkspaceAccess(workspaceRoot, {
      bridge: {
        stat: async () => ({ type: "file", size: 14, mtimeMs: 1 }),
        readFile: async () => {
          throw Object.assign(new Error("node refused oversized file"), { code: "FILE_TOO_LARGE" });
        },
        writeFile: async () => {
          throw new Error("unexpected write");
        },
      },
    });
    expect((await files.error("get", "growing.txt")).details).toMatchObject({
      type: "session_file_too_large",
      root: workspaceRoot,
    });
  });

  it.each(TEXT_PREVIEW_FIXTURES)("keeps detected $format text editable", async (fixture) => {
    const fileName = `detected-${fixture.format.toLowerCase().replaceAll(" ", "-")}.bin`;
    fs.writeFileSync(path.join(workspaceRoot, fileName), fixture.content, "utf8");
    await expectText(fileName, fixture.content, { mimeType: fixture.mimeType });
  });
});

describe("sessions.files touched-file folds", () => {
  function page(cursor: string, events: ReturnType<typeof visibleMessageEvent>[], hasMore = false) {
    return { kind: "page", cursor, events, hasMore, serializedBytes: 100 };
  }
  const listTouched = () => files.ok("list");
  const touchedKinds = (payload: Record<string, unknown>[]) =>
    payload.map((file) => [file.path, file.kind]);
  const toolPage = (cursor: string, name: string, filePath: string) =>
    page(cursor, [visibleMessageEvent(assistantToolCall(name, { path: filePath }), 1)]);

  it("retains incremental cursors across more than 16 concurrently viewed sessions", async () => {
    hoisted.resolveAgentWorkspaceDir.mockReturnValue(undefined);
    const storePath = path.join(workspaceRoot, "visible-sessions.sqlite");
    hoisted.loadSessionEntry.mockImplementation((key: string) => {
      const sessionId = key.split(":").at(-1)!;
      return {
        agentId: "main",
        canonicalKey: key,
        cfg: {},
        storePath,
        entry: { sessionId, sessionFile: `sqlite:main:${sessionId}:${storePath}` },
      };
    });
    hoisted.readDelta.mockImplementation((scope) => page(`${scope.sessionId}-cursor`, [], false));

    const sessionKeys = Array.from({ length: 24 }, (_, index) => `agent:main:visible-${index}`);
    for (const key of sessionKeys) {
      expectOkPayload(await invoke("sessions.files.list", { sessionKey: key }));
    }
    expectOkPayload(await invoke("sessions.files.list", { sessionKey: sessionKeys[0] }));

    expect(hoisted.readDelta.mock.lastCall?.[1]).toMatchObject({
      cursor: "visible-0-cursor",
    });
  });

  it("yields between SQLite pages and shares one concurrent fold per session", async () => {
    useSqliteSession(hoisted.loadSessionEntry, workspaceRoot, "sess-touched-singleflight");
    const firstPageRead = createDeferred();
    let otherWorkRan = false;
    setImmediate(() => {
      otherWorkRan = true;
    });
    hoisted.readDelta.mockImplementation((_scope, limits) => {
      if (limits.cursor !== undefined) {
        expect(limits.cursor).toBe("singleflight-page-1");
        expect(otherWorkRan).toBe(true);
      } else {
        firstPageRead.resolve();
      }
      return page(
        limits.cursor === undefined ? "singleflight-page-1" : "singleflight-final",
        [],
        limits.cursor === undefined,
      );
    });

    const first = files.request("list");
    const second = files.request("list");

    await firstPageRead.promise;
    expect(hoisted.readDelta).toHaveBeenCalledTimes(1);
    for (const result of await Promise.all([first, second])) {
      expectOkPayload(result);
    }
    expect(hoisted.readDelta).toHaveBeenCalledTimes(2);
  });

  it("isolates touched-file folds for the same session across stores", async () => {
    const sessionId = "sess-touched-multi-store";
    const firstStorePath = path.join(workspaceRoot, "store-a.sqlite");
    const secondStorePath = path.join(workspaceRoot, "store-b.sqlite");
    hoisted.readDelta.mockImplementation((scope, limits) => {
      expect(limits.cursor).toBeUndefined();
      return scope.storePath === firstStorePath
        ? toolPage("store-a-final", "read", "src/readme.md")
        : toolPage("store-b-final", "edit", "ui/chat.ts");
    });

    useSqliteSession(hoisted.loadSessionEntry, workspaceRoot, sessionId, firstStorePath);
    const first = await listTouched();
    useSqliteSession(hoisted.loadSessionEntry, workspaceRoot, sessionId, secondStorePath);
    const second = await listTouched();

    expect(touchedKinds(first.files)).toEqual([["src/readme.md", "read"]]);
    expect(touchedKinds(second.files)).toEqual([["ui/chat.ts", "modified"]]);
  });

  it("rebuilds the SQLite fold from the bootstrap cursor after a reset", async () => {
    useSqliteSession(hoisted.loadSessionEntry, workspaceRoot, "sess-touched-reset");
    hoisted.readDelta.mockImplementation((_scope, limits) => {
      if (limits.cursor === undefined) {
        return toolPage("generation-1", "read", "src/readme.md");
      }
      if (limits.cursor === "generation-1") {
        return { kind: "reset", cursor: "generation-2-bootstrap", reason: "generation_mismatch" };
      }
      if (limits.cursor === "generation-2-bootstrap") {
        return toolPage("generation-2-final", "edit", "ui/chat.ts");
      }
      throw new Error(`unexpected cursor: ${String(limits.cursor)}`);
    });

    const beforeReset = await listTouched();
    const afterReset = await listTouched();

    expect(touchedKinds(beforeReset.files)).toEqual([["src/readme.md", "read"]]);
    expect(touchedKinds(afterReset.files)).toEqual([["ui/chat.ts", "modified"]]);
  });

  it.each([
    {
      name: "existing transcript tool-call spellings",
      content: [
        { type: "tool_use", name: "read", input: { path: "src/readme.md" } },
        { type: "toolcall", name: "edit", arguments: { path: "ui/vite.config.ts" } },
        { type: "tool_use", name: "read", args: { path: "ui/chat.ts" } },
        {
          type: "tool_call",
          name: "apply_patch",
          input: { input: "*** Begin Patch\n*** Update File: package.json\n*** End Patch\n" },
        },
      ],
      expected: [
        ["package.json", "modified"],
        ["ui/vite.config.ts", "modified"],
        ["src/readme.md", "read"],
        ["ui/chat.ts", "read"],
      ],
    },
    {
      name: "structured apply_patch changes",
      content: assistantToolCall("apply_patch", {
        changes: [
          { path: "ui/chat.ts", kind: "update" },
          { path: "src/readme.md", kind: "delete" },
          { path: "old-name.md", kind: { type: "update", move_path: "package.json" } },
        ],
      }).content,
      expected: [
        ["old-name.md", "modified"],
        ["package.json", "modified"],
        ["src/readme.md", "modified"],
        ["ui/chat.ts", "modified"],
      ],
    },
  ])("collects touched files from $name", async ({ content, expected }) => {
    useSqliteSession(hoisted.loadSessionEntry, workspaceRoot, "sess-touched-spellings");
    mockVisibleMessages([{ role: "assistant", content }]);
    expect(touchedKinds((await listTouched()).files)).toEqual(expected);
  });

  it("omits transcript paths outside the workspace without hiding missing workspace files", async () => {
    useSqliteSession(hoisted.loadSessionEntry, workspaceRoot, "sess-touched-outside-paths");
    const outsidePath = outsideFile();
    fs.writeFileSync(outsidePath, "outside\n", "utf8");
    mockVisibleMessages(
      [
        outsidePath,
        "../outside.txt",
        "~/.openclaw-external.txt",
        pathToFileURL(outsidePath).href,
        `@${outsidePath}`,
        "media://inbound/photo---4f2c.png",
        "..cache/missing.txt",
        "missing.txt",
        "src/readme.md",
      ].map((filePath) => assistantToolCall("read", { path: filePath })),
    );

    const payload = await listTouched();

    expect(payload.files).toHaveLength(3);
    for (const expected of [
      { path: "..cache/missing.txt", missing: true },
      { path: "missing.txt", missing: true },
      { path: "src/readme.md", missing: false, workspacePath: "src/readme.md" },
    ]) {
      expect(payload.files).toContainEqual(expect.objectContaining(expected));
    }
  });

  it("labels missing scratch in Files and explains an expired scratch preview", async () => {
    useSqliteSession(hoisted.loadSessionEntry, workspaceRoot, "sess-expired-scratch");
    const filePath = ".openclaw/tmp/proof/report.txt";
    writeWorkspace(filePath, "proof");
    mockVisibleMessages([assistantToolCall("read", { path: filePath })]);
    await expectText(filePath, "proof");
    using connection = createSessionFileDownloadClient();
    const { url } = await files.ok("download", filePath, undefined, { client: connection.client });
    fs.unlinkSync(workspacePath(filePath));
    expect((await listTouched()).files).toContainEqual(
      expect.objectContaining({
        path: filePath,
        name: "file expired (scratch cleaned after 24 h): report.txt",
        missing: true,
      }),
    );
    expect(await files.error("get", filePath)).toMatchObject({
      message: "file expired (scratch cleaned after 24 h)",
      details: { type: "artifact_file_expired" },
    });
    const download = await connection.fetch(url);
    expect(download.response.statusCode).toBe(410);
    expect(Buffer.from(download.body ?? []).toString()).toBe(
      "file expired (scratch cleaned after 24 h)",
    );
  });
});
