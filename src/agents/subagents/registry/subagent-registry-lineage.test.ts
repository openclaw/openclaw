// oxfmt-ignore
import { useSubagentControlFixture } from "./subagent-control.test-support.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../../../config/config.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.js";
import type { GatewayRequestContext } from "../../../gateway/server-methods/types.js";
import { createGatewaySubagentRuntime } from "../../../gateway/server-plugin-subagent-runtime.js";
import { withPluginRuntimePluginScope } from "../../../plugins/runtime/gateway-request-scope.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { getSubagentRunsSnapshotForChildSession } from "./subagent-registry-state.js";
import {
  addSubagentRunForTests,
  replaceSubagentRunAfterSteerCore,
  resetSubagentRegistryForTests,
} from "./subagent-registry.test-helpers.js";

const fixture = useSubagentControlFixture();
beforeEach(() => {
  vi.stubEnv("OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE", "1");
  return captureRuntimeConfigAsyncReader()();
});
afterEach(() => vi.unstubAllEnvs());

it("retains exact plugin replacement ancestry through multiple hops and registry reload", async () => {
  fixture.gateway.mockResolvedValue({ status: "pending" });
  const childSessionKey = "agent:main:subagent:lineage";
  const cfg = { agents: { defaults: { workspace: fixture.stateDir } } };
  const storePath = `${fixture.stateDir}/agents/main/sessions/sessions.json`;
  const identity = { sessionId: "lineage-session", lifecycleRevision: "revision", updatedAt: 1 };
  await replaceSessionEntry({ agentId: "main", storePath, sessionKey: childSessionKey }, identity);
  const lifetime = new AbortController();
  const context = { getRuntimeConfig: () => cfg } as GatewayRequestContext;
  const runtime = createGatewaySubagentRuntime(() => context, {}, lifetime.signal);
  const observe = (runId: string, pluginId = "lineage-plugin", sessionKey = childSessionKey) =>
    withPluginRuntimePluginScope({ pluginId }, () => runtime.getRunLineage({ sessionKey, runId }));
  await addSubagentRunForTests({
    runId: "original",
    generation: 1,
    childSessionKey,
    childAgentId: "main",
    childSessionIdentity: { sessionId: "lineage-session", lifecycleRevision: "revision" },
    execution: { status: "interrupted", startedByPluginId: "lineage-plugin" },
  });
  await addSubagentRunForTests({
    runId: "independent",
    generation: 2,
    childSessionKey,
    childAgentId: "main",
    childSessionIdentity: identity,
    execution: { status: "terminal", endedAt: 1, startedByPluginId: "lineage-plugin" },
  });
  expect(
    await replaceSubagentRunAfterSteerCore({ previousRunId: "original", nextRunId: "middle" }),
  ).toBe(true);
  expect(
    await replaceSubagentRunAfterSteerCore({ previousRunId: "middle", nextRunId: "latest" }),
  ).toBe(true);
  expect(subagentRuns.get("latest")).toMatchObject({
    generation: 4,
    execution: { startedByPluginId: "lineage-plugin" },
    predecessors: [
      { runId: "original", generation: 1 },
      { runId: "middle", generation: 3 },
    ],
  });
  await fixture.settle();
  await resetSubagentRegistryForTests({ persist: false });
  const restored = await getSubagentRunsSnapshotForChildSession(
    subagentRuns,
    childSessionKey,
    "main",
  );
  expect(restored.get("latest")).toMatchObject({
    generation: 4,
    execution: { startedByPluginId: "lineage-plugin" },
    predecessors: [
      { runId: "original", generation: 1 },
      { runId: "middle", generation: 3 },
    ],
  });
  expect([...restored.keys()].toSorted()).toEqual(["independent", "latest"]);
  const expected = {
    sessionKey: childSessionKey,
    sessionId: identity.sessionId,
    lifecycleRevision: identity.lifecycleRevision,
    runId: "latest",
    generation: 4,
    predecessors: [
      { runId: "original", generation: 1 },
      { runId: "middle", generation: 3 },
    ],
  };
  for (const runId of ["original", "middle", "latest"]) {
    expect(await observe(runId)).toEqual(expected);
  }
  expect(await observe("original", "foreign-plugin")).toBeNull();
  expect(await observe("original", "lineage-plugin", "agent:main:subagent:foreign")).toBeNull();
  expect(await observe("unknown")).toBeNull();
  expect(await observe("independent")).toEqual({
    ...expected,
    runId: "independent",
    generation: 2,
    predecessors: [],
  });
  await replaceSessionEntry(
    { agentId: "main", storePath, sessionKey: childSessionKey },
    {
      ...identity,
      lifecycleRevision: "new-revision",
    },
  );
  expect(await observe("original")).toBeNull();
  await replaceSessionEntry(
    { agentId: "main", storePath, sessionKey: childSessionKey },
    {
      ...identity,
      sessionId: "new-session",
    },
  );
  expect(await observe("original")).toBeNull();
  lifetime.abort(new Error("runtime retired"));
  await expect(observe("original")).rejects.toThrow("runtime retired");
});

it("keeps a completed task separate from its follow-up", async () => {
  fixture.gateway.mockResolvedValue({ status: "pending" });
  const childSessionKey = "agent:main:subagent:followup";
  await addSubagentRunForTests({
    runId: "completed",
    generation: 2,
    childSessionKey,
    childAgentId: "main",
    childSessionIdentity: { sessionId: "followup-session", lifecycleRevision: "revision" },
    predecessors: [{ runId: "original", generation: 1 }],
    execution: { status: "terminal", endedAt: 1, startedByPluginId: "lineage-plugin" },
    expectsCompletionMessage: false,
  });
  expect(
    await replaceSubagentRunAfterSteerCore({
      previousRunId: "completed",
      nextRunId: "followup",
      preserveCompletedRun: true,
      startedByPluginId: "lineage-plugin",
    }),
  ).toBe(true);
  expect(subagentRuns.get("completed")?.predecessors).toEqual([
    { runId: "original", generation: 1 },
  ]);
  expect(subagentRuns.get("followup")?.predecessors).toBeUndefined();
});

it("merges both yielded adoption histories only with the replacement commit", async () => {
  fixture.gateway.mockResolvedValue({ status: "pending" });
  const childSessionKey = "agent:main:subagent:yielded";
  const childSessionIdentity = { sessionId: "yielded-session", lifecycleRevision: "revision" };
  await addSubagentRunForTests({
    runId: "paused",
    generation: 1,
    childSessionKey,
    childAgentId: "main",
    childSessionIdentity,
    pauseReason: "sessions_yield",
    execution: { status: "terminal", endedAt: 1, startedByPluginId: "lineage-plugin" },
  });
  await addSubagentRunForTests({
    runId: "admitted-before-steer",
    generation: 2,
    childSessionKey,
    childAgentId: "main",
    childSessionIdentity,
    execution: { status: "running", startedByPluginId: "lineage-plugin" },
    expectsCompletionMessage: false,
  });
  expect(
    await replaceSubagentRunAfterSteerCore({
      previousRunId: "admitted-before-steer",
      nextRunId: "admitted-successor",
    }),
  ).toBe(true);
  let reject = true;
  fixture.rejectRegistryWrites(
    (row) => reject && row.runId === "admitted-successor",
    "commit failed",
  );
  const replace = () =>
    replaceSubagentRunAfterSteerCore({
      previousRunId: "paused",
      nextRunId: "admitted-successor",
      expected: subagentRuns.get("paused"),
      successor: subagentRuns.get("admitted-successor"),
      allowEndedSource: true,
    });
  await expect(replace()).rejects.toThrow("commit failed");
  expect(subagentRuns.has("paused")).toBe(true);
  expect(subagentRuns.get("admitted-successor")?.predecessors).toEqual([
    { runId: "admitted-before-steer", generation: 2 },
  ]);
  reject = false;
  expect(await replace()).toBe(true);
  expect(subagentRuns.has("paused")).toBe(false);
  expect(subagentRuns.get("admitted-successor")).toMatchObject({
    generation: 4,
    predecessors: [
      { runId: "paused", generation: 1 },
      { runId: "admitted-before-steer", generation: 2 },
      { runId: "admitted-successor", generation: 3 },
    ],
    execution: { startedByPluginId: "lineage-plugin" },
  });
});

it("records the previous generation when a replacement retains its run ID", async () => {
  fixture.gateway.mockResolvedValue({ status: "pending" });
  await addSubagentRunForTests({
    runId: "same-id",
    generation: 1,
    childSessionKey: "agent:main:subagent:same-id",
    childAgentId: "main",
    childSessionIdentity: { sessionId: "same-session", lifecycleRevision: "revision" },
    execution: { status: "interrupted", startedByPluginId: "lineage-plugin" },
  });
  expect(
    await replaceSubagentRunAfterSteerCore({
      previousRunId: "same-id",
      nextRunId: "same-id",
    }),
  ).toBe(true);
  expect(subagentRuns.get("same-id")).toMatchObject({
    generation: 2,
    predecessors: [{ runId: "same-id", generation: 1 }],
  });
});
