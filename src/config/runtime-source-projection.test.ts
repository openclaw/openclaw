import fs from "node:fs";
import { setCurrentManifestModelIdNormalizationPolicies } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { afterEach, expect, it, vi } from "vitest";
import { resolvePluginActivationSourceConfig } from "../plugins/activation-source-config.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import { applyModelDefaults } from "./defaults.js";
import {
  retainLegacyDefaultAgentId,
  tryGetLegacyDefaultAgentId,
} from "./legacy.default-agent-owner.js";
import { materializeRuntimeConfig } from "./materialize.js";
import {
  createConfigResolutionFacts,
  getConfigResolutionFacts,
  getResolvedConfigEnvSecretRef,
  setConfigResolutionFacts,
} from "./resolution-facts.js";
import { captureRuntimeConfigWithSource } from "./runtime-config-capture-state.js";
import {
  clearRuntimeConfigSnapshot,
  createRuntimeConfigReader as createReader,
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot as setSnapshot,
} from "./runtime-snapshot.js";
import {
  captureRuntimeConfig as capture,
  projectConfigOntoRuntimeSourceSnapshot as projectSource,
} from "./runtime-source-projection.js";
import { projectSetupConfigChanges } from "./source-value-projection.js";
import type { ModelDefinitionConfig, ModelProviderConfig, OpenClawConfig } from "./types.js";

afterEach(() => resetConfigRuntimeState());

const tokenPath = "gateway.auth.token";
const tokenRef = new Map([[tokenPath, "GATEWAY_TOKEN"]]);

it("keeps publication captures independent of the standalone immutable capture memo", () => {
  const source = freezeJsonSnapshot({ gateway: { port: 19001 } });
  const standalone = capture(source);
  const publication = captureRuntimeConfigWithSource(source, source);
  expect(publication).not.toBe(standalone);
  expect(captureRuntimeConfigWithSource(source, source)).not.toBe(publication);
  expect(capture(source)).toBe(standalone);
  setSnapshot(source, source);
  expect(capture(source)).not.toBe(standalone);
  expect(capture(source)).toBe(capture(source));
  expect(projectSource(publication)).toBe(publication);
});

it("reuses an unchanged immutable publication capture but replaces rebound provenance", () => {
  const config = freezeJsonSnapshot({ gateway: { port: 19001 } });
  setSnapshot(config, config);
  const first = capture(config);
  setSnapshot(config, config);
  expect(capture(config)).toBe(first);
  setConfigResolutionFacts(config, createConfigResolutionFacts([]));
  setSnapshot(config, config);
  expect(capture(config)).not.toBe(first);
  expect(getConfigResolutionFacts(first)).toBeNull();
});

it("still captures mutable descendants and authored provenance on same-object publication", () => {
  const config = Object.freeze({ gateway: { port: 19001 } });
  const source = { gateway: { port: 19001 } };
  setConfigResolutionFacts(config, createConfigResolutionFacts([]));
  setSnapshot(config, source);
  const first = capture(config);
  config.gateway.port = 19002;
  setSnapshot(config, source);
  const edited = capture(config);
  expect(edited.gateway?.port).toBe(19002);
  expect(first.gateway?.port).toBe(19001);
  freezeJsonSnapshot(config);
  setConfigResolutionFacts(source, createConfigResolutionFacts([]));
  setSnapshot(config, source);
  const rebound = capture(config);
  expect(rebound).not.toBe(edited);
  expect(getConfigResolutionFacts(projectSource(rebound))).not.toBeNull();
  expect(getConfigResolutionFacts(projectSource(edited))).toBeNull();
  source.gateway.port = 19003;
  setSnapshot(config, source);
  expect(projectSource(capture(config)).gateway?.port).toBe(19003);
  expect(projectSource(rebound).gateway?.port).toBe(19001);
});

it.each([false, true])("bounds full config copies across publications (aliased: %s)", (aliased) => {
  const make = (port: number) =>
    freezeJsonSnapshot({
      gateway: { port },
      agents: {
        defaults: {
          modelPolicy: {
            allow: Array.from({ length: 256 }, (_, index) => `fixture/model-${index}`),
          },
        },
      },
    });
  const a = make(19001);
  const aSource = aliased ? a : make(19001);
  const b = make(19002);
  const bSource = aliased ? b : make(19002);
  const clone = vi.spyOn(globalThis, "structuredClone");
  const publish = (config: OpenClawConfig, source: OpenClawConfig) => {
    clone.mockClear();
    setSnapshot(config, source);
    return clone.mock.calls.filter(([value]) => value === config || value === source).length;
  };
  try {
    const changedCopies = aliased ? 2 : 4;
    expect(publish(a, aSource)).toBe(changedCopies);
    const pinned = capture(a);
    expect(publish(a, aSource)).toBe(0);
    const equal = make(19001);
    expect(publish(equal, aliased ? equal : make(19001))).toBe(0);
    expect(publish(b, bSource)).toBe(changedCopies);
    expect(publish(a, aSource)).toBe(changedCopies);
    expect(capture(a)).not.toBe(pinned);
    expect(pinned.gateway?.port).toBe(19001);
    expect(publish(a, aSource)).toBe(0);
    setConfigResolutionFacts(aSource, createConfigResolutionFacts([]));
    expect(publish(a, aSource)).toBe(aliased ? 1 : 2);
    expect(getConfigResolutionFacts(projectSource(pinned))).toBeNull();
  } finally {
    clone.mockRestore();
  }
});

it("reuses a frozen source capture while preserving edits before freezing and provenance changes", () => {
  const source = Object.freeze({ gateway: { port: 19001 } });
  setSnapshot({ ...source, tools: {} }, source);
  const first = capture(source);
  expect(capture(source)).not.toBe(first);
  source.gateway.port = 19002;
  freezeJsonSnapshot(source);
  const frozen = capture(source);
  expect(frozen.gateway?.port).toBe(19002);
  expect(first.gateway?.port).toBe(19001);
  expect(frozen).not.toBe(source);
  expect(capture(source)).toBe(frozen);
  expect(projectSource(frozen)).toBe(frozen);

  const facts = createConfigResolutionFacts([]);
  setConfigResolutionFacts(source, facts);
  const rebound = capture(source);
  expect(rebound).not.toBe(frozen);
  expect(getConfigResolutionFacts(rebound)).toBe(facts);
  expect(getConfigResolutionFacts(frozen)).toBeNull();
  setConfigResolutionFacts(rebound, null);
  const repaired = capture(source);
  expect(repaired).not.toBe(rebound);
  expect(getConfigResolutionFacts(repaired)).toBe(facts);
  expect(capture(source)).toBe(repaired);
});

it("retains live ownership across publication without changing captured payloads", () => {
  const initial: OpenClawConfig = { gateway: { port: 19001 } };
  setSnapshot(initial);
  const captured = capture(initial);
  const replacement: OpenClawConfig = { gateway: { port: 19002 } };
  setSnapshot(replacement);
  const read = createReader(captured);
  expect(read()).toBe(replacement);
  clearRuntimeConfigSnapshot();
  expect(read()).toBe(captured);
  const reloaded: OpenClawConfig = { gateway: { port: 19003 } };
  setSnapshot(reloaded);
  expect(read()).toBe(reloaded);
  expect(captured).toEqual(initial);
});

it("keeps authored projection pinned while a late runtime reader follows publication", () => {
  const source: OpenClawConfig = { gateway: { port: 19001 } };
  const runtime: OpenClawConfig = { gateway: { port: 19001, mode: "local" } };
  setSnapshot(runtime, source);
  const captured = capture(runtime);
  const authored = projectSource(captured);
  const replacement: OpenClawConfig = { gateway: { port: 19002, mode: "local" } };
  setSnapshot(replacement, { gateway: { port: 19002 } });
  expect(createReader(captured)()).toBe(replacement);
  expect(createReader(authored)()).toBe(authored);
  expect(projectSource(captured)).toBe(authored);
  expect(captured).toEqual({ gateway: { port: 19001, mode: "local" } });
  expect(authored).toEqual({ gateway: { port: 19001 } });
  expect(Object.isFrozen(captured.gateway)).toBe(true);
  expect(Object.isFrozen(authored.gateway)).toBe(true);
});

function expectIsolatedCopy(copy: OpenClawConfig, original: OpenClawConfig) {
  expect(copy).toEqual(original);
  expect(copy).not.toBe(original);
}

it("captures authored values and provenance with one isolated runtime generation", () => {
  const source: OpenClawConfig = {
    agents: { entries: { ops: {} } },
    gateway: { auth: { mode: "token", token: "${GATEWAY_TOKEN}" } },
  };
  const runtime: OpenClawConfig = {
    ...source,
    gateway: { auth: { mode: "token", token: "synthetic-resolved-token" } },
  };
  retainLegacyDefaultAgentId(runtime, "ops");
  setConfigResolutionFacts(
    runtime,
    createConfigResolutionFacts([], new Map(), "default", tokenRef),
  );
  setSnapshot(runtime, source);

  const captured = capture(runtime);
  const authored = projectSource(captured);
  expectIsolatedCopy(captured, runtime);
  expectIsolatedCopy(authored, source);
  expect(Object.isFrozen(captured.agents?.entries)).toBe(true);
  expect(Object.isFrozen(authored.gateway?.auth)).toBe(true);
  expect(tryGetLegacyDefaultAgentId(captured)).toBeUndefined();
  expect(getResolvedConfigEnvSecretRef(captured, tokenPath)?.id).toBe("GATEWAY_TOKEN");
  expect(resolvePluginActivationSourceConfig({ config: captured })).toBe(authored);
  expect(capture(authored)).toBe(authored);

  source.gateway!.auth!.token = "changed-source";
  runtime.gateway!.auth!.token = "changed-runtime";
  expect(projectSource(runtime).gateway?.auth?.token).toBe("changed-source");
  setSnapshot({ gateway: { port: 19002 } }, { gateway: { port: 19001 } });
  expect(projectSource(captured)).toBe(authored);
  expect(captured.gateway?.auth?.token).toBe("synthetic-resolved-token");
  expect(authored.gateway?.auth?.token).toBe("${GATEWAY_TOKEN}");
  setSnapshot(runtime, source);
  runtime.gateway!.auth!.token = "after-publication";
  source.gateway!.auth!.token = "after-publication";
  const next = capture(runtime);
  expect(next).not.toBe(captured);
  expect(next.gateway?.auth?.token).toBe("changed-runtime");
  expect(projectSource(next).gateway?.auth?.token).toBe("changed-source");
  expect(capture(runtime)).toBe(next);
  expect(capture(next)).toBe(next);
  expect(captured.gateway?.auth?.token).toBe("synthetic-resolved-token");
});

it("projects runtime edits once while ordinary derived configs remain independent", () => {
  const source: OpenClawConfig = {
    gateway: { port: 19001 },
    tools: { exec: { safeBins: ["jq"] } },
  };
  const runtime: OpenClawConfig = { ...source, gateway: { port: 19001, mode: "local" } };
  setSnapshot(runtime, source);
  const edited = { ...runtime, gateway: { ...runtime.gateway, port: 19002 } };
  const captured = capture(edited);
  const authored = projectSource(captured);
  expect(authored.gateway).toEqual({ port: 19002 });
  expect(projectSource(captured)).toBe(authored);

  const ordinary = projectSource(edited);
  ordinary.tools?.exec?.safeBins?.push("cut");
  expect(projectSource(edited).tools?.exec?.safeBins).toEqual(["jq"]);
  expect(authored.tools?.exec?.safeBins).toEqual(["jq"]);
});

it("keeps a source-free capture pinned when its mutable origin later matches the process source", () => {
  const original = { gateway: { port: 19001 } };
  const captured = capture(original);
  expect(projectSource(captured)).toBe(captured);
  expect(capture(captured)).toBe(captured);
  original.gateway.port = 19002;
  expect(captured.gateway?.port).toBe(19001);
  const source: OpenClawConfig = { gateway: { port: 19002 } };
  const runtime: OpenClawConfig = { gateway: { port: 19002, mode: "local" } };
  setSnapshot(runtime, source);
  const scoped = { gateway: { port: 19003 } };
  const pinned = capture(scoped);
  scoped.gateway.port = 19002;
  const read = createReader(pinned);
  expect(read()).toBe(pinned);
  setSnapshot({ gateway: { port: 19003 } }, source);
  expect(read()).toBe(pinned);
});

const pluginRef = (id: string) => ({ source: "env" as const, provider: "default", id });
const pluginConfig = (apiKey: unknown, meta?: object) =>
  ({
    plugins: { entries: { secretful: { enabled: true, config: { apiKey } } } },
    ...(meta ? { meta } : {}),
  }) as OpenClawConfig;
const pluginSource = (config: OpenClawConfig) =>
  projectSource(config).plugins?.entries?.secretful?.config;

it("keeps an older runtime generation on its own published source", () => {
  const held = pluginConfig("resolved-key");
  setSnapshot(held, pluginConfig(pluginRef("PLUGIN_KEY")));
  setSnapshot(
    pluginConfig("resolved-key", { lastTouchedVersion: "x" }),
    pluginConfig(pluginRef("PLUGIN_KEY"), { lastTouchedVersion: "x" }),
  );
  expect(pluginSource(held)).toEqual({ apiKey: pluginRef("PLUGIN_KEY") });
  const captured = capture(held);
  expect(captured).not.toBe(held);
  expect(Object.isFrozen(captured)).toBe(true);
  expect(pluginSource(captured)).toEqual({ apiKey: pluginRef("PLUGIN_KEY") });
});

it("follows a newer source republished for the same runtime object", () => {
  const runtime = pluginConfig("resolved-key");
  setSnapshot(runtime, pluginConfig(pluginRef("PLUGIN_KEY_A")));
  setSnapshot(runtime, pluginConfig(pluginRef("PLUGIN_KEY_B")));
  expect(pluginSource(runtime)).toEqual({ apiKey: pluginRef("PLUGIN_KEY_B") });
  setSnapshot(pluginConfig("resolved-key", { lastTouchedVersion: "x" }));
  expect(pluginSource(runtime)).toEqual({ apiKey: pluginRef("PLUGIN_KEY_B") });
  setSnapshot(runtime);
  expect(pluginSource(runtime)).toEqual({ apiKey: "resolved-key" });
  expect(pluginSource(capture(runtime))).toEqual({ apiKey: "resolved-key" });
});

const modelRow = (
  id: string,
  overrides: Partial<ModelDefinitionConfig> = {},
): ModelDefinitionConfig => ({
  id,
  name: id,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 1024,
  ...overrides,
});

it("preserves independently saved provider models without mutating input or duplicating shared IDs", () => {
  const coreSource = { id: "core", name: "Core" } as ModelDefinitionConfig;
  const peerSource = { id: "peer", name: "Peer" } as ModelDefinitionConfig;
  const localOnly = modelRow("local-only");
  const sharedSaved = modelRow("shared", { name: "Saved Shared" });
  const sharedCandidate = modelRow("shared", { name: "Candidate Shared" });
  const setupAdded = modelRow("setup-added");

  const current: OpenClawConfig = {
    models: {
      providers: {
        fixture: {
          baseUrl: "https://fixture.invalid/v1",
          api: "openai-completions",
          models: [coreSource, peerSource, localOnly, sharedSaved],
        },
      },
    },
  };
  const base: OpenClawConfig = {
    models: {
      providers: {
        fixture: {
          baseUrl: "https://fixture.invalid/v1",
          api: "openai-completions",
          models: [
            modelRow("core", { name: "Core", input: ["text", "image"] }),
            modelRow("peer", { name: "Peer" }),
          ],
        },
      },
    },
  };
  const candidate: OpenClawConfig = {
    models: {
      providers: {
        fixture: {
          baseUrl: "https://fixture.invalid/v1",
          api: "openai-completions",
          models: [
            modelRow("core", { name: "Core", input: ["text"] }),
            modelRow("peer", { name: "Peer" }),
            setupAdded,
            sharedCandidate,
          ],
        },
      },
    },
  };

  const projected = projectSetupConfigChanges(current, base, candidate);
  const projectedModels = projected.models?.providers?.fixture?.models;
  expect(projectedModels).toEqual([
    { id: "core", name: "Core", input: ["text"] },
    peerSource,
    setupAdded,
    sharedCandidate,
    localOnly,
  ]);
  // Cloned rows stay isolated from the source input.
  projectedModels![4]!.name = "mutated";
  expect(localOnly.name).toBe("local-only");
});

it("honors explicit baseline removals and preserves concurrent additions on new providers", () => {
  const current: OpenClawConfig = {
    models: {
      providers: {
        existing: {
          baseUrl: "https://fixture.invalid/v1",
          models: [modelRow("core"), modelRow("obsolete"), modelRow("local-only")],
        },
        created: {
          baseUrl: "https://fixture.invalid/v1",
          models: [modelRow("local-only")],
        },
      },
    },
  };
  const base: OpenClawConfig = {
    models: {
      providers: {
        existing: {
          baseUrl: "https://fixture.invalid/v1",
          models: [modelRow("core"), modelRow("obsolete")],
        },
      },
    },
  };
  const candidate: OpenClawConfig = {
    models: {
      providers: {
        existing: {
          baseUrl: "https://fixture.invalid/v1",
          models: [],
        },
        created: {
          baseUrl: "https://fixture.invalid/v1",
          models: [modelRow("setup-added")],
        },
      },
    },
  };

  const projected = projectSetupConfigChanges(current, base, candidate);
  expect(projected.models?.providers?.existing?.models).toEqual([modelRow("local-only")]);
  expect(projected.models?.providers?.created?.models).toEqual([
    modelRow("setup-added"),
    modelRow("local-only"),
  ]);
});

it("does not duplicate or resurrect aliased or whitespace-padded source model IDs during runtime-to-source projection", () => {
  const source: OpenClawConfig = {
    models: {
      providers: {
        anthropic: {
          baseUrl: "https://api.anthropic.com",
          models: [{ id: "sonnet", name: "Sonnet" } as ModelDefinitionConfig],
        },
        fixture: {
          baseUrl: "https://fixture.invalid/v1",
          models: [{ id: " core ", name: "Core" } as ModelDefinitionConfig],
        },
      },
    },
  };
  const runtime: OpenClawConfig = {
    models: {
      providers: {
        anthropic: {
          baseUrl: "https://api.anthropic.com",
          models: [modelRow("claude-sonnet-5-6", { name: "Sonnet" })],
        },
        fixture: {
          baseUrl: "https://fixture.invalid/v1",
          models: [modelRow("core", { name: "Core" })],
        },
      },
    },
  };
  setSnapshot(runtime, source);

  const added: OpenClawConfig = {
    models: {
      providers: {
        anthropic: {
          baseUrl: "https://api.anthropic.com",
          models: [
            modelRow("claude-sonnet-5-6", { name: "Sonnet" }),
            modelRow("claude-opus-5-6", { name: "Opus" }),
          ],
        },
        fixture: {
          baseUrl: "https://fixture.invalid/v1",
          models: [modelRow("core", { name: "Core" }), modelRow("setup-added")],
        },
      },
    },
  };
  expect(projectSource(added).models?.providers?.anthropic?.models).toEqual([
    { id: "sonnet", name: "Sonnet" },
    modelRow("claude-opus-5-6", { name: "Opus" }),
  ]);
  expect(projectSource(added).models?.providers?.fixture?.models).toEqual([
    { id: " core ", name: "Core" },
    modelRow("setup-added"),
  ]);

  const removed: OpenClawConfig = {
    models: {
      providers: {
        anthropic: { baseUrl: "https://api.anthropic.com", models: [] },
        fixture: { baseUrl: "https://fixture.invalid/v1", models: [] },
      },
    },
  };
  expect(projectSource(removed).models?.providers?.anthropic?.models).toEqual([]);
  expect(projectSource(removed).models?.providers?.fixture?.models).toEqual([]);
});

it("uses config-scoped model-ID normalization policies when ambient policies are unset", () => {
  const kimiManifest = JSON.parse(
    fs.readFileSync(
      new URL("../../extensions/kimi-coding/openclaw.plugin.json", import.meta.url),
      "utf8",
    ),
  ) as Pick<PluginManifestRecord, "id" | "modelIdNormalization">;
  const manifestRegistry = { plugins: [kimiManifest as PluginManifestRecord] };
  setCurrentManifestModelIdNormalizationPolicies(undefined);

  const source: OpenClawConfig = {
    models: {
      providers: {
        kimi: {
          baseUrl: "https://api.kimi.com/coding/",
          api: "anthropic-messages",
          models: [{ id: "k2p5", name: "Kimi" } as ModelDefinitionConfig],
        },
      },
    },
  };
  const runtime = materializeRuntimeConfig(structuredClone(source), { manifestRegistry });
  const kimiRuntime = runtime.models!.providers!.kimi!;
  expect(kimiRuntime.models.map((row) => row.id)).toEqual(["kimi-for-coding"]);
  setSnapshot(runtime, source);

  const removed: OpenClawConfig = {
    ...structuredClone(runtime),
    models: {
      ...runtime.models,
      providers: {
        kimi: {
          ...kimiRuntime,
          models: [],
        },
      },
    },
  };
  expect(projectSource(removed).models?.providers?.kimi?.models).toEqual([]);

  const added: OpenClawConfig = {
    ...structuredClone(runtime),
    models: {
      ...runtime.models,
      providers: {
        kimi: {
          ...kimiRuntime,
          models: [...kimiRuntime.models, modelRow("setup-added")],
        },
      },
    },
  };
  expect(projectSource(added).models?.providers?.kimi?.models).toEqual([
    { id: "k2p5", name: "Kimi" },
    modelRow("setup-added"),
  ]);
});

it("preserves merged fields from repeated authored model rows for retained and appended models", () => {
  const source: OpenClawConfig = {
    models: {
      providers: {
        anthropic: {
          baseUrl: "https://api.anthropic.com",
          api: "anthropic-messages",
          models: [
            { id: "sonnet", name: "Sonnet", input: ["text", "image"] } as ModelDefinitionConfig,
            {
              id: "sonnet",
              name: "Sonnet",
              baseUrl: "https://model-override.invalid/v1",
            } as ModelDefinitionConfig,
          ],
        },
      },
    },
  };
  const runtime = applyModelDefaults(structuredClone(source), {
    manifestRegistry: { plugins: [] },
  });
  const anthropicRuntime = runtime.models!.providers!.anthropic!;
  const anthropicSource = source.models!.providers!.anthropic!;
  const candidate: OpenClawConfig = {
    ...structuredClone(runtime),
    models: {
      ...runtime.models,
      providers: {
        anthropic: {
          ...anthropicRuntime,
          models: [...anthropicRuntime.models, modelRow("claude-opus-5-6")],
        },
      },
    },
  };

  // Simulate an unrelated concurrent writer adding complementary repeated rows for local-only.
  const current: OpenClawConfig = {
    ...structuredClone(source),
    models: {
      providers: {
        anthropic: {
          ...anthropicSource,
          models: [
            ...anthropicSource.models,
            {
              id: "local-only",
              name: "Local Only",
              input: ["text", "image"],
            } as ModelDefinitionConfig,
            {
              id: "local-only",
              name: "Local Only",
              baseUrl: "https://local-override.invalid/v1",
            } as ModelDefinitionConfig,
          ],
        },
      },
    },
  };

  const projected = projectSetupConfigChanges(current, runtime, candidate);
  expect(projected.models?.providers?.anthropic?.models).toEqual([
    {
      id: "sonnet",
      name: "Sonnet",
      input: ["text", "image"],
      baseUrl: "https://model-override.invalid/v1",
    },
    modelRow("claude-opus-5-6"),
    {
      id: "local-only",
      name: "Local Only",
      input: ["text", "image"],
      baseUrl: "https://local-override.invalid/v1",
    },
  ]);
});

it("does not move concurrently saved models onto a provider that changed endpoint or API adapter", () => {
  const localOnly = modelRow("local-only");
  const ownEndpoint = modelRow("own-endpoint", { baseUrl: "https://row.invalid/v1" });
  const setupAdded = modelRow("setup-added");
  const base: OpenClawConfig = { gateway: { mode: "local" } };
  const candidate: OpenClawConfig = {
    gateway: { mode: "local" },
    models: {
      providers: {
        fixture: {
          baseUrl: "https://wizard.invalid/v1",
          api: "openai-completions",
          models: [setupAdded],
        },
      },
    },
    agents: { defaults: { model: { primary: "fixture/setup-added" } } },
  };
  const savedWith = (route: { baseUrl: string; api: "openai-completions" | "openai-responses" }) =>
    ({
      models: { providers: { fixture: { ...route, models: [localOnly, ownEndpoint] } } },
    }) satisfies OpenClawConfig;

  const otherEndpoint = projectSetupConfigChanges(
    savedWith({ baseUrl: "https://saved.invalid/v1", api: "openai-completions" }),
    base,
    candidate,
  );
  expect(otherEndpoint.models?.providers).toEqual({
    fixture: {
      baseUrl: "https://wizard.invalid/v1",
      api: "openai-completions",
      models: [setupAdded],
    },
  });
  expect(otherEndpoint.agents?.defaults?.model).toEqual({ primary: "fixture/setup-added" });

  const otherAdapter = projectSetupConfigChanges(
    savedWith({ baseUrl: "https://wizard.invalid/v1", api: "openai-responses" }),
    base,
    candidate,
  );
  expect(otherAdapter.models?.providers?.fixture).toEqual({
    baseUrl: "https://wizard.invalid/v1",
    api: "openai-completions",
    models: [setupAdded],
  });

  const sameRoute = projectSetupConfigChanges(
    savedWith({ baseUrl: "https://wizard.invalid/v1/", api: "openai-completions" }),
    base,
    candidate,
  );
  expect(sameRoute.models?.providers?.fixture).toEqual({
    baseUrl: "https://wizard.invalid/v1",
    api: "openai-completions",
    models: [setupAdded, localOnly, ownEndpoint],
  });
});

it("does not move concurrently saved models under provider settings that setup changed", () => {
  const core = modelRow("core");
  const setupAdded = modelRow("setup-added");
  const responsesOnly = modelRow("responses-only", { api: "openai-responses" });
  const route = { baseUrl: "https://fixture.invalid/v1", api: "openai-completions" } as const;
  const keyed = { ...route, apiKey: "fixture-key" };
  const withProvider = (provider: ModelProviderConfig): OpenClawConfig => ({
    models: { providers: { fixture: provider } },
  });
  const base = withProvider({ ...keyed, models: [core] });
  const saved = withProvider({ ...keyed, models: [core, responsesOnly] });

  const switchedToNoAuth = projectSetupConfigChanges(
    saved,
    base,
    withProvider({ ...route, auth: "none", models: [core, setupAdded] }),
  );
  expect(switchedToNoAuth.models?.providers?.fixture).toEqual({
    ...route,
    auth: "none",
    models: [core, setupAdded],
  });

  const headers = { "x-fixture-tenant": "setup" };
  const changedHeaders = projectSetupConfigChanges(
    saved,
    base,
    withProvider({ ...keyed, headers, models: [core, setupAdded] }),
  );
  expect(changedHeaders.models?.providers?.fixture).toEqual({
    ...keyed,
    headers,
    models: [core, setupAdded],
  });

  const unchangedSettings = projectSetupConfigChanges(
    saved,
    base,
    withProvider({ ...keyed, models: [core, setupAdded] }),
  );
  expect(unchangedSettings.models?.providers?.fixture).toEqual({
    ...keyed,
    models: [core, setupAdded, responsesOnly],
  });
});

it("removes a model whose runtime ID is itself an alias of another ID", () => {
  const aliasManifest: Pick<PluginManifestRecord, "id" | "modelIdNormalization"> = {
    id: "fixture-aliases",
    modelIdNormalization: {
      providers: { fixture: { aliases: { legacy: "current", current: "next" } } },
    },
  };
  const manifestRegistry = { plugins: [aliasManifest as PluginManifestRecord] };
  setCurrentManifestModelIdNormalizationPolicies(undefined);

  const source: OpenClawConfig = {
    models: {
      providers: {
        fixture: {
          baseUrl: "https://fixture.invalid/v1",
          models: [{ id: "legacy", name: "Legacy" } as ModelDefinitionConfig],
        },
      },
    },
  };
  const runtime = materializeRuntimeConfig(structuredClone(source), { manifestRegistry });
  const fixtureRuntime = runtime.models!.providers!.fixture!;
  expect(fixtureRuntime.models.map((row) => row.id)).toEqual(["current"]);
  setSnapshot(runtime, source);

  const removed: OpenClawConfig = {
    ...structuredClone(runtime),
    models: {
      ...runtime.models,
      providers: { fixture: { ...fixtureRuntime, models: [] } },
    },
  };
  expect(projectSource(removed).models?.providers?.fixture?.models).toEqual([]);

  const added: OpenClawConfig = {
    ...structuredClone(runtime),
    models: {
      ...runtime.models,
      providers: {
        fixture: { ...fixtureRuntime, models: [...fixtureRuntime.models, modelRow("setup-added")] },
      },
    },
  };
  expect(projectSource(added).models?.providers?.fixture?.models).toEqual([
    { id: "legacy", name: "Legacy" },
    modelRow("setup-added"),
  ]);
});
