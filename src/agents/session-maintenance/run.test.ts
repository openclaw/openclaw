import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as drainContinuations } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { buildEmbeddedRunExecutionParams } from "../../auto-reply/reply/agent-runner-utils.js";
import { createTestFollowupRun } from "../../auto-reply/reply/agent-runner.test-fixtures.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../../config/sessions/types.js";
import { PluginInstance } from "../../plugins/plugin-instance.js";
import { PluginInvocationScope } from "../../plugins/plugin-invocation-scope.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  createPluginRegistryOwner,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import {
  getPluginRegistryForContext,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { createPluginRecord } from "../../plugins/status.test-helpers.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { isCurrentSessionControllerOperation } from "../../sessions/session-controller.identity.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import { waitForSessionMaintenance } from "./coordinator.js";
import { createSessionMaintenanceFollowup, scheduleSessionMaintenance } from "./run.js";
import { blockFlush, expectEffects, memory, setup } from "./run.test-support.js";

// mock-isolation: Real admission stores; only optional memory effects are inert.
vi.mock("../command/runtime-loaders.js", () => ({
  loadAgentRunnerMemoryRuntime: async () => (await import("./run.test-support.js")).memory,
  loadSessionStoreRuntime: () => import("../command/session-store.runtime.js"),
}));

const compact = vi.hoisted(() => vi.fn());
// mock-isolation: the Gateway e2e runs the real summary; these cases only check order and selection.
vi.mock("../embedded-agent.js", () => ({ compactEmbeddedAgentSession: compact }));

vi.mock("../../utils/provider-utils.js", () => ({
  isReasoningTagProvider: () => {
    throw new Error("Prepared runtime hints must not be rediscovered");
  },
}));

it("preserves prepared model facts and restrictive policy without foreground authority", async () => {
  const model = { provider: "test-provider", model: "test-model" };
  const { run } = createTestFollowupRun({
    ...model,
    thinkingCatalog: [{ provider: model.provider, id: model.model, input: ["text", "image"] }],
    senderIsOwner: true,
    conversationToolPolicy: { deny: ["read"] },
    toolOverrides: { webSearch: false },
  });
  const maintenance = createSessionMaintenanceFollowup({
    run,
    ...model,
    sessionEntry: { sessionId: "maintenance", updatedAt: 1 },
    sessionKey: "agent:main:maintenance",
    cfg: run.config,
    auth: {},
  });
  const embedded = await buildEmbeddedRunExecutionParams({
    run: maintenance.run,
    ...model,
    runId: "maintenance-run",
    sessionCtx: {},
    hasRepliedRef: undefined,
  });
  expect(embedded).toMatchObject({ modelHasVision: true, senderIsOwner: false });
  expect(embedded.conversationToolPolicy).toEqual({ deny: ["read"] });
  expect(embedded.toolOverrides).toBeUndefined();
  expect(embedded.runtimePluginToolGrant).toBeUndefined();
  expect(maintenance.userTurnTranscriptRecorder).toBeUndefined();
});

it.each([false, true])(
  "reads before maintenance and drains cleanup (wait for owner: %s)",
  (waitForOwner) =>
    withOpenClawTestState({ label: "maintenance-queued-read" }, async ({ env }) => {
      const { scope, schedule } = await setup(env, "maintenance-queued-read");
      const events: string[] = [];
      const record = (event: string) => events.push(event);
      let scheduler: ReplyOperation | undefined;
      const flush = blockFlush(() => record("flush"));
      try {
        await withSessionTurn(scope, async (operation) => {
          scheduler = operation;
          const ownerSettles = operation?.ownerSettlement.then(
            () => operation.result?.kind === "completed",
          );
          schedule(waitForOwner ? ownerSettles : undefined);
          const checkpoint = waitForSessionMaintenance(scope.sessionKey).then(() => record("read"));
          await drainContinuations();
          expect(events).toEqual(["read"]);
          await checkpoint;
        });
        expect(scheduler?.result?.kind).toBe("completed");
        const drained = waitForSessionMaintenance(scope.sessionKey).then(() => record("drained"));
        await flush.started;
        const operation = memory.runMemoryFlushIfNeeded.mock.calls[0]?.[0].replyOperation;
        expect(operation !== undefined && isCurrentSessionControllerOperation(operation)).toBe(
          true,
        );
        expect(operation).not.toBe(scheduler);
        expect(events).toEqual(["read", "flush"]);
        flush.release();
        await drained;
        expect(events).toEqual(["read", "flush", "drained"]);
        expectEffects(1);
      } finally {
        flush.release();
        await waitForSessionMaintenance(scope.sessionKey);
      }
    }),
);

it("admits maintenance on its Gateway successor after the foreground plugin scope closes", async () => {
  await withOpenClawTestState({ label: "maintenance-plugin-handoff" }, async ({ env }) => {
    const { scope, request } = await setup(env, "maintenance-plugin-handoff");
    const snapshot = captureActivePluginRegistrySnapshot();
    const previous = createEmptyPluginRegistry();
    const next = createEmptyPluginRegistry();
    const record = createPluginRecord({ id: "maintenance-plugin", status: "loaded" });
    previous.plugins.push(record);
    next.plugins.push(record);
    const instance = new PluginInstance(record.id, { record, registry: previous });
    const foreground = new PluginInvocationScope(previous, [instance], { retained: true });
    const finished = createDeferredCore<boolean>();
    const effects: string[] = [];
    const callable = instance.wrap(() => effects.push("maintenance"));
    let selected: ReturnType<typeof getPluginRegistryForContext> = null;
    memory.runMemoryFlushIfNeeded.mockImplementationOnce(async () => {
      selected = getPluginRegistryForContext();
      callable();
      return {};
    });
    setActivePluginRegistry(previous);
    const owner = createPluginRegistryOwner(previous);
    try {
      foreground.run(() =>
        withPluginRuntimeGatewayRequestScope(
          { pluginRegistry: previous, isWebchatConnect: () => false },
          () => scheduleSessionMaintenance(request, finished.promise),
        ),
      );
      foreground.release();
      setActivePluginRegistry(next);
      owner.publish(next, async () => {});
      finished.resolve(true);
      await waitForSessionMaintenance(scope.sessionKey);
      expect(effects).toEqual(["maintenance"]);
      expect(selected).toBe(next);
    } finally {
      foreground.release();
      finished.resolve(false);
      await waitForSessionMaintenance(scope.sessionKey);
      await owner.close();
      restoreActivePluginRegistrySnapshot(snapshot);
    }
  });
});

it("keeps an explicitly passed operator authority on the maintenance run", () => {
  const model = { provider: "test-provider", model: "test-model" };
  const { run } = createTestFollowupRun({ ...model });
  const operatorAuthority = createTestOperatorAuthority({ profileId: "proof", scopes: [] });
  const maintenance = createSessionMaintenanceFollowup({
    run,
    ...model,
    sessionEntry: { sessionId: "maintenance-authority", updatedAt: 1 },
    sessionKey: "agent:main:maintenance-authority",
    cfg: run.config,
    auth: {},
    operatorAuthority,
  });
  expect(maintenance.operatorAuthority).toBe(operatorAuthority);
});

it.each([
  { chat: "long", totalTokens: 170_000, effects: ["notes", "summary"] },
  { chat: "below the threshold", totalTokens: 169_999, effects: ["notes"] },
  {
    chat: "larger configured reserve",
    totalTokens: 160_000,
    settings: { reserveTokens: 40_000 },
    effects: ["notes", "summary"],
  },
  {
    chat: "compaction turned off by the agent",
    totalTokens: 170_000,
    settings: { enabled: false },
    effects: ["notes"],
  },
  {
    chat: "disabled context engine still named",
    totalTokens: 170_000,
    engine: { enabled: false },
    effects: ["notes", "summary"],
  },
  {
    chat: "active context engine",
    totalTokens: 170_000,
    engine: { enabled: true },
    effects: ["notes"],
  },
  { chat: "sub-agent", totalTokens: 170_000, key: "subagent:worker", effects: ["notes"] },
  { chat: "cron run", totalTokens: 170_000, key: "cron:job:run:one", effects: ["notes"] },
])(
  "saves notes and then summarizes after a reply ($chat)",
  ({ chat, totalTokens, key, settings, engine, effects }) =>
    withOpenClawTestState({ label: "maintenance-summary" }, async ({ env }) => {
      const { scope, request } = await setup(
        env,
        `maintenance-summary-${chat}`,
        { totalTokens, totalTokensFresh: true, totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION },
        `agent:main:${key ?? "main"}`,
      );
      const agentDir = path.dirname(scope.storePath);
      await fs.writeFile(
        path.join(agentDir, "settings.json"),
        JSON.stringify({ compaction: settings ?? {} }),
      );
      request.followupRun.run.agentDir = agentDir;
      if (engine) {
        request.prepared.cfg = {
          plugins: { slots: { contextEngine: "custom" }, entries: { custom: engine } },
        };
      }
      const seen: string[] = [];
      compact.mockReset();
      memory.runMemoryFlushIfNeeded.mockImplementationOnce(async () => {
        seen.push("notes");
        return {};
      });
      compact.mockImplementationOnce(async () => {
        seen.push("summary");
        return { ok: true, compacted: false, reason: "nothing to compact" };
      });
      withPluginRuntimeGatewayRequestScope(
        { pluginRegistry: createEmptyPluginRegistry(), isWebchatConnect: () => false },
        () => scheduleSessionMaintenance(request),
      );
      await waitForSessionMaintenance(scope.sessionKey);
      expect(seen).toEqual(effects);
      expect(memory.runMemoryFlushIfNeeded).toHaveBeenCalledWith(
        expect.objectContaining({ compactionPlanned: effects.includes("summary") }),
      );
    }),
);

it("does not try a refused summary again until the chat has grown", () =>
  withOpenClawTestState({ label: "maintenance-refused" }, async ({ env }) => {
    compact.mockReset();
    compact.mockResolvedValue({
      ok: true,
      compacted: false,
      reason: "Nothing to compact (session too small)",
    });
    const attempts: number[] = [];
    for (const [totalTokens, keepRecentTokens] of [
      [170_000, 20_000],
      [171_000, 20_000],
      [179_999, 20_000],
      [180_000, 20_000],
      [181_000, 20_000],
      [181_000, 5_000],
    ] as const) {
      const { scope, request } = await setup(env, "maintenance-refused", {
        totalTokens,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      });
      request.prepared.cfg = { agents: { defaults: { compaction: { keepRecentTokens } } } };
      withPluginRuntimeGatewayRequestScope(
        { pluginRegistry: createEmptyPluginRegistry(), isWebchatConnect: () => false },
        () => scheduleSessionMaintenance(request),
      );
      await waitForSessionMaintenance(scope.sessionKey);
      attempts.push(compact.mock.calls.length);
    }
    expect(attempts).toEqual([1, 1, 1, 2, 2, 3]);
  }));
