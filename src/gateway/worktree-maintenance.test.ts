import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import { Value } from "typebox/value";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { WorktreesGcResultSchema } from "../../packages/gateway-protocol/src/schema/worktrees.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { addSession } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../agents/bash-process-registry.test-support.js";
import { createTestCheckpoint } from "../agents/entered-gate.test-support.js";
import {
  openPrivateTempFileStream,
  spillFolderName,
  spillRootName,
  writePrivateTempFile,
} from "../agents/sessions/tools/private-temp-file.js";
import { WorktreeGcProgress } from "../agents/worktrees/gc-progress.js";
import { formatWorktreeGcResult } from "../agents/worktrees/gc-result.js";
import { managedWorktrees } from "../agents/worktrees/service.js";
import * as templatePrewarm from "../agents/worktrees/template-prewarm.js";
import type { ManagedWorktreeGcResult, ManagedWorktreeRecord } from "../agents/worktrees/types.js";
import {
  getRuntimeConfigSnapshot,
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { resolveSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  prepareGatewaySuspend,
  resumeGatewaySuspend,
} from "../infra/gateway-suspend-coordinator.js";
import * as hostIoPressure from "../infra/host-io-pressure.js";
import {
  getActiveGatewayRootWorkHolders,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { emitMaintenanceWorktreeArchive } from "../sessions/session-lifecycle-events.js";
import {
  createAgentDatabaseHeldRefusal,
  createAgentDatabaseInspectionRefusal,
  recordAgentDatabaseAdmissions,
} from "../state/agent-database-admission.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import { prepareScratchMaintenanceTargets } from "./scratch-maintenance-custody.js";
import { sweepLocalWorkspaceManifests } from "./worker-environments/local-workspace-gc.js";
import {
  notifyGatewayWorktreeArchive,
  requestGatewayWorktreeMaintenance,
  startWorktreeMaintenance,
} from "./worktree-maintenance.js";

// mock-isolation: Scheduler fixtures have no shared-state broker; CAS sweep behavior has worker tests.
vi.mock("./worker-environments/local-workspace-gc.js", () => ({
  sweepLocalWorkspaceManifests: vi.fn(async () => {}),
}));

// mock-isolation: Run custody has its own integration suite; these fixtures own scheduling.
vi.mock("./scratch-maintenance-custody.js", () => ({
  prepareScratchMaintenanceTargets: vi.fn(async () => ({ targets: [], release: () => {} })),
}));

const cleanupRecord: ManagedWorktreeRecord = {
  id: "worktree",
  name: "expired",
  repoFingerprint: "repository",
  repoRoot: "/repository",
  path: "/worktree",
  branch: "expired",
  baseRef: "main",
  ownerKind: "session",
  ownerId: "agent:main:expired",
  createdAt: 1,
  lastActiveAt: 1,
};

function completedResult(): ManagedWorktreeGcResult {
  return { ...new WorktreeGcProgress().result, limitsSatisfied: true };
}

it("reports scratch progress and deferrals before GC and preserves completed removals across restart", async () => {
  const dirs = createTrackedTempDirs();
  try {
    const root = await fs.realpath(await dirs.make("worktree-maintenance-scratch-"));
    const scratch = path.join(root, ".openclaw/tmp/proof.txt");
    await fs.mkdir(path.dirname(scratch), { recursive: true });
    await fs.writeFile(scratch, "proof");
    await fs.utimes(scratch, 1, 1);
    const fresh = path.join(root, ".openclaw/tmp/fresh.txt");
    await fs.writeFile(fresh, "keep");
    await fs.utimes(fresh, 1_800_000_000, 1_800_000_000);
    const custody = {
      targets: [{ root, kind: "checkout" as const, isLive: () => false }],
      release: () => {},
    };
    vi.mocked(prepareScratchMaintenanceTargets)
      .mockResolvedValueOnce({
        ...custody,
        targets: [
          ...custody.targets,
          {
            root: path.join(root, "unavailable"),
            kind: "checkout",
            isLive: () => false,
            prepare: async () => {
              throw new Error("synthetic custody unavailable");
            },
          },
        ],
      })
      .mockResolvedValueOnce(custody);
    await using fixture = maintenanceFixture();
    fixture.clock.setTime(1_800_000_000_000);
    const { entered, release } = fixture.hold();
    const owner = fixture.start();
    await fixture.run();
    const running = fixture.run();
    await awaitCleanup(entered.promise, running);
    await expect(fs.stat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
    expect(owner.request()).toMatchObject({
      state: "running",
      scratch: {
        entriesRemoved: 1,
        bytesRemoved: 5,
        skippedLive: 0,
        deferred: 1,
        errors: [expect.stringContaining("synthetic custody unavailable")],
      },
    });
    expect(fixture.onError).not.toHaveBeenCalled();
    expect(formatWorktreeGcResult(owner.request())).toContain("synthetic custody unavailable");
    const stopping = owner.stop();
    release.resolve(completedResult());
    await stopping;
    await running;
    fixture.start();
    await fixture.run();
    await fixture.run();
    expect(fixture.onComplete).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        scratch: expect.objectContaining({ entriesRemoved: 0, scanned: 1, errors: [] }),
      }),
    );
    await expect(fs.stat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(fresh, "utf8")).toBe("keep");
  } finally {
    await dirs.cleanup();
  }
});

it.runIf(process.platform !== "win32")(
  "expires saved command output after 30 idle days, but not an active chat's or a running command's",
  async () => {
    const dirs = createTrackedTempDirs();
    try {
      const root = await fs.realpath(await dirs.make("worktree-maintenance-output-"));
      vi.stubEnv("TMPDIR", root);
      vi.stubEnv("OPENCLAW_STATE_DIR", await dirs.make("worktree-maintenance-state-"));
      const now = 1_800_000_000_000;
      const day = 24 * 60 * 60 * 1000;
      const age = (file: string, days: number) =>
        fs.utimes(file, (now - days * day) / 1000, (now - days * day) / 1000);
      const chat = async (sessionId: string, fileDays: number[], folderDays = 31) => {
        const folder = path.join(
          root,
          spillRootName(),
          spillFolderName({ agentId: "main", sessionId }),
        );
        await fs.mkdir(folder, { recursive: true, mode: 0o700 });
        for (const [index, days] of fileDays.entries()) {
          const file = path.join(folder, `openclaw-exec-${String(index).padStart(16, "0")}.log`);
          await fs.writeFile(file, "proof");
          await age(file, days);
        }
        await age(folder, folderDays);
        return folder;
      };
      const loose = async (name: string, days: number) => {
        const file = path.join(root, name);
        await fs.writeFile(file, "proof");
        await age(file, days);
        return file;
      };
      const record = (key: string, days: number, sessionId: string, earlier?: string[]) =>
        replaceSessionEntry(
          {
            agentId: "main",
            sessionKey: `agent:main:${key}`,
            storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
          },
          { sessionId, updatedAt: now - days * day, usageFamilySessionIds: earlier },
        );
      await record("idle", 31, "idle");
      await record("active", 1, "active");
      await record("compacted", 1, "compacted", ["before-compaction"]);
      await record("cron:job", 1, "latest-run", ["earlier-run"]);
      await record("cron:job:run:resumed", 1, "resumed", ["before-resume"]);
      const expired = [
        await chat(
          "idle",
          Array.from({ length: 300 }, () => 31),
        ),
        await chat("no-record", [31]),
        await chat("earlier-run", [31]),
        await chat("empty", []),
      ];
      for (let index = 0; index < 140; index++) {
        expired.push(await loose(`openclaw-exec-${index.toString(16).padStart(16, "a")}.log`, 31));
      }
      const publicFolder = await chat("public", [31]);
      await fs.chmod(publicFolder, 0o755);
      const foreign = path.join(root, "openclaw-exec-0123456789abcdef.log");
      await fs.mkdir(foreign);
      await fs.writeFile(path.join(foreign, "notes.txt"), "proof");
      await age(path.join(foreign, "notes.txt"), 40);
      await age(foreign, 40);
      const kept = [
        path.join(await chat("active", [31]), "openclaw-exec-0000000000000000.log"),
        path.join(await chat("before-compaction", [31]), "openclaw-exec-0000000000000000.log"),
        path.join(await chat("before-resume", [31]), "openclaw-exec-0000000000000000.log"),
        path.join(await chat("other-gateway", [31], 1), "openclaw-exec-0000000000000000.log"),
        path.join(await chat("newer-file", [29]), "openclaw-exec-0000000000000000.log"),
        path.join(publicFolder, "openclaw-exec-0000000000000000.log"),
        path.join(foreign, "notes.txt"),
        await loose("openclaw-exec-fedcba9876543210.log", 29),
        await loose("openclaw-exec-notes.log", 40),
        await loose("another-program.log", 40),
      ];
      for (const owner of [undefined, { agentId: "main", sessionId: "quiet" }]) {
        const stream = await openPrivateTempFileStream("openclaw-exec", 1024, { owner });
        await stream.close();
        await age(stream.path, 40);
        if (owner) {
          await age(path.dirname(stream.path), 40);
        }
        addSession(
          Object.assign(createProcessSessionFixture({ id: stream.path }), { outputFile: stream }),
        );
        kept.push(stream.path);
      }
      await using fixture = maintenanceFixture();
      fixture.clock.setTime(now);
      fixture.start().request();
      await fixture.runToEnd();
      expect(fixture.onError).not.toHaveBeenCalled();
      for (const file of expired) {
        await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
      }
      for (const file of kept) {
        await expect(fs.stat(file)).resolves.toBeDefined();
      }
      expect(fixture.onComplete.mock.calls[0]![0].scratch).toMatchObject({
        entriesRemoved: 144,
        filesRemoved: 442,
        errors: [],
      });
    } finally {
      resetProcessRegistryForTests();
      closeOpenClawAgentDatabasesForTest();
      closeOpenClawStateDatabaseForTest();
      await dirs.cleanup();
    }
  },
);

it.runIf(process.platform !== "win32").each(["own store", "shared store", "held database"])(
  "keeps chat output when the sessions of one agent cannot be read (%s)",
  async (kind) => {
    const stateDir = tempDirs.make("worktree-maintenance-state-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    const now = 1_800_000_000_000;
    const owner = { agentId: "other", sessionId: "unknown" };
    const file = await writePrivateTempFile("openclaw-exec", "proof", { owner });
    for (const entry of [file, path.dirname(file)]) {
      await fs.utimes(entry, 1, 1);
    }
    const database = resolveSqliteTargetFromSessionStorePath(
      resolveSessionStorePathCore(undefined, { agentId: "other" }),
      { agentId: "other" },
    ).path;
    if (kind === "own store") {
      await fs.mkdir(path.dirname(database), { recursive: true });
      await fs.symlink(path.join(stateDir, "unreadable.sqlite"), database);
    } else {
      const refused = { agentId: "other", paths: [database], reason: "synthetic damage" };
      recordAgentDatabaseAdmissions([
        kind === "held database"
          ? createAgentDatabaseHeldRefusal(refused.agentId, refused.paths)
          : createAgentDatabaseInspectionRefusal(refused),
      ]);
      onTestFinished(() => recordAgentDatabaseAdmissions([]));
    }
    await using fixture = maintenanceFixture({
      agents: { entries: { main: {}, other: {} } },
      ...(kind !== "own store" && { session: { store: path.join(stateDir, "sessions.json") } }),
    });
    fixture.clock.setTime(now);
    fixture.start().request();
    await fixture.runToEnd();
    expect(fixture.onError).toHaveBeenCalledWith(
      expect.stringContaining("sessions of other cannot be read"),
    );
    await expect(fs.readFile(file, "utf8")).resolves.toBe("proof");
  },
);

it("reports counted scratch deferrals with a bounded sample only in the completion summary", async () => {
  vi.mocked(prepareScratchMaintenanceTargets).mockResolvedValueOnce({
    targets: Array.from({ length: 17 }, (_, index) => ({
      root: `/synthetic/scratch-${index}`,
      kind: "checkout" as const,
      isLive: () => false,
      prepare: async () => {
        throw new Error("synthetic custody unavailable");
      },
    })),
    release: () => {},
  });
  await using fixture = maintenanceFixture();
  fixture.start().request();
  await fixture.run();
  expect(fixture.onError).not.toHaveBeenCalled();
  const result = fixture.onComplete.mock.calls[0]![0];
  expect(result.scratch.deferred).toBe(17);
  expect(result.scratch.errors).toHaveLength(16);
  const summary = formatWorktreeGcResult(result);
  expect(summary).toContain("deferred 17");
  expect(summary).toContain("scratch cleanup deferred: /synthetic/scratch-0:");
  expect(summary).toContain("scratch cleanup deferred: /synthetic/scratch-15:");
  expect(summary).not.toContain("/synthetic/scratch-16:");
});

function maintenanceFixture(config: OpenClawConfig = {}) {
  const clock = createGatewaySchedulerClock();
  const scheduler = createTestGatewayScheduler(clock.clock);
  const params = {
    scheduler,
    getRuntimeConfig: () => config,
    onComplete: vi.fn(),
    onPressureWait: vi.fn(),
    onError: vi.fn(),
  };
  const owners: ReturnType<typeof startWorktreeMaintenance>[] = [];
  const pending: Array<Promise<void> | void> = [];
  let release = () => {};
  return {
    clock,
    ...params,
    track: (work: Promise<void>) => pending.push(work),
    start: (overrides: Partial<typeof params> = {}) => {
      const owner = startWorktreeMaintenance({ ...params, ...overrides });
      owners.push(owner);
      return owner;
    },
    run() {
      const running = clock.advanceBy(0);
      pending.push(running);
      return running;
    },
    async runToEnd() {
      const running = this.run();
      await vi.waitFor(
        async () => {
          await clock.advanceBy(100);
          expect(params.onComplete).toHaveBeenCalled();
        },
        { timeout: 20_000 },
      );
      await running;
    },
    hold(repeat = false, onRun = () => {}) {
      const held = holdGc(repeat, onRun);
      release = () => held.release.resolve(completedResult());
      return held;
    },
    async runHeld(repeat = false, overrides: Partial<typeof params> = {}) {
      const held = this.hold(repeat);
      const owner = this.start(overrides);
      const receipt = owner.request();
      const running = this.run();
      const guard = await awaitCleanup(held.entered.promise, running);
      return { ...held, owner, receipt, running, guard };
    },
    async [Symbol.asyncDispose]() {
      release();
      for (const owner of owners) {
        await owner.stop();
      }
      for (const running of pending) {
        await running;
      }
      await scheduler.stop();
    },
  };
}

it.each([
  ["custody unavailable", "completed"],
  ["host IO pressure", "completed"],
  ["host IO pressure", "partial"],
] as const)("still collects worktrees under %s with a %s GC outcome", async (reason, outcome) => {
  if (reason === "host IO pressure") {
    vi.spyOn(hostIoPressure, "createHostIoPressureProbe").mockReturnValue(async () => true);
  } else {
    vi.mocked(prepareScratchMaintenanceTargets).mockRejectedValueOnce(new Error(reason));
  }
  vi.spyOn(managedWorktrees, "gc").mockResolvedValue({ ...completedResult(), outcome });
  await using fixture = maintenanceFixture();
  const owner = fixture.start();
  const receipt = owner.request();
  await fixture.run();
  expect(owner.request({ jobId: receipt.jobId }).state).toBe("completed");
  if (reason === "host IO pressure") {
    expect(fixture.onError).not.toHaveBeenCalled();
    const result = fixture.onComplete.mock.calls[0]![0];
    expect(result.scratchDeferred).toBeUndefined();
    expect(result.scratch?.errors).toEqual([
      expect.stringContaining("saved output: host IO pressure"),
    ]);
    expect(Value.Check(WorktreesGcResultSchema, result)).toBe(true);
    expect(formatWorktreeGcResult(result)).toContain("saved output: host IO pressure");
    expect(result.outcome).toBe(outcome);
    expect(owner.request({ jobId: receipt.jobId }).scratch?.errors).toHaveLength(1);
  } else {
    expect(fixture.onError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason));
  }
});

it.each(["host", "state"])(
  "keeps the manifest sweep pending when %s pressure starts during automatic cleanup",
  async (kind) => {
    let busy = false;
    const probe = async () => busy;
    if (kind === "host") {
      vi.mocked(hostIoPressure.createHostIoPressureProbe).mockReturnValue(probe);
    } else {
      vi.mocked(hostIoPressure.createBtrfsReservationProbe).mockReturnValue(probe);
    }
    const gc = vi.spyOn(managedWorktrees, "gc").mockImplementationOnce(async () => {
      busy = true;
      return completedResult();
    });
    vi.mocked(sweepLocalWorkspaceManifests).mockClear();
    await using fixture = maintenanceFixture();
    const owner = fixture.start();
    const { jobId } = owner.request({ automatic: true });
    await fixture.run();
    expect(owner.request({ jobId }).state).toBe("completed");
    expect(sweepLocalWorkspaceManifests).not.toHaveBeenCalled();

    busy = false;
    vi.mocked(prepareScratchMaintenanceTargets).mockClear();
    const removed = vi.fn();
    gc.mockImplementationOnce(async (params = {}) => {
      await params.beforeRemoval!(cleanupRecord);
      removed();
      return completedResult();
    });
    owner.notifyArchive();
    const next = fixture.run();
    if (kind === "host") {
      await vi.waitFor(() => expect(gc).toHaveBeenCalledTimes(2));
      await fixture.clock.advanceBy(299_999);
      expect(removed).not.toHaveBeenCalled();
      await fixture.clock.advanceBy(1);
    }
    await next;
    expect(prepareScratchMaintenanceTargets).toHaveBeenCalledOnce();
    expect(removed).toHaveBeenCalledOnce();
    expect(fixture.clock.clock.now()).toBe(kind === "host" ? 300_000 : 0);
    expect(sweepLocalWorkspaceManifests).toHaveBeenCalledOnce();
    owner.notifyArchive();
    await fixture.run();
    expect(gc).toHaveBeenCalledTimes(3);
    expect(prepareScratchMaintenanceTargets).toHaveBeenCalledTimes(2);
    expect(sweepLocalWorkspaceManifests).toHaveBeenCalledOnce();
    expect(fixture.onError).not.toHaveBeenCalled();
  },
);

it("keeps automatic manifest cleanup on hold after a single slow commit", async () => {
  const probe = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
  vi.mocked(hostIoPressure.createHostIoPressureProbe).mockReturnValue(probe);
  vi.mocked(sweepLocalWorkspaceManifests).mockClear();
  await using fixture = maintenanceFixture();
  const owner = fixture.start();
  owner.request({ automatic: true });
  await fixture.run();
  expect(sweepLocalWorkspaceManifests).not.toHaveBeenCalled();

  await fixture.clock.advanceBy(299_999);
  owner.notifyArchive();
  await fixture.run();
  expect(sweepLocalWorkspaceManifests).not.toHaveBeenCalled();

  await fixture.clock.advanceBy(1);
  owner.notifyArchive();
  await fixture.run();
  expect(sweepLocalWorkspaceManifests).toHaveBeenCalledOnce();
  expect(fixture.onError).not.toHaveBeenCalled();
});

it("defers saved output but not scratch when artifact cleanup starts a backoff", async () => {
  const entered = createDeferred();
  const release = createDeferred();
  const probe = vi.fn().mockResolvedValue(false);
  vi.mocked(hostIoPressure.createHostIoPressureProbe).mockReturnValue(probe);
  vi.mocked(hostIoPressure.createBtrfsReservationProbe).mockReturnValue(async () => {
    entered.resolve();
    await release.promise;
    return false;
  });
  await using fixture = maintenanceFixture();
  let admitted: boolean | undefined;
  vi.spyOn(managedWorktrees, "collectArtifacts").mockImplementationOnce(async (params) => {
    await entered.promise;
    probe.mockResolvedValueOnce(true);
    try {
      admitted = await params.admitOrphanRemoval!(false);
    } finally {
      release.resolve();
    }
    return completedResult();
  });
  fixture.start();
  void fixture.run();
  void fixture.run();
  await vi.waitFor(() => expect(fixture.onComplete).toHaveBeenCalledOnce());
  expect(admitted).toBe(false);
  expect(prepareScratchMaintenanceTargets).toHaveBeenCalledOnce();
  expect(fixture.onComplete).toHaveBeenCalledWith(
    expect.objectContaining({
      scratch: expect.objectContaining({
        errors: [expect.stringContaining("saved output: host IO pressure")],
      }),
    }),
  );
});

it("carries a slow commit observed by artifact cleanup into the pending sweep", async () => {
  const probe = vi.fn().mockResolvedValue(false);
  vi.mocked(hostIoPressure.createHostIoPressureProbe).mockReturnValue(probe);
  vi.mocked(sweepLocalWorkspaceManifests).mockClear();
  await using fixture = maintenanceFixture();
  const held = fixture.hold();
  let admitted: boolean | undefined;
  vi.spyOn(managedWorktrees, "collectArtifacts").mockImplementationOnce(async (params) => {
    await held.entered.promise;
    probe.mockResolvedValueOnce(true);
    try {
      admitted = await params.admitOrphanRemoval!(false);
    } finally {
      held.release.resolve(completedResult());
    }
    return completedResult();
  });
  const owner = fixture.start();
  void fixture.run();
  void fixture.run();
  await vi.waitFor(() => expect(fixture.onComplete).toHaveBeenCalledOnce());
  expect(admitted).toBe(false);
  expect(sweepLocalWorkspaceManifests).not.toHaveBeenCalled();

  await fixture.clock.advanceBy(300_000);
  owner.notifyArchive();
  await fixture.run();
  expect(sweepLocalWorkspaceManifests).toHaveBeenCalledOnce();
  expect(fixture.onError).not.toHaveBeenCalled();
});

it("allows a manual cleanup to run a pending manifest sweep under pressure", async () => {
  vi.mocked(hostIoPressure.createHostIoPressureProbe).mockReturnValue(async () => true);
  vi.mocked(sweepLocalWorkspaceManifests).mockClear();
  await using fixture = maintenanceFixture();
  const owner = fixture.start();
  owner.request({ automatic: true });
  await fixture.run();
  expect(sweepLocalWorkspaceManifests).not.toHaveBeenCalled();
  owner.request();
  await fixture.run();
  expect(sweepLocalWorkspaceManifests).toHaveBeenCalledOnce();
  expect(fixture.onError).not.toHaveBeenCalled();
});

it("keeps sampling reservations during host backoff without extra headroom reads", async () => {
  vi.mocked(hostIoPressure.createHostIoPressureProbe).mockReturnValue(async () => true);
  const reservations = vi.fn().mockResolvedValue(true);
  vi.mocked(hostIoPressure.createBtrfsReservationProbe).mockReturnValue(reservations);
  await using fixture = maintenanceFixture();
  fixture.start().request();
  await fixture.run();
  expect(reservations).toHaveBeenCalledExactlyOnceWith(false);
  expect(prepareScratchMaintenanceTargets).toHaveBeenCalledOnce();
});

it("keeps later cleanup waiting for pressure that peaked during scratch cleanup", async () => {
  const probe = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
  vi.mocked(hostIoPressure.createHostIoPressureProbe).mockReturnValue(probe);
  vi.mocked(sweepLocalWorkspaceManifests).mockClear();
  await using fixture = maintenanceFixture();
  fixture.start().request({ automatic: true });
  await fixture.run();
  expect(prepareScratchMaintenanceTargets).toHaveBeenCalledOnce();
  expect(sweepLocalWorkspaceManifests).not.toHaveBeenCalled();
  expect(fixture.onComplete).toHaveBeenCalledWith(
    expect.objectContaining({
      scratch: expect.objectContaining({
        errors: [expect.stringContaining("saved output: host IO pressure")],
      }),
    }),
  );
});

it("reports deferred saved output when the scratch error sample is full", async () => {
  vi.mocked(hostIoPressure.createHostIoPressureProbe).mockReturnValue(async () => true);
  vi.mocked(prepareScratchMaintenanceTargets).mockResolvedValueOnce({
    targets: Array.from({ length: 17 }, (_, index) => ({
      root: `/retained-${index}`,
      kind: "checkout" as const,
      isLive: () => false,
      prepare: async () => {
        throw new Error("retained");
      },
    })),
    release: () => {},
  });
  await using fixture = maintenanceFixture();
  fixture.start().request();
  await fixture.run();
  const result = fixture.onComplete.mock.calls[0]![0];
  expect(result.scratch?.deferred).toBe(18);
  expect(result.scratch?.errors).toHaveLength(16);
  expect(formatWorktreeGcResult(result)).toContain("saved output: host IO pressure");
});

it("remembers a reservation peak that falls during scratch cleanup", async () => {
  let peaked = false;
  const reservations = vi.fn(async () => {
    const pressured = !peaked;
    peaked = true;
    return pressured;
  });
  vi.mocked(hostIoPressure.createBtrfsReservationProbe).mockReturnValue(reservations);
  vi.mocked(prepareScratchMaintenanceTargets).mockImplementationOnce(async () => {
    expect(peaked).toBe(true);
    return { targets: [], release: () => {} };
  });
  await using fixture = maintenanceFixture();
  fixture.start().request();
  await fixture.run();
  expect(fixture.onError).not.toHaveBeenCalled();
  expect(prepareScratchMaintenanceTargets).toHaveBeenCalledOnce();
});

it("cleans scratch under state volume reservations without blocking template maintenance", async () => {
  const reservations = vi.fn().mockResolvedValue(true);
  vi.mocked(hostIoPressure.createBtrfsReservationProbe).mockReturnValue(reservations);
  await using fixture = maintenanceFixture();
  const admitted = vi.fn();
  vi.spyOn(managedWorktrees, "gc").mockImplementation(async (params = {}) => {
    await params.beforeTemplateRemoval!();
    admitted();
    return completedResult();
  });
  const owner = fixture.start();
  const { jobId } = owner.request();
  void fixture.run();
  await vi.waitFor(() => expect(fixture.onComplete).toHaveBeenCalledOnce());
  expect(hostIoPressure.createBtrfsReservationProbe).toHaveBeenCalledWith({
    reservationRoot: resolveStateDir,
  });
  expect(reservations).toHaveBeenCalledExactlyOnceWith(true);
  expect(prepareScratchMaintenanceTargets).toHaveBeenCalledOnce();
  const receipt = owner.request({ jobId });
  expect(receipt.scratch?.errors).toHaveLength(1);
  expect(formatWorktreeGcResult(receipt)).toContain(
    "host IO pressure or Btrfs metadata reservations",
  );
  expect(admitted).toHaveBeenCalledOnce();
  expect(fixture.clock.clock.now()).toBe(0);
});

it.each(["host", "reservation"])(
  "keeps deleting expired scratch under %s pressure",
  async (kind) => {
    const dirs = createTrackedTempDirs();
    try {
      const root = await fs.realpath(await dirs.make("worktree-maintenance-pressure-"));
      const scratch = path.join(root, ".openclaw/tmp");
      await fs.mkdir(scratch, { recursive: true });
      for (let index = 0; index < 129; index++) {
        const file = path.join(scratch, `${index}.txt`);
        await fs.writeFile(file, "proof");
        await fs.utimes(file, 1, 1);
      }
      vi.mocked(prepareScratchMaintenanceTargets).mockResolvedValueOnce({
        targets: [{ root, kind: "checkout", isLive: () => false }],
        release: () => {},
      });
      const pressure = vi.fn().mockResolvedValue(true);
      if (kind === "host") {
        vi.mocked(hostIoPressure.createHostIoPressureProbe).mockReturnValue(pressure);
      } else {
        vi.mocked(hostIoPressure.createBtrfsReservationProbe).mockReturnValue(pressure);
      }
      await using fixture = maintenanceFixture();
      fixture.clock.setTime(1_800_000_000_000);
      fixture.start().request();
      const running = fixture.run();
      await vi.waitFor(() => expect(fixture.clock.armedAtMs).toBe(1_800_000_000_100));
      await fixture.clock.advanceBy(100);
      await running;
      expect(fixture.onError).not.toHaveBeenCalled();
      expect(fixture.onComplete).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          scratch: expect.objectContaining({
            filesRemoved: 129,
            bytesRemoved: 645,
            errors: [expect.stringContaining("saved output: host IO pressure")],
          }),
        }),
      );
      expect(await fs.readdir(scratch)).toHaveLength(0);
    } finally {
      await dirs.cleanup();
    }
  },
);

function holdGc(repeat = false, onRun = () => {}) {
  const entered = createDeferred<NonNullable<Parameters<typeof managedWorktrees.gc>[0]>>();
  const release = createDeferred<ManagedWorktreeGcResult>();
  const implementation = (params: NonNullable<Parameters<typeof managedWorktrees.gc>[0]> = {}) => {
    onRun();
    entered.resolve(params);
    return release.promise;
  };
  const gc = vi.spyOn(managedWorktrees, "gc");
  if (repeat) {
    gc.mockImplementation(implementation);
  } else {
    gc.mockImplementationOnce(implementation).mockResolvedValue(completedResult());
  }
  return { entered, release, gc };
}

function awaitCleanup<T>(entered: Promise<T>, running: Promise<void> | void) {
  return awaitGateBeforeSettlement(entered, Promise.resolve(running), "cleanup never started");
}

function templateUse() {
  let notify: (repoRoot: string) => void = () => {};
  const unregister = vi.fn();
  vi.spyOn(managedWorktrees, "onTemplateUsed").mockImplementation((listener) => {
    notify = listener;
    return unregister;
  });
  return { unregister, notify: (repoRoot: string) => notify(repoRoot) };
}

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

beforeEach(() => {
  const root = tempDirs.make("worktree-maintenance-tmp-");
  for (const name of ["TMPDIR", "TEMP", "TMP"]) {
    vi.stubEnv(name, root);
  }
  vi.mocked(prepareScratchMaintenanceTargets).mockReset();
  vi.spyOn(hostIoPressure, "createBtrfsReservationProbe").mockReturnValue(async () => false);
  vi.spyOn(hostIoPressure, "createHostIoPressureProbe").mockReturnValue(async () => false);
  vi.spyOn(managedWorktrees, "gc").mockResolvedValue(completedResult());
  vi.spyOn(managedWorktrees, "collectArtifacts").mockResolvedValue(completedResult());
  vi.spyOn(managedWorktrees, "maintainGit").mockResolvedValue();
});

it("starts physical retirement while startup logical cleanup waits for I/O pressure", async () => {
  vi.spyOn(hostIoPressure, "createHostIoPressureProbe").mockReturnValue(async () => true);
  await using fixture = maintenanceFixture();
  const logical = createDeferred();
  const physical = createDeferred();
  const gc = vi.spyOn(managedWorktrees, "gc").mockImplementation(async (params = {}) => {
    expect(params.deferArtifacts).toBe(true);
    logical.resolve();
    await params.beforeRemoval!(cleanupRecord);
    throw new Error("Logical cleanup passed its pressure gate");
  });
  vi.spyOn(managedWorktrees, "collectArtifacts").mockImplementation(async (params) => {
    await logical.promise;
    const pressured = params.admitOrphanRemoval!(false);
    await fixture.clock.advanceBy(4_000);
    expect(await pressured).toBe(false);
    expect(await params.admitOrphanRemoval!(true)).toBe(true);
    fixture.clock.setTime(fixture.scheduler.now() + 5 * 60_000);
    expect(await params.admitOrphanRemoval!(true)).toBe(false);
    physical.resolve();
    return completedResult();
  });
  fixture.start();
  void fixture.run();
  void fixture.run();
  await vi.waitFor(() => expect(gc).toHaveBeenCalledOnce());
  await physical.promise;
  expect(fixture.onError).not.toHaveBeenCalled();
});

it("repeats the bounded artifact sweep while logical cleanup stays busy", async () => {
  await using fixture = maintenanceFixture();
  const busy = createDeferred();
  const gc = vi.spyOn(managedWorktrees, "gc").mockImplementation(async () => {
    await busy.promise;
    return completedResult();
  });
  const sweeps = vi
    .spyOn(managedWorktrees, "collectArtifacts")
    .mockResolvedValue(completedResult());
  try {
    fixture.start();
    void fixture.run();
    void fixture.run();
    await vi.waitFor(() => expect(gc).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(sweeps).toHaveBeenCalledOnce());
    for (let tick = 0; tick < 2; tick++) {
      await fixture.clock.advanceBy(5 * 60_000);
    }
    expect(sweeps).toHaveBeenCalledTimes(3);
    expect(gc).toHaveBeenCalledOnce();
    expect(fixture.onError).not.toHaveBeenCalled();
  } finally {
    busy.resolve();
  }
});

it("maintains Git while a cleanup sweep is still waiting under load", async () => {
  await using fixture = maintenanceFixture();
  const maintain = vi.spyOn(managedWorktrees, "maintainGit").mockResolvedValue();
  const { owner, receipt, release } = await fixture.runHeld();
  await fixture.clock.advanceBy(5 * 60_000);
  expect(maintain).toHaveBeenCalledOnce();
  expect(owner.request({ jobId: receipt.jobId }).state).toBe("running");
  release.resolve(completedResult());
});

it("keeps explicit retries out of queued and running cleanup without retry authority", async () => {
  await using fixture = maintenanceFixture();
  const { entered, release, gc } = fixture.hold();
  const owner = fixture.start();
  const queued = owner.request({ automatic: true });
  const retry = () =>
    requestGatewayWorktreeMaintenance(fixture.getRuntimeConfig, { retryDeferred: true });
  expect(retry).toThrow(queued.jobId);
  const running = fixture.run();
  const first = await awaitCleanup(entered.promise, running);
  expect(first.retryDeferred).toBeUndefined();
  expect(retry).toThrow("openclaw worktrees gc --retry-deferred");
  expect(owner.request({ jobId: queued.jobId }).state).toBe("running");
  release.resolve(completedResult());
  await running;

  const next = retry();
  expect(next.jobId).not.toBe(queued.jobId);
  expect(retry()).toEqual(next);
  await fixture.run();
  expect(gc).toHaveBeenCalledTimes(2);
  expect(gc.mock.calls[1]?.[0]?.retryDeferred).toBe(true);
});

it("schedules unattended cleanup and Git maintenance as automatic, but not requested cleanup", async () => {
  await using fixture = maintenanceFixture();
  const gc = vi.spyOn(managedWorktrees, "gc").mockResolvedValue(completedResult());
  const maintain = vi.spyOn(managedWorktrees, "maintainGit").mockResolvedValue();
  fixture.start();
  await fixture.run();
  await fixture.run();
  expect(gc).toHaveBeenCalledOnce();
  expect(gc.mock.calls[0]?.[0]).toMatchObject({ automatic: true });

  await fixture.clock.advanceBy(5 * 60_000);
  expect(maintain).toHaveBeenCalledOnce();
  expect(maintain.mock.calls[0]?.[0]).toMatchObject({ automatic: true });

  requestGatewayWorktreeMaintenance(fixture.getRuntimeConfig, { retryDeferred: true });
  await fixture.run();
  expect(gc).toHaveBeenCalledTimes(2);
  expect(gc.mock.calls[1]?.[0]).toMatchObject({ retryDeferred: true });
  expect(gc.mock.calls[1]?.[0]?.automatic).toBeUndefined();
});

afterEach(() => {
  resetConfigRuntimeState();
  resetGatewayWorkAdmission();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("refreshes used repositories serially in maintenance context, once per pending repository", async () => {
  await using fixture = maintenanceFixture();
  const used = templateUse();
  const context = new AsyncLocalStorage<string>();
  const observed: Array<[string | undefined, string | undefined]> = [];
  const entered = createDeferred();
  const release = createDeferred();
  vi.spyOn(templatePrewarm, "prewarmRecentManagedTemplates").mockImplementation(
    async ({ repoRoot }) => {
      observed.push([repoRoot, context.getStore()]);
      if (observed.length === 1) {
        entered.resolve();
        await release.promise;
      }
      return new Map();
    },
  );
  context.run("maintenance", () => fixture.start());
  context.run("request", () => {
    for (const repoRoot of ["/a", "/a", "/b", "/a"]) {
      used.notify(repoRoot);
    }
  });
  const running = fixture.run();
  try {
    await awaitCleanup(entered.promise, running);
    used.notify("/a");
  } finally {
    release.resolve();
  }
  await running;
  expect(observed).toEqual([
    ["/a", "maintenance"],
    ["/b", "maintenance"],
    ["/a", "maintenance"],
  ]);
});

it("aborts the template refresh and stops listening on stop", async () => {
  await using fixture = maintenanceFixture();
  const used = templateUse();
  const entered = createDeferred<AbortSignal>();
  const release = createDeferred();
  const refresh = vi
    .spyOn(templatePrewarm, "prewarmRecentManagedTemplates")
    .mockImplementation(async ({ signal }) => {
      entered.resolve(signal);
      await release.promise;
      return new Map();
    });
  const owner = fixture.start();
  used.notify("/a");
  const running = fixture.run();
  const signal = await awaitCleanup(entered.promise, running);
  const stopping = owner.stop();
  fixture.track(stopping);
  expect(signal.aborted).toBe(true);
  expect(used.unregister).toHaveBeenCalledOnce();
  used.notify("/b");
  release.resolve();
  await running;
  await stopping;
  expect(refresh).toHaveBeenCalledOnce();
});

it("only wakes for automatic archives routed to this runtime's store", async () => {
  const store = path.resolve("configured-session-store.sqlite");
  await using fixture = maintenanceFixture({ session: { store } });
  const gc = vi.spyOn(managedWorktrees, "gc").mockResolvedValue(completedResult());
  fixture.start();
  await fixture.run();
  await fixture.run();
  await emitMaintenanceWorktreeArchive(resolveStateDir(), {
    agentId: "main",
    databasePath: path.resolve("unconfigured-session-store.sqlite"),
  });
  await fixture.run();
  expect(gc).toHaveBeenCalledOnce();
  await emitMaintenanceWorktreeArchive(resolveStateDir(), { agentId: "main", databasePath: store });
  await fixture.run();
  expect(gc).toHaveBeenCalledTimes(2);
});

it("includes archives during scratch cleanup without repeating the upcoming GC census", async () => {
  await using fixture = maintenanceFixture();
  const entered = createDeferred();
  const release = createDeferred();
  vi.mocked(prepareScratchMaintenanceTargets).mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return { targets: [], release: () => {} };
  });
  const gc = vi.spyOn(managedWorktrees, "gc").mockResolvedValue(completedResult());
  fixture.start().request();
  const running = fixture.run();
  try {
    await awaitCleanup(entered.promise, running);
    notifyGatewayWorktreeArchive(fixture.getRuntimeConfig);
  } finally {
    release.resolve();
  }
  await running;
  await fixture.run();
  expect(gc).toHaveBeenCalledOnce();
  vi.mocked(sweepLocalWorkspaceManifests).mockClear();
  for (let request = 0; request < 6; request++) {
    notifyGatewayWorktreeArchive(fixture.getRuntimeConfig);
    await fixture.run();
    await fixture.clock.advanceBy(10 * 60_000);
    await fixture.run();
  }
  expect(sweepLocalWorkspaceManifests).toHaveBeenCalledOnce();
});

it("coalesces archives in the maintenance context and sweeps again after in-flight commits", async () => {
  await using fixture = maintenanceFixture();
  const { clock, getRuntimeConfig, start } = fixture;
  const context = new AsyncLocalStorage<string>();
  const observed: Array<string | undefined> = [];
  const { entered, release, gc } = fixture.hold(false, () => {
    observed.push(context.getStore());
  });
  context.run("maintenance", start);
  context.run("archive-request", () => {
    notifyGatewayWorktreeArchive(getRuntimeConfig);
    notifyGatewayWorktreeArchive(getRuntimeConfig);
  });
  expect(gc).not.toHaveBeenCalled();
  const running = context.run("host-wake", () => fixture.run());
  await awaitCleanup(entered.promise, running);
  expect(observed).toEqual(["maintenance"]);
  notifyGatewayWorktreeArchive(getRuntimeConfig);
  notifyGatewayWorktreeArchive(getRuntimeConfig);
  await clock.advanceBy(0);
  expect(gc).toHaveBeenCalledOnce();
  release.resolve(completedResult());
  await running;
  await clock.advanceBy(0);
  expect(gc).toHaveBeenCalledTimes(2);
});

it.each(["checkout", "template", "orphan"])(
  "carries scratch pressure into %s backoff without holding GC entry",
  async (kind) => {
    const probe = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    vi.spyOn(hostIoPressure, "createHostIoPressureProbe").mockReturnValue(probe);
    await using fixture = maintenanceFixture();
    const removed = vi.fn();
    const gc = vi.spyOn(managedWorktrees, "gc").mockImplementation(async (params = {}) => {
      if (kind === "template") {
        await params.beforeTemplateRemoval!();
      } else if (kind === "orphan") {
        await params.beforeOrphanRemoval!();
      } else {
        await params.beforeRemoval!(cleanupRecord);
      }
      removed();
      return completedResult();
    });
    const owner = fixture.start();
    const { jobId } = owner.request();
    void fixture.run();
    await vi.waitFor(() => expect(gc).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(owner.request({ jobId }).removalPressure).toEqual({
        waits: 1,
        waitedMs: 0,
        waitingSince: 0,
      }),
    );
    await fixture.clock.advanceBy(299_999);
    expect(removed).not.toHaveBeenCalled();
    await fixture.clock.advanceBy(1);
    await vi.waitFor(() => expect(removed).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(fixture.onComplete).toHaveBeenCalledOnce());
    expect(fixture.onComplete.mock.calls[0]![0].removalPressure).toEqual({
      waits: 1,
      waitedMs: 300_000,
      waitingSince: null,
    });
  },
);

it("keeps a running job's failure counts and details at the last checkpoint", async () => {
  await using fixture = maintenanceFixture();
  const owner = fixture.start();
  const { jobId } = owner.request();
  let published: ReturnType<typeof owner.request> | undefined;
  vi.spyOn(managedWorktrees, "gc").mockImplementation(async (params = {}) => {
    const progress = new WorktreeGcProgress();
    progress.error("templates", new Error("template failed"));
    await params.checkpoint!(progress.result);
    progress.error("orphans", new Error("orphan failed"));
    published = owner.request({ jobId });
    return progress.result;
  });

  await fixture.run();

  expect(published).toMatchObject({
    state: "running",
    failedCount: 1,
    issueCount: 1,
    issues: [{ stage: "templates" }],
  });
  expect(published?.failuresByStage).toEqual({ templates: 1 });
  expect(owner.request({ jobId })).toMatchObject({
    state: "completed",
    failedCount: 2,
    failuresByStage: { templates: 1, orphans: 1 },
  });
});

it.each([
  { budget: "eight checkouts", batchSize: 8, elapsedMs: 0 },
  { budget: "five seconds", batchSize: 1, elapsedMs: 5_000 },
])(
  "yields after $budget while coalescing requests and publishing progress",
  async ({ batchSize, elapsedMs }) => {
    await using fixture = maintenanceFixture();
    const { clock, getRuntimeConfig, onComplete, onError, start } = fixture;
    const paused = createTestCheckpoint();
    const gitMaintenance: NonNullable<ManagedWorktreeGcResult["gitMaintenance"]> = {
      repoRoot: "/synthetic/project",
      stage: "packs",
      packsBefore: 8800,
      packsAfter: 7777,
    };
    const gc = vi.spyOn(managedWorktrees, "gc").mockImplementation(async (params = {}) => {
      const progress = completedResult();
      for (let index = 1; index <= batchSize + 1; index++) {
        progress.protectedCount = index;
        progress.gitMaintenance = { ...gitMaintenance };
        progress.packsRemoved = 1023;
        if (index === batchSize) {
          clock.setTime(elapsedMs);
          paused.resolve();
        }
        await params.checkpoint!(progress);
      }
      return progress;
    });
    const owner = start();
    const receipt = requestGatewayWorktreeMaintenance(getRuntimeConfig, { retryDeferred: true });
    expect(owner.request()).toEqual(receipt);
    const running = fixture.run();
    await paused.waitBefore(Promise.resolve(running), "cleanup never reached its batch boundary");
    expect(owner.request({ jobId: receipt.jobId })).toMatchObject({
      state: "running",
      protectedCount: batchSize,
      gitMaintenance,
      packsRemoved: 1023,
    });
    expect(owner.request().jobId).toBe(receipt.jobId);
    expect(gc).toHaveBeenCalledOnce();
    expect(gc.mock.calls[0]?.[0]?.retryDeferred).toBe(true);
    await clock.advanceBy(999);
    expect(onComplete).not.toHaveBeenCalled();
    await clock.advanceBy(1);
    await running;
    const completed = owner.request({ jobId: receipt.jobId });
    expect(completed).toMatchObject({
      state: "completed",
      protectedCount: batchSize + 1,
      completedAt: elapsedMs + 1_000,
    });
    expect(onComplete).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    completed.removed.push("client-only");
    completed.gitMaintenance!.packsAfter = 0;
    expect(owner.request({ jobId: receipt.jobId }).gitMaintenance?.packsAfter).toBe(7777);
    expect(owner.request({ jobId: receipt.jobId }).removed).toEqual([]);
  },
);

it("admits one checkout or template removal every four seconds across cohorts and sweeps", async () => {
  await using fixture = maintenanceFixture();
  const removed: number[] = [];
  vi.spyOn(managedWorktrees, "gc").mockImplementation(async (params = {}) => {
    const progress = completedResult();
    for (let index = 0; index < 3; index++) {
      if (index === 1) {
        await params.beforeTemplateRemoval?.();
      } else {
        await params.beforeRemoval?.(cleanupRecord);
      }
      removed.push(fixture.clock.clock.now());
      progress.removed.push(String(index));
      await params.checkpoint?.(progress);
    }
    return progress;
  });
  const owner = fixture.start();
  owner.request();
  void fixture.run();
  await vi.waitFor(() => expect(removed).toHaveLength(1));
  await fixture.clock.advanceBy(3_999);
  expect(removed).toEqual([0]);
  await fixture.clock.advanceBy(1);
  await vi.waitFor(() => expect(removed).toHaveLength(2));
  await fixture.clock.advanceBy(4_000);
  await vi.waitFor(() => expect(fixture.onComplete).toHaveBeenCalledOnce());
  expect(removed).toEqual([0, 4_000, 8_000]);
  owner.request();
  void fixture.run();
  await fixture.clock.advanceBy(3_999);
  expect(removed).toHaveLength(3);
  await fixture.clock.advanceBy(1);
  await vi.waitFor(() => expect(removed).toHaveLength(4));
});

it("settles overlapping removal and checkpoint waits independently", async () => {
  await using fixture = maintenanceFixture();
  const { guard, release } = await fixture.runHeld();
  await guard.beforeRemoval!(cleanupRecord);
  const resumed: string[] = [];
  const removal = guard.beforeRemoval!(cleanupRecord).then(() => resumed.push("removal"));
  const checkpoint = (async () => {
    for (let index = 0; index < 8; index++) {
      await guard.checkpoint!(completedResult());
    }
    resumed.push("checkpoint");
  })();
  fixture.track(Promise.allSettled([removal, checkpoint]).then(() => {}));
  await vi.waitFor(() => expect(fixture.clock.armedAtMs).toBe(1_000));
  await fixture.clock.advanceBy(1_000);
  await checkpoint;
  expect(resumed).toEqual(["checkpoint"]);
  await fixture.clock.advanceBy(59_000);
  await vi.waitFor(() => expect(resumed).toEqual(["checkpoint", "removal"]));
  release.resolve(completedResult());
});

it.each([
  ["checkout", "recover"],
  ["checkout", "stop"],
  ["checkout", "configuration"],
  ["template", "recover"],
  ["template", "stop"],
  ["template", "configuration"],
])("pauses %s removal under host pressure and handles %s", async (kind, outcome) => {
  const probe = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  vi.spyOn(hostIoPressure, "createHostIoPressureProbe").mockReturnValue(probe);
  const config: OpenClawConfig = {};
  await using fixture = maintenanceFixture(config);
  const removed = vi.fn();
  vi.spyOn(managedWorktrees, "gc").mockImplementation(async (params = {}) => {
    if (kind === "template") {
      await params.beforeTemplateRemoval!();
    } else {
      await params.beforeRemoval!(cleanupRecord);
    }
    removed();
    return completedResult();
  });
  const owner = fixture.start();
  owner.request();
  void fixture.run();
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
  await fixture.clock.advanceBy(299_999);
  expect(removed).not.toHaveBeenCalled();
  if (outcome === "stop") {
    await owner.stop();
  } else {
    probe.mockResolvedValue(false);
    if (outcome === "configuration") {
      config.worktreeRoot = "/synthetic/replaced";
      setRuntimeConfigSnapshot(config);
    }
    await fixture.clock.advanceBy(1);
    await vi.waitFor(() =>
      expect(outcome === "recover" ? fixture.onComplete : fixture.onError).toHaveBeenCalledOnce(),
    );
  }
  expect(removed).toHaveBeenCalledTimes(outcome === "recover" ? 1 : 0);
});

it.each([12, 13])("reports one hour of pressure even when backoff %i clears it", async (count) => {
  const probe = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  vi.spyOn(hostIoPressure, "createHostIoPressureProbe").mockReturnValue(probe);
  await using fixture = maintenanceFixture();
  vi.spyOn(managedWorktrees, "gc").mockImplementation(async (params = {}) => {
    await params.beforeRemoval!(cleanupRecord);
    return completedResult();
  });
  const owner = fixture.start();
  const { jobId } = owner.request();
  void fixture.run();
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
  const waiting = owner.request({ jobId });
  expect(waiting.removalPressure).toEqual({ waits: 1, waitedMs: 0, waitingSince: 0 });
  expect(Value.Check(WorktreesGcResultSchema, waiting)).toBe(true);
  expect(formatWorktreeGcResult(waiting)).toContain(
    "removal waited 0 s across 1 host IO pressure backoffs, waiting now",
  );
  for (let waits = 2; waits <= count; waits++) {
    await fixture.clock.advanceBy(300_000);
    await vi.waitFor(() => expect(owner.request({ jobId }).removalPressure?.waits).toBe(waits));
  }
  expect(fixture.onPressureWait).toHaveBeenCalledTimes(count > 12 ? 1 : 0);
  probe.mockResolvedValue(false);
  await fixture.clock.advanceBy(300_000);
  await vi.waitFor(() => expect(fixture.onComplete).toHaveBeenCalledOnce());
  const result = fixture.onComplete.mock.calls[0]![0];
  expect(result.removalPressure).toEqual({
    waits: count,
    waitedMs: count * 300_000,
    waitingSince: null,
  });
  expect(formatWorktreeGcResult(result)).toContain(
    `removal waited ${count * 300} s across ${count} host IO pressure backoffs`,
  );
  expect(fixture.onPressureWait).toHaveBeenCalledExactlyOnceWith(
    "Managed worktree removal has waited 60 min for host IO pressure to clear: removed 0 so far, pressure waits 12",
  );
  expect(fixture.onError).not.toHaveBeenCalled();
});

const suspend = (requestId: string) =>
  prepareGatewaySuspend({ requestId, pauseScheduling: () => {}, resumeScheduling: () => {} });

async function expectSuspensionRetryReady() {
  await vi.waitFor(() => expect(getActiveGatewayRootWorkHolders()).toEqual([]));
  const retry = suspend("retry");
  expect(retry.status).toBe("ready");
  if (retry.status === "ready") {
    resumeGatewaySuspend(retry.suspensionId);
  }
}

it("leaves the manifest sweep pending if suspension arrives during its pressure check", async () => {
  const entered = createDeferred();
  const release = createDeferred();
  const probe = vi
    .fn()
    .mockResolvedValueOnce(false)
    .mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return false;
    })
    .mockResolvedValue(false);
  vi.mocked(hostIoPressure.createBtrfsReservationProbe).mockReturnValue(probe);
  vi.mocked(sweepLocalWorkspaceManifests).mockClear();
  await using fixture = maintenanceFixture();
  const owner = fixture.start();
  owner.request({ automatic: true });
  const running = fixture.run();
  try {
    await awaitCleanup(entered.promise, running);
    expect(suspend("before-manifest")).toMatchObject({ status: "busy", reason: "active-work" });
  } finally {
    release.resolve();
  }
  await running;
  await expectSuspensionRetryReady();
  expect(sweepLocalWorkspaceManifests).not.toHaveBeenCalled();
  owner.request();
  await fixture.run();
  expect(sweepLocalWorkspaceManifests).toHaveBeenCalledOnce();
  expect(fixture.onError).not.toHaveBeenCalled();
});

it("yields a sweep paused under host pressure so the next suspension attempt succeeds", async () => {
  const probe = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  vi.spyOn(hostIoPressure, "createHostIoPressureProbe").mockReturnValue(probe);
  await using fixture = maintenanceFixture();
  const removed = vi.fn();
  const recordedFailure = vi.fn();
  const gc = vi.spyOn(managedWorktrees, "gc").mockImplementation(async (params = {}) => {
    try {
      await params.beforeRemoval!(cleanupRecord);
    } catch (error) {
      params.commitGuard!();
      recordedFailure(error);
      return completedResult();
    }
    removed();
    return completedResult();
  });
  const owner = fixture.start();
  owner.request();
  void fixture.run();
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
  owner.notifyArchive();

  expect(suspend("first")).toMatchObject({ status: "busy", reason: "active-work" });
  await expectSuspensionRetryReady();
  await fixture.clock.advanceBy(0);
  expect(gc).toHaveBeenCalledOnce();
  expect(removed).not.toHaveBeenCalled();
  expect(recordedFailure).not.toHaveBeenCalled();
  expect(fixture.onError).not.toHaveBeenCalled();
});

it.each([
  ["finish", undefined],
  ["report its failure", "removal settlement was lost"],
])("lets a removal already past its wait %s before yielding to suspension", async (_, failure) => {
  vi.spyOn(hostIoPressure, "createHostIoPressureProbe").mockReturnValue(async () => false);
  await using fixture = maintenanceFixture();
  const removing = createDeferred();
  const finish = createDeferred();
  const removed = vi.fn();
  vi.spyOn(managedWorktrees, "gc").mockImplementation(async (params = {}) => {
    await params.beforeRemoval!(cleanupRecord);
    removing.resolve();
    await finish.promise;
    try {
      params.commitGuard!();
      removed();
      if (failure) {
        throw new Error(failure);
      }
    } finally {
      await params.checkpoint!(completedResult());
    }
    return completedResult();
  });
  fixture.start().request();
  void fixture.run();
  await removing.promise;

  expect(suspend("during-removal")).toMatchObject({ status: "busy", reason: "active-work" });
  finish.resolve();
  await expectSuspensionRetryReady();
  expect(removed).toHaveBeenCalledOnce();
  expect(fixture.onError.mock.calls.flat()).toEqual(failure ? [failure] : []);
});

it("stops before the next orphan or snapshot removal once suspension is requested", async () => {
  vi.spyOn(hostIoPressure, "createHostIoPressureProbe").mockReturnValue(async () => false);
  await using fixture = maintenanceFixture();
  const removing = createDeferred();
  const next = createDeferred();
  const removed = vi.fn();
  vi.spyOn(managedWorktrees, "gc").mockImplementation(async (params = {}) => {
    for (const wait of [undefined, next.promise]) {
      await wait;
      params.beforeArtifactRemoval!();
      removed();
      removing.resolve();
    }
    return completedResult();
  });
  fixture.start().request();
  void fixture.run();
  await removing.promise;

  expect(suspend("between-artifacts")).toMatchObject({ status: "busy", reason: "active-work" });
  next.resolve();
  await expectSuspensionRetryReady();
  expect(removed).toHaveBeenCalledOnce();
  expect(fixture.onError).not.toHaveBeenCalled();
});

it("waits for admitted cleanup to settle when stopped and withdraws its authority immediately", async () => {
  await using fixture = maintenanceFixture();
  const { getRuntimeConfig, onComplete, onError } = fixture;
  const { owner, guard, release } = await fixture.runHeld(true);
  let stopped = false;
  const stopping = owner.stop().then(() => {
    stopped = true;
  });
  fixture.track(stopping);
  expect(guard.signal?.aborted).toBe(true);
  expect(() => guard.commitGuard!()).toThrow(/stopping/);
  expect(() => owner.request()).toThrow(/stopping/);
  notifyGatewayWorktreeArchive(getRuntimeConfig);
  await Promise.resolve();
  expect(stopped).toBe(false);
  release.resolve(completedResult());
  await stopping;
  expect(onComplete).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith(expect.stringContaining("stopping"));
  expect(() => requestGatewayWorktreeMaintenance(getRuntimeConfig)).toThrow(/not running/);
  notifyGatewayWorktreeArchive(getRuntimeConfig);
});

it("drains a replaced owner before its successor starts another sweep", async () => {
  await using fixture = maintenanceFixture();
  const { getRuntimeConfig, onComplete, start } = fixture;
  const { owner: first, running: oldRun, release, gc } = await fixture.runHeld();
  const successor = start();
  const receipt = successor.request();
  const newRun = fixture.run();
  await Promise.resolve();
  expect(gc).toHaveBeenCalledOnce();
  expect(() => first.request()).toThrow(/stopping/);
  release.resolve(completedResult());
  await oldRun;
  await newRun;
  expect(gc).toHaveBeenCalledTimes(2);
  expect(onComplete).toHaveBeenCalledOnce();
  expect(
    requestGatewayWorktreeMaintenance(getRuntimeConfig, { jobId: receipt.jobId }),
  ).toMatchObject({ state: "completed" });
});

it.each<[string, OpenClawConfig, boolean?, boolean?]>([
  ["UI sidebar preferences", { ui: { prefs: { sidebarEntries: ["sessions"] } } }, false],
  ["logging", { logging: { level: "debug" } }, false],
  ["worktree capacity", { worktreeMaxCount: 8_192 }],
  ["worktree root", { worktreeRoot: "/tmp/other-worktrees" }],
  ["session store", { session: { store: "/tmp/other-sessions.db" } }],
  ["session alias", { session: { mainKey: "other" } }],
  ["session scope", { session: { scope: "global" } }],
  ["agent workspace", { agents: { entries: { main: { workspace: "/tmp/other-workspace" } } } }],
  [
    "default sandbox mode",
    { agents: { defaults: { sandbox: { mode: "all" } }, entries: { main: {} } } },
  ],
  ["agent model", { agents: { entries: { main: { model: "openai/gpt-5" } } } }, false],
  ["agent roster", { agents: { entries: { main: {}, other: {} } } }],
  ["agent sandbox mode", { agents: { entries: { main: { sandbox: { mode: "all" } } } } }],
  [
    "default workspace",
    { agents: { defaults: { workspace: "/tmp/other-workspace" }, entries: { main: {} } } },
  ],
  [
    "fixed session store owner",
    { agents: { defaults: { sessionStore: { agentId: "other" } }, entries: { main: {} } } },
  ],
  ["ACP session store roster", { acp: { allowedAgents: ["other"] } }],
  ["same-object worktree capacity", { worktreeMaxCount: 8_192 }, true, true],
])(
  "handles a %s publication during cleanup",
  async (_name, change, cancels = true, inPlace = false) => {
    await using fixture = maintenanceFixture();
    const { onComplete } = fixture;
    const config: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(config);
    const { owner, receipt, running, guard, release, gc } = await fixture.runHeld(false, {
      getRuntimeConfig: () => getRuntimeConfigSnapshot()!,
    });
    setRuntimeConfigSnapshot(inPlace ? Object.assign(config, change) : { ...config, ...change });
    if (cancels) {
      expect(() => guard.commitGuard!()).toThrow(/configuration changed/);
    } else {
      guard.commitGuard!();
      await guard.checkpoint!(completedResult());
    }
    release.resolve(completedResult());
    await running;
    if (cancels) {
      expect(fixture.onError).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("configuration changed"),
      );
      expect(onComplete).not.toHaveBeenCalled();
    } else {
      expect(owner.request({ jobId: receipt.jobId })).toMatchObject({
        state: "completed",
        error: null,
      });
    }
    await fixture.run();
    await fixture.run();
    expect(gc).toHaveBeenCalledTimes(cancels ? 2 : 1);
    expect(onComplete).toHaveBeenCalledOnce();
  },
);
