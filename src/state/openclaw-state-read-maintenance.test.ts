import { once } from "node:events";
import path from "node:path";
import { WorkerTaskQueueAbortError } from "@openclaw/worker-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { nextEventLoopTurn } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { errorShapeFromError } from "../gateway/error-shape.js";
import { formatForLog, formatRequestHandlerErrorForLog } from "../gateway/ws-log.js";
import {
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "../infra/gateway-state-owner-errors.js";
import { isStateDatabaseMaintenanceContention } from "../infra/gateway-state-owner-record.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { captureRetainedNativeWorkerSource } from "../infra/worker-native-lifecycle.js";
import * as readAdmission from "./artifact-preserving-state-reads.js";
import { closeOpenClawStateDatabaseAsync } from "./openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import * as readPools from "./openclaw-state-read-pool.js";
import { captureOpenClawStateReadSource } from "./openclaw-state-read-worker.js";
import { captureOpenClawStateWorkerContext } from "./openclaw-state-worker-context.js";

const directories = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);

it("reuses a registry reader abandoned during input preparation", async () => {
  const root = directories.make("registry-queue-");
  const options = {
    path: path.join(root, "state", "openclaw.sqlite"),
    env: { OPENCLAW_STATE_DIR: root },
  };
  openOpenClawStateDatabase(options);
  await closeOpenClawStateDatabaseAsync();
  const context = captureOpenClawStateWorkerContext(options);
  const source = captureOpenClawStateReadSource();
  const read = async (signal = new AbortController().signal) => {
    const transport = source.createTransport({ type: "agentDatabaseRegistry.read" });
    try {
      return await transport.startRead(
        { context, location: options.path, checkFreshAdmission: false },
        { signal, assertCurrent: () => signal.throwIfAborted() },
      );
    } finally {
      await transport.startClose();
    }
  };
  using created = vi.spyOn(readPools, "createStateReadPool");
  await expect(read()).resolves.toMatchObject({ value: { type: "agentDatabaseRegistry.read" } });
  const pool = created.mock.results[0];
  if (pool?.type !== "return") {
    throw new Error("Registry reader pool was not created");
  }
  const controller = new AbortController();
  const reason = new WorkerTaskQueueAbortError("no readers");
  const gate = createEnteredGate();
  using admission = vi
    .spyOn(readAdmission, "prepareStateReadAdmission")
    .mockImplementationOnce(() => async () => {
      await gate.wait();
      throw reason;
    });
  const pending = read(controller.signal);
  try {
    await gate.waitForEntry(pending, "registry read never started preparation");
    controller.abort(reason);
    await nextEventLoopTurn();
  } finally {
    gate.release();
  }
  await expect(pending).resolves.toEqual({ error: reason });
  await expect(read()).resolves.toMatchObject({ value: { type: "agentDatabaseRegistry.read" } });
  expect(created).toHaveBeenCalledOnce();
  expect(admission).toHaveBeenCalledTimes(2);
  expect(pool.value.getSnapshot().workersCreated).toBe(1);
});

it.each([
  ["schema", StateDatabaseAdmissionPendingError],
  ["offline", StateDatabaseOfflineMaintenanceError],
] as const)(
  "preserves %s maintenance contention from the real read worker",
  async (kind, ErrorType) => {
    const root = path.join(directories.make("state-read-"), "long-state-").padEnd(180, "x");
    const databasePath = path.join(root, "state", "openclaw.sqlite");
    const options = { path: databasePath, env: { ...process.env, OPENCLAW_STATE_DIR: root } };
    openOpenClawStateDatabase(options);
    await closeOpenClawStateDatabaseAsync();
    const context = captureOpenClawStateWorkerContext(options);
    const source = captureRetainedNativeWorkerSource({ runtimeGeneration: undefined });
    const owner = await source.captureIndependentResource(
      resolveRuntimeWorkerUrl({
        currentModuleUrl: import.meta.url,
        sourceWorkerName: "openclaw-state-read-maintenance.test-support",
        distWorkerPath: "state/openclaw-state-read-maintenance.test-support.js",
      }),
      { databasePath, kind },
    );
    const transport = captureOpenClawStateReadSource().createTransport({ type: "nodeHost.config" });
    try {
      const holder = once(owner.port, "message");
      owner.port.postMessage("pid", []);
      const [pid] = await holder;
      expect(pid).not.toBe(process.pid);
      const outcome = await transport.startRead(
        { context, location: databasePath, checkFreshAdmission: false },
        { signal: new AbortController().signal, assertCurrent: context.admission.assertCurrent },
      );
      expect(outcome).toHaveProperty("error");
      if (!("error" in outcome)) {
        throw new Error("Expected the foreign maintenance owner to refuse the worker read");
      }
      expect(outcome.error).toBeInstanceOf(ErrorType);
      expect(outcome.error).toMatchObject({ databasePath });
      const diagnostic = formatRequestHandlerErrorForLog(outcome.error);
      expect(diagnostic).toContain(
        kind === "schema"
          ? "StateDatabaseAdmissionPendingError:"
          : "StateDatabaseOfflineMaintenanceError:",
      );
      expect(diagnostic).toContain(kind === "schema" ? "schema lock" : "offline maintenance");
      expect(diagnostic).toContain(`sqlite-maintenance process ${pid}`);
      expect(diagnostic).toContain(databasePath);
      expect(diagnostic).toContain("last renewed");
      expect(formatForLog(outcome.error)).not.toContain("last renewed");
      expect(
        errorShapeFromError("UNAVAILABLE", outcome.error, { message: formatForLog(outcome.error) }),
      ).toMatchObject({
        code: "UNAVAILABLE",
        message: `StateDatabaseAccessError: ${kind === "schema" ? "Schema lock" : "Offline maintenance"} (holder PID ${pid}). Wait for it to finish before trying again.`,
      });
      expect(isStateDatabaseMaintenanceContention(outcome.error)).toBe(true);
    } finally {
      await owner.close();
      await transport.startClose();
    }
  },
);
