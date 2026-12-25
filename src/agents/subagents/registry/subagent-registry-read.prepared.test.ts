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
import * as memory from "./subagent-registry-memory.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import {
  mutateSubagentRuns,
  restoreSubagentRunsFromDisk,
} from "./subagent-registry-persistence.js";
import { publishSubagentRunChanges } from "./subagent-registry-publication.js";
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
  it("excludes live rows that moved out of a selected retained child", async () => {
    const retained = run();
    persistRegistryFixture(runMap(retained));
    subagentRuns.set(retained.runId, {
      ...retained,
      childSessionKey: "agent:main:subagent:moved",
    });

    const selected = await withSubagentRunReadSnapshot(
      subagentRuns,
      (snapshot) => ({ runIds: [...snapshot.keys()], sessionKeys: [] }),
      (_selection, rows) => [...rows.values()],
      { childSessionKeys: [childSessionKey] },
    );

    expect(selected).toEqual([]);
  });

  it("hydrates the final live row once after merging retained payloads", async () => {
    const full = run();
    full.execution = { status: "terminal", endedAt: 200 };
    full.cleanupCompletedAt = 201;
    full.task = "retained task ".repeat(100);
    persistRegistryFixture(runMap(full));
    await restoreSubagentRunsFromDisk({ runs: subagentRuns });
    subagentRuns.set(
      full.runId,
      memory.compactSubagentRunForMemory({ ...full, label: "current live label" }),
    );
    const hydrate = vi.spyOn(memory, "restoreSubagentRunPayload");
    const result = await readLatest();
    expect(result).toMatchObject({ task: full.task, label: "current live label" });
    expect(hydrate).toHaveBeenCalledTimes(1);
  });

  it("returns the remaining child result when cleanup removes a run during hydration", async () => {
    const older = run("older");
    const latest = run("latest", 200);
    latest.execution = { status: "terminal", endedAt: 300 };
    latest.cleanupCompletedAt = 301;
    persistRegistryFixture(runMap(older, latest));
    await restoreSubagentRunsFromDisk({ runs: subagentRuns });
    const read = reads.readFullSubagentRuns;
    vi.spyOn(reads, "readFullSubagentRuns").mockImplementationOnce(async (...args) => {
      await mutateSubagentRuns(
        [latest.runId],
        () => ({ value: undefined, postimages: new Map([[latest.runId, null]]) }),
        { deleteOnly: true },
      );
      return read(...args);
    });

    expect((await readLatest())?.runId).toBe(older.runId);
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
      const unrelated = subagentRuns.get("run-299")!;
      const readUnrelatedChildKey = vi.fn(() => unrelated.childSessionKey);
      subagentRuns.set(unrelated.runId, {
        ...unrelated,
        get childSessionKey() {
          return readUnrelatedChildKey();
        },
      });
      readUnrelatedChildKey.mockClear();
      publishSubagentRunChanges();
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
      expect(readUnrelatedChildKey).not.toHaveBeenCalled();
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
