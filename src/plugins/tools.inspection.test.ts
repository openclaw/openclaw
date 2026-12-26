import fs from "node:fs";
import path from "node:path";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createOpenClawCodingToolsAsync } from "../agents/agent-tools.js";
import { upsertAuthProfile } from "../agents/auth-profiles/profiles.js";
import { createAdmittedHostCapabilityTestFixture } from "../agents/harness/host-capability.test-support.js";
import {
  resolveOpenClawPluginToolsForOptions,
  resolveOpenClawPluginToolsForOptionsAsync,
} from "../agents/openclaw-plugin-tools.js";
import { createOpenClawToolsAsync } from "../agents/openclaw-tools.js";
import { runWithAgentWorkspaceReadiness } from "../agents/workspace-readiness.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { clearSecretsRuntimeSnapshotState } from "../secrets/runtime-state.js";
import {
  activateSecretsRuntimeSnapshot,
  prepareSecretsRuntimeSnapshot,
} from "../secrets/runtime.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { loadGatewayStartupPluginPlan } from "./gateway-startup-plugin-loader.js";
import { loadOpenClawPluginsAsync } from "./loader-runtime-load.js";
import * as pluginLoader from "./loader.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { resetPluginRuntimeStateForTest } from "./runtime.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";
import { withPluginRuntimeGenerationRegistryScope } from "./runtime/generation-state.js";
import { resolvePluginRuntimeLoadContext } from "./runtime/load-context.resolve.js";
import { acquirePluginToolInspectionRegistry, resolvePluginTools } from "./tools.js";
import { readToolTestEvents } from "./tools.test-support.js";
import { resolvePluginWebFetchProvidersAsync } from "./web-fetch-providers.runtime.js";
import { resolvePluginWebSearchProviders } from "./web-search-providers.runtime.js";

afterEach(() => {
  clearSecretsRuntimeSnapshotState();
  clearPluginMetadataLifecycleCaches();
  resetPluginRuntimeStateForTest();
});

function writeToolPlugin(params: {
  root: string;
  id: string;
  events: string;
  failure?: "import" | "registration";
  workspaceAccess?: boolean | "execute";
  factoryReadsWorkspace?: boolean;
  webSearchProviderId?: string;
  webFetchProviderId?: string;
  authSignalProvider?: string;
}): string {
  const toolName = `${params.id}_tool`;
  const { authSignalProvider } = params;
  const webProviderId = params.webFetchProviderId ?? params.webSearchProviderId;
  const webProviderKind = params.webFetchProviderId === undefined ? "Search" : "Fetch";
  fs.mkdirSync(params.root, { recursive: true });
  const writeJson = (name: string, value: unknown) =>
    fs.writeFileSync(path.join(params.root, name), JSON.stringify(value));
  writeJson("package.json", {
    name: params.id,
    version: "1.0.0",
    openclaw: { extensions: ["./index.cjs"] },
  });
  writeJson("openclaw.plugin.json", {
    id: params.id,
    contracts: {
      tools: [toolName],
      ...(webProviderId ? { [`web${webProviderKind}Providers`]: [webProviderId.trim()] } : {}),
    },
    ...(authSignalProvider
      ? {
          toolMetadata: {
            [toolName]: {
              authSignals: [{ provider: authSignalProvider }],
            },
          },
        }
      : {}),
    configSchema: { type: "object", additionalProperties: false },
  });
  fs.writeFileSync(
    path.join(params.root, "index.cjs"),
    `const fs = require("node:fs");
const event = (kind, details = {}) => fs.appendFileSync(${JSON.stringify(params.events)}, JSON.stringify({plugin: ${JSON.stringify(params.id)}, kind, ...details}) + "\\n");
event("import");
if (${params.failure === "import"}) throw new Error("excluded plugin was imported");
module.exports = { id: ${JSON.stringify(params.id)}, register(api) {
  event("register", { mode: api.registrationMode });
  api.lifecycle.onDispose(() => event("dispose"));
  if (${params.failure === "registration"}) throw new Error("fixture admission failed");
  if (${webProviderId !== undefined}) {
    api.registerWeb${webProviderKind}Provider({
      id: ${JSON.stringify(webProviderId)}, label: "Inspection web provider", hint: "Synthetic provider",
      envVars: [], placeholder: "", signupUrl: "https://example.com", credentialPath: "",
      getCredentialValue() {}, setCredentialValue() {},
      createTool() { throw new Error("Inspection must not execute web providers"); }
    });
  }
  api.registerTool((context) => {
    const details = { agentId: context.agentId, workspaceDir: context.workspaceDir };
    event("factory", details);
    if (${params.factoryReadsWorkspace === true}) details.contents = fs.readFileSync(context.workspaceDir + "/input.txt", "utf8");
    return {
      name: ${JSON.stringify(toolName)}, label: "Inspection fixture", description: "Synthetic inspection fixture",
      parameters: { type: "object", properties: {} },
      execute: async () => { event("execute"); return { content: [{ type: "text", text: JSON.stringify(details) }], details }; },
    };
  }, { name: ${JSON.stringify(toolName)}, ...${JSON.stringify(params.workspaceAccess === undefined ? {} : { workspaceAccess: params.workspaceAccess })} });
} };
`,
  );
  return params.root;
}

type ToolEvent = {
  plugin: string;
  kind: string;
  mode?: string;
  agentId?: string;
  workspaceDir?: string;
};

function readEvents(file: string, kind?: string): ToolEvent[] {
  return readToolTestEvents<ToolEvent>(file).filter(
    (event) => kind === undefined || event.kind === kind,
  );
}

async function withInspectionState(run: (state: OpenClawTestState) => Promise<void>) {
  await withOpenClawTestState({ env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } }, async (state) => {
    await using cache = createPluginCache();
    await withPluginCache(cache, () => run(state));
  });
}

function pluginConfig(paths: string[], allow: string[]): OpenClawConfig["plugins"] {
  return { allow, load: { paths }, slots: { memory: "none" } };
}

function toolScope(
  config: OpenClawConfig,
  workspaceDir: string,
  toolAllowlist: string[],
  agentId?: string,
) {
  return { context: { config, workspaceDir, agentId }, toolAllowlist };
}

async function inspectionLease(params: Parameters<typeof acquirePluginToolInspectionRegistry>[0]) {
  const inspection = await acquirePluginToolInspectionRegistry(params);
  return { ...inspection, [Symbol.asyncDispose]: () => inspection.release() };
}

it.each(
  ([undefined, true, false, "execute"] as const).flatMap((workspaceAccess) =>
    [false, true].map((pluginOnly) => ({ workspaceAccess, pluginOnly })),
  ),
)(
  "honors workspaceAccess=$workspaceAccess with pluginOnly=$pluginOnly before factory and execution",
  async ({ workspaceAccess, pluginOnly }) => {
    await withInspectionState(async (state) => {
      const events = state.path("readiness-events.jsonl");
      const factoryReadsWorkspace = workspaceAccess === undefined || workspaceAccess === true;
      const pluginPath = writeToolPlugin({
        root: state.path("reader-plugin"),
        id: "project",
        events,
        workspaceAccess,
        factoryReadsWorkspace,
      });
      const config: OpenClawConfig = {
        agents: { entries: { main: { workspace: state.workspaceDir } } },
        plugins: pluginConfig([pluginPath], ["project"]),
      };
      const ready = createDeferred();
      const waiting = createDeferred();
      let complete = false;
      const releaseWorkspace = async (
        pending: PromiseLike<unknown>,
        phase: "factory" | "execute",
      ) => {
        await Promise.race([waiting.promise, pending]);
        expect(readEvents(events, phase)).toEqual([]);
        if (phase === "factory") {
          fs.writeFileSync(path.join(state.workspaceDir, "input.txt"), "late workspace content");
        }
        complete = true;
        ready.resolve();
      };
      const sessionKey = "agent:main:readiness";
      const loadContext = resolvePluginRuntimeLoadContext({ config, env: process.env });
      await using inspection = await inspectionLease({
        loadContext,
        scopes: [toolScope(config, state.workspaceDir, ["project_tool"], "main")],
      });
      let host: Awaited<ReturnType<typeof createAdmittedHostCapabilityTestFixture>> | undefined;
      try {
        await runWithAgentWorkspaceReadiness(
          {
            sessionKey,
            isReady: () => complete,
            assertCurrent: () => {},
            waitUntilReady: () => {
              waiting.resolve();
              return ready.promise;
            },
          },
          async () => {
            host = await createAdmittedHostCapabilityTestFixture({
              runId: "plugin-readiness",
              sessionKey,
              sessionId: "readiness",
              config,
            });
            const pending = withPluginRuntimeRegistryScope(inspection.registry, () =>
              pluginOnly
                ? createOpenClawCodingToolsAsync({
                    config,
                    workspaceDir: state.workspaceDir,
                    sessionKey,
                    agentId: "main",
                    includeCoreTools: false,
                    runtimeToolAllowlist: ["project_tool"],
                    wrapBeforeToolCallHook: false,
                  })
                : createOpenClawToolsAsync({
                    config,
                    workspaceDir: state.workspaceDir,
                    agentDir: state.agentDir(),
                    agentSessionKey: sessionKey,
                    requesterAgentIdOverride: "main",
                    pluginToolAllowlist: ["project_tool"],
                    disableMessageTool: true,
                    webSearchEnabled: false,
                  }),
            );
            if (factoryReadsWorkspace) {
              await releaseWorkspace(pending, "factory");
            }
            const tool = (await pending).find((candidate) => candidate.name === "project_tool");
            assert(tool, "registered project tool remains available");
            const [bound] = host!.hostCapabilities.bindToolSurface([tool]);
            const result = bound!.execute("read", {});
            if (workspaceAccess === "execute") {
              await releaseWorkspace(result, "execute");
            }
            if (workspaceAccess === false) {
              await Promise.race([waiting.promise, result]);
              expect(readEvents(events, "execute").length).toBeGreaterThan(0);
            }
            const output = await result;
            if (factoryReadsWorkspace) {
              expect(output.details).toMatchObject({ contents: "late workspace content" });
            }
            if (workspaceAccess === false) {
              expect(complete).toBe(false);
            }
          },
        );
      } finally {
        ready.resolve();
        host?.closeHost();
        host?.closeAdmission();
      }
    });
  },
);

it.each(["pending", "settled"])(
  "shares one cold tool registration with a sync caller while the load is %s",
  async (phase) => {
    await withInspectionState(async (state) => {
      const events = state.path("cold-tool-events.jsonl");
      const pluginPath = writeToolPlugin({ root: state.path("cold-plugin"), id: "cold", events });
      const config: OpenClawConfig = {
        plugins: pluginConfig([pluginPath], ["cold"]),
      };
      const params = {
        options: { config, workspaceDir: state.workspaceDir, pluginToolAllowlist: ["cold_tool"] },
        resolvedConfig: config,
      };
      const first = resolveOpenClawPluginToolsForOptionsAsync(params);
      const inline = readEvents(events);
      const second = resolveOpenClawPluginToolsForOptionsAsync(params);
      const legacy = async () => {
        if (phase === "settled") {
          await first;
        }
        return resolveOpenClawPluginToolsForOptions(params);
      };
      const results = await Promise.allSettled([first, second, legacy()]);
      expect(inline).toEqual([]);
      for (const result of results) {
        if (result.status === "rejected") {
          throw result.reason;
        }
        expect(result.value.map((tool) => tool.name)).toEqual(["cold_tool"]);
      }
      expect(readEvents(events, "register")).toHaveLength(1);
      expect(readEvents(events, "factory")).toHaveLength(3);
    });
  },
);

it("rejects a supplemental factory if its inspection ends before resolution resumes", async () => {
  await withInspectionState(async (state) => {
    const events = state.path("tool-events.jsonl");
    const ids = ["selected", "extra"];
    const paths = ids.map((id) => writeToolPlugin({ root: state.path("plugins", id), id, events }));
    const config: OpenClawConfig = { plugins: pluginConfig(paths, ids) };
    const loadContext = resolvePluginRuntimeLoadContext({ config, env: process.env });
    await using inspection = await inspectionLease({
      loadContext,
      scopes: [toolScope(config, state.workspaceDir, ["selected_tool"])],
    });
    const load = pluginLoader.loadOpenClawPluginsAsync;
    let pendingLoad: ReturnType<typeof load> | undefined;
    using supplementalLoad = vi
      .spyOn(pluginLoader, "loadOpenClawPluginsAsync")
      .mockImplementation((options) => {
        pendingLoad = load(options);
        return pendingLoad;
      });
    const pending = resolvePluginTools(
      {
        ...toolScope(config, state.workspaceDir, ["extra_tool"]),
        runtimeRegistry: inspection.registry,
      },
      "async",
    );
    const settled = Promise.allSettled([pending]);
    try {
      assert(pendingLoad, "supplemental loading started");
      await pendingLoad;
      expect(readEvents(events, "register").map((event) => event.plugin)).toEqual(ids);
      const released = inspection.release();
      await expect(pending).rejects.toThrow("Plugin tool inspection has been released");
      expect(supplementalLoad).toHaveBeenCalledOnce();
      await released;
      expect(readEvents(events, "factory")).toHaveLength(0);
      expect(
        readEvents(events, "dispose")
          .map((event) => event.plugin)
          .toSorted(),
      ).toEqual(ids.toSorted());
    } finally {
      await inspection.release();
      await settled;
    }
  });
});

it("registers the selected fleet once, preserves agent factories, and settles failed owners", async () => {
  await withInspectionState(async (state) => {
    const events = state.path("tool-events.jsonl");
    const ids = ["shared", "worker", "broken", "excluded"];
    const paths = ids.map((id) =>
      writeToolPlugin({
        root: state.path("plugins", id),
        id,
        events,
        ...(id === "broken" ? { failure: "registration" as const } : {}),
        ...(id === "excluded" ? { failure: "import" as const } : {}),
      }),
    );
    const config: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "alpha" } },
        entries: {
          alpha: { workspace: state.path("alpha") },
          beta: { workspace: state.path("beta") },
        },
      },
      plugins: pluginConfig(paths, ids),
    };
    const scopes = ["alpha", "beta"].map((agentId) => ({
      context: {
        config,
        agentId,
        agentDir: state.agentDir(agentId),
        workspaceDir: state.path(agentId),
      },
      toolAllowlist: ["shared_tool", "broken_tool", ...(agentId === "beta" ? ["worker_tool"] : [])],
    }));
    const loadContext = resolvePluginRuntimeLoadContext({ config, env: process.env });
    await using inspection = await inspectionLease({ loadContext, scopes });
    expect(inspection.registry?.diagnostics).toContainEqual(
      expect.objectContaining({
        pluginId: "broken",
        level: "error",
        message: expect.stringContaining("fixture admission failed"),
      }),
    );
    const resolve = (scope: (typeof scopes)[number]) =>
      withPluginRuntimeRegistryScope(inspection.registry, () =>
        resolveOpenClawPluginToolsForOptions({
          options: {
            config,
            requesterAgentIdOverride: scope.context.agentId,
            agentDir: scope.context.agentDir,
            workspaceDir: scope.context.workspaceDir,
            pluginToolAllowlist: scope.toolAllowlist,
          },
          resolvedConfig: config,
        }),
      );
    const alphaTools = resolve(scopes[0]!);
    const betaTools = resolve(scopes[1]!);
    expect(alphaTools.map((tool) => tool.name)).toEqual(["shared_tool"]);
    expect(betaTools.map((tool) => tool.name).toSorted()).toEqual(["shared_tool", "worker_tool"]);
    for (const [scope, tools] of [
      [scopes[0]!, alphaTools],
      [scopes[1]!, betaTools],
    ] as const) {
      for (const tool of tools) {
        expect((await tool.execute("inspection", {})).details).toEqual({
          agentId: scope.context.agentId,
          workspaceDir: scope.context.workspaceDir,
        });
      }
    }
    expect(
      readEvents(events, "register").toSorted((a, b) => a.plugin.localeCompare(b.plugin)),
    ).toEqual(
      ["broken", "shared", "worker"].map((plugin) => ({
        plugin,
        kind: "register",
        mode: "tool-discovery",
      })),
    );
    expect(readEvents(events).some((event) => event.plugin === "excluded")).toBe(false);
    await inspection.release();
    await inspection.release();
    expect(
      readEvents(events, "dispose")
        .map((event) => event.plugin)
        .toSorted(),
    ).toEqual(["broken", "shared", "worker"]);
    expect(() => resolve(scopes[0]!)).toThrow("Plugin tool inspection has been released");
  });
});

it("refuses a selected workspace source outside the prepared inspection inventory", async () => {
  await withInspectionState(async (state) => {
    const events = state.path("tool-events.jsonl");
    const configFor = (label: string): OpenClawConfig => ({
      plugins: pluginConfig(
        [writeToolPlugin({ root: state.path(label), id: "shared", events })],
        ["shared"],
      ),
    });
    const config = configFor("original");
    const other = configFor("replacement");
    const loadContext = resolvePluginRuntimeLoadContext({ config, env: process.env });
    await expect(
      acquirePluginToolInspectionRegistry({
        loadContext,
        scopes: [{ context: { config: other, workspaceDir: state.workspaceDir } }],
      }),
    ).rejects.toThrow("conflicting source ownership for shared");
    expect(readEvents(events)).toEqual([]);
  });
});

it.each(["a-first", "z-second"])(
  "deduplicates identical provider ids across inspected and supplemental owners (%s inspected)",
  async (selected) => {
    await withInspectionState(async (state) => {
      const events = state.path("duplicate-provider-events.jsonl");
      const ids = ["a-first", "z-second"];
      const providerId = " inspection-search ";
      const paths = ids.map((id) =>
        writeToolPlugin({
          root: state.path("plugins", id),
          id,
          events,
          webSearchProviderId: providerId,
        }),
      );
      const config: OpenClawConfig = {
        agents: { entries: { main: { workspace: state.workspaceDir } } },
        plugins: pluginConfig(paths, ids),
      };
      const loadContext = resolvePluginRuntimeLoadContext({ config, env: process.env });
      expect(loadContext.manifestRegistry?.plugins.map((record) => record.id)).toEqual(ids);
      await using inspection = await inspectionLease({
        loadContext,
        scopes: [toolScope(config, state.workspaceDir, [`${selected}_tool`], "main")],
      });
      const registry = inspection.registry;
      assert(registry, "Expected the selected inspection registry");
      expect(registry.webSearchProviders.map(({ provider }) => provider.id)).toEqual([providerId]);
      const resolveProviders = () =>
        resolvePluginWebSearchProviders({
          config,
          onlyPluginIds: ids,
          manifestRecords: loadContext.manifestRegistry?.plugins,
        });
      const resolve = (generation: boolean) =>
        withPluginRuntimeRegistryScope(registry, () =>
          generation
            ? withPluginRuntimeGenerationRegistryScope(registry, resolveProviders)
            : resolveProviders(),
        );
      for (const generation of [false, true]) {
        expect(resolve(generation).map(({ pluginId, id }) => ({ pluginId, id }))).toEqual([
          { pluginId: "a-first", id: providerId },
        ]);
      }
      expect(
        readEvents(events, "register")
          .map(({ plugin }) => plugin)
          .toSorted(),
      ).toEqual(ids);
      await inspection.release();
      for (const generation of [false, true]) {
        expect(() => resolve(generation)).toThrow("Plugin tool inspection has been released");
      }
    });
  },
);

it("preloads stored-auth-only tool owners at Gateway startup without a synchronous first-turn registry load", async () => {
  await withInspectionState(async (state) => {
    const events = state.path("lazy-tool-events.jsonl");
    const pluginPath = writeToolPlugin({
      root: state.path("plugins", "lazy-tool"),
      id: "lazy-tool",
      events,
      authSignalProvider: "lazy-provider",
    });
    const config: OpenClawConfig = {
      plugins: {
        ...pluginConfig([pluginPath], ["lazy-tool"]),
        entries: { "lazy-tool": { enabled: true } },
      },
    };

    const unresolvedPlan = loadGatewayStartupPluginPlan({
      config,
      workspaceDir: state.workspaceDir,
      env: process.env,
    });
    expect(unresolvedPlan.pluginIds).toContain("lazy-tool");

    const emptySecrets = await prepareSecretsRuntimeSnapshot({ config, env: process.env });
    activateSecretsRuntimeSnapshot(emptySecrets);
    const emptyPlan = loadGatewayStartupPluginPlan({
      config,
      workspaceDir: state.workspaceDir,
      env: process.env,
    });
    expect(emptyPlan.pluginIds).not.toContain("lazy-tool");
    const deferredSecondaryConfig: OpenClawConfig = {
      ...config,
      agents: { entries: { main: {}, secondary: {} } },
    };
    expect(
      loadGatewayStartupPluginPlan({
        config: deferredSecondaryConfig,
        workspaceDir: state.workspaceDir,
        env: process.env,
      }).pluginIds,
    ).toContain("lazy-tool");
    expect(
      resolvePluginTools({
        context: { config, workspaceDir: state.workspaceDir },
        env: process.env,
      }),
    ).toEqual([]);
    expect(readEvents(events)).toEqual([]);

    upsertAuthProfile({
      profileId: "lazy-provider:default",
      credential: {
        type: "api_key",
        provider: "lazy-provider",
        key: "synthetic-stored-only-key",
      },
      agentDir: state.agentDir(),
    });
    const storedAuthSecrets = await prepareSecretsRuntimeSnapshot({ config, env: process.env });
    activateSecretsRuntimeSnapshot(storedAuthSecrets);

    const startupPlan = loadGatewayStartupPluginPlan({
      config,
      workspaceDir: state.workspaceDir,
      env: process.env,
    });
    expect(startupPlan.pluginIds).toContain("lazy-tool");

    const runtimeRegistry = await loadOpenClawPluginsAsync({
      config,
      workspaceDir: state.workspaceDir,
      env: process.env,
      onlyPluginIds: startupPlan.pluginIds,
      cache: false,
      activate: false,
    });
    expect(readEvents(events, "import").map(({ plugin }) => plugin)).toEqual(["lazy-tool"]);
    expect(readEvents(events, "register").map(({ plugin }) => plugin)).toEqual(["lazy-tool"]);

    const firstTurnTools = resolvePluginTools({
      context: { config, workspaceDir: state.workspaceDir },
      env: process.env,
      runtimeRegistry,
      hasAuthForProvider: (providerId) => providerId === "lazy-provider",
    });
    expect(firstTurnTools.map((tool) => tool.name)).toContain("lazy-tool_tool");
    expect(readEvents(events, "import").map(({ plugin }) => plugin)).toEqual(["lazy-tool"]);
    expect(readEvents(events, "register").map(({ plugin }) => plugin)).toEqual(["lazy-tool"]);
  });
});

it("rejects pending supplemental fetch discovery after inspection release", async () => {
  await withInspectionState(async (state) => {
    const events = state.path("released-fetch-events.jsonl");
    const ids = ["selected", "supplemental"];
    const config: OpenClawConfig = {
      agents: { entries: { main: { workspace: state.workspaceDir } } },
      plugins: pluginConfig(
        ids.map((id) =>
          writeToolPlugin({
            root: state.path("plugins", id),
            id,
            events,
            webFetchProviderId: id,
          }),
        ),
        ids,
      ),
    };
    const loadContext = resolvePluginRuntimeLoadContext({ config, env: process.env });
    await using inspection = await inspectionLease({
      loadContext,
      scopes: [toolScope(config, state.workspaceDir, ["selected_tool"], "main")],
    });
    assert(inspection.registry, "Expected the selected inspection registry");
    const pending = withPluginRuntimeRegistryScope(inspection.registry, () =>
      resolvePluginWebFetchProvidersAsync({
        config,
        onlyPluginIds: ids,
        manifestRecords: loadContext.manifestRegistry?.plugins,
      }),
    );
    const rejected = expect(pending).rejects.toThrow(
      /Plugin (?:inventory has retired|tool inspection has been released)/,
    );
    await inspection.release();
    await rejected;
    expect(readEvents(events, "register").map(({ plugin }) => plugin)).toEqual(["selected"]);
  });
});
