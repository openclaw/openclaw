import { type ChildProcess, fork } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resetGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
} from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { SQLITE_COLD_PREPARATION_CHILD } from "./session-accessor.sqlite-archive-types.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { runSessionColdStorageMaintenance } from "./session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  historicalId,
  maintenanceConfig,
} from "./session-cold-storage.test-support.js";
import { waitForSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, fork: vi.fn(actual.fork) };
});

const tempDirs = createTempDirTracker();
const databasePaths: string[] = [];
const sharedDatabasePath = resolveOpenClawStateSqlitePath();
const preparationProcess = Symbol.for("openclaw.sessionColdPreparationProcess");
const archived = { archivedTranscripts: 1, externalizedTranscripts: 0 };

function preparationChildren(): ChildProcess[] {
  const { calls, results } = vi.mocked(fork).mock;
  return calls.flatMap(([, args], index) => {
    const result = results[index];
    return args?.includes(SQLITE_COLD_PREPARATION_CHILD) && result?.type === "return"
      ? [result.value]
      : [];
  });
}

function isRunning(child: ChildProcess) {
  return child.exitCode === null && child.signalCode === null;
}

async function closedBySigkill(child: ChildProcess) {
  if (isRunning(child)) {
    await once(child, "close");
  }
  return child.signalCode === "SIGKILL";
}

beforeEach(async () => {
  await resetGlobalSingletonLifecycleState(preparationProcess);
  vi.mocked(fork).mockClear();
});

afterEach(async () => {
  for (const databasePath of databasePaths.splice(0)) {
    await waitForSessionTranscriptIndexReconcile({ agentId: "main", path: databasePath });
  }
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseByPathAsync(sharedDatabasePath);
  closeOpenClawAgentDatabasesForTest();
  tempDirs.cleanup();
});

afterAll(async () => {
  await resetGlobalSingletonLifecycleState(preparationProcess);
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

async function createFixture(prefix: string) {
  const root = tempDirs.make(`openclaw-cold-prepare-process-${prefix}-`);
  const storePath = path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite");
  databasePaths.push(storePath);
  const fixture = await createSessionColdStorageFixture(storePath);
  return { ...fixture, config: maintenanceConfig(storePath) };
}

it("prepares consecutive cold batches in one preparation process", async () => {
  const first = await createFixture("first");
  const second = await createFixture("second");

  await expect(runSessionColdStorageMaintenance({ config: first.config })).resolves.toEqual(
    archived,
  );
  await expect(runSessionColdStorageMaintenance({ config: first.config })).resolves.toEqual({
    archivedTranscripts: 0,
    externalizedTranscripts: 0,
  });
  await expect(runSessionColdStorageMaintenance({ config: second.config })).resolves.toEqual(
    archived,
  );

  expect(readSessionColdTranscript(first.database(), historicalId)?.storage).toBe("file");
  expect(readSessionColdTranscript(second.database(), historicalId)?.storage).toBe("file");
  expect(preparationChildren()).toHaveLength(1);
  expect(preparationChildren().filter(isRunning)).toHaveLength(1);
});

it("kills a reused preparation process when its batch is canceled", async () => {
  const first = await createFixture("reused");
  const second = await createFixture("canceled");
  await expect(runSessionColdStorageMaintenance({ config: first.config })).resolves.toEqual(
    archived,
  );
  const [reused] = preparationChildren();
  const controller = new AbortController();
  const send = reused!.send.bind(reused);
  vi.spyOn(reused!, "send").mockImplementationOnce((...args: Parameters<ChildProcess["send"]>) => {
    const sent = send(...args);
    controller.abort(new Error("stop cold preparation"));
    return sent;
  });

  await expect(
    runSessionColdStorageMaintenance({ config: second.config, signal: controller.signal }),
  ).rejects.toThrow();
  expect(reused!.signalCode).toBe("SIGKILL");

  await expect(runSessionColdStorageMaintenance({ config: second.config })).resolves.toEqual(
    archived,
  );
  expect(preparationChildren()).toHaveLength(2);
  expect(preparationChildren().filter(isRunning)).toHaveLength(1);
});

it("retires the idle preparation process on memory pressure and Gateway restart", async () => {
  const first = await createFixture("pressure");
  const second = await createFixture("restart");
  await expect(runSessionColdStorageMaintenance({ config: first.config })).resolves.toEqual(
    archived,
  );
  const [pressured] = preparationChildren();

  channel("openclaw.memory.critical").publish(true);
  await expect(closedBySigkill(pressured!)).resolves.toBe(true);

  await expect(runSessionColdStorageMaintenance({ config: second.config })).resolves.toEqual(
    archived,
  );
  const restarted = preparationChildren()[1];
  expect(restarted && isRunning(restarted)).toBe(true);

  await resetGlobalSingletonLifecycleState(preparationProcess);
  await expect(closedBySigkill(restarted!)).resolves.toBe(true);
  expect(preparationChildren()).toHaveLength(2);
});
