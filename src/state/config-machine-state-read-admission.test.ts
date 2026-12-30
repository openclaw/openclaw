import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as databaseProcess from "../infra/database-engine/admission-scope.js";
import { readGatewayLockProcessNamespace } from "../infra/gateway-lock-payload.js";
import {
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "../infra/gateway-state-owner-errors.js";
import { resolveGatewayStateOwnerPath } from "../infra/gateway-state-owner.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { readConfigMachineStateAsync } from "./config-machine-state-async.js";
import { writeConfigMachineState } from "./config-machine-state-write.js";
import { readConfigMachineState } from "./config-machine-state.js";
import { openClawStateDatabaseCache } from "./openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

const thread = vi.hoisted(() => ({ isMainThread: true }));
vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:worker_threads")>()),
  get isMainThread() {
    return thread.isMainThread;
  },
}));

const ownerPaths: string[] = [];
const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    thread.isMainThread = true;
    for (const ownerPath of ownerPaths.splice(0)) {
      fs.rmSync(ownerPath, { force: true });
    }
    await closeStateDatabaseForTest();
    cleanup();
  });
});

async function seedClosedState(role: databaseProcess.DatabaseProcessRole = "cli-oneshot") {
  vi.spyOn(databaseProcess, "getDatabaseProcessRole").mockReturnValue(role);
  const options = { env: { ...process.env, OPENCLAW_STATE_DIR: tempDirs.make("machine-read-") } };
  writeConfigMachineState("fixture.mode", { mode: "seeded" }, options);
  await closeStateDatabaseForTest();
  return { options, databasePath: resolveOpenClawStateSqlitePath(options.env) };
}

function publishForeignOwner(databasePath: string, kind: "schema" | "offline-maintenance") {
  const ownerPath = resolveGatewayStateOwnerPath(databasePath);
  fs.mkdirSync(path.dirname(ownerPath), { recursive: true });
  fs.writeFileSync(
    ownerPath,
    JSON.stringify({
      pid: process.ppid,
      ownerId: `foreign-${kind}-fixture`,
      createdAt: new Date().toISOString(),
      configPath: path.join(path.dirname(databasePath), "openclaw.json"),
      processNamespace: readGatewayLockProcessNamespace(),
      role: "sqlite-maintenance",
      ...(kind === "schema" ? { stateOwnerKind: "schema" } : {}),
    }),
  );
  ownerPaths.push(ownerPath);
  return ownerPath;
}

it("waits for another CLI's transient schema lease before a read-only state read", async () => {
  const { options, databasePath } = await seedClosedState();
  const ownerPath = publishForeignOwner(databasePath, "schema");
  const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => {
    fs.rmSync(ownerPath);
    return "ok";
  });

  expect(readConfigMachineState("fixture.mode", options)).toEqual({ mode: "seeded" });
  expect(wait).toHaveBeenCalledOnce();
});

it("honors the CLI state-read timeout before retrying sync and async reads", async () => {
  vi.stubEnv("OPENCLAW_TIMEOUTS", '{"cli-state-read":25}');
  const { options, databasePath } = await seedClosedState();
  publishForeignOwner(databasePath, "schema");
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (elapsed += 30));
  const wait = vi.spyOn(Atomics, "wait");

  expect(() => readConfigMachineState("fixture.mode", options)).toThrow(
    StateDatabaseAdmissionPendingError,
  );
  expect(wait).not.toHaveBeenCalled();
  const check = vi.spyOn(openClawStateDatabaseCache, "assertOpenClawStateDatabaseOpenAllowed");
  await expect(readConfigMachineStateAsync("fixture.mode", options)).rejects.toThrow(
    StateDatabaseAdmissionPendingError,
  );
  expect(check).toHaveBeenCalledOnce();
});

it.each(["main", "worker"] as const)(
  "waits for a schema lease while preparing a CLI %s read",
  async (threadKind) => {
    const { options, databasePath } = await seedClosedState();
    if (threadKind === "worker") {
      thread.isMainThread = false;
      vi.mocked(databaseProcess.getDatabaseProcessRole).mockReturnValue(undefined);
      vi.spyOn(databaseProcess, "isOneShotCliWorker").mockReturnValue(true);
    }
    const ownerPath = publishForeignOwner(databasePath, "schema");
    const check = openClawStateDatabaseCache.assertOpenClawStateDatabaseOpenAllowed;
    vi.spyOn(
      openClawStateDatabaseCache,
      "assertOpenClawStateDatabaseOpenAllowed",
    ).mockImplementationOnce((...args) => {
      try {
        check(...args);
      } finally {
        fs.rmSync(ownerPath);
      }
    });

    await expect(readConfigMachineStateAsync("fixture.mode", options)).resolves.toEqual({
      mode: "seeded",
    });
  },
);

it.each(["main", "worker"] as const)(
  "does not block gateway %s reads on a schema lease",
  async (threadKind) => {
    const { options, databasePath } = await seedClosedState("gateway");
    if (threadKind === "worker") {
      thread.isMainThread = false;
      vi.mocked(databaseProcess.getDatabaseProcessRole).mockReturnValue(undefined);
    }
    const ownerPath = publishForeignOwner(databasePath, "schema");
    const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => {
      fs.rmSync(ownerPath);
      return "ok";
    });

    expect(() => readConfigMachineState("fixture.mode", options)).toThrow(
      StateDatabaseAdmissionPendingError,
    );
    expect(wait).not.toHaveBeenCalled();
    await expect(readConfigMachineStateAsync("fixture.mode", options)).rejects.toThrow(
      StateDatabaseAdmissionPendingError,
    );
  },
);

it("still refuses a read-only state read during offline maintenance without waiting", async () => {
  const { options, databasePath } = await seedClosedState();
  publishForeignOwner(databasePath, "offline-maintenance");
  const wait = vi.spyOn(Atomics, "wait");

  expect(() => readConfigMachineState("fixture.mode", options)).toThrow(
    StateDatabaseOfflineMaintenanceError,
  );
  expect(() => readConfigMachineState("fixture.mode", options)).toThrow(
    /undergoing offline maintenance by sqlite-maintenance process/,
  );
  expect(wait).not.toHaveBeenCalled();
  await expect(readConfigMachineStateAsync("fixture.mode", options)).rejects.toThrow(
    StateDatabaseOfflineMaintenanceError,
  );
});
