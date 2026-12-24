import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawAgentDatabaseAsyncResource } from "../state/openclaw-agent-db-resources.js";
import type {
  AgentDatabaseExecutionFileIdentity,
  OpenClawAgentDatabaseExecution,
} from "../state/openclaw-agent-execution-contract.js";
import type { OpenClawStateDatabaseAsyncResource } from "../state/openclaw-state-db-async-lifecycle.js";
import type { OpenClawStateReadContext } from "../state/openclaw-state-worker-context.js";
import {
  recordTrajectoryArchiveAcknowledgement,
  scheduleSqliteTrajectoryRuntimeRetention,
} from "./runtime-retention.js";

const fixture = vi.hoisted(() => {
  const agents: OpenClawAgentDatabaseAsyncResource[] = [];
  const roots: OpenClawStateDatabaseAsyncResource[] = [];
  const executionFailure = new Error("synthetic execution release failure");
  return {
    agents,
    roots,
    executionFailure,
    warn: vi.fn<(message: string) => void>(),
    unregisterAgent: vi.fn(),
    unregisterRoot: vi.fn(),
    maintain: vi.fn(),
    releaseExecution: vi.fn<() => Promise<void>>(async () => {
      throw executionFailure;
    }),
  };
});

// mock-isolation: Control sweep outcomes without opening session logs or starting database workers.
vi.mock("./runtime-log-store.js", () => ({ maintainTrajectoryLogs: fixture.maintain }));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      return name === "trajectory" ? { ...logger, warn: fixture.warn } : logger;
    },
  };
});

// mock-isolation: Capture lifecycle callbacks without poisoning the real failed-close registries.
vi.mock("../state/openclaw-agent-db-resources.js", () => ({
  registerOpenClawAgentDatabaseAsyncResource: (resource: OpenClawAgentDatabaseAsyncResource) => {
    fixture.agents.push(resource);
    return fixture.unregisterAgent;
  },
}));
// mock-isolation: Root cleanup custody is observed independently of the process-wide registry.
vi.mock("../state/openclaw-state-db-cache.js", () => ({
  registerOpenClawStateDatabaseAsyncResource: (resource: OpenClawStateDatabaseAsyncResource) => {
    fixture.roots.push(resource);
    return fixture.unregisterRoot;
  },
}));
// mock-isolation: No root database or schema admission is needed for this cleanup-only contract.
vi.mock("../state/openclaw-state-worker-context.js", () => ({
  captureOpenClawStateReadContext: (pathname: string): OpenClawStateReadContext => ({
    admission: {
      databasePath: pathname,
      coordinationKey: pathname,
      identity: { key: `path:${pathname}`, canonicalPath: pathname },
      isCurrent: () => true,
      assertCurrent() {},
    },
    assertPublicationCurrent() {},
    maintenanceScope: undefined,
    existingSchemaPath: undefined,
    runInCapturedSchemaScope: undefined,
  }),
}));
// mock-isolation: Native execution is never admitted; only its cleanup result is injected.
vi.mock("../state/openclaw-agent-execution.js", () => ({
  captureOpenClawAgentDatabaseExecutionAsync:
    async (): Promise<OpenClawAgentDatabaseExecution> => ({
      agentId: "main",
      path: "unused-retention-execution",
      fileIdentity: undefined,
      onTerminal: () => () => {},
      assertCurrent() {},
      captureGenerationClaim() {
        throw new Error("Unexpected generation capture");
      },
      capturePreparedGenerationClaim: () => undefined,
      async prepare() {
        throw new Error("Unexpected database preparation");
      },
      async adoptNativeDatabase() {
        throw new Error("Unexpected native database adoption");
      },
      async runExisting() {
        throw new Error("Revoked retention must not write");
      },
      release: fixture.releaseExecution,
    }),
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

beforeEach(() => {
  vi.clearAllMocks();
  fixture.agents.length = 0;
  fixture.roots.length = 0;
  fixture.maintain.mockReset();
  fixture.releaseExecution.mockImplementation(async () => {
    throw fixture.executionFailure;
  });
});

function createRequest(directory: string) {
  const pathname = path.join(directory, "agent.sqlite");
  const identity: AgentDatabaseExecutionFileIdentity = {
    kind: "file",
    physicalIdentity: "retention-test",
    nativeLocation: pathname,
  };
  return {
    identity,
    options: { agentId: "main", path: pathname, env: { OPENCLAW_STATE_DIR: directory } },
    sessionId: "current",
    readRetentionPolicy: () => ({}),
    assertCurrent() {},
  };
}

it("retains failed cleanup custody and exposes the original failure to lifecycle joiners", async () => {
  const request = createRequest(tempDirs.make("trajectory-retention-cleanup-"));
  const turn = new AsyncLocalStorage<string>();
  const warnings: Array<{ message: string; owner: string | undefined }> = [];
  fixture.warn.mockImplementationOnce((message) => {
    warnings.push({ message, owner: turn.getStore() });
  });
  const pending = turn.run("appending turn", () =>
    scheduleSqliteTrajectoryRuntimeRetention(request),
  );
  assert(pending);
  const agent = fixture.agents[0];
  const root = fixture.roots[0];
  assert(agent && root);
  const closing = agent.close();
  const outcomes = await Promise.allSettled([pending, closing]);
  const original = outcomes[0];
  const joined = outcomes[1];
  assert(original?.status === "rejected" && joined?.status === "rejected");
  expect(original.reason).toBe(fixture.executionFailure);
  expect(joined.reason).toBe(original.reason);
  expect(warnings).toEqual([
    {
      message: `Trajectory retention cleanup failed: ${String(original.reason)}`,
      owner: undefined,
    },
  ]);
  await expect(root.close()).rejects.toBe(original.reason);
  expect(scheduleSqliteTrajectoryRuntimeRetention(request)).toBe(pending);
  expect(fixture.releaseExecution).toHaveBeenCalledOnce();
  expect(fixture.unregisterAgent).not.toHaveBeenCalled();
  expect(fixture.unregisterRoot).not.toHaveBeenCalled();
});

it.each([
  { outcome: "success", guard: false, backoff: 3_600_000 },
  { outcome: "error", guard: false, backoff: 3_600_000 },
  { outcome: "error", guard: true, backoff: 60_000 },
  { outcome: "refresh", guard: false, backoff: 60_000 },
])(
  "coalesces log sweeps and retries after $backoff ms ($outcome, guard $guard)",
  async ({ outcome, guard, backoff }) => {
    const request = {
      ...createRequest(tempDirs.make("trajectory-retention-cadence-")),
      readRetentionPolicy: () => ({ trajectoryArchiveGuard: guard }),
    };
    const now = Date.now();
    using clock = vi.spyOn(Date, "now").mockReturnValue(now);
    fixture.releaseExecution.mockResolvedValue(undefined);
    fixture.maintain.mockResolvedValue({
      status: { acknowledgedThrough: 0, backfillComplete: true },
      deleted: 0,
      deletedBytes: 0,
      refresh: outcome === "refresh",
    });
    if (outcome === "error") {
      fixture.maintain.mockRejectedValueOnce(new Error("interrupted maintenance"));
    }
    const pending = scheduleSqliteTrajectoryRuntimeRetention(request);
    expect(scheduleSqliteTrajectoryRuntimeRetention(request)).toBe(pending);
    await pending;
    expect(fixture.maintain).toHaveBeenCalledOnce();
    clock.mockReturnValue(now + backoff - 1);
    expect(scheduleSqliteTrajectoryRuntimeRetention(request)).toBeUndefined();
    clock.mockReturnValue(now + backoff);
    await scheduleSqliteTrajectoryRuntimeRetention(request);
    expect(fixture.maintain).toHaveBeenCalledTimes(2);
    expect(fixture.maintain.mock.calls[1]?.[5] === undefined).toBe(guard && outcome === "error");
    expect(fixture.releaseExecution).toHaveBeenCalledTimes(2);
  },
);

it("spaces out sweeps while an archive export keeps acknowledging", async () => {
  const request = {
    ...createRequest(tempDirs.make("trajectory-retention-export-")),
    readRetentionPolicy: () => ({ trajectoryArchiveGuard: true }),
  };
  let now = Date.now();
  using clock = vi.spyOn(Date, "now");
  clock.mockImplementation(() => now);
  fixture.releaseExecution.mockResolvedValue(undefined);
  const sweep = (acknowledgedThrough: number, acknowledgedDuring: number, refresh = false) =>
    fixture.maintain.mockImplementationOnce(async () => {
      recordTrajectoryArchiveAcknowledgement(request.identity, acknowledgedDuring);
      return {
        status: { acknowledgedThrough, backfillComplete: true },
        deleted: 0,
        deletedBytes: 0,
        refresh,
      };
    });
  sweep(0, 1);
  await scheduleSqliteTrajectoryRuntimeRetention(request);
  // The sweep after an acknowledgement keeps its own retry.
  sweep(1, 1, true);
  sweep(1, 1, true);
  for (const sweeps of [2, 3]) {
    now += 59_999;
    expect(scheduleSqliteTrajectoryRuntimeRetention(request)).toBeUndefined();
    now += 1;
    await scheduleSqliteTrajectoryRuntimeRetention(request);
    expect(fixture.maintain).toHaveBeenCalledTimes(sweeps);
  }
  now += 60_000;
  expect(scheduleSqliteTrajectoryRuntimeRetention(request)).toBeUndefined();
});

it("still warns about a known shortfall once its retry is used up", async () => {
  const request = {
    ...createRequest(tempDirs.make("trajectory-retention-shortfall-")),
    readRetentionPolicy: () => ({ trajectoryArchiveGuard: true }),
  };
  const now = Date.now();
  using clock = vi.spyOn(Date, "now").mockReturnValue(now);
  fixture.releaseExecution.mockResolvedValue(undefined);
  fixture.maintain.mockResolvedValue({
    status: { acknowledgedThrough: 0, backfillComplete: true },
    deleted: 0,
    deletedBytes: 0,
    refresh: true,
    headroom: -5,
  });
  await scheduleSqliteTrajectoryRuntimeRetention(request);
  clock.mockReturnValue(now + 60_000);
  await scheduleSqliteTrajectoryRuntimeRetention(request);
  clock.mockReturnValue(now + 120_000);
  expect(scheduleSqliteTrajectoryRuntimeRetention(request)).toBeUndefined();
  expect(fixture.warn).toHaveBeenCalledTimes(2);
  expect(fixture.warn).toHaveBeenLastCalledWith(
    expect.stringContaining("logical headroom bytes=-5"),
  );
});
