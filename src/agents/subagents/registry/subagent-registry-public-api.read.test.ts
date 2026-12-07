import { aroundEach, expect, it, vi } from "vitest";
import * as stateReads from "../../../state/openclaw-state-db-readonly.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { createSubagentRegistryPublicApi } from "./subagent-registry-public-api.js";
import type { PreparedSubagentRunsRead } from "./subagent-registry-read-snapshot.js";
import { countPendingDescendantRuns } from "./subagent-registry-read.js";
import {
  persistRegistryFixture,
  saveSubagentRegistryToSqlite,
} from "./subagent-registry-state.fixture.test-support.js";
import {
  clearSubagentRunsReadCacheForTest,
  prepareSubagentSessionListReadCache,
} from "./subagent-registry-state.js";
import { holdFirstCompactRead } from "./subagent-registry-state.read.test-support.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

function createRun(runId: string, overrides: Partial<SubagentRunRecord> = {}): SubagentRunRecord {
  return createSubagentRunRecord({
    runId,
    childSessionKey: `agent:main:subagent:${runId}`,
    task: "collector task",
    createdAt: 100,
    execution: { status: "terminal", endedAt: 200 },
    completion: { required: false, resultText: `result-${runId}` },
    delivery: { status: "not_required" },
    collect: true,
    swarmRequesterSessionKey: "agent:main:main",
    collectorCompletion: { status: "done" },
    ...overrides,
  });
}

function createReadApi(runs = new Map<string, SubagentRunRecord>()) {
  const unexpectedMutation = () => {
    throw new Error("registry read invoked a lifecycle mutation");
  };
  return createSubagentRegistryPublicApi({
    runs,
    restoreOnce: unexpectedMutation,
    settleRequesterTurn: unexpectedMutation,
    markRequesterYielded: unexpectedMutation,
  });
}

aroundEach((run) =>
  withOpenClawTestState(
    {
      scenario: "minimal",
      env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" },
    },
    async () => {
      clearSubagentRunsReadCacheForTest();
      subagentRuns.clear();
      try {
        await run();
      } finally {
        subagentRuns.clear();
        clearSubagentRunsReadCacheForTest();
      }
    },
  ),
);

function expectSelected(
  prepared: PreparedSubagentRunsRead,
  entry: SubagentRunRecord,
  key = "collector",
) {
  expect(
    prepared.consume((selected) => {
      expect(selected.get(key)).toBe(entry);
    }),
  ).toEqual({ ready: true, value: undefined });
}

it("replays persisted collectors with their launch id and current run id", async () => {
  const entry = createRun("current-run", {
    requesterSessionKey: "agent:main:main",
    requesterAgentId: "main",
    swarmRunId: "launch-run",
    swarmLaunchReplayKey: "replay-key",
    swarmLaunchRequestFingerprint: "request-fingerprint",
    label: "research",
  });
  saveSubagentRegistryToSqlite(new Map([[entry.runId, entry]]));
  const api = createReadApi();
  await expect(
    api.resolveSwarmLaunchReplay("replay-key", "request-fingerprint", "agent:main:main", "main"),
  ).resolves.toEqual({
    status: "accepted",
    runId: "launch-run",
    currentRunId: "current-run",
    childSessionKey: entry.childSessionKey,
    label: "research",
  });
});

it("rejects mismatched replay payloads and queued launches without a reservation", async () => {
  const entry = createRun("collector", {
    requesterSessionKey: "agent:main:main",
    requesterAgentId: "main",
    swarmLaunchReplayKey: "replay-key",
    swarmLaunchRequestFingerprint: "request-fingerprint",
    swarmLaunchPending: true,
    execution: { status: "queued" },
    completion: { required: false },
    collectorCompletion: undefined,
  });
  saveSubagentRegistryToSqlite(new Map([[entry.runId, entry]]));
  const api = createReadApi();
  await expect(
    api.resolveSwarmLaunchReplay("replay-key", "different-fingerprint", "agent:main:main", "main"),
  ).resolves.toEqual({ status: "mismatch" });
  await expect(
    api.resolveSwarmLaunchReplay("replay-key", "request-fingerprint", "agent:main:main", "main"),
  ).resolves.toEqual({ status: "inactive" });
  await expect(
    api.resolveSwarmLaunchReplay("replay-key", "request-fingerprint", "agent:other:main", "other"),
  ).resolves.toEqual({ status: "missing" });
});

it("uses the replacement owner published while collector payload hydration is pending", async () => {
  const original = createRun("original", { swarmRunId: "collector" });
  saveSubagentRegistryToSqlite(new Map([[original.runId, original]]));
  const { entered, release, read } = holdFirstCompactRead("subagents.runs");
  const pending = createReadApi(subagentRuns).prepareSubagentRunsByRunIds([
    "collector",
    "original",
  ]);
  try {
    await Promise.race([
      entered,
      pending.then(() => {
        throw new Error("Expected pending payload hydration");
      }),
    ]);
    const replacement = createRun("replacement", {
      swarmRunId: "collector",
      requesterSessionKey: "agent:other:current-owner",
    });
    persistRegistryFixture(new Map([[replacement.runId, replacement]]), [
      original.runId,
      replacement.runId,
    ]);
    release();
    const prepared = await pending;
    expect(prepared.consume((runs) => [...runs])).toEqual({
      ready: true,
      value: [["collector", replacement]],
    });
  } finally {
    release();
    await pending.catch(() => {});
    read.mockRestore();
  }
});

it("counts retained children without preparing unrelated descendant graphs", async () => {
  const activeChildren = 4;
  const rows = Array.from({ length: 256 }, (_, index) =>
    createRun(`unrelated-${index}`, {
      requesterSessionKey: "agent:other:main",
      swarmRequesterSessionKey: "agent:other:main",
    }),
  );
  rows.push(
    ...Array.from({ length: activeChildren }, (_, index) =>
      createRun(`active-${index}`, {
        collect: false,
        requesterAgentId: "main",
        createdAt: Date.now(),
        execution: { status: "running", startedAt: Date.now() },
      }),
    ),
  );
  saveSubagentRegistryToSqlite(new Map(rows.map((row) => [row.runId, row])));
  const memory = new Map<string, SubagentRunRecord>();
  const api = createReadApi(memory);
  expect(() => api.countActiveRunsForSession("agent:main:main")).toThrow("must be prepared");
  const read = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
  try {
    await prepareSubagentSessionListReadCache();
    const count = () =>
      api.countActiveRunsForSession("agent:main:main", {
        collect: false,
        requesterAgentId: "main",
      });
    expect(count()).toBe(activeChildren);
    expect(read.mock.calls.map(([, command]) => command.type)).toEqual(["subagents.sessionList"]);
    const settled = createRun("active-0", { collect: false, requesterAgentId: "main" });
    memory.set(settled.runId, settled);
    expect(count()).toBe(activeChildren - 1);

    const descendant = createRun("descendant", {
      collect: false,
      requesterSessionKey: settled.childSessionKey,
      execution: { status: "running", startedAt: Date.now() },
    });
    memory.set(descendant.runId, descendant);
    expect(count()).toBe(activeChildren);
    memory.set(descendant.runId, {
      ...descendant,
      execution: { status: "terminal", endedAt: Date.now() },
      cleanupCompletedAt: Date.now(),
    });
    expect(count()).toBe(activeChildren - 1);
    memory.set(
      "active-1",
      createRun("active-1", {
        collect: false,
        controllerSessionKey: "agent:other:main",
        execution: { status: "running", startedAt: Date.now() },
      }),
    );
    expect(count()).toBe(activeChildren - 2);
  } finally {
    read.mockRestore();
  }
});

it("counts no pending descendant for a suspended outcome restart custody left unbound", async () => {
  // Continuation (karmaterminal, 🌊's T1): the persisted session-list read carries the record.
  const suspended = (runId: string, overrides: Partial<SubagentRunRecord> = {}) =>
    createRun(runId, {
      collect: false,
      swarmRequesterSessionKey: undefined,
      collectorCompletion: undefined,
      completion: { required: true },
      delivery: { status: "suspended", suspendedAt: 300, lastError: "requester unavailable" },
      ...overrides,
    });
  const unbound = suspended("unbound", {
    continuationLineageMissing: { recordedAt: 300, unresolved: "requester-session-missing" },
  });
  saveSubagentRegistryToSqlite(
    new Map([suspended("bound"), unbound].map((row) => [row.runId, row])),
  );
  expect(await countPendingDescendantRuns("agent:main:main", () => {})).toBe(1);
});

it("keeps live alias changes authoritative", async () => {
  const direct = createRun("collector");
  const replacement = createRun("replacement", { swarmRunId: "collector", createdAt: 300 });
  const promoted = createRun("promoted", { swarmRunId: "other", createdAt: 200 });
  saveSubagentRegistryToSqlite(
    new Map([direct, promoted, replacement].map((row) => [row.runId, row])),
  );
  const moved = { ...replacement, swarmRunId: "different-collector" };
  const memory = subagentRuns;
  memory.set(moved.runId, moved);
  const api = createReadApi(memory);

  const original = await api.prepareSubagentRunsByRunIds(["collector"]);
  expect(original.consume((selected) => selected.get("collector")?.runId)).toEqual({
    ready: true,
    value: "collector",
  });

  const live = createRun("live", { swarmRunId: "collector", execution: { status: "queued" } });
  memory.set(live.runId, live);
  const current = await api.prepareSubagentRunsByRunIds(["collector"]);
  expectSelected(current, live);
  const different = await api.prepareSubagentRunsByRunIds(["different-collector"]);
  expectSelected(different, moved, "different-collector");

  memory.set(moved.runId, { ...moved, swarmRunId: "collector" });
  expectSelected(current, live);
  memory.delete(live.runId);
  expect(current.consume((selected) => selected.get("collector")?.runId)).toEqual({
    ready: true,
    value: "replacement",
  });
  memory.clear();
  // The live replacement disappeared; this read never hydrated its durable payload.
  expect(current.consume((selected) => selected.get("collector")?.runId)).toEqual({
    ready: false,
  });
  const durable = await api.prepareSubagentRunsByRunIds(["collector"]);
  // A live move into the selection keeps the persisted row's original order.
  // Appending all live selections would incorrectly make `promoted` win.
  memory.set(promoted.runId, { ...promoted, swarmRunId: "collector" });
  expect(durable.consume((selected) => selected.get("collector")?.runId)).toEqual({
    ready: true,
    value: "replacement",
  });
});
