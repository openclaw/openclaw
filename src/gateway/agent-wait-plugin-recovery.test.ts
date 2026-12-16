import { expect, it, vi } from "vitest";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { seedSubagentRunForReadTest } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { appendTranscriptMessages } from "../config/sessions/session-accessor.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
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
      lifecycleRevision: "original",
      pluginOwnerId: "worker-plugin",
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
    const wait = (id: string, client = other, pluginId = "worker-plugin") =>
      withPluginRuntimeGatewayRequestScope(
        { context, client, pluginId, isWebchatConnect: () => false },
        () => runtime.waitForRun({ runId: id, timeoutMs: 0 }),
      );
    const result = await wait(runId);
    const missing = await wait("absent-run");
    expect(missing.status).toBe("timeout");
    expect(result.status).toBe(missing.status);
    expect((await wait(runId, owner)).status, "plugin wait for a saved success").toBe("timeout");

    const interrupted = "interrupted-child";
    const wireId = " " + interrupted + " ";
    const steerId = interrupted + "\t";
    const input = (id: string, now: number, steerTargetRunId?: string) => ({
      now,
      message: {
        role: "user",
        content: "task",
        timestamp: now,
        idempotencyKey: id + ":user",
        ...(steerTargetRunId && { __openclaw: { steerTargetRunId } }),
      },
    });
    await appendTranscriptMessages(privateRow.scope, {
      messages: [
        input(interrupted, 1),
        input(wireId, 2),
        input(steerId, 3, interrupted),
        ...Array.from({ length: 65 }, (_, index) => ({
          now: index + 4,
          message: { role: "user", content: "later input", timestamp: index + 4 },
        })),
      ],
    });
    const seedChild = (startedByPluginId?: string) =>
      seedSubagentRunForReadTest({
        createdAt: 2,
        runId: interrupted,
        childSessionKey: privateRow.scope.sessionKey,
        childSessionIdentity: {
          sessionId: privateRow.scope.sessionId,
          lifecycleRevision: "original",
        },
        label: "plugin:worker-plugin",
        endedReason: "gateway-restart",
        execution: {
          status: "terminal",
          endedAt: 3,
          outcome: { status: "error" },
          startedByPluginId,
        },
      });
    cleanup.defer(() => {
      subagentRuns.delete(interrupted);
    });
    seedChild();
    expect((await wait(wireId, owner)).status, "label without an execution owner").toBe("timeout");
    seedChild("worker-plugin");
    expect((await wait(wireId)).status).toBe("timeout");
    expect((await wait(wireId, owner, "other-plugin")).status).toBe("timeout");
    expect((await wait(interrupted, owner)).status).toBe("timeout");
    expect((await wait(wireId.trimStart(), owner)).status).toBe("timeout");
    expect((await wait(steerId, owner)).status).toBe("timeout");
    expect(await wait(wireId, owner), "original launch after a steer").toMatchObject({
      status: "error",
      endedAt: 3,
    });
    await expect(
      appendTranscriptMessages(privateRow.scope, { messages: [input(wireId.trimStart(), 3)] }),
    ).rejects.toThrow("conflicts with the admitted message");

    await appendTranscriptMessages(privateRow.scope, { messages: [input(wireId + " ", 3)] });
    expect((await wait(wireId, owner)).status).toBe("timeout");
  });
});
