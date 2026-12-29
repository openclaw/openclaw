import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDoctorPluginMetadataSnapshotScope } from "../commands/doctor/shared/plugin-metadata-snapshot-scope.js";
import { captureRuntimeConfig } from "../config/runtime-source-projection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { recordDeferredPluginMigrations } from "../infra/deferred-plugin-migrations.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { loggingState } from "../logging/state.js";
import { withPluginLoadDiagnostics } from "../plugins/load-diagnostics.js";
import { createPluginCache, getPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";

type ResolveModel = typeof import("../agents/embedded-agent-runner/model.js").resolveModelAsync;

const resolveModelAsync = vi.hoisted(() => vi.fn());
const acquirePluginRegistryForInspection = vi.hoisted(() => vi.fn());
vi.mock("../plugins/loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/loader.js")>()),
  acquirePluginRegistryForInspection,
}));
vi.mock("../agents/embedded-agent-runner/model.js", () => ({ resolveModelAsync }));
const { prepareDoctorToolSchemaFrames } = await import("./doctor-tool-schema-frames.js");
const { showDoctorHealthSummary } = await import("./doctor-health-contribution.js");
const realModel = () =>
  vi.importActual<typeof import("../agents/embedded-agent-runner/model.js")>(
    "../agents/embedded-agent-runner/model.js",
  );
function model(id: string, contextWindow = 32000) {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 4096,
  };
}

beforeEach(() => {
  resolveModelAsync.mockReset();
});
afterEach(() => clearPluginMetadataLifecycleCaches());

it.each([false, true])(
  "resolves configured aliases for standalone frames (agent override: %s)",
  async (agentOverride) => {
    await withOpenClawTestState({}, async (state) => {
      const models = { "google/gemini-2.5-pro": { alias: "gem" } };
      const cfg: OpenClawConfig = {
        agents: agentOverride
          ? { defaults: { model: "openai/gpt-4.1" }, entries: { worker: { model: "gem", models } } }
          : { defaults: { model: "gem", models } },
      };
      resolveModelAsync.mockImplementation(async (provider: string, id: string) => ({
        model: { ...model(id), provider, api: "google-generative-ai" },
      }));
      const result = await prepareDoctorToolSchemaFrames(cfg, { mode: "doctor", env: state.env });
      expect(result.findings).toEqual([]);
      expect(result.frames).toEqual([
        expect.objectContaining({
          agentId: agentOverride ? "worker" : "main",
          modelRef: { provider: "google", model: "gemini-2.5-pro" },
        }),
      ]);
    });
  },
);

it("retains the selected alias's runtime metadata instead of normalizing it again", async () => {
  await withOpenClawTestState({}, async (state) => {
    const real = await realModel();
    const provider = "doctor-selected";
    const metadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: provider,
          providers: [provider],
          modelIdNormalization: {
            providers: { [provider]: { aliases: { entry: "middle", middle: "final" } } },
          },
        },
      ],
    });
    const stores = real.createEmptyAgentDiscoveryStores();
    stores.modelRegistry.registerProvider(provider, {
      api: "openai-completions",
      baseUrl: "https://doctor-selected.example/v1",
      models: [model("middle"), model("final", 4096)],
    });
    resolveModelAsync.mockImplementation(
      async (...args: Parameters<typeof real.resolveModelAsync>) =>
        real.resolveModelAsync(args[0], args[1], args[2], args[3], {
          ...args[4],
          ...stores,
          skipProviderRuntimeHooks: true,
        }),
    );
    const cfg: OpenClawConfig = { agents: { defaults: { model: `${provider}/entry` } } };
    const result = await withPluginRuntimeGenerationScope({ metadataSnapshot }, () =>
      prepareDoctorToolSchemaFrames(cfg, { mode: "doctor", env: state.env }),
    );
    expect(result.findings).toEqual([]);
    expect(result.frames).toHaveLength(1);
    expect(result.frames[0]).toMatchObject({
      modelRef: { provider, model: "middle" },
      model: { id: "middle", api: "openai-completions", contextWindow: 32000 },
    });
  });
});

it.each([
  { agents: 200, providers: ["doctor-shared"], reenter: false },
  { agents: 2, providers: ["doctor-alpha", "doctor-beta"], reenter: false },
  { agents: 2, providers: ["doctor-shared"], reenter: true },
])(
  "bounds provider registrations and config captures for $agents agents (reentry: $reenter)",
  async ({ agents, providers, reenter }) => {
    await withOpenClawTestState(
      { env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const real = await realModel();
        const stores = real.createEmptyAgentDiscoveryStores();
        const { resolveProviderRuntimePlugin } =
          await import("../plugins/provider-hook-runtime.js");
        const event = `doctor-frame-registration:${state.root}`;
        const registrations = new Map<string, number>();
        const onRegistration = (provider: string, config: OpenClawConfig) => {
          registrations.set(provider, (registrations.get(provider) ?? 0) + 1);
          if (reenter) {
            resolveProviderRuntimePlugin({
              provider,
              config,
              workspaceDir: state.path("workspace0"),
              env: state.env,
            });
          }
        };
        const paths: string[] = [];
        for (const provider of providers) {
          paths.push(
            await state.writeText(
              `plugins/${provider}/index.cjs`,
              `module.exports = { id: ${JSON.stringify(provider)}, register(api) {
              process.emit(${JSON.stringify(event)}, ${JSON.stringify(provider)}, api.config);
              api.registerProvider({ id: ${JSON.stringify(provider)}, label: "Doctor fixture", auth: [],
                normalizeResolvedModel: ({ model, workspaceDir }) => ({
                  ...model, name: ${JSON.stringify(provider)} + ":" + workspaceDir,
                  contextWindow: 64000
                }) });
            } };`,
            ),
          );
          await state.writeJson(`plugins/${provider}/openclaw.plugin.json`, {
            id: provider,
            providers: [provider],
            configSchema: { type: "object", additionalProperties: false },
          });
          stores.modelRegistry.registerProvider(provider, {
            api: "openai-completions",
            baseUrl: "https://doctor-fixture.example/v1",
            models: [model("selected")],
          });
        }
        const cfg = captureRuntimeConfig({
          agents: {
            ownership: "explicit",
            defaults: { systemAgent: { agentId: "agent0" } },
            entries: Object.fromEntries(
              Array.from({ length: agents }, (_, index) => [
                `agent${index}`,
                {
                  workspace: state.path(`workspace${index}`),
                  model: `${providers[index % providers.length]}/selected`,
                },
              ]),
            ),
          },
          plugins: { allow: providers, load: { paths }, slots: { memory: "none" } },
        });
        let peakRetainedInstances = 0;
        resolveModelAsync.mockImplementation(
          async (...args: Parameters<typeof real.resolveModelAsync>) => {
            const result = await real.resolveModelAsync(args[0], args[1], args[2], args[3], {
              ...args[4],
              ...stores,
            });
            peakRetainedInstances = Math.max(
              peakRetainedInstances,
              getPluginCache().instances.size,
            );
            return result;
          },
        );
        await using cache = createPluginCache();
        await withPluginCache(cache, async () => {
          const baseSnapshot = loadPluginMetadataSnapshot({ config: cfg, env: state.env });
          const scope = createDoctorPluginMetadataSnapshotScope({
            getBaseSnapshot: () => baseSnapshot,
            env: state.env,
          });
          let captures = 0;
          const clone = globalThis.structuredClone;
          globalThis.structuredClone = (value, options) => {
            if (value && typeof value === "object" && Object.hasOwn(value, "agents")) {
              captures++;
            }
            return clone(value, options);
          };
          process.on(event, onRegistration);
          try {
            const result = await prepareDoctorToolSchemaFrames(cfg, {
              mode: "doctor",
              env: state.env,
              runWithPluginMetadataSnapshot: scope.run,
            });
            expect(result.findings).toEqual([]);
            expect(result.frames).toHaveLength(agents);
            for (const frame of result.frames) {
              expect(frame.model).toMatchObject({
                name: `${frame.modelRef.provider}:${frame.workspaceDir}`,
                contextWindow: 64000,
              });
            }
            expect(registrations).toEqual(new Map(providers.map((provider) => [provider, 1])));
            expect(peakRetainedInstances).toBe(providers.length);
            expect(captures).toBeLessThanOrEqual(providers.length * 2);
          } finally {
            globalThis.structuredClone = clone;
            process.off(event, onRegistration);
          }
        });
      },
    );
  },
);

it.each([
  { name: "a serving harness", deferred: true },
  { name: "an explicit runtime", runtime: "foo", providerId: false, deferred: true },
  { name: "another explicit runtime", runtime: "openclaw", deferred: false },
  { name: "a required worker profile", requiredProfile: true, deferred: false },
  { name: "a harness that rejects the selection", supported: false, deferred: false },
  { name: "no provider ownership", providerId: false, deferred: false },
  { name: "a disabled plugin", enabled: false, deferred: false },
  { name: "an explicit-only harness in automatic mode", explicitOnly: true, deferred: false },
  {
    name: "an explicit-only harness chosen by name",
    explicitOnly: true,
    runtime: "foo",
    deferred: true,
  },
])("classifies a harness model miss with $name", async (scenario) => {
  await withOpenClawTestState({}, async (state) => {
    const { runtime, deferred } = scenario;
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          model: "foo/bar",
          models: { "foo/bar": runtime ? { agentRuntime: { id: runtime } } : {} },
        },
      },
      plugins: { entries: { foo: { enabled: scenario.enabled ?? true } } },
      ...(scenario.requiredProfile ? { cloudWorkers: { requiredProfile: "foo" } } : {}),
    };
    const metadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "foo",
          activation: {
            onAgentHarnesses: ["foo"],
            ...((scenario.providerId ?? true) ? { agentHarnessesUseProviderId: true } : {}),
          },
        },
      ],
    });
    resolveModelAsync.mockResolvedValue({ error: "Unknown model: foo/bar" });
    const release = vi.fn(async () => {});
    acquirePluginRegistryForInspection.mockReset().mockResolvedValue({
      registry: {
        plugins: [],
        diagnostics: [],
        agentHarnesses: [
          {
            harness: {
              id: "foo",
              ...(scenario.explicitOnly ? { autoSelection: { providerIds: [] } } : {}),
              supports: () => ({ supported: scenario.supported ?? true }),
            },
          },
        ],
      },
      release,
    });

    const result = await withPluginRuntimeGenerationScope({ metadataSnapshot }, () =>
      prepareDoctorToolSchemaFrames(cfg, { mode: "fix", env: state.env }),
    );

    expect(result.frames).toEqual([]);
    expect(result.findings).toEqual([
      expect.objectContaining({
        errorCode: deferred ? "harness-model-deferred" : "model-context-unavailable",
        severity: deferred ? "info" : "warning",
        path: "agents.main.model",
      }),
    ]);
    expect(release).toHaveBeenCalledTimes(acquirePluginRegistryForInspection.mock.calls.length);
  });
});

it.each([
  { name: "shares one registration", failure: undefined },
  { name: "keeps model warnings when loading fails", failure: "load" },
  { name: "reports a cleanup failure separately", failure: "release" },
])("$name across agents with the same harness scope", async ({ failure }) => {
  await withOpenClawTestState({}, async (state) => {
    const workspace = state.path("workspace");
    const cfg: OpenClawConfig = {
      agents: {
        defaults: { model: "foo/bar", workspace },
        entries: { one: { workspace }, two: { workspace } },
      },
      plugins: { entries: { foo: { enabled: true } } },
    };
    const metadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "foo",
          activation: { onAgentHarnesses: ["foo"], agentHarnessesUseProviderId: true },
        },
      ],
    });
    resolveModelAsync.mockResolvedValue({ error: "Unknown model: foo/bar" });
    const release = vi.fn(async () => {
      if (failure === "release") {
        throw new Error("foo cleanup failed");
      }
    });
    acquirePluginRegistryForInspection.mockReset().mockImplementation(async () => {
      if (failure === "load") {
        throw new Error("foo load failed");
      }
      return {
        registry: {
          plugins: [],
          diagnostics: [],
          agentHarnesses: [{ harness: { id: "foo", supports: () => ({ supported: true }) } }],
        },
        release,
      };
    });

    const { findings } = await withPluginRuntimeGenerationScope({ metadataSnapshot }, () =>
      prepareDoctorToolSchemaFrames(cfg, { mode: "fix", env: state.env }),
    );

    expect(acquirePluginRegistryForInspection).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(failure === "load" ? 0 : 1);
    for (const agentId of ["one", "two"]) {
      expect(findings).toContainEqual(
        expect.objectContaining({
          path: `agents.${agentId}.model`,
          errorCode: failure === "load" ? "model-context-unavailable" : "harness-model-deferred",
          ...(failure === "load" ? { requirement: "Unknown model: foo/bar" } : {}),
        }),
      );
    }
    if (failure) {
      expect(findings).toContainEqual(
        expect.objectContaining({
          requirement: `foo ${failure === "load" ? "load" : "cleanup"} failed`,
        }),
      );
    }
  });
});
it.each([
  { name: "shares one registration", failure: undefined, body: undefined },
  {
    name: "prints a thrown registration error",
    failure: "foo registration failed",
    body: 'throw new Error("foo registration failed");',
  },
  {
    name: "prints a rejected harness registration",
    failure: 'agent harness "foo" registration missing required runtime methods',
    body: 'api.registerAgentHarness({ id: "foo", label: "Foo", supports: () => ({ supported: true }) });',
  },
  {
    name: "prints recovery steps for an unfinished upgrade",
    failure: 'Run "openclaw doctor --fix" to retry the upgrade.',
    body: undefined,
    held: true,
  },
])(
  "$name for a real harness plugin across separate workspaces",
  async ({ failure, body, held }) => {
    await withOpenClawTestState(
      { env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const actual =
          await vi.importActual<typeof import("../plugins/loader.js")>("../plugins/loader.js");
        acquirePluginRegistryForInspection
          .mockReset()
          .mockImplementation(actual.acquirePluginRegistryForInspection);
        resolveModelAsync.mockResolvedValue({ error: "Unknown model: foo/bar" });
        const event = `doctor-harness-registration:${state.root}`;
        const register =
          body ??
          `api.registerAgentHarness({ id: "foo", label: "Foo",
            supports: () => ({ supported: true }), runAttempt: async () => ({}) });`;
        const path = await state.writeText(
          "plugins/foo/index.cjs",
          `module.exports = { id: "foo", register(api) {
          process.emit(${JSON.stringify(event)});
          ${register}
        } };`,
        );
        await state.writeJson("plugins/foo/openclaw.plugin.json", {
          id: "foo",
          activation: { onAgentHarnesses: ["foo"], agentHarnessesUseProviderId: true },
          configSchema: { type: "object", additionalProperties: false },
        });
        const cfg: OpenClawConfig = {
          agents: {
            defaults: { model: "foo/bar" },
            entries: {
              one: { workspace: state.path("one") },
              two: { workspace: state.path("two") },
            },
          },
          plugins: { allow: ["foo"], load: { paths: [path] }, slots: { memory: "none" } },
        };
        if (held) {
          await recordDeferredPluginMigrations({
            pending: [
              {
                pluginId: "foo",
                reason: "Fixture upgrade.",
                command: "openclaw doctor --fix",
                requiresStateMigration: true,
              },
            ],
          });
        }
        let registrations = 0;
        const count = () => {
          registrations++;
        };
        process.on(event, count);
        const lines: string[] = [];
        const log = (line: unknown) => lines.push(String(line));
        const rawConsole = loggingState.rawConsole;
        setLoggerOverride({ level: "info", consoleLevel: "info", file: state.path("doctor.log") });
        loggingState.rawConsole = { log, info: log, warn: log, error: log };
        try {
          const { findings, loadDiagnostics } = await withPluginLoadDiagnostics(
            async (observed) => ({
              ...(await prepareDoctorToolSchemaFrames(cfg, { mode: "fix", env: state.env })),
              loadDiagnostics: observed,
            }),
          );
          if (failure) {
            showDoctorHealthSummary({
              runtime: { log, error: log, exit: () => {} },
              healthFindings: [...findings],
            });
            const output = lines.join("\n");
            expect(output.split(failure)).toHaveLength(2);
            expect(output).not.toContain("registration error");
            expect(output).toContain("could not prepare its selected model context");
            // Doctor exits nonzero for collected load errors; a model check must not add any.
            expect(loadDiagnostics).toEqual([]);
          } else {
            expect(findings.map((finding) => finding.errorCode)).toEqual([
              "harness-model-deferred",
              "harness-model-deferred",
            ]);
            expect(registrations).toBe(1);
          }
        } finally {
          process.off(event, count);
          loggingState.rawConsole = rawConsole;
          setLoggerOverride(null);
          resetLogger();
        }
      },
    );
  },
);

it("records deferred model preparation and continues with a healthy agent", async () => {
  await withOpenClawTestState({}, async (state) => {
    resolveModelAsync.mockImplementation(async (...args: Parameters<ResolveModel>) => {
      const [, id] = args;
      const options = args[4];
      if (id === "deferred") {
        if (!options?.deferProviderDynamicModelPreparation) {
          throw new Error("live provider preparation must not start");
        }
        return {
          error: "provider dynamic model preparation is deferred",
          deferred: "provider-dynamic-model",
        };
      }
      return {
        model: {
          id,
          name: id,
          provider: "fixture",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:1/v1",
          contextWindow: 32000,
        },
      };
    });
    const cfg: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "alpha" } },
        entries: {
          alpha: { workspace: state.path("alpha"), model: "fixture/deferred" },
          beta: { workspace: state.path("beta"), model: "fixture/available" },
        },
      },
    };
    const result = await prepareDoctorToolSchemaFrames(cfg, { mode: "doctor", env: state.env });
    expect(result.findings).toEqual([
      expect.objectContaining({
        severity: "warning",
        path: "agents.alpha.model",
        requirement: "provider dynamic model preparation is deferred",
      }),
    ]);
    expect(result.frames.map((frame) => frame.agentId)).toEqual(["beta"]);
  });
});
