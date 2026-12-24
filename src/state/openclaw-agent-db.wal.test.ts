import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as walWriteAdmission from "../infra/sqlite-wal-write-admission.js";
import { EMERGENCY_SQLITE_WAL_BYTES } from "../infra/sqlite-wal.js";
import { agentDatabaseBorrowers } from "./openclaw-agent-db-borrower.js";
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

  function fixture() {
    const env = { OPENCLAW_STATE_DIR: roots.make("agent-wal-priority-") };
    const database = openOpenClawAgentDatabase({ agentId: "main", env });
    const registration = vi.spyOn(walWriteAdmission, "registerSqliteWalWorkerMaintenance");
    registerOpenClawAgentWalMaintenance(database, env);
    const [db, run, cancel] = registration.mock.calls[0]!;
    return { database, db, run, cancel };
  }

  it("releases the retained handle when cancelled during the WAL stat", async () => {
    const { database, db, run, cancel } = fixture();
    const holders = () => agentDatabaseBorrowers.borrowers.get(db)?.size ?? 0;
    const before = holders();
    const pending = Promise.withResolvers<fs.Stats>();
    const stat = vi.spyOn(fs.promises, "stat").mockReturnValueOnce(pending.promise);
    const dispatch = vi.spyOn(writeAdmission, "runOpenClawAgentWorkerWrite");
    const result = run({ maxPages: 128, checkpointMode: "PASSIVE", scheduled: true });
    expect(stat).toHaveBeenCalledWith(`${database.path}-wal`);
    expect(holders()).toBe(before + 1);
    await cancel?.();
    pending.reject(new Error("WAL removed"));
    await expect(result).resolves.toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
    expect(holders()).toBe(before);
  });

  it("uses background priority unless observed or cached WAL pressure is an emergency", async () => {
    const { database, run } = fixture();
    database.walMaintenance.checkpoint();
    const checkpoint = database.walMaintenance.checkpointSnapshot!;
    const execute = vi.fn().mockResolvedValue({ reclaimedPages: 0 });
    const capture = agentExecution.captureOpenClawAgentDatabaseExecution;
    vi.spyOn(agentExecution, "captureOpenClawAgentDatabaseExecution").mockImplementation(
      (...args) => ({
        ...capture(...args),
        runExisting: (_source, dispatch) => dispatch({ execute }),
      }),
    );
    const priorities: Array<unknown> = [];
    vi.spyOn(writeAdmission, "runOpenClawAgentWorkerWrite").mockImplementation(
      async (_options, write, _diagnostics, _signal, priority) => {
        priorities.push(priority);
        return write();
      },
    );

    const file = await fs.promises.stat(database.path);
    const sync = vi.spyOn(fs, "statSync");
    const stat = vi.spyOn(fs.promises, "stat");
    const request: walWriteAdmission.SqliteWalPeriodicRequest = {
      maxPages: 128,
      scheduled: true,
      checkpointMode: "PASSIVE",
    };

    stat.mockResolvedValueOnce(Object.assign(file, { size: 32 * 1024 * 1024 }));
    await run(request);
    expect(priorities).toEqual(["background"]);
    expect(execute.mock.calls[0]).toStrictEqual([
      { type: "database.walMaintenance", input: { ...request } },
    ]);
    expect(request).not.toHaveProperty("emergency");

    stat.mockResolvedValueOnce(Object.assign(file, { size: EMERGENCY_SQLITE_WAL_BYTES }));
    await run(request);
    expect(priorities).toEqual(["background", undefined]);
    expect(execute.mock.calls[1]).toStrictEqual([
      { type: "database.walMaintenance", input: { ...request, emergency: true } },
    ]);
    expect(stat).toHaveBeenCalledWith(`${database.path}-wal`);
    stat.mockClear();
    await run({
      ...request,
      checkpoint: {
        ...checkpoint,
        health: { ...checkpoint.health, walBytes: EMERGENCY_SQLITE_WAL_BYTES },
      },
    });
    expect(stat).not.toHaveBeenCalled();
    expect(priorities).toEqual(["background", undefined, undefined]);
    expect(sync.mock.calls.some(([target]) => String(target) === `${database.path}-wal`)).toBe(
      false,
    );
  });
});
