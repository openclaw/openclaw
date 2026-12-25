import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import * as databaseProcessRole from "../infra/database-engine/admission-scope.js";
import { SQLITE_IDLE_HANDLE_TTL_MS } from "../infra/sqlite-handle-lifecycle.js";
import { readDatabasePathIdentitySync } from "../infra/sqlite-worker-identity.js";
import {
  beginGatewayShutdownCleanup,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { closeOpenClawAgentDatabasesAsync } from "./openclaw-agent-db-lifecycle.js";
import { registerOpenClawAgentDatabaseSyncResource } from "./openclaw-agent-db-resources.js";
import type { AgentDatabaseRequestExecutionSource } from "./openclaw-agent-execution-admission-contract.js";
import * as native from "./openclaw-agent-execution-native.js";
import { captureOpenClawAgentDatabaseExecution } from "./openclaw-agent-execution.js";
import { closeOpenClawStateDatabaseAsync } from "./openclaw-state-db.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    resetGatewayWorkAdmission();
    clearRuntimeConfigSnapshot();
    vi.useRealTimers();
    vi.restoreAllMocks();
    cleanup();
  }),
);
const opened: {
  agentId: string;
  lose(): void;
  close: ReturnType<typeof vi.fn<() => Promise<void>>>;
}[] = [];
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(databaseProcessRole, "getDatabaseProcessRole").mockReturnValue("gateway");
  env = { OPENCLAW_STATE_DIR: fs.realpathSync(tempDirs.make("agent-idle-")) };
  opened.length = 0;
  vi.spyOn(native, "createAgentDatabaseNativeGeneration").mockImplementation(
    (
      agentId,
      pathname,
      _context,
      _processOwner,
      _logicalLifetime,
      _assertLogicalCurrent,
      _assertCleanupOwned,
      _expectedIdentity,
      acceptFileIdentity,
      onTerminal,
    ) => {
      const close = vi.fn(async () => {});
      let prepared = false;
      let lost = false;
      opened.push({
        agentId,
        close,
        lose() {
          lost = true;
          onTerminal(new Error("worker stopped"));
        },
      });
      return {
        close,
        run: async () => {
          fs.mkdirSync(path.dirname(pathname), { recursive: true });
          fs.writeFileSync(pathname, "", { flag: "a" });
          const identity = readDatabasePathIdentitySync(pathname);
          assert(identity.birthtime);
          acceptFileIdentity({
            kind: "file",
            physicalIdentity: identity.key.slice("file:".length),
            nativeLocation: identity.canonicalPath,
            birthtime: identity.birthtime,
          });
          prepared = true;
          return undefined;
        },
        failure: () => (lost ? "lost" : undefined),
        isPrepared: () => prepared,
        getPendingNativeOpen: () => undefined,
        getPendingPreparation: () => undefined,
        captureClaim: () => {
          throw new Error("Unused native claim");
        },
      };
    },
  );
});

const source: AgentDatabaseRequestExecutionSource = {
  assertCurrent() {},
  createAdmission() {
    throw new Error("Native workers are isolated in this lifecycle fixture");
  },
};

function capture(agentId: string, pathname?: string) {
  return captureOpenClawAgentDatabaseExecution({ agentId, env, path: pathname });
}

async function use(agentId: string, ...following: string[]) {
  const execution = capture(agentId);
  await execution.prepare(source);
  await execution.release();
  for (const next of following) {
    await use(next);
  }
  return execution;
}

function closedAgents() {
  return opened.filter(({ close }) => close.mock.calls.length > 0).map(({ agentId }) => agentId);
}

const fillIdlePool = () => use("first", "second", "third", "fourth");

it("keeps a shared owner out of idle eviction until its last borrower releases", async () => {
  const options = {
    agentId: "creating",
    env,
    path: path.join(env.OPENCLAW_STATE_DIR!, "creating.sqlite"),
  };
  const constraints = { expectedCreationIdentity: readDatabasePathIdentitySync(options.path) };
  const first = captureOpenClawAgentDatabaseExecution(options, constraints);
  const joining = captureOpenClawAgentDatabaseExecution(options, constraints);
  try {
    await first.prepare(source);
    await first.release();
    await use("first", "second", "third", "fourth", "fifth");
    expect(closedAgents()).toEqual(["first"]);
    await joining.prepare(source);
    expect(opened.filter(({ agentId }) => agentId === "creating")).toHaveLength(1);
    const ordinary = captureOpenClawAgentDatabaseExecution(options);
    try {
      await expect(ordinary.prepare(source)).resolves.toBeUndefined();
      expect(opened.filter(({ agentId }) => agentId === "creating")).toHaveLength(1);
    } finally {
      await ordinary.release();
    }
  } finally {
    await Promise.allSettled([first.release(), joining.release()]);
  }
});

it("expires each executor independently and refreshes only the borrowed one", async () => {
  const first = await use("first");
  const terminal = vi.fn();
  first.onTerminal(terminal);
  await vi.advanceTimersByTimeAsync(SQLITE_IDLE_HANDLE_TTL_MS / 2);
  await use("second", "first");
  await vi.advanceTimersByTimeAsync(SQLITE_IDLE_HANDLE_TTL_MS / 2);
  expect(closedAgents()).toEqual([]);
  await vi.advanceTimersByTimeAsync(SQLITE_IDLE_HANDLE_TTL_MS / 2);
  expect(closedAgents()).toEqual(["first", "second"]);
  expect(terminal).not.toHaveBeenCalled();
  await use("first");
  expect(opened).toHaveLength(3);
});

it("retires a CLI one-shot's warm executor after the CLI window", async () => {
  vi.spyOn(databaseProcessRole, "getDatabaseProcessRole").mockReturnValue("cli-oneshot");
  await use("one-shot");
  await vi.advanceTimersByTimeAsync(30_000 - 1);
  expect(closedAgents()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(closedAgents()).toEqual(["one-shot"]);
});

it("drains dependent readers before retiring warm executors during shutdown", async () => {
  const first = await fillIdlePool();
  const readerClosed = vi.fn();
  registerOpenClawAgentDatabaseSyncResource({
    agentId: first.agentId,
    path: first.path,
    revoke() {},
    close: readerClosed,
  });
  const firstNative = opened[0];
  assert(firstNative);
  firstNative.close.mockImplementation(async () => {
    expect(readerClosed).toHaveBeenCalledOnce();
  });
  const borrowing = capture("second");
  await borrowing.prepare(source);
  markGatewayRestartDraining();
  await vi.advanceTimersByTimeAsync(0);
  expect(closedAgents()).toEqual([]);
  beginGatewayShutdownCleanup();
  expect(closedAgents()).toEqual([]);
  await borrowing.release();
  await vi.advanceTimersByTimeAsync(SQLITE_IDLE_HANDLE_TTL_MS);
  expect(closedAgents()).toEqual(["second"]);
  await closeOpenClawAgentDatabasesAsync();
  expect(closedAgents()).toEqual(["first", "second", "third", "fourth"]);
  expect(opened.every(({ close }) => close.mock.calls.length === 1)).toBe(true);
});

it("keeps a reborrow live while another idle executor is being evicted", async () => {
  await fillIdlePool();
  const evicting = createDeferredCore();
  const entered = createDeferredCore();
  const first = opened[0];
  assert(first);
  first.close.mockImplementationOnce(() => {
    entered.resolve();
    return evicting.promise;
  });
  const fifth = capture("fifth");
  await fifth.prepare(source);
  const releasing = fifth.release();
  await entered.promise;
  const borrowed = capture("fifth");
  evicting.resolve();
  await releasing;
  await borrowed.prepare(source);
  expect(opened).toHaveLength(5);
  expect(closedAgents()).toEqual(["first"]);
  await borrowed.release();
});

it("closes a lost idle generation immediately and a borrowed one on release", async () => {
  const borrowed = capture("held");
  await borrowed.prepare(source);
  await use("idle");
  const [held, idle] = opened;
  assert(held && idle);
  held.lose();
  idle.lose();
  expect(closedAgents()).toEqual(["idle"]);
  await borrowed.release();
  expect(closedAgents()).toEqual(["held", "idle"]);
});

it("evicts the next healthy worker without retrying a failed close for another agent", async () => {
  await fillIdlePool();
  const first = opened[0];
  assert(first);
  first.close.mockRejectedValueOnce(new Error("synthetic cleanup failure"));
  await use("fifth");
  expect(closedAgents()).toEqual(["first"]);
  await use("sixth");
  expect(first.close).toHaveBeenCalledOnce();
  expect(closedAgents()).toEqual(["first", "second"]);
  await use("first");
  expect(first.close).toHaveBeenCalledTimes(2);
});
