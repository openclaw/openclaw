import { writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { createAgentRuntimeMetadataPluginIdScope } from "./harness/runtime-plugin-load-plan.js";
import * as fixtures from "./isolated-completion.test-support.js";
import { acquirePreparedModelRuntimeSnapshotInvocation } from "./prepared-model-runtime.resources.js";
import type { PreparedModelRuntimeInput } from "./prepared-model-runtime.types.js";

const { prepareWorkspacePluginRegistries } =
  await import("./prepared-model-runtime.inbound-registry.js");
const { loadPluginMetadataSnapshot } = await import("../plugins/plugin-metadata-snapshot.js");
const {
  writePlugin,
  useNoBundledPlugins,
  resetPluginLoaderTestStateForTest,
  cleanupPluginLoaderFixturesForTest,
} = await import("../plugins/loader.test-fixtures.js");
const { clearActivePluginRegistry, disposePluginRegistryInstances } =
  await import("../plugins/runtime.js");

const contextEvaluation = Symbol.for("openclaw.test.isolatedContextEvaluation");
const { resolveIsolatedCompletionRuntime } = await import("./isolated-completion-route.js");
const mocks = fixtures.isolatedCompletionMocks;

beforeEach(fixtures.resetIsolatedCompletionTestState);
afterEach(async () => {
  await clearActivePluginRegistry();
  resetPluginLoaderTestStateForTest();
  Reflect.deleteProperty(globalThis, contextEvaluation);
});
afterAll(cleanupPluginLoaderFixturesForTest);

function writeManifest(plugin: ReturnType<typeof writePlugin>, metadata: object) {
  const manifest = { id: plugin.id, ...metadata, configSchema: { type: "object" } };
  writeFileSync(path.join(plugin.dir, "openclaw.plugin.json"), JSON.stringify(manifest));
}

function unloadedPlugin(id: string) {
  return writePlugin({
    id,
    body: `globalThis[Symbol.for("openclaw.test.isolatedContextEvaluation")] = true;
      throw new Error("Prompt-only inference must not load ${id}");`,
  });
}

function useHarness(text: string) {
  const assistant = fixtures.isolatedAssistant([{ type: "text", text }]);
  fixtures.registerIsolatedHarness({
    runIsolatedCompletionV2: async () => ({ assistant }),
  });
}

it.each([false, true])(
  "keeps isolated loading narrow with model-request policy opted in: %s",
  async (allowModelRequest) => {
    useNoBundledPlugins();
    const engine = unloadedPlugin("expensive-engine");
    writeFileSync(path.join(engine.dir, "unused-runtime-data.bin"), Buffer.alloc(1024 * 1024));
    const memory = unloadedPlugin("expensive-memory");
    writeManifest(memory, { kind: "memory" });
    const provider = writePlugin({
      id: "openai",
      registration: 'api.registerProvider({ id: "openai", label: "Fixture", auth: [] });',
    });
    writeManifest(provider, { providers: ["openai"] });
    const harness = writePlugin({
      id: "codex",
      registration: `api.registerAgentHarness({ id: "codex", label: "Fixture",
      supports: () => ({ supported: true }), runAttempt: async () => {} });`,
    });
    writeManifest(harness, { activation: { onAgentHarnesses: ["codex"] } });
    const policy = writePlugin({
      id: "request-policy",
      registration: 'api.on("before_model_request", () => ({ payload: { input: "screened" } }));',
    });
    const config = {
      plugins: {
        allow: [engine.id, memory.id, provider.id, harness.id, policy.id],
        load: { paths: [engine.file, memory.file, provider.file, harness.file, policy.file] },
        slots: { contextEngine: engine.id, memory: memory.id },
        entries: {
          [engine.id]: { enabled: true },
          [memory.id]: { enabled: true },
          [policy.id]: {
            enabled: true,
            hooks: { allowModelRequest, allowConversationAccess: true },
          },
        },
      },
    };
    const metadata = loadPluginMetadataSnapshot({
      config,
      workspaceDir: provider.dir,
      pluginIdScope: createAgentRuntimeMetadataPluginIdScope({
        config,
        workspaceDir: provider.dir,
        selections: [{ provider: "openai", modelId: "fixture-model", runtime: "codex" }],
      }),
    });
    mocks.acquireAgentRunPreparedModelRuntime.mockImplementationOnce(async (input, options) => {
      const preparedInput: PreparedModelRuntimeInput = {
        ...input,
        workspaceDir: provider.dir,
        runtimePluginSelections: options.deriveRuntimePluginSelections({
          config,
          metadataSnapshot: metadata,
        }),
      };
      const { runtimePluginRegistry: registry } = await prepareWorkspacePluginRegistries(
        preparedInput,
        metadata,
        () => {},
      );
      expect(
        registry?.plugins
          .filter((record) => record.status === "loaded")
          .map((record) => record.id)
          .toSorted(),
      ).toEqual(allowModelRequest ? ["codex", "openai", policy.id] : ["codex", "openai"]);
      expect(registry?.contextEngines.size).toBe(0);
      const invocation = acquirePreparedModelRuntimeSnapshotInvocation({
        pluginRegistry: registry,
      });
      return {
        snapshot: {
          ...fixtures.preparedModelRuntime,
          config,
          metadataSnapshot: metadata,
          pluginRegistry: registry,
        },
        run: <T>(run: () => T): T => invocation.run(run),
        [Symbol.asyncDispose]: async () => {
          try {
            await invocation.release();
          } finally {
            if (registry) {
              await disposePluginRegistryInstances(registry);
            }
          }
        },
      };
    });
    fixtures.registerIsolatedHarness({
      runIsolatedCompletionV2: async () => {
        const runner = ensureGlobalHookRunner();
        expect(runner.hasHooks("before_model_request")).toBe(allowModelRequest);
        if (allowModelRequest) {
          await expect(
            runner.runBeforeModelRequest(
              {
                runtime: "embedded",
                requestKind: "turn",
                provider: "openai",
                model: "fixture-model",
                messages: [],
                payload: { input: "original" },
              },
              {},
            ),
          ).resolves.toEqual({ payload: { input: "screened" } });
        }
        return {
          assistant: fixtures.isolatedAssistant([{ type: "text", text: "Gateway log rotation" }]),
        };
      },
    });
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      await expect(
        fixtures.runIsolatedCompletion({ ...fixtures.isolatedRequest(), config }),
      ).resolves.toMatchObject({
        text: "Gateway log rotation",
      });
      expect(Reflect.get(globalThis, contextEvaluation)).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  },
);

it("reports the CLI owner the run dispatches to", async () => {
  mocks.resolveEmbeddedCliBackendDispatchEligibility.mockReturnValue({ provider: "claude-cli" });
  mocks.runCliAgent.mockResolvedValue({
    payloads: [{ text: "Utility result" }],
  });
  useHarness("done");
  const request = fixtures.isolatedRequest({
    provider: "anthropic",
    model: "claude-test",
    agentHarnessRuntimeOverride: undefined,
  });
  const status = await resolveIsolatedCompletionRuntime(request);
  const run = await fixtures.runIsolatedCompletion(request);
  expect(run.owner).toEqual({ kind: "cli", id: "claude-cli" });
  expect(status).toEqual({ kind: "cli", id: "claude-cli" });
});
