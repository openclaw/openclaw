import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as walWriteAdmission from "../infra/sqlite-wal-write-admission.js";
import { EMERGENCY_SQLITE_WAL_BYTES } from "../infra/sqlite-wal.js";
import { useAgentDatabaseDirectories } from "./openclaw-agent-db-lifecycle.test-support.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "./openclaw-agent-db.js";
import { registerOpenClawAgentWalMaintenance } from "./openclaw-agent-db.wal.js";
import * as agentExecution from "./openclaw-agent-execution.js";
import * as writeAdmission from "./openclaw-agent-write-admission.js";

const roots = useAgentDatabaseDirectories(() => {
  vi.restoreAllMocks();
});

describe("openclaw agent WAL maintenance priority", () => {
  afterEach(() => {
    closeOpenClawAgentDatabasesForTest();
    vi.restoreAllMocks();
  });

  it("uses background write priority below emergency WAL pressure and foreground priority at emergency size", async () => {
    const root = roots.make("agent-wal-priority-");
    const env = { OPENCLAW_STATE_DIR: root };
    const database = openOpenClawAgentDatabase({ agentId: "main", env });
    const realRegister = walWriteAdmission.registerSqliteWalWorkerMaintenance;
    let capturedExecute:
      | ((
          request: walWriteAdmission.SqliteWalPeriodicRequest,
        ) => Promise<walWriteAdmission.SqliteWalPeriodicResult | undefined>)
      | undefined;
    vi.spyOn(walWriteAdmission, "registerSqliteWalWorkerMaintenance").mockImplementation(
      (db, execute, cancel) => {
        capturedExecute = execute;
        return realRegister(db, execute, cancel);
      },
    );

    registerOpenClawAgentWalMaintenance(database, env);
    expect(capturedExecute).toBeDefined();

    const execute = vi.fn().mockResolvedValue({ reclaimedPages: 0 });
    const capture = agentExecution.captureOpenClawAgentDatabaseExecution;
    vi.spyOn(agentExecution, "captureOpenClawAgentDatabaseExecution").mockImplementation(
      (...args) => ({
        ...capture(...args),
        runExisting: (_source, run) => run({ execute }),
      }),
    );
    const priorities: Array<unknown> = [];
    vi.spyOn(writeAdmission, "runOpenClawAgentWorkerWrite").mockImplementation(
      async (_options, run, _diagnostics, _signal, priority) => {
        priorities.push(priority);
        return run();
      },
    );

    const realStatSync = fs.statSync.bind(fs);
    let simulatedWalBytes: number | undefined;
    vi.spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (simulatedWalBytes !== undefined && String(target) === `${database.path}-wal`) {
        return { size: simulatedWalBytes } as fs.Stats;
      }
      return (realStatSync as (...args: unknown[]) => fs.Stats)(target, ...rest);
    }) as typeof fs.statSync);

    const request: walWriteAdmission.SqliteWalPeriodicRequest = {
      maxPages: 128,
      scheduled: true,
      checkpointMode: "PASSIVE",
    };

    simulatedWalBytes = 32 * 1024 * 1024;
    await capturedExecute!(request);
    expect(priorities).toEqual(["background"]);
    expect(execute.mock.calls[0]).toStrictEqual([
      { type: "database.walMaintenance", input: { ...request } },
    ]);
    expect(request).not.toHaveProperty("emergency");

    simulatedWalBytes = EMERGENCY_SQLITE_WAL_BYTES;
    await capturedExecute!(request);
    expect(priorities).toEqual(["background", undefined]);
    expect(execute.mock.calls[1]).toStrictEqual([
      { type: "database.walMaintenance", input: { ...request, emergency: true } },
    ]);
  });
});
