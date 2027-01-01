import { expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import * as subagentRegistry from "../agents/subagents/registry/subagent-registry-read.js";
import { persistRegistryFixture } from "../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { clearSubagentRunsReadCacheForTest } from "../agents/subagents/registry/subagent-registry-state.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { revokePluginRecord } from "../plugins/registry-lifecycle.js";
import { createOwnershipRegistry } from "../plugins/registry-ownership.test-support.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import { createRequestGatewayMethodRegistry } from "./server-methods.js";
import { createGatewaySubagentRuntime } from "./server-plugin-subagent-runtime.js";
import { createGatewayRequestContext } from "./server-request-context.js";
import { makeContextParams } from "./server-request-context.test-support.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import {
  seedProjectionRow,
  withSessionRowProjectionState,
} from "./session-row-projection.test-support.js";
import { roleClient, rolePolicyConfig } from "./session-sharing.test-utils.js";

it("resolves only the owned task's exact incarnation, including retained finished executions", async () => {
  await withSessionRowProjectionState(
    async (create, state, cleanup) => {
      const cfg = rolePolicyConfig();
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const owner = roleClient("none", "run-owner");
      const profile = owner.authenticatedUserProfile;
      expect.assert(profile);
      const row = seedProjectionRow("worker", {
        lifecycleRevision: "revision",
        pluginOwnerId: "worker-plugin",
        visibility: "draft",
        createdActor: { type: "human", source: "profile", id: profile.profileId },
      });
      const context = createGatewayRequestContext(makeContextParams());
      context.getRuntimeConfig = () => cfg;
      context.getGatewayMethodRegistry = () => createRequestGatewayMethodRegistry();
      const projection = await create({ cfg, modelCatalog: [], context });
      bindSessionRowProjection(context, () => projection);
      const subagent = createGatewaySubagentRuntime(() => context);
      const { builder, createApi } = createOwnershipRegistry(
        createPluginRuntime({ subagent }),
        cfg,
      );
      const { api, record } = createApi("worker-plugin");
      const lookup = api.runtime.subagent.getCurrentExecution;
      const foreign = createApi("other-plugin").api.runtime.subagent.getCurrentExecution;
      expect.assert(lookup);
      expect.assert(foreign);
      const params = {
        sessionKey: row.scope.sessionKey,
        sessionId: row.scope.sessionId,
        lifecycleRevision: "revision",
        taskRunId: "original",
      };
      const unavailable = createOwnershipRegistry(createPluginRuntime(), cfg).createApi(
        "unavailable-plugin",
      ).api;
      expect(await unavailable.runtime.subagent.getCurrentExecution?.(params)).toBeUndefined();
      const read = (input = params, client = owner, get = lookup) =>
        withPluginRuntimeGatewayRequestScope(
          { context, client, isWebchatConnect: () => false },
          () => get(input),
        );
      const resumed = createSubagentRunRecord({
        runId: "resumed",
        taskRunId: "original",
        childSessionKey: row.scope.sessionKey,
        childSessionIdentity: { sessionId: row.scope.sessionId, lifecycleRevision: "revision" },
        generation: 2,
        task: "identical task",
        label: "identical label",
        execution: { status: "terminal", endedAt: 2, outcome: { status: "ok" } },
        completion: { required: false },
        delivery: { status: "not_required" },
      });
      const unrelated = {
        ...resumed,
        runId: "independent",
        taskRunId: "independent",
        generation: 3,
      };
      const persist = () =>
        persistRegistryFixture(
          new Map([
            [resumed.runId, resumed],
            [unrelated.runId, unrelated],
          ]),
        );
      cleanup.defer(() => {
        subagentRuns.clear();
        clearSubagentRunsReadCacheForTest();
      });
      subagentRuns.clear();
      clearSubagentRunsReadCacheForTest();
      persist();
      expect(await read()).toEqual({ runId: "resumed", generation: 2 });
      expect(await read({ ...params, taskRunId: "independent" })).toEqual({
        runId: "independent",
        generation: 3,
      });
      expect(await read({ ...params, taskRunId: "missing" })).toBeNull();
      expect(await read({ ...params, sessionId: "replaced" })).toBeNull();
      expect(await read({ ...params, lifecycleRevision: "replaced" })).toBeNull();
      expect(await read(params, owner, foreign)).toBeNull();
      await expect(read(params, roleClient("none", "nonmember"))).rejects.toThrow();
      const viewer = roleClient("view", "draft-viewer");
      expect(await read(params, viewer)).toBeNull();
      const wrongIdentity = {
        ...params,
        sessionId: "wrong-session",
        lifecycleRevision: "wrong-revision",
        taskRunId: "wrong-task",
      };
      for (const get of [lookup, foreign]) {
        await expect(read(wrongIdentity, viewer, get)).resolves.toBeNull();
        await expect(
          read({ ...wrongIdentity, sessionKey: "agent:main:missing" }, viewer, get),
        ).resolves.toBeNull();
      }
      const storageError = new Error("session storage unavailable");
      const prepare = vi
        .spyOn(projection, "withPreparedExactRows")
        .mockRejectedValueOnce(storageError);
      try {
        await expect(read()).rejects.toBe(storageError);
      } finally {
        prepare.mockRestore();
      }
      const registryRead = vi
        .spyOn(subagentRegistry, "getLatestSubagentRunByChildSessionKey")
        .mockRejectedValue(storageError);
      try {
        await expect(read(params, viewer)).resolves.toBeNull();
        await expect(read()).rejects.toBe(storageError);
      } finally {
        registryRead.mockRestore();
      }
      expect(await subagent.getCurrentExecution?.(params)).toBeNull();
      for (const identity of [
        undefined,
        { sessionId: "previous", lifecycleRevision: "revision" },
        { sessionId: row.scope.sessionId, lifecycleRevision: "previous" },
        { sessionId: row.scope.sessionId },
      ]) {
        resumed.childSessionIdentity = identity;
        persist();
        expect(await read()).toBeNull();
      }
      resumed.childSessionIdentity = {
        sessionId: row.scope.sessionId,
        lifecycleRevision: "revision",
      };
      resumed.generation = undefined;
      persist();
      subagentRuns.clear();
      clearSubagentRunsReadCacheForTest();
      expect(await read()).toEqual({ runId: "resumed", generation: 0 });
      revokePluginRecord(builder.registry, record);
      expect(() => read()).toThrow("runtime is no longer active");
    },
    false,
    { scenario: "minimal", env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } },
  );
});
