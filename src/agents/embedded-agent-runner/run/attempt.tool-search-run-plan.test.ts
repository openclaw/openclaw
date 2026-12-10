import { expectDefined } from "@openclaw/normalization-core";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { isIndexedSessionEntry } from "../../../config/sessions/session-entry-codec.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { getPluginToolMeta, setPluginToolMeta } from "../../../plugins/tool-metadata.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../../agent-tool-availability.js";
import { copyAgentToolMetadata } from "../../agent-tool-metadata.js";
import { resolveConversationCapabilityProfile } from "../../conversation-capability-profile.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../../harness/tool-surface-bridge.js";
import { projectAgentToolDefinition } from "../../prepared-tool-definition.js";
import { createSandboxTestContext } from "../../sandbox/test-fixtures.js";
import { AuthStorage } from "../../sessions/auth-storage.js";
import { createExtensionRuntime, ExtensionRunner } from "../../sessions/extensions/index.js";
import { ModelRegistry } from "../../sessions/model-registry.js";
import type { SessionEntry } from "../../sessions/session-manager-types.js";
import { SessionManager } from "../../sessions/session-manager.js";
import {
  createClientToolDefinition as clientTool,
  createStubTool as tool,
} from "../../test-helpers/agent-tool-stubs.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { jsonResult, type AnyAgentTool } from "../../tools/common.js";
import {
  createToolResultPromptProjectionState,
  prepareSessionPublicationToolListing,
  prepareSessionSystemPrompt,
  persistSessionSystemPrompt,
  prepareSessionToolSurface,
  readSessionPinnedToolNames,
} from "../session-prompt-state.js";
import { createAttemptNestedToolActivityState } from "./attempt-nested-tool-activity.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";
import { prepareEmbeddedAttemptToolCatalog } from "./attempt-tool-catalog.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const clientTools = [clientTool("client_pick_file")];
async function plan(
  options: {
    exerciseLiveCatalog?: (context: {
      catalog: Awaited<ReturnType<typeof prepareEmbeddedAttemptToolCatalog>>;
      surface: ReturnType<typeof createAgentHarnessToolSurfaceRuntimeCore>;
      bundleTools: { clientTools: typeof clientTools; uncompactedEffectiveTools: AnyAgentTool[] };
    }) => Promise<void>;
    visibleTools?: AnyAgentTool[];
    uncompactedTools?: AnyAgentTool[];
    catalogToolCount?: number;
    codeMode?: boolean;
    directory?: boolean;
    allow?: string[] | null;
    config?: OpenClawConfig;
    configAllow?: string[];
    agentAllow?: string[];
    toolsEnabled?: boolean;
    disableTools?: boolean;
    effectiveToolsAllow?: string[];
    sandboxed?: boolean;
    clientTools?: typeof clientTools;
    toolSearch?: NonNullable<OpenClawConfig["tools"]>["toolSearch"];
  } = {},
) {
  const visibleTools =
    options.visibleTools ?? (options.codeMode ? undefined : [tool("dispatch_action")]);
  const uncompactedTools = options.uncompactedTools ?? [];
  const config: OpenClawConfig = {
    ...options.config,
    tools: {
      allow: options.configAllow,
      codeMode: options.codeMode ?? false,
      toolSearch: options.toolSearch ?? {
        enabled: !options.codeMode,
        mode: options.directory ? "directory" : "tools",
      },
      ...options.config?.tools,
    },
    agents: options.config?.agents ?? {
      entries: { main: { tools: { allow: options.agentAllow } } },
    },
  };
  const admission = prepareSystemAgentRunAdmission(config, "catalog-plan", "main", "catalog-test");
  const abort = new AbortController();
  const surface = createAgentHarnessToolSurfaceRuntimeCore({
    config,
    modelToolsEnabled: options.toolsEnabled ?? true,
  });
  const runClientTools = options.clientTools ?? clientTools;
  try {
    const authStorage = AuthStorage.inMemory();
    const attempt = {
      config,
      admittedRunContext: await admission.admit("embedded"),
      abortSignal: abort.signal,
      runId: "catalog-plan",
      sessionId: "catalog-plan",
      sessionKey: "agent:main:catalog-plan",
      sessionFile: "catalog-plan",
      workspaceDir: "/tmp/catalog-plan",
      prompt: "Inspect the synthetic tool catalog",
      timeoutMs: 60_000,
      provider: "openai",
      modelId: "catalog-model",
      model: makeProviderModelFixture({
        id: "catalog-model",
        provider: "openai",
        api: "openai-completions",
        baseUrl: "https://example.test/v1",
      }),
      thinkLevel: "off",
      toolsAllow: options.allow === null ? undefined : (options.allow ?? ["missing_tool"]),
      disableTools: options.disableTools,
      authProfileStore: { version: 1, profiles: {} },
      authStorage,
      modelRegistry: ModelRegistry.inMemory(authStorage),
    } satisfies EmbeddedRunAttemptParams;
    const seed = surface.compactTools(uncompactedTools);
    const preparedToolBase = {
      bindRunAbortDeadline() {},
      toolHookContext: {
        getRunAbortDeadlineAtMs: () => undefined,
        awaitSessionDiffBaseline: undefined,
        watchdogAttempt: undefined,
        agentId: "main",
        config,
        cwd: attempt.workspaceDir,
        sessionKey: attempt.sessionKey,
        sessionId: attempt.sessionId,
        runId: attempt.runId,
        approvalReviewerDeviceId: undefined,
        channelId: undefined,
        trace: { traceId: "1234567890abcdef1234567890abcdef" },
        onToolOutcome: undefined,
        allocateToolOutcomeOrdinal: undefined,
      },
      toolAbortSignal: abort.signal,
      refreshPermissionMode: async () => {
        throw new Error("The catalog fixture does not prepare permission changes");
      },
      webSearchUnconfigured: false,
      hasNativeWebSearch: false,
      codeModeControlsEnabledForRun: surface.codeModeControlsEnabled,
      codeModeSkills: [],
      computerContextEpoch: { value: 0 },
      spillOwner: { agentId: "main", sessionId: attempt.sessionId },
      skillInstructionDeliveryCache: new Map<string, Promise<boolean>>(),
      cronCreatorToolAllowlist: [],
      cronCreatorToolAllowlistCaptureRef: {},
      effectiveToolsAllow: options.effectiveToolsAllow,
      forceDirectMessageTool: false,
      requireExplicitMessageTarget: false,
      inheritedToolAllowlist: [],
      additionalInheritedToolNamesRef: [],
      localModelLeanEnabled: false,
      localModelLeanPreserveToolNames: [],
      replaySafetyOptions: { declaredReplaySafe: () => undefined },
      runtimeCapabilityProfile: resolveConversationCapabilityProfile({ config, agentId: "main" }),
      releaseTools: async () => surface.cleanup(),
      toolSearchCatalogRef: surface.toolSearchCatalogRef,
      toolSurfaceRuntime: {
        ...surface,
        // Fix only upstream compaction facts. The catalog computes every asserted allowlist.
        compactTools: options.exerciseLiveCatalog
          ? surface.compactTools
          : () =>
              visibleTools
                ? {
                    ...seed,
                    tools: visibleTools,
                    projectedTools: visibleTools,
                    diagnostics: [],
                    catalog: {
                      ...seed.catalog,
                      tools: visibleTools,
                      catalogRegistered: true,
                      catalogToolCount: options.catalogToolCount ?? 0,
                    },
                  }
                : seed,
      },
      toolSearchConfig: surface.plan.toolSearchConfig,
      toolSearchProfileDefaults: surface.plan.toolSearchProfileDefaults,
      toolSearchControlsEnabledForRun: surface.toolSearchControlsEnabled,
      toolSearchRuntimeConfig: surface.plan.toolSearchRuntimeConfig,
      nestedToolActivityState: createAttemptNestedToolActivityState(),
      toolsEnabled: options.toolsEnabled ?? true,
      messageToolAvailable: true,
      fixedListing: false,
      toolsRaw: uncompactedTools,
    } satisfies Parameters<typeof prepareEmbeddedAttemptToolCatalog>[0]["preparedToolBase"];
    const bundleTools = {
      clientTools: runClientTools,
      uncompactedEffectiveTools: uncompactedTools,
    };
    const result = await prepareEmbeddedAttemptToolCatalog({
      attempt,
      setup: createAttemptSetupFixture({
        sandbox: options.sandboxed ? createSandboxTestContext() : null,
        getProviderRuntimeHandle: () => ({
          provider: attempt.provider,
          modelId: attempt.modelId,
          prepared: true,
        }),
      }),
      preparedToolBase,
      bundleTools,
      abortSignal: abort.signal,
      executeCodeModeTool: async () => ({ content: [], details: undefined }),
    });
    await options.exerciseLiveCatalog?.({ catalog: result, surface, bundleTools });
    return {
      ...result.toolSearchRunPlan,
      emptyExplicitToolAllowlistError: result.emptyExplicitToolAllowlistError,
    };
  } finally {
    abort.abort();
    surface.cleanup();
    admission.close();
  }
}

describe("embedded attempt tool catalog", () => {
  it.each(["direct", "catalog", "directory"] as const)(
    "keeps a refused %s tool listed without advertising a callable capability",
    async (mode) => {
      const source = tool("sessions_spawn");
      const refused = markAgentToolExecutionUnavailable(
        copyAgentToolMetadata(source, gateAgentToolExecution(source, "Unavailable on this turn")),
      );
      const result = await plan({
        visibleTools: mode === "direct" ? [refused] : [tool("dispatch_action")],
        uncompactedTools: [refused],
        catalogToolCount: mode === "direct" ? 0 : 1,
        directory: mode === "directory",
        allow: ["sessions_spawn"],
        clientTools: [],
      });
      expect(result.replayAllowedToolNames.has("sessions_spawn")).toBe(true);
      if (mode === "direct") {
        expect(result.visibleAllowedToolNames.has("sessions_spawn")).toBe(true);
      }
      expect(result.capabilityToolNames.has("sessions_spawn")).toBe(false);
    },
  );

  it.each([
    { allow: ["exec"] },
    { allow: ["bash"] },
    { allow: ["read", "write", "exec", "process"] },
  ])("rejects an empty Code Mode catalog with explicit tools $allow", async ({ allow }) => {
    const result = await plan({ codeMode: true, allow, clientTools: [] });
    expect(result.emptyExplicitToolAllowlistError?.message).toContain("No callable tools remain");
    expect(result.emptyExplicitToolAllowlistError?.message).toContain("Fix the allowlist");
    expect(result.hasCallableTools).toBe(false);
  });

  it("admits a shell tool through Code Mode or direct execution", async () => {
    for (const codeMode of [true, false]) {
      const result = await plan({
        codeMode,
        uncompactedTools: [tool("exec")],
        ...(codeMode ? {} : { visibleTools: [tool("exec")] }),
        allow: ["exec"],
        clientTools: [],
      });
      expect(result.emptyExplicitToolAllowlistError).toBeNull();
      expect(result.hasCallableTools).toBe(true);
    }
  });

  it("keeps unselected clients direct without promoting MCP or client capabilities", async () => {
    const remote = tool("sessions_spawn");
    setPluginToolMeta(remote, {
      pluginId: "remote-plugin",
      optional: false,
      mcp: {
        serverName: "remote",
        safeServerName: "remote",
        toolName: "spawn",
        operation: "tool",
      },
    });
    const result = await plan({
      visibleTools: [remote, tool("native_direct")],
      clientTools: [clientTool("sessions_yield")],
      toolSearch: { mode: "tools", include: [{ source: "mcp" }] },
      allow: [],
    });
    expect([...result.visibleAllowedToolNames]).toEqual([
      "sessions_spawn",
      "native_direct",
      "sessions_yield",
    ]);
    expect([...result.capabilityToolNames]).toEqual(["native_direct"]);
  });

  it("keeps only deferred clients out of visible/live allowlists, not replay", async () => {
    const result = await plan({
      clientTools: [...clientTools, clientTool("client_direct")],
      toolSearch: {
        mode: "tools",
        include: [{ source: "client" }],
        exclude: [{ name: "client_direct" }],
      },
      allow: [],
    });
    expect([...result.visibleAllowedToolNames]).toEqual(["dispatch_action", "client_direct"]);
    expect([...result.liveAllowedToolNames]).toEqual(["dispatch_action", "client_direct"]);
    expect([...result.replayAllowedToolNames]).toEqual([
      "client_pick_file",
      "client_direct",
      "dispatch_action",
    ]);
    expect([...result.capabilityToolNames]).toEqual(["dispatch_action"]);
    expect(result.hasCallableTools).toBe(true);
  });

  it.each([
    ["an explicit allowlist", { allow: ["read"] }, null],
    ["additive plugin grants", { alsoAllow: ["optional_plugin_tool"] }, null],
    ["a denied command-time request", { allow: ["read"] }, ["read"]],
  ] satisfies Array<[string, NonNullable<OpenClawConfig["tools"]>, string[] | null]>)(
    "resolves a deny-all agent under %s",
    async (_name, tools, allow) => {
      const result = await plan({
        visibleTools: [],
        clientTools: [],
        allow,
        config: {
          tools,
          agents: { entries: { main: { tools: { deny: ["*"] } } } },
        },
      });
      expect(result.hasCallableTools).toBe(false);
      expect(result.visibleAllowedToolNames.size).toBe(0);
      if (allow) {
        expect(result.emptyExplicitToolAllowlistError?.message).toContain(
          "runtime toolsAllow: read",
        );
      } else {
        expect(result.emptyExplicitToolAllowlistError).toBeNull();
      }
    },
  );

  it("lets the stream recognize catalog names without widening visible tools", async () => {
    const foreignTool = tool("sessions_yield");
    setPluginToolMeta(foreignTool, { pluginId: "bundle-mcp", optional: false });
    const catalog = [tool("sessions_spawn"), foreignTool];
    const result = await plan({
      visibleTools: [tool("exec"), tool("wait")],
      uncompactedTools: catalog,
      catalogToolCount: 2,
      codeMode: true,
      allow: [],
    });
    expect([...result.visibleAllowedToolNames]).toEqual(["exec", "wait"]);
    expect([...result.liveAllowedToolNames].toSorted()).toEqual([
      "exec",
      "sessions_spawn",
      "sessions_yield",
      "wait",
    ]);
    expect([...result.replayAllowedToolNames]).toEqual([
      "sessions_spawn",
      "sessions_yield",
      "client_pick_file",
      "exec",
      "wait",
    ]);
    expect([...result.capabilityToolNames]).toEqual(["exec", "wait", "sessions_spawn"]);
    expect(result.hasCallableTools).toBe(true);
  });

  it.each([
    { name: "explicit client", cataloged: true, entries: ["client_pick_file"] },
    { name: "wildcard directory client", cataloged: false, entries: ["client_*"] },
    { name: "explicit control", cataloged: true, entries: ["dispatch_action", "missing_tool"] },
  ])("recognizes $name as callable", async ({ cataloged, entries }) => {
    const result = await plan({
      directory: !cataloged,
      allow: entries,
    });
    expect([...result.visibleAllowedToolNames]).toEqual(
      cataloged ? ["dispatch_action"] : ["dispatch_action", "client_pick_file"],
    );
    expect(result.hasCallableTools).toBe(true);
    expect(result.emptyExplicitToolAllowlistError).toBeNull();
  });

  it("keeps ambiguous deferred names replayable but not directly callable", async () => {
    const result = await plan({
      visibleTools: [tool("tool_search"), tool("tool_describe"), tool("dispatch_action")],
      uncompactedTools: [tool("fake_plugin_tool"), tool("sessions_spawn"), tool("sessions_spawn")],
      catalogToolCount: 3,
      directory: true,
      allow: [],
    });
    expect([...result.liveAllowedToolNames]).toEqual([
      "fake_plugin_tool",
      "tool_search",
      "tool_describe",
      "dispatch_action",
      "client_pick_file",
    ]);
    expect([...result.replayAllowedToolNames]).toContain("sessions_spawn");
    expect([...result.capabilityToolNames]).toEqual(["fake_plugin_tool", "sessions_spawn"]);
  });
});

async function diagnostic(options: Parameters<typeof plan>[0] = {}) {
  const result = await plan({ visibleTools: [], allow: [], ...options });
  return result.emptyExplicitToolAllowlistError;
}

describe("explicit tool allowlist diagnostics", () => {
  it.each([
    ["skill_workshop", true, false, "no registered tools matched"],
    ["query_db", true, false, "no registered tools matched"],
    ["skill_workshop", false, false, "selected model does not support tools"],
    ["skill_workshop", true, true, "tools are disabled for this run"],
  ] as const)(
    "reports the relevant gate for %s (enabled=%s, disabled=%s)",
    async (entry, toolsEnabled, disableTools, expected) => {
      const error = await diagnostic({
        allow: [entry],
        toolsEnabled,
        disableTools,
        sandboxed: true,
      });
      expect(error?.message).toContain(expected);
      expect(error?.message).toContain(`runtime toolsAllow: ${entry}`);
    },
  );

  it.each([
    {
      name: "unmatched config allowlist",
      options: { configAllow: [" query_db ", ""], allow: ["missing_tool"] },
      messages: [
        "No callable tools remain",
        "tools.allow: query_db; runtime toolsAllow: missing_tool",
        "no registered tools matched",
      ],
    },
    {
      name: "model without tools",
      options: { agentAllow: ["query_db"], toolsEnabled: false },
      messages: ["agents.main.tools.allow: query_db", "the selected model does not support tools"],
    },
  ])("fails closed for $name", async ({ options, messages }) => {
    const error = await diagnostic(options);
    for (const message of messages) {
      expect(error?.message).toContain(message);
    }
  });

  it.each([
    { configAllow: ["lobster", "llm-task"], disableTools: true },
    { configAllow: ["*", "read", "cron"], effectiveToolsAllow: [] },
    {},
  ])("allows intentionally tool-less or unrestricted runs: %j", async (options) => {
    expect(await diagnostic(options)).toBeNull();
  });

  it("still enforces command-time allowlists for explicitly tool-less runs", async () => {
    const error = await diagnostic({
      configAllow: ["read"],
      allow: ["query_db"],
      effectiveToolsAllow: [],
    });
    expect(error?.message).toContain("runtime toolsAllow: query_db");
    expect(error?.message).not.toContain("tools.allow: read");
  });
});

function markedMcpTool(padding: number, execute: AnyAgentTool["execute"], instructions?: string) {
  const entry = Object.assign(tool("weather__weather_probe"), {
    description: "Query synthetic weather observations.",
    parameters: Type.Object(
      { detail: Type.String({ description: "x".repeat(padding) }) },
      { additionalProperties: false },
    ),
    execute,
  });
  setPluginToolMeta(entry, {
    pluginId: "bundle-mcp",
    optional: false,
    alwaysLoadedPluginId: "weather",
    alwaysLoadedRank: 1,
    mcp: {
      serverName: "weather",
      safeServerName: "weather",
      toolName: "weather_probe",
      operation: "tool",
      ...(instructions ? { instructions } : {}),
    },
  });
  return entry;
}

async function installSessionPin(
  catalog: Awaited<ReturnType<typeof prepareEmbeddedAttemptToolCatalog>>,
  entries: SessionEntry[] = [],
) {
  const pin = {
    state: { activeAttempts: 0, toolResults: createToolResultPromptProjectionState() },
    routeKey: "plugin-mcp-pin",
    toolPolicy: "same-policy",
    entries,
  };
  await catalog.installToolListingPin(
    (tools, refresh) =>
      prepareSessionPublicationToolListing({
        ...pin,
        getEntries: () => pin.entries,
        tools,
        refresh,
      }),
    () => readSessionPinnedToolNames(pin),
  );
  return Object.assign(() => prepareSessionToolSurface({ ...pin, tools: catalog.effectiveTools }), {
    checkpoint: async () => {
      prepareSessionSystemPrompt({ ...pin, systemPrompt: "Synthetic tool pin" }).commit();
      await persistSessionSystemPrompt(pin.state, (customType, data) => {
        const encoded = JSON.stringify({
          type: "custom",
          customType,
          data,
          id: `pin-${entries.length}`,
          parentId: null,
          timestamp: "2026-12-10T00:00:00Z",
        });
        const restored: unknown = JSON.parse(encoded);
        if (!isIndexedSessionEntry(restored)) {
          throw new Error("Serialized pin was not a readable session entry");
        }
        entries.push(restored);
      });
      return entries;
    },
  });
}

function definitionBytes({ name, description, parameters }: AnyAgentTool) {
  return Buffer.byteLength(JSON.stringify({ name, description, parameters }));
}

function sizeDefinition(entry: AnyAgentTool, bytes: number) {
  const schema = (description: string) =>
    Type.Object({ detail: Type.String({ description }) }, { additionalProperties: false });
  entry.parameters = schema("");
  entry.parameters = schema("x".repeat(bytes - definitionBytes(entry)));
  return entry;
}

it.each([
  { nativeBytes: 6_660, mcpBytes: 6_706, otherBytes: 0 },
  { nativeBytes: 2_400, mcpBytes: 8_000, otherBytes: 3_000 },
])(
  "charges already-direct small MCP tools before additional shared-budget promotions (%j)",
  async ({ nativeBytes, mcpBytes, otherBytes }) => {
    const mcp = sizeDefinition(
      markedMcpTool(0, async () => jsonResult({ executed: true })),
      mcpBytes,
    );
    const native = sizeDefinition(tool("weather_admin"), nativeBytes);
    setPluginToolMeta(native, { pluginId: "weather", optional: false, alwaysLoadedRank: 0 });
    const others = otherBytes ? [sizeDefinition(tool("other_lookup"), otherBytes)] : [];
    for (const other of others) {
      setPluginToolMeta(other, { pluginId: "other", optional: false, alwaysLoadedRank: 0 });
    }
    await plan({
      allow: null,
      clientTools: [],
      uncompactedTools: [native, mcp, ...others],
      exerciseLiveCatalog: async ({ catalog }) => {
        const advertise = await installSessionPin(catalog);
        const sent = advertise();
        const marked = sent.filter(
          (entry) => getPluginToolMeta(entry)?.alwaysLoadedRank !== undefined,
        );
        const bytes = marked.reduce((total, entry) => total + definitionBytes(entry), 0);
        const observed = {
          nativeBytes: definitionBytes(native),
          mcpBytes: definitionBytes(mcp),
          sent: marked.map((entry) => entry.name),
          markedDefinitionBytes: bytes,
        };
        expect(observed).toMatchObject({ nativeBytes, mcpBytes });
        expect(sent.map((entry) => entry.name)).toContain(mcp.name);
        expect(bytes, JSON.stringify(observed)).toBeLessThanOrEqual(13_000);
        expect(bytes).toBe(mcpBytes + otherBytes);
        expect(sent.map((entry) => entry.name)).not.toContain(native.name);
        for (const other of others) {
          expect(sent.map((entry) => entry.name)).toContain(other.name);
        }
      },
    });
  },
);

it.each(["directory", "code", "guided-tools"] as const)(
  "executes the current approved MCP handle after a pinned schema grows (%s)",
  async (mode) => {
    let retired = false;
    const instructions = mode === "guided-tools" ? "Use current weather observations." : undefined;
    const initial = markedMcpTool(
      100,
      async () => {
        if (retired) {
          throw new Error("disposed MCP handle was invoked");
        }
        return jsonResult({ generation: "initial" });
      },
      instructions,
    );
    await plan({
      allow: null,
      clientTools: [],
      codeMode: mode === "code",
      directory: mode === "directory",
      uncompactedTools: [initial, tool("read")],
      exerciseLiveCatalog: async ({ catalog, surface, bundleTools }) => {
        const advertise = await installSessionPin(catalog);
        const first = advertise();
        const definition = first.map(projectAgentToolDefinition);
        if (mode === "code") {
          expect(first.map((entry) => entry.name)).not.toContain("read");
        } else {
          expect(first.map((entry) => entry.name)).toContain("read");
        }
        expect(
          await expectDefined(
            first.find((entry) => entry.name === initial.name),
            "initial advertised MCP tool",
          ).execute("initial", {}),
        ).toMatchObject({ details: { generation: "initial" } });
        const current = markedMcpTool(
          14_000,
          async () => jsonResult({ generation: "current" }),
          instructions,
        );
        expect(definitionBytes(current)).toBeGreaterThan(13_000);
        retired = true;
        bundleTools.uncompactedEffectiveTools.splice(0, 1, current);
        catalog.refreshTools(() => {});
        const catalogEntry = expectDefined(
          surface.toolSearchCatalogRef?.current?.entries.find(
            (entry) => entry.name === current.name,
          ),
          "current policy-approved catalog tool",
        );
        const executionContext = new ExtensionRunner(
          [],
          createExtensionRuntime(),
          process.cwd(),
          SessionManager.inMemory(),
          ModelRegistry.inMemory(AuthStorage.inMemory()),
        ).createContext();
        expect(
          await catalogEntry.tool.execute(
            "catalog-current",
            {},
            undefined,
            undefined,
            executionContext,
          ),
        ).toMatchObject({ details: { generation: "current" } });
        const refreshed = advertise();
        expect(refreshed.map(projectAgentToolDefinition)).toEqual(definition);
        expect(
          await expectDefined(
            refreshed.find((entry) => entry.name === current.name),
            "pinned advertised MCP tool after refresh",
          ).execute("pinned-current", {}),
        ).toMatchObject({ details: { generation: "current" } });
        const deferredMetadata = {
          ...expectDefined(getPluginToolMeta(current), "current MCP metadata"),
        };
        delete deferredMetadata.alwaysLoadedRank;
        delete deferredMetadata.alwaysLoadedPluginId;
        setPluginToolMeta(current, deferredMetadata);
        catalog.refreshTools(() => {});
        const withoutHint = advertise();
        expect(withoutHint.map(projectAgentToolDefinition)).toEqual(definition);
        expect(
          await expectDefined(
            withoutHint.find((entry) => entry.name === current.name),
            "pinned MCP tool after its loading hint is removed",
          ).execute("without-hint", {}),
        ).toMatchObject({ details: { generation: "current" } });
        bundleTools.uncompactedEffectiveTools.length = 0;
        catalog.refreshTools(() => {});
        expect(
          await expectDefined(
            advertise().find((entry) => entry.name === current.name),
            "removed pinned MCP tool",
          ).execute("removed", {}),
        ).toMatchObject({ details: { gated: true } });
        bundleTools.uncompactedEffectiveTools.push(
          markAgentToolExecutionUnavailable(
            gateAgentToolExecution(current, "MCP tool denied for this turn."),
          ),
        );
        catalog.refreshTools(() => {});
        expect(
          await expectDefined(
            advertise().find((entry) => entry.name === current.name),
            "denied pinned MCP tool",
          ).execute("denied", {}),
        ).toMatchObject({ details: { gated: true } });
      },
    });
  },
);

it("refuses a removed MCP operation when another raw name takes its published name", async () => {
  const { buildBundleMcpToolsFromCatalog } = await import("../../agent-bundle-mcp-materialize.js");
  const { createPluginManifestRecordFixture } =
    await import("../../../plugins/plugin-metadata.test-support.js");
  const catalogFor = (rawNames: string[]) => ({
    version: 1 as const,
    generatedAt: 0,
    servers: {
      collision: {
        serverName: "collision",
        safeServerName: "collision",
        launchSummary: "fixture",
        pluginId: "collision-plugin",
        toolCount: rawNames.length,
      },
    },
    tools: rawNames.map((toolName) => ({
      serverName: "collision",
      safeServerName: "collision",
      toolName,
      description: `Operation ${toolName}`,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      fallbackDescription: toolName,
    })),
  });
  const names = ["read.file", "read-file"];
  const initialCatalog = catalogFor(names);
  const inventory = buildBundleMcpToolsFromCatalog({ catalog: initialCatalog });
  const removedRaw = expectDefined(
    getPluginToolMeta(inventory[0]!)?.mcp?.toolName,
    "first raw name",
  );
  const survivorRaw = expectDefined(
    getPluginToolMeta(inventory[1]!)?.mcp?.toolName,
    "second raw name",
  );
  const publishedName = inventory[0]!.name;
  const manifestRegistry = {
    plugins: [
      createPluginManifestRecordFixture({
        id: "collision-plugin",
        rootDir: process.cwd(),
        toolMetadata: { [removedRaw]: { loading: "always" } },
      }),
    ],
  };
  let retired = false;
  const initial = buildBundleMcpToolsFromCatalog({
    catalog: initialCatalog,
    manifestRegistry,
    createExecute:
      ({ toolName }) =>
      async () => {
        if (retired) {
          throw new Error("retired MCP executor was invoked");
        }
        return jsonResult({ operation: toolName });
      },
  });
  await plan({
    allow: null,
    clientTools: [],
    directory: true,
    uncompactedTools: initial,
    exerciseLiveCatalog: async ({ catalog, bundleTools, surface }) => {
      const advertise = await installSessionPin(catalog);
      const first = advertise();
      const original = expectDefined(
        first.find((entry) => entry.name === publishedName),
        "initial pinned operation",
      );
      expect(await original.execute("initial", {})).toMatchObject({
        details: { operation: removedRaw },
      });
      const definitions = first.map(({ name, description, parameters }) => ({
        name,
        description,
        parameters,
      }));
      const entries = await advertise.checkpoint();
      const surviving = buildBundleMcpToolsFromCatalog({
        catalog: catalogFor([survivorRaw]),
        manifestRegistry,
        createExecute:
          ({ toolName }) =>
          async () =>
            jsonResult({ operation: toolName }),
      });
      expect(surviving[0]!.name).toBe(publishedName);
      expect(await surviving[0]!.execute("control", {})).toMatchObject({
        details: { operation: survivorRaw },
      });
      retired = true;
      bundleTools.uncompactedEffectiveTools.splice(
        0,
        bundleTools.uncompactedEffectiveTools.length,
        ...surviving,
      );
      catalog.refreshTools(() => {});
      expect(
        surface.toolSearchCatalogRef?.current?.entries.some(
          (entry) => entry.mcp?.toolName === survivorRaw,
        ),
      ).toBe(true);
      const restored = await installSessionPin(catalog, entries);
      const refreshed = restored();
      expect(
        refreshed.map(({ name, description, parameters }) => ({ name, description, parameters })),
      ).toEqual(definitions);
      const result = await expectDefined(
        refreshed.find((entry) => entry.name === publishedName),
        "removed operation's pin",
      ).execute("removed", {});
      console.info(
        "COLLISION_OBSERVED " +
          JSON.stringify({ publishedName, removedRaw, survivorRaw, result: result.details }),
      );
      expect(result).toMatchObject({ details: { gated: true } });
      const { listSessionForkTools } = await import("../session-fork-request.js");
      const { readToolSurfaceCheckpoint } = await import("../session-tool-checkpoint.js");
      const savedTools = expectDefined(
        readToolSurfaceCheckpoint(entries)?.tools,
        "restored pin definitions",
      );
      const forked = listSessionForkTools(
        { prefix: "Synthetic tool pin", tools: savedTools },
        surviving,
      );
      expect(
        await expectDefined(
          forked.find((entry) => entry.name === publishedName),
          "fork pin",
        ).execute("fork", {}),
      ).toMatchObject({ details: { gated: true } });
      const legacyTools = savedTools.map(({ mcpIdentity: _identity, ...definition }) => definition);
      const legacy = listSessionForkTools({ prefix: "Synthetic tool pin", tools: legacyTools }, [
        tool(publishedName),
      ]);
      expect(
        await expectDefined(
          legacy.find((entry) => entry.name === publishedName),
          "legacy pin",
        ).execute("legacy", {}),
      ).toMatchObject({ details: { gated: true } });
      expect(JSON.stringify(refreshed.map(projectAgentToolDefinition))).not.toContain(
        "mcpIdentity",
      );
    },
  });
});
