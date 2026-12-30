import "../../test-utils/prepare-compiled-subprocesses.js";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { modelDefinition } from "../../agents/model-auth.fixtures.test-support.js";
import {
  applyRemoteModelCatalogUpdate,
  refreshPreparedModelRuntimeSnapshots,
} from "../../agents/prepared-model-runtime.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resetSystemEventsForTest } from "../../infra/system-events.js";
import { prepareRemoteModelCatalogStartupSnapshot } from "../../model-catalog/remote-overlay.js";
import { setRemoteModelCatalogOverlaySourcesForTest } from "../../model-catalog/remote-overlay.test-support.js";
import type { RemoteModelCatalogStoreRow } from "../../model-catalog/remote-store.read.worker.js";
import { PluginInstance } from "../../plugins/plugin-instance.js";
import { createTestPluginRegistry } from "../../plugins/registry-runtime.test-helpers.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { createPluginRecord } from "../../plugins/status.test-helpers.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";

const registryLoader = vi.hoisted(() => ({
  load: undefined as undefined | (() => PluginRegistry),
}));

// mock-isolation: Only inference is synthetic; admission, queue, drain and settlement stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
vi.mock("../../agents/runtime-plugins.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/runtime-plugins.js")>();
  const load = () => {
    if (!registryLoader.load) {
      throw new Error("registry loader not installed");
    }
    return registryLoader.load();
  };
  return {
    ...actual,
    acquireAgentRuntimePluginRegistry: async () => {
      const registry = load();
      return { registry, primaryRegistry: registry };
    },
    loadAgentRuntimePluginRegistryHandle: load,
    loadAgentRuntimePluginRegistryHandleAsync: async () => load(),
  };
});
const model = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../dispatch.js"),
  import("./get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

const thinkingDecisions: PluginInstance[] = [];
registryLoader.load = () => {
  const { registry } = createTestPluginRegistry();
  const record = createPluginRecord({
    id: "fixture-provider",
    status: "loaded",
    providerIds: ["mock-openai"],
  });
  registry.plugins.push(record);
  const instance = new PluginInstance(record.id, { record, registry });
  registry.providers.push({
    pluginId: record.id,
    source: record.source,
    provider: {
      id: "mock-openai",
      label: "Mock OpenAI",
      auth: [],
      resolveThinkingProfile: instance.wrap(() => {
        thinkingDecisions.push(instance);
        return { levels: [{ id: "off" }, { id: "minimal" }], defaultLevel: "minimal" };
      }),
    },
  });
  return registry;
};

function catalogBundle(generatedAt: number): RemoteModelCatalogStoreRow {
  return {
    id: 1,
    source_url: "https://catalog.openclaw.ai/models/v2/catalog.json",
    generated_at: generatedAt,
    min_version: null,
    etag: null,
    last_modified: null,
    checked_at: generatedAt,
    bundle_json: JSON.stringify({
      schemaVersion: 1,
      sourceCommit: "fixture",
      generatedAt,
      providers: { "mock-openai": { models: [{ id: "remote-model", name: "Remote" }] } },
      pricing: {},
    }),
  };
}

it("settles a queued exec completion after its admitted plugin generation retires", async ({
  signal,
}) => {
  await withOpenClawTestState(
    { label: "plugin-generation-retirement", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const config: OpenClawConfig = {
        ...completionConfig(state.workspaceDir),
        models: {
          providers: {
            "mock-openai": {
              api: "openai-responses",
              baseUrl: "http://127.0.0.1:1/v1",
              models: [modelDefinition("gpt-5.6-luna")],
            },
          },
        },
      };
      let stored = catalogBundle(200);
      setRemoteModelCatalogOverlaySourcesForTest({
        bundledGeneratedAt: () => 100,
        readStoredCatalog: () => stored,
      });
      setRuntimeConfigSnapshot(config);
      await state.writeConfig(config);
      openOpenClawStateDatabase();
      await prepareRemoteModelCatalogStartupSnapshot();
      await refreshPreparedModelRuntimeSnapshots(config, {
        gatewayLifecycle: true,
        catalogMode: "static",
      });
      const scope = { agentId: "main", sessionKey: "agent:main:exec-wake" };
      await replaceSessionEntry(scope, {
        sessionId: "exec-wake-session",
        lifecycleRevision: "original",
        updatedAt: Date.now(),
        sessionStartedAt: Date.now(),
        permissionMode: "full",
      });
      const longStarted = createDeferred();
      const finishLong = createDeferred();
      model.mockReset().mockImplementation(async (params) => {
        await admitModelTurn(params);
        if (params.prompt.includes("long-build")) {
          longStarted.resolve();
          await finishLong.promise;
        }
        return { payloads: [{ text: "Noted." }], meta: { durationMs: 1 } };
      });
      const enqueueExecCompletion = async (id: string) =>
        enqueueSessionEventForHost(`Exec ${id} finished.`, {
          ...scope,
          source: "exec",
          contextKey: id,
          sourceTurnId: id,
          expectedTarget: await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey),
          abortSignal: signal,
        });
      try {
        const long = await enqueueExecCompletion("long-build");
        await withinTest(longStarted.promise, signal);
        const queued = await enqueueExecCompletion("short-test");
        await withinTest(queued.accepted, signal);
        const admittedOwners = [...new Set(thinkingDecisions)];
        expect(admittedOwners).toHaveLength(1);
        const [admittedOwner] = admittedOwners;
        stored = catalogBundle(300);
        expect(await applyRemoteModelCatalogUpdate(() => config)).toBe("published");
        expect(admittedOwner?.acceptingCalls).toBe(true);
        finishLong.resolve();
        expect(await withinTest(long.settled, signal)).toMatchObject({ status: "completed" });
        const outcome = await withinTest(queued.settled, signal);

        expect(outcome.terminalOutcome).toEqual({ reason: "completed", status: "ok" });
        expect(outcome).toMatchObject({ status: "completed", executionStarted: true });
        expect(model).toHaveBeenCalledTimes(2);
        expect(model.mock.calls[1]?.[0]).toMatchObject({ thinkLevel: "minimal" });
        const currentOwner = thinkingDecisions.at(-1);
        expect(currentOwner).not.toBe(admittedOwner);
        expect(currentOwner?.acceptingCalls).toBe(true);
        expect({
          accepting: admittedOwner?.acceptingCalls,
          revoked: admittedOwner?.owner?.revoked,
        }).toEqual({ accepting: false, revoked: true });
      } finally {
        finishLong.resolve();
        setRemoteModelCatalogOverlaySourcesForTest();
        await drainGlobalSingletonLifecycleState("restart");
        resetSystemEventsForTest();
        resetGatewayWorkAdmission();
      }
    },
  );
});
