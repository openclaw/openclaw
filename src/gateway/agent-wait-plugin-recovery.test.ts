import { expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import * as publications from "../agents/subagents/registry/subagent-registry-publication.js";
import { getSubagentRunRuntimeKey } from "../agents/subagents/registry/subagent-run-generation.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { setGatewayDedupeEntry } from "./agent-turn/agent-job.js";
import { createInternalAgentTurnFacade } from "./agent-turn/internal-facade.js";
import { createRequestGatewayMethodRegistry, handleGatewayRequest } from "./server-methods.js";
import { createGatewaySubagentRuntime } from "./server-plugin-subagent-runtime.js";
import { createGatewayRequestContext } from "./server-request-context.js";
import { makeContextParams } from "./server-request-context.test-support.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import {
  withSessionRowProjectionState,
  seedProjectionRow,
  appendProjectionMessages,
} from "./session-row-projection.test-support.js";
import * as sharingPolicy from "./session-sharing-policy.js";
import { roleClient, rolePolicyConfig } from "./session-sharing.test-utils.js";

it("protects a restored draft run across public and plugin waits", async () => {
  await withSessionRowProjectionState(async (create, state, cleanup) => {
    const cfg = rolePolicyConfig();
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const owner = roleClient("none", "run-owner");
    const other = roleClient("none", "nonmember");
    const runId = "private-completed-run";
    const profile = owner.authenticatedUserProfile;
    expect.assert(profile);
    const privateRow = seedProjectionRow("private", {
      pluginOwnerId: "worker-plugin",
      lifecycleRevision: "original",
      visibility: "draft",
      createdActor: {
        type: "human",
        source: "profile",
        id: profile.profileId,
      },
      lastRunId: runId,
      status: "done",
      startedAt: 1,
      endedAt: 2,
    });
    await appendProjectionMessages(privateRow.scope, {
      role: "user",
      content: "private",
      timestamp: 1,
      idempotencyKey: runId + ":user",
    });
    const context = createGatewayRequestContext(makeContextParams());
    context.getRuntimeConfig = () => cfg;
    const methodRegistry = createRequestGatewayMethodRegistry();
    context.getGatewayMethodRegistry = () => methodRegistry;
    context.trackExecution = trackAsyncWork;
    context.createAgentTurnFacade = (principal) =>
      createInternalAgentTurnFacade({ ...principal, getContext: () => context });
    const projection = await create({ cfg, modelCatalog: [], context });
    bindSessionRowProjection(context, () => projection);
    const viewer = roleClient("view", "nonmember-viewer");
    const request = async (client: typeof viewer, id: string) => {
      const respond = vi.fn();
      await handleGatewayRequest({
        context,
        client,
        respond,
        isWebchatConnect: () => true,
        req: { type: "req", id: "wait", method: "agent.wait", params: { runId: id, timeoutMs: 0 } },
        methodRegistry,
      });
      return respond;
    };
    expect(await request(owner, runId)).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ status: "ok", endedAt: 2 }),
    );
    for (const id of [runId, "absent-run"]) {
      expect(await request(viewer, id)).toHaveBeenCalledWith(true, {
        runId: id,
        status: "timeout",
      });
    }
    const unavailable = vi
      .spyOn(sharingPolicy, "withSessionSharingTarget")
      .mockRejectedValueOnce(new Error("Session store discovery failed"));
    try {
      expect(await request(viewer, runId)).toHaveBeenCalledWith(true, { runId, status: "timeout" });
    } finally {
      unavailable.mockRestore();
    }
    const runtime = createGatewaySubagentRuntime(() => context);
    const wait = (id: string, client = other, pluginId = "worker-plugin", timeoutMs = 0) =>
      withPluginRuntimeGatewayRequestScope(
        { context, client, pluginId, isWebchatConnect: () => false },
        () => runtime.waitForRun({ runId: id, timeoutMs }),
      );
    expect((await wait(runId)).status).toBe("timeout");
    expect(await wait(runId, owner)).toMatchObject({ status: "ok", endedAt: 2 });
    const wireId = "interrupted-child ";
    const child = createSubagentRunRecord({
      runId: "interrupted-child",
      childSessionKey: privateRow.scope.sessionKey,
      childSessionIdentity: {
        sessionId: privateRow.scope.sessionId,
        lifecycleRevision: "original",
      },
      execution: {
        status: "running",
        pluginLaunch: { pluginId: "worker-plugin", runId: wireId, generation: 1 },
      },
    });
    await appendProjectionMessages(privateRow.scope, {
      role: "user",
      content: "child",
      timestamp: 1,
      idempotencyKey: child.runId + ":user",
    });
    const resumed = {
      ...child,
      runId: "resumed-execution",
      generation: 2,
      execution: {
        ...child.execution,
        status: "terminal" as const,
        endedAt: 3,
        outcome: { status: "ok" as const },
      },
    };
    subagentRuns.set(child.runId, child);
    cleanup.defer(() => {
      subagentRuns.delete(child.runId);
      subagentRuns.delete(resumed.runId);
    });
    const subscribe = publications.subscribeSubagentRunChanges;
    using subscription = vi.spyOn(publications, "subscribeSubagentRunChanges");
    subscription.mockImplementationOnce((phase, listener) => {
      const stop = subscribe(phase, listener);
      queueMicrotask(() => {
        subagentRuns.delete(child.runId);
        subagentRuns.set(resumed.runId, resumed);
        publications.publishSubagentRunChanges(
          [resumed.childSessionKey],
          [child.runId, resumed.runId],
          "persistence",
        );
      });
      return stop;
    });
    expect(await wait(wireId, owner, "worker-plugin", 5_000)).toMatchObject({
      status: "ok",
      endedAt: 3,
    });
    // The same session has a cached turn whose execution was never bound to this launch.
    setGatewayDedupeEntry({
      dedupe: context.dedupe,
      key: `agent:${wireId}`,
      session: { ...privateRow.scope, lifecycleGeneration: getAgentEventLifecycleGeneration() },
      entry: { ts: Date.now(), ok: true, payload: { status: "ok", endedAt: 8 } },
    });
    expect(await wait(wireId, owner)).toMatchObject({ status: "ok", endedAt: 3 });
    expect((await wait(child.runId, owner)).status).toBe("timeout");
    expect((await wait(wireId)).status).toBe("timeout");
    expect((await wait(wireId, owner, "other-plugin")).status).toBe("timeout");
    for (const [pluginOrigin, expected] of [
      ["bundled", "ok"],
      ["config", "timeout"],
    ] as const) {
      const result = await withPluginRuntimeGatewayRequestScope(
        { context, pluginId: "worker-plugin", pluginOrigin, isWebchatConnect: () => false },
        () => runtime.waitForRun({ runId: wireId, timeoutMs: 0 }),
      );
      expect(result.status).toBe(expected);
    }

    const ordinary = seedProjectionRow("ordinary", {
      lifecycleRevision: "existing",
      visibility: "draft",
      createdActor: privateRow.entry.createdActor,
    });
    const live = createSubagentRunRecord({
      runId: "live-child",
      childSessionKey: ordinary.scope.sessionKey,
      childSessionIdentity: { sessionId: ordinary.scope.sessionId, lifecycleRevision: "existing" },
      execution: {
        status: "running",
        pluginLaunch: { pluginId: "worker-plugin", runId: "live-child", generation: 1 },
      },
    });
    subagentRuns.set(live.runId, live);
    cleanup.defer(() => {
      subagentRuns.delete(live.runId);
    });
    setGatewayDedupeEntry({
      dedupe: context.dedupe,
      key: `agent:${live.runId}`,
      session: {
        ...ordinary.scope,
        lifecycleGeneration: getAgentEventLifecycleGeneration(),
        subagentRunOwner: getSubagentRunRuntimeKey(live),
      },
      entry: { ts: 8, ok: true, payload: { status: "ok" } },
    });
    expect(await wait(live.runId, owner)).toMatchObject({ status: "ok", endedAt: 8 });
    expect((await wait(live.runId)).status).toBe("timeout");
  });
});
