import { expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import * as entryReads from "../config/sessions/session-entry-read-runtime.js";
import * as orphanReads from "../config/sessions/session-pending-input-withdrawal.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import {
  discoverRestartSessionStores,
  prepareRestartStores,
} from "./session-restart-resume-discovery.js";
import { pendingYieldWake } from "./session-restart-resume.lifecycle.test-support.js";

const cfg = { agents: { entries: { main: {} } } };
const base = (sessionId: string) =>
  `"sessionId":"${sessionId}","updatedAt":1,"delivery":{"kind":"none"}`;

// Stored entry text by key suffix; raw text keeps duplicate and escaped labels.
const rows: Record<string, string> = {
  marker: `{${base("marker")},"resumeAfterRestart":{}}`,
  "main-recovery": `{${base("main-recovery")},"mainRestartRecovery":{"cycleId":"cycle"}}`,
  "main-tombstone": `{${base("main-tombstone")},"mainRestartRecovery":{"cycleId":"cycle","tombstone":true}}`,
  "run-open": `{${base("run-open")},"lifecycleRunId":"run-open"}`,
  "run-done": `{${base("run-done")},"lifecycleRunId":"run-done","status":"done"}`,
  "run-null-status": `{${base("run-null-status")},"lifecycleRunId":"run","status":null}`,
  "archived-marker": `{${base("archived-marker")},"archivedAt":2,"status":"done","resumeAfterRestart":{}}`,
  "null-marker": `{${base("null-marker")},"resumeAfterRestart":null}`,
  "duplicate-marker": `{${base("duplicate-marker")},"resumeAfterRestart":null,"resumeAfterRestart":{}}`,
  "escaped-marker": `{${base("escaped-marker")},${String.raw`"\u0072esumeAfterRestart"`}:{}}`,
  requester: `{${base("requester")},"status":"done"}`,
  "settled-requester": `{${base("settled-requester")},"status":"done"}`,
  "orphan-in-scope": `{${base("orphan-in-scope")},"status":"done","lifecycleRestartScope":"current"}`,
  "orphan-out-of-scope": `{${base("orphan-out-of-scope")},"status":"done","lifecycleRestartScope":"old"}`,
};
const key = (name: string) => `agent:main:${name}`;

function seed(names: Iterable<[string, string]>) {
  runOpenClawAgentWriteTransaction(
    ({ db }) => {
      const insert = db.prepare(
        "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at, archived_at, entry_valid) VALUES (?, ?, ?, 1, ?, 1)",
      );
      for (const [name, json] of names) {
        insert.run(key(name), name, json, name === "archived-marker" ? 2 : null);
      }
    },
    { agentId: "main" },
  );
}

function seedIrrelevant(from: number, count: number) {
  seed(
    Array.from({ length: count }, (_, offset) => {
      const name = `settled-${String(from + offset).padStart(5, "0")}`;
      return [name, `{${base(name)},"status":"done","lastRunId":"${name}"}`] as [string, string];
    }),
  );
}

async function discover() {
  const params = {
    context: createContext([], () => cfg),
    signal: new AbortController().signal,
    log: { warn: vi.fn() },
  };
  let decoded = 0;
  const read = entryReads.readSessionEntrySummariesInWorker;
  using _ = vi.spyOn(entryReads, "readSessionEntrySummariesInWorker").mockImplementation((input) =>
    read({
      ...input,
      restartRecovery: input.restartRecovery && {
        ...input.restartRecovery,
        select: (summary) => {
          decoded++;
          return input.restartRecovery!.select(summary);
        },
      },
    }),
  );
  const stores = await prepareRestartStores(params, await discoverRestartSessionStores(params));
  expect(params.log.warn).not.toHaveBeenCalled();
  const [store] = stores!;
  return {
    decoded,
    selected: store!.entries.map(({ sessionKey }) => sessionKey),
    outOfScope: [...store!.outOfScope].toSorted(),
  };
}

function withFixture(run: () => Promise<void>) {
  return withOpenClawTestState({ scenario: "minimal" }, async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE", "current");
    setRuntimeConfigSnapshot(cfg);
    seed(Object.entries(rows));
    const children = [
      createSubagentRunRecord({
        runId: "pending-child",
        childSessionKey: "agent:main:subagent:pending-child",
        requesterAgentId: "main",
        requesterSessionKey: key("requester"),
        requesterSettleWake: pendingYieldWake("requester-run", "pending-child"),
      }),
      createSubagentRunRecord({
        runId: "settled-child",
        childSessionKey: "agent:main:subagent:settled-child",
        requesterAgentId: "main",
        requesterSessionKey: key("settled-requester"),
        expectsCompletionMessage: false,
      }),
    ];
    using _ = vi.spyOn(orphanReads, "listOrphanedSessionPendingInputTargets").mockResolvedValue(
      ["orphan-in-scope", "orphan-out-of-scope", "orphan-missing"].map((name) => ({
        sessionKey: key(name),
        sessionId: name,
      })),
    );
    for (const child of children) {
      subagentRuns.set(child.runId, child);
    }
    try {
      await run();
    } finally {
      for (const child of children) {
        subagentRuns.delete(child.runId);
      }
    }
  });
}

it("selects the same restart sessions among irrelevant rows", () =>
  withFixture(async () => {
    seedIrrelevant(0, 400);
    const { selected, outOfScope } = await discover();
    expect(selected).toEqual(
      [
        "archived-marker",
        "duplicate-marker",
        "escaped-marker",
        "main-recovery",
        "marker",
        "requester",
        "run-open",
      ].map(key),
    );
    expect(outOfScope).toEqual(["orphan-missing", "orphan-out-of-scope"].map(key));
  }));

it("decodes restart candidates without decoding irrelevant rows", () =>
  withFixture(async () => {
    seedIrrelevant(0, 100);
    const small = await discover();
    seedIrrelevant(100, 2_000);
    const large = await discover();
    expect(large.selected).toEqual(small.selected);
    expect(large.decoded).toBe(small.decoded);
  }));

it("keeps queued messages in restart recovery after a transient discovery worker exit", () =>
  withFixture(async () => {
    vi.mocked(orphanReads.listOrphanedSessionPendingInputTargets).mockRejectedValueOnce(
      new WorkerTaskError("queue discovery worker exited", "unavailable"),
    );
    const params = {
      context: createContext([], () => cfg),
      signal: new AbortController().signal,
      log: { warn: vi.fn() },
    };
    const stores = await prepareRestartStores(params, await discoverRestartSessionStores(params));
    expect(stores?.[0]?.sessions.has(key("orphan-in-scope"))).toBe(true);
    expect(stores?.[0]?.outOfScope).toEqual(
      new Set([key("orphan-out-of-scope"), key("orphan-missing")]),
    );
  }));
