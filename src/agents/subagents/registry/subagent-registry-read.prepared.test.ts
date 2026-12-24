import { aroundEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../../../test-utils/env.js";
import {
  createOpenClawTestState,
  withOpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import {
  configureMockSubagentRegistryPersistence,
  createSubagentRunRecord,
} from "../../subagent-test-fixtures.test-helpers.js";
import * as delivery from "./subagent-delivery-state.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import {
  mutateSubagentRuns,
  restoreSubagentRunsFromDisk,
} from "./subagent-registry-persistence.js";
import { getLatestSubagentRunByChildSessionKeyFromRuns } from "./subagent-registry-queries.js";
import * as reads from "./subagent-registry-read-cache.js";
import type { SubagentRunReadScope } from "./subagent-registry-read-snapshot.js";
import {
  loadSubagentRegistryFromSqlite,
  persistRegistryFixture,
  saveSubagentRegistryToSqlite,
} from "./subagent-registry-state.fixture.test-support.js";
import {
  clearSubagentRunsReadCacheForTest,
  getSubagentRunsSnapshotForRead,
  withSubagentRunReadSnapshot,
} from "./subagent-registry-state.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { copySubagentRunRuntimeOwner } from "./subagent-run-generation.js";

const childSessionKey = "agent:main:subagent:prepared";
function run(runId = "retained", createdAt = 100): SubagentRunRecord {
  return createSubagentRunRecord({
    runId,
    childSessionKey,
    task: "Synthetic retained subagent",
    createdAt,
    execution: { status: "running", startedAt: createdAt },
    completion: { required: false },
    delivery: { status: "not_required" },
  });
}
const runMap = (...runs: SubagentRunRecord[]) => new Map(runs.map((row) => [row.runId, row]));
const readSnapshot = () => getSubagentRunsSnapshotForRead(new Map());
const restore = () => restoreSubagentRunsFromDisk({ runs: new Map() });
const writeFailure = "Synthetic write failure";
async function withRefusedWrites(work: () => Promise<void>) {
  const fail = await configureMockSubagentRegistryPersistence({
    persistRegistryRows: () => {
      throw new Error(writeFailure);
    },
  });
  try {
    await work();
  } finally {
    fail.mockRestore();
  }
}
async function expectRefusedMutation(
  runs: Map<string, SubagentRunRecord>,
  postimages: Record<string, SubagentRunRecord | null>,
) {
  await expect(
    mutateSubagentRuns(
      Object.keys(postimages),
      () => ({ value: undefined, postimages: new Map(Object.entries(postimages)) }),
      { runs },
    ),
  ).rejects.toThrow(writeFailure);
}
function readLatest() {
  return withSubagentRunReadSnapshot(
    subagentRuns,
    (snapshot) => ({
      runIds: [...snapshot.values()]
        .filter((entry) => entry.childSessionKey === childSessionKey)
        .map((entry) => entry.runId),
      sessionKeys: [],
    }),
    (_selection, runs) =>
      getLatestSubagentRunByChildSessionKeyFromRuns(runs.values(), childSessionKey) ?? null,
    { sessionKeys: [childSessionKey], descendants: true },
  );
}
aroundEach((runTest) =>
  withOpenClawTestState(
    { env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } },
    async () => {
      subagentRuns.clear();
      clearSubagentRunsReadCacheForTest();
      try {
        await runTest();
      } finally {
        vi.restoreAllMocks();
        subagentRuns.clear();
        clearSubagentRunsReadCacheForTest();
      }
    },
  ),
);

describe("prepared subagent publication ownership", () => {
  it("returns the remaining child result when cleanup removes a run during hydration", async () => {
    const older = run("older");
    const latest = run("latest", 200);
    latest.execution = { status: "terminal", endedAt: 300 };
    latest.cleanupCompletedAt = 301;
    persistRegistryFixture(runMap(older, latest));
    await restoreSubagentRunsFromDisk({ runs: subagentRuns });
    const read = reads.readFullSubagentRuns;
    const hydrate = vi
      .spyOn(reads, "readFullSubagentRuns")
      .mockImplementationOnce(async (...args) => {
        await mutateSubagentRuns(
          [latest.runId],
          () => ({ value: undefined, postimages: new Map([[latest.runId, null]]) }),
          { deleteOnly: true },
        );
        return read(...args);
      });

    expect((await readLatest())?.runId).toBe(older.runId);
    expect(hydrate).toHaveBeenCalledOnce();
    expect(hydrate.mock.calls[0]?.[1]).toEqual({ kind: "ids", runIds: [latest.runId] });
  });

  it("refuses an unavailable payload while its retained owner is still selected", async () => {
    const latest = run("latest", 200);
    latest.execution = { status: "terminal", endedAt: 300 };
    latest.cleanupCompletedAt = 301;
    persistRegistryFixture(runMap(latest));
    await restoreSubagentRunsFromDisk({ runs: subagentRuns });
    const hydrate = vi.spyOn(reads, "readFullSubagentRuns").mockResolvedValue(new Map());
    await expect(readLatest()).rejects.toThrow("Retained subagent payload is unavailable");
    expect(hydrate).toHaveBeenCalledOnce();
  });

  it.each(["same owner", "new generation", "moved child"] as const)(
    "reselects a keyed replacement during hydration (%s)",
    async (change) => {
      const original = run();
      original.execution = { status: "terminal", endedAt: 300 };
      original.cleanupCompletedAt = 301;
      persistRegistryFixture(runMap(original), [original.runId]);
      const replacement = {
        ...original,
        task: "Replacement payload",
        ...(change === "new generation" ? { generation: 42 } : {}),
        ...(change === "moved child" ? { childSessionKey: "agent:main:subagent:other" } : {}),
      };
      if (change === "same owner") {
        copySubagentRunRuntimeOwner(original, replacement);
      }
      const hydrate = vi.spyOn(reads, "readFullSubagentRuns").mockImplementationOnce(async () => {
        persistRegistryFixture(runMap(replacement), [replacement.runId]);
        return runMap(original);
      });
      const selected = await readLatest();
      if (change === "moved child") {
        expect(selected).toBeNull();
      } else {
        expect(selected?.task).toBe(replacement.task);
        expect(selected?.generation).toBe(replacement.generation);
      }
      // A moved child leaves an empty retry scope, short-circuited before worker I/O.
      expect(hydrate.mock.calls.map(([, scope]) => scope)).toEqual([
        { kind: "ids", runIds: [original.runId] },
        { kind: "ids", runIds: change === "moved child" ? [] : [original.runId] },
      ]);
    },
  );

  it("does not refuse a missing retained payload after deselection", async () => {
    const retained = run();
    retained.execution = { status: "terminal", endedAt: 300 };
    retained.cleanupCompletedAt = 301;
    persistRegistryFixture(runMap(retained));
    let selected = true;
    const hydrate = vi.spyOn(reads, "readFullSubagentRuns").mockImplementationOnce(async () => {
      selected = false;
      return new Map();
    });
    const result = await withSubagentRunReadSnapshot(
      subagentRuns,
      () => ({ runIds: selected ? [retained.runId] : [], sessionKeys: [] }),
      (_, runs) => [...runs.keys()],
      { runIds: new Set([retained.runId]) },
    );
    expect(result).toEqual([]);
    expect(hydrate).toHaveBeenCalledOnce();
  });

  it.each(["run", "session"] as const)(
    "reuses the selected %s projection from 5,000 retained records",
    async (kind) => {
      const records = runMap(
        ...Array.from({ length: 5_000 }, (_, i) => ({
          ...run(`run-${i}`),
          childSessionKey: `agent:main:child-${i}`,
          requesterSessionKey: `agent:main:parent-${i}`,
        })),
      );
      persistRegistryFixture(records);
      for (const entry of [...records.values()].slice(0, 300)) {
        subagentRuns.set(entry.runId, entry);
      }
      const readScope: SubagentRunReadScope =
        kind === "run"
          ? { runIds: new Set(["run-0"]) }
          : { sessionKeys: ["agent:main:parent-0"], descendants: true };
      const read = () =>
        withSubagentRunReadSnapshot(
          subagentRuns,
          (snapshot) => ({
            snapshot,
            runIds: kind === "run" ? ["run-0"] : [],
            sessionKeys: kind === "session" ? ["agent:main:parent-0"] : [],
          }),
          ({ snapshot }, selected) => ({ snapshot, ids: [...selected.keys()] }),
          readScope,
        );
      const warmed = await read();
      const projected = vi.spyOn(delivery, "projectSubagentRunForSessionList");
      const scan = vi.spyOn(subagentRuns, Symbol.iterator).mockImplementation(() => {
        throw new Error("A keyed read must not scan the live registry");
      });
      const result = await read();
      scan.mockRestore();
      expect(result.ids).toEqual(["run-0"]);
      expect([...result.snapshot.keys()]).toEqual(["run-0"]);
      expect(result.snapshot.get("run-0")).toBe(warmed.snapshot.get("run-0"));
      expect(projected).not.toHaveBeenCalled();
      const current = subagentRuns.get("run-0")!;
      subagentRuns.set(current.runId, {
        ...current,
        execution: { ...current.execution, status: "terminal" },
      });
      expect(result.snapshot.get("run-0")?.execution.status).toBe("running");
      expect((await read()).snapshot.get("run-0")?.execution.status).toBe("terminal");
    },
  );

  it.each([
    { warm: false, preparedFirst: false },
    { warm: true, preparedFirst: false },
    { warm: false, preparedFirst: true },
  ])(
    "retains committed rows after refused deletion through hydration (warm=$warm, prepared first=$preparedFirst)",
    async ({ warm, preparedFirst }) => {
      const first = run("first", 100);
      const second = run("second", 200);
      const committed = runMap(first, second);
      saveSubagentRegistryToSqlite(committed);
      if (warm) {
        await restore();
      }
      await withRefusedWrites(() =>
        expectRefusedMutation(committed, {
          [first.runId]: null,
          [second.runId]: null,
        }),
      );
      if (preparedFirst) {
        expect(await readLatest()).toMatchObject(second);
      }
      await restore();
      expect(readSnapshot().size).toBe(2);
      expect(loadSubagentRegistryFromSqlite().size).toBe(2);
      expect(await readLatest()).toMatchObject(second);
      persistRegistryFixture(new Map(), [second.runId]);
      expect(await readLatest()).toMatchObject(first);
      expect(readSnapshot().has(second.runId)).toBe(false);
    },
  );

  it("keeps committed rows after refused replacement and applies acknowledged publications", async () => {
    const removed = run("removed", 900);
    const retained = run("retained", 100);
    const intended = run("intended", 300);
    const original = runMap(removed, retained);
    saveSubagentRegistryToSqlite(original);
    await restore();
    await withRefusedWrites(() =>
      expectRefusedMutation(original, {
        [removed.runId]: null,
        [retained.runId]: retained,
        [intended.runId]: intended,
      }),
    );
    const copy = await readLatest();
    expect(await readLatest()).toBe(copy);
    expect(await readLatest()).toMatchObject(removed);
    expect(readSnapshot().has(intended.runId)).toBe(false);
    const committed = { ...retained, createdAt: 1_000 };
    persistRegistryFixture(runMap(committed), [committed.runId]);
    expect(await readLatest()).toMatchObject(committed);
    expect(readSnapshot().has(removed.runId)).toBe(true);
    persistRegistryFixture(runMap(retained));
    expect(await readLatest()).toMatchObject(retained);
    expect(readSnapshot().has(removed.runId)).toBe(false);
  });

  it("keeps committed snapshots with their database after refused writes and source switches", async () => {
    const retained = run();
    const original = runMap(retained);
    saveSubagentRegistryToSqlite(original);
    await restore();
    const other = await createOpenClawTestState({
      prefix: "openclaw-subagent-other-",
      applyEnv: false,
    });
    try {
      await withRefusedWrites(async () => {
        await expectRefusedMutation(original, { [retained.runId]: null });
        const otherDurable = { ...retained, task: "Other database durable row" };
        const otherIntent = { ...retained, task: "Other database refused owner intent" };
        await withEnvAsync({ OPENCLAW_STATE_DIR: other.stateDir }, async () => {
          const otherRows = runMap(otherDurable);
          saveSubagentRegistryToSqlite(otherRows);
          expect(await readLatest()).toMatchObject(otherDurable);
          await expectRefusedMutation(otherRows, { [otherIntent.runId]: otherIntent });
          expect(await readLatest()).toMatchObject(otherDurable);
        });
        expect(await readLatest()).toMatchObject(retained);
        await withEnvAsync({ OPENCLAW_STATE_DIR: other.stateDir }, async () => {
          expect(await readLatest()).toMatchObject(otherDurable);
        });
      });
    } finally {
      await other.cleanup();
    }
  });
});
