import { describe, expect, it } from "vitest";
import {
  captureAgent,
  createTurnSequenceStream,
  makeCall,
} from "../../../../packages/agent-core/src/agent-loop.test-support.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { setPluginToolMeta } from "../../../plugins/tool-metadata.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import { fixtureCatalog } from "../../agent-bundle-mcp-fixture.test-support.js";
import { buildBundleMcpToolsFromCatalog } from "../../agent-bundle-mcp-materialize.js";
import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../../agent-tool-availability.js";
import { copyAgentToolMetadata } from "../../agent-tool-metadata.js";
import { resolveConversationCapabilityProfile } from "../../conversation-capability-profile.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../../harness/tool-surface-bridge.js";
import { createSandboxTestContext } from "../../sandbox/test-fixtures.js";
import { AuthStorage } from "../../sessions/auth-storage.js";
import { ModelRegistry } from "../../sessions/model-registry.js";
import { SessionManager } from "../../sessions/session-manager.js";
import {
  createClientToolDefinition as clientTool,
  createStubTool as tool,
} from "../../test-helpers/agent-tool-stubs.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { jsonResult, type AnyAgentTool } from "../../tools/common.js";
import { listSessionForkTools } from "../session-fork-request.js";
import {
  createToolResultPromptProjectionState,
  persistSessionSystemPrompt,
  prepareSessionSystemPrompt,
  prepareSessionToolSurface,
  readReservedMcpNames,
  readSessionPinnedTools,
  readSessionToolReservations,
  readSessionToolSnapshot,
} from "../session-prompt-state.js";
import { createAttemptNestedToolActivityState } from "./attempt-nested-tool-activity.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";
import { wrapStreamFnTrimToolCallNames } from "./attempt-tool-call-stream-normalization.js";
import { wrapStreamFnPromoteStandaloneTextToolCalls } from "./attempt-tool-call-text-promotion.js";
import { prepareEmbeddedAttemptToolCatalog } from "./attempt-tool-catalog.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const clientTools = [clientTool("client_pick_file")];
type LiveCatalog = Awaited<ReturnType<typeof prepareEmbeddedAttemptToolCatalog>>;
async function plan(
  options: {
    exerciseLiveCatalog?: (catalog: LiveCatalog, tools: AnyAgentTool[]) => Promise<void>;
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
      childToolPolicyCapture: {},
      additionalInheritedToolNamesRef: [],
      localModelLeanEnabled: false,
      localModelLeanPreserveToolNames: [],
      replaySafetyOptions: { declaredReplaySafe: () => undefined },
      runtimeCapabilityProfile: resolveConversationCapabilityProfile({ config, agentId: "main" }),
      releaseTools: async () => surface.cleanup(),
      toolSearchCatalogRef: surface.toolSearchCatalogRef,
      toolSurfaceRuntime: {
        ...surface,
        compactTools: (...args) => {
          if (options.exerciseLiveCatalog) {
            return surface.compactTools(...args);
          }
          const seed = surface.compactTools(uncompactedTools);
          const visibleTools =
            options.visibleTools ?? (options.codeMode ? undefined : [tool("dispatch_action")]);
          return visibleTools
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
            : seed;
        },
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
      bundleTools: { clientTools: runClientTools, uncompactedEffectiveTools: uncompactedTools },
      abortSignal: abort.signal,
      executeCodeModeTool: async (request) => {
        const { toolCallId, input, signal, onUpdate, acceptResultBeforeProjection } = request;
        const { ExtensionRunner, createExtensionRuntime } =
          await import("../../sessions/extensions/index.js");
        const context = new ExtensionRunner(
          [],
          createExtensionRuntime(),
          process.cwd(),
          SessionManager.inMemory(),
          attempt.modelRegistry,
        ).createContext();
        return acceptResultBeforeProjection(
          await request.tool.execute(toolCallId, input, signal, onUpdate, context),
        );
      },
    });
    await options.exerciseLiveCatalog?.(result, uncompactedTools);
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

function recordedTools(
  calls: string[],
  catalog: ReturnType<typeof fixtureCatalog>,
  result?: string,
) {
  return buildBundleMcpToolsFromCatalog({
    catalog,
    createExecute:
      ({ toolName }) =>
      async () => {
        calls.push(toolName);
        return jsonResult(result ?? toolName);
      },
  });
}

function weatherCatalog(names: string[]) {
  return fixtureCatalog(
    "weather",
    names.map((toolName) => ({ toolName })),
  );
}

function weatherTools(calls: string[], ...names: string[]) {
  return recordedTools(calls, weatherCatalog(names));
}

function toolPin(
  manager: SessionManager,
  routeKey: string,
  toolPolicy: string,
  requesterMcpListingKey?: string,
) {
  return {
    entries: manager.getBranch(),
    routeKey,
    toolPolicy,
    requesterMcpListingKey,
    state: { activeAttempts: 0, toolResults: createToolResultPromptProjectionState() },
  };
}

async function savePin(manager: SessionManager, pin: ReturnType<typeof toolPin>) {
  prepareSessionSystemPrompt({ ...pin, systemPrompt: "Synthetic tool pin" }).commit();
  await persistSessionSystemPrompt(pin.state, (type, data) =>
    manager.appendCustomEntryAsync(type, data),
  );
}

async function installPin(catalog: LiveCatalog, pin: ReturnType<typeof toolPin>) {
  await catalog.installToolListingPin(
    (listing) => listing,
    () => readSessionPinnedTools(pin),
    (inventory) => readSessionToolReservations(pin, inventory),
    () => readSessionToolSnapshot(pin),
  );
  return () =>
    prepareSessionToolSurface({
      ...pin,
      tools: catalog.effectiveTools,
      legacyRefusalAliases: catalog.legacyRefusalAliases,
    });
}

function dispatchCalls(alias: string) {
  const dispatch = (id: string) => ({
    ...makeCall("dispatch_action", id),
    arguments: { id, args: {} },
  });
  return [[dispatch(alias)], [dispatch("mcp:weather:" + alias)]];
}

const mcpPinModes = [
  "default",
  "verified-direct-policy",
  "verified-direct-offline-policy",
  "verified-direct-inventory",
  "verified-direct-route",
  "verified-direct-model-route",
  "verified-direct-requester",
  "verified-search-policy",
  "selectors-policy",
  "selectors-guided-policy",
  "selectors",
  "suffix",
  "legacy",
  "legacy-direct",
  "legacy-direct-offline",
  "legacy-direct-offline-together",
  "legacy-direct-offline-policy",
  "legacy-direct-policy",
  "legacy-route",
  "legacy-direct-route",
  "legacy-policy",
  "legacy-requester",
];
it.each(mcpPinModes)("keeps saved MCP calls stable: %s", async (mode) => {
  const manager = SessionManager.inMemory();
  const legacy = mode.startsWith("legacy");
  const scopeChanged = mode.endsWith("-route") || mode.endsWith("-requester");
  const offlineRebuild = mode === "legacy-direct-offline-policy";
  const rebuilt = offlineRebuild || scopeChanged || mode === "legacy-policy";
  const direct = mode.includes("-direct");
  const explicitSelectors = mode.startsWith("selectors");
  const calls: string[] = [];
  const buildWeather = (...names: string[]) => {
    const source = weatherCatalog(names);
    if (mode === "selectors-guided-policy") {
      source.servers.weather!.instructions = "Use ISO dates.";
    }
    return recordedTools(calls, source);
  };
  const both = buildWeather("weather-probe", "weather.probe");
  const initial = mode === "suffix" ? both : buildWeather("weather.probe");
  const alias = mode === "suffix" ? "weather__weather-probe-2" : "weather__weather-probe";
  const selectors = {
    enabled: true,
    mode: "tools" as const,
    include: [{ source: "mcp" as const }],
    exclude: [{ source: "mcp" as const, name: alias }],
  };
  const options = {
    allow: null,
    clientTools: [],
    toolSearch: direct ? (false as const) : explicitSelectors ? selectors : undefined,
  };
  let routeKey = "mcp-alias-pin";
  let toolPolicy = "same-policy";
  let requesterMcpListingKey = mode.endsWith("-requester") ? "original-requester" : undefined;
  const pinInput = () => toolPin(manager, routeKey, toolPolicy, requesterMcpListingKey);
  const assertCalls = async (
    listed: AnyAgentTool[],
    catalog: LiveCatalog,
    originalAvailable: boolean,
  ) => {
    const available = originalAvailable && !legacy && !scopeChanged;
    calls.length = 0;
    const directCalls = explicitSelectors && available ? 11 : 1;
    const { agent } = captureAgent(listed, {
      streamFn: wrapStreamFnTrimToolCallNames(
        createTurnSequenceStream([
          ...Array.from({ length: directCalls }, (_, i) => [makeCall(alias, `direct-${i}`)]),
          ...(direct && (legacy || scopeChanged) && listed.length > 1
            ? [[makeCall(alias + "-2", "current")]]
            : []),
          ...(mode === "suffix" || direct ? [] : dispatchCalls(alias)),
          [{ type: "text", text: "done" }],
        ]),
        catalog.toolSearchRunPlan.liveAllowedToolNames,
        { unknownToolThreshold: 10 },
      ),
    });
    await agent.prompt("Check the weather");
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    if (!available) {
      expect(results[0]).toMatchObject({ toolName: alias, details: { gated: true } });
      expect(JSON.stringify(results[0]?.content)).toContain("not available");
    }
    if (mode === "suffix" || direct) {
      expect(calls).toEqual(direct && originalAvailable ? ["weather.probe"] : []);
      return;
    }
    expect(calls).toEqual([
      ...Array.from({ length: available ? directCalls : 0 }, () => "weather.probe"),
      "weather-probe",
    ]);
    expect(JSON.stringify(results.at(-2)?.content)).toContain("Ambiguous tool name");
    expect(results.at(-1)).toMatchObject({ toolName: "dispatch_action", isError: false });
  };
  await plan({
    ...options,
    uncompactedTools: initial,
    exerciseLiveCatalog: async (catalog, tools) => {
      const pin = pinInput();
      const list = await installPin(catalog, pin);
      expect(list().some((item) => item.name === alias)).toBe(true);
      await savePin(manager, pin);
      if (legacy) {
        const checkpoint = manager.getBranch().findLast((entry) => entry.type === "custom");
        if (checkpoint?.type !== "custom") {
          throw new Error("Missing saved tool checkpoint");
        }
        const data = checkpoint.data as { tools: Array<{ mcpIdentity?: string | null }> };
        await manager.appendCustomEntryAsync("openclaw.system-prompt", {
          ...data,
          tools: [
            ...data.tools.map(({ mcpIdentity: _identity, ...definition }) => definition),
            ...(rebuilt
              ? [{ name: "old_scope_only", description: "Old scope", parameters: {} }]
              : []),
          ],
        });
      }
      if (mode === "default") {
        tools.splice(0, tools.length, ...both);
        catalog.refreshTools(() => {});
        await assertCalls(list(), catalog, true);
      }
    },
  });
  if (mode === "verified-direct-model-route") {
    await manager.appendModelChange("fixture", "replacement");
  }
  if (mode.endsWith("-route") && mode !== "verified-direct-model-route") {
    routeKey = "changed-route";
  }
  toolPolicy =
    mode.endsWith("-policy") && mode !== "legacy-direct-policy" ? "changed-policy" : toolPolicy;
  requesterMcpListingKey = mode.endsWith("-requester") ? "another-requester" : undefined;
  if (mode === "selectors-policy") {
    await plan({
      ...options,
      toolSearch: { ...selectors, include: selectors.exclude, exclude: [] },
      uncompactedTools: both,
      exerciseLiveCatalog: async (catalog) => {
        const list = await installPin(catalog, pinInput());
        expect(catalog.effectiveTools.some((item) => item.name === alias + "-2")).toBe(false);
        const dispatch = list().find((item) => item.name === "dispatch_action");
        calls.length = 0;
        await dispatch!.execute("deferred", { id: "mcp:weather:" + alias + "-2", args: {} });
        expect(calls).toEqual(["weather.probe"]);
      },
    });
  }
  if (mode === "verified-direct-requester" || mode === "legacy-direct") {
    const pin = pinInput();
    const tools = [tool(alias)];
    const prior = readSessionPinnedTools(pin);
    const [shadow] = prepareSessionToolSurface({
      ...pin,
      tools,
      legacyRefusalAliases: readSessionToolReservations(pin, tools),
    });
    expect((await shadow!.execute("ordinary", {})).details).toMatchObject({ gated: true });
    if (legacy) {
      const [fork] = listSessionForkTools({ prefix: "Saved", tools: [...prior!] }, tools);
      expect((await fork!.execute("fork", {})).details).toMatchObject({ gated: true });
    }
  }
  for (const [tools, originalAvailable] of [
    ...(mode.includes("-offline") ? [[[], false] as const] : []),
    ...(direct &&
    !mode.endsWith("-together") &&
    ((legacy && !rebuilt) || mode.endsWith("-offline-policy"))
      ? [[initial, true] as const]
      : []),
    [both, true],
    [buildWeather("weather-probe"), false],
  ] as const) {
    if (mode === "legacy-direct-policy" && tools === both) {
      toolPolicy = "changed-policy";
    }
    if (mode === "suffix" && originalAvailable) {
      continue;
    }
    await plan({
      ...options,
      uncompactedTools: [...tools],
      exerciseLiveCatalog: async (catalog, inventory) => {
        if (direct) {
          expect(catalog.toolSearch.catalogRegistered).toBe(false);
        }
        const pin = pinInput();
        const list = await installPin(catalog, pin);
        const listed = list();
        if (mode === "verified-search-policy") {
          expect(catalog.effectiveTools.some((item) => item.name === alias)).toBe(false);
        }
        const offline = offlineRebuild && tools.length === 0;
        if (offline) {
          expect(listed).toEqual([]);
        } else if (rebuilt) {
          expect(listed.map((definition) => definition.name)).not.toContain("old_scope_only");
          expect(listed.find((definition) => definition.name === alias)?.description).toContain(
            "saved tool name is no longer available",
          );
        }
        if (!offline && tools.length === 0) {
          expect(listed.map((item) => item.name)).toEqual([alias]);
          expect(listed[0]?.description).toContain("saved tool name is no longer available");
        }
        if (!offline) {
          await assertCalls(listed, catalog, originalAvailable);
        }
        if (mode === "verified-direct-inventory" && tools === both) {
          const replacement = listed.find((item) => item.name !== alias);
          expect(replacement).toBeDefined();
          await replacement!.execute("replacement", {});
          expect(calls).toEqual(["weather.probe", "weather-probe"]);
        }
        if (legacy || mode.startsWith("verified-")) {
          await savePin(manager, pin);
        }
        if (offline) {
          inventory.push(...initial);
          catalog.refreshTools(() => {});
          await assertCalls(list(), catalog, true);
        }
        if (legacy && !offline) {
          expect(
            readSessionPinnedTools(pinInput())?.find((definition) => definition.name === alias),
          ).toMatchObject({ mcpIdentity: "legacy:unavailable" });
        }
      },
    });
  }
});

it.each([false, true])(
  "keeps old requester aliases private unless they collide with a live tool (persisted=%s)",
  async (persisted) => {
    const manager = SessionManager.inMemory();
    const seen = new Set<string>();
    const memory = toolPin(manager, "weather", "active");
    for (const requesterMcpListingKey of ["alice", "bob", "alice", "bob"]) {
      const tools = weatherTools(
        [],
        requesterMcpListingKey === "alice" ? "weather.probe" : "weather-probe",
      );
      const pin = persisted
        ? toolPin(manager, "weather", "active", requesterMcpListingKey)
        : { ...memory, requesterMcpListingKey };
      const listed = prepareSessionToolSurface({
        ...pin,
        tools,
        legacyRefusalAliases: readSessionToolReservations(pin, tools),
      });
      expect(listed).toHaveLength(seen.size ? 2 : 1);
      const live = listed.find((item) => item.execute === tools[0]!.execute)!;
      expect(seen.has(live.name)).toBe(false);
      seen.add(live.name);
      if (persisted) {
        await savePin(manager, pin);
      } else {
        prepareSessionSystemPrompt({ ...pin, systemPrompt: "Synthetic tool pin" }).commit();
      }
    }
  },
);

it.each([false, true])(
  "counts a declared refusal toward the unavailable tool retry limit (in inventory=%s)",
  async (inInventory) => {
    const base = "weather__probe";
    const name = base + "-2";
    const refused = gateAgentToolExecution(tool(name), "Unavailable");
    const stream = wrapStreamFnTrimToolCallNames(
      createTurnSequenceStream(Array.from({ length: 11 }, (_, i) => [makeCall(name, String(i))])),
      new Set(inInventory ? [base, name] : [base]),
      { unknownToolThreshold: 10, reservedToolNames: [name] },
    );
    const model = makeProviderModelFixture({
      provider: "openai",
      id: "catalog-model",
      api: "openai-responses",
      baseUrl: "https://example.com",
    });
    const next = async () =>
      (await (await stream(model, { messages: [], tools: [refused] })).result()).content;
    for (let i = 0; i < 10; i++) {
      expect(await next()).toMatchObject([{ type: "toolCall", name }]);
    }
    expect(await next()).toMatchObject([{ type: "text", text: expect.stringContaining(name) }]);
  },
);

it("keeps case-only structured and text calls on the verified live name", async () => {
  const calls: string[] = [];
  const tools = weatherTools(calls, "weather.probe");
  const name = tools[0]!.name;
  const names = new Set([name]);
  const guard = { reservedToolNames: [name] };
  const stream = createTurnSequenceStream([
    [makeCall(name.toUpperCase(), "case")],
    [{ type: "text", text: `<function=${name.toUpperCase()}></function>` }],
    [{ type: "text", text: "done" }],
  ]);
  const { agent } = captureAgent(tools, {
    streamFn: wrapStreamFnTrimToolCallNames(
      wrapStreamFnPromoteStandaloneTextToolCalls(stream, names, undefined, guard),
      names,
      guard,
    ),
  });
  await agent.prompt("Check the weather");
  expect(calls).toEqual(["weather.probe", "weather.probe"]);
});

it("promotes the current direct name after a legacy MCP collision", async () => {
  const calls: string[] = [];
  const tools = weatherTools(calls, "weather.probe");
  const alias = tools[0]!.name;
  const listed = prepareSessionToolSurface({
    ...toolPin(SessionManager.inMemory(), "weather", "active"),
    tools,
    legacyRefusalAliases: new Set([alias]),
  });
  const allowed = new Set([alias]);
  const stream = createTurnSequenceStream([
    [{ type: "text", text: `<function=${alias}-2></function>` }],
    [{ type: "text", text: `<function=${alias}></function>` }],
    [{ type: "text", text: "done" }],
  ]);
  const { agent } = captureAgent(listed, {
    streamFn: wrapStreamFnTrimToolCallNames(
      wrapStreamFnPromoteStandaloneTextToolCalls(stream, allowed),
      allowed,
    ),
  });
  await agent.prompt("Check the weather");
  expect(calls).toEqual(["weather.probe"]);
  expect(
    agent.state.messages
      .filter((message) => message.role === "toolResult")
      .map((message) => message.toolName),
  ).toEqual([alias + "-2"]);
});

it.each(["exact", "uppercase", "retained"])(
  "restores a direct tool when its legacy suffix is no longer needed (spelling=%s)",
  async (spelling) => {
    const calls: string[] = [];
    const tools = weatherTools(calls, "weather-probe");
    const manager = SessionManager.inMemory();
    const reserved = tools[0]!.name + "-2";
    const requested = spelling === "exact" ? reserved : reserved.toUpperCase();
    await manager.appendCustomEntryAsync("openclaw.system-prompt", {
      historyId: null,
      routeKey: "weather",
      toolPolicy: "active",
      tools:
        spelling === "retained" ? [{ name: reserved, description: "Saved", parameters: {} }] : [],
      unresolvedToolNames: spelling === "retained" ? undefined : [reserved],
    });
    const pin = toolPin(manager, "weather", "active");
    const listed = prepareSessionToolSurface({
      ...pin,
      tools,
      legacyRefusalAliases: readSessionToolReservations(pin, tools),
    });
    if (spelling === "retained") {
      expect(listed.map((item) => item.name)).toEqual([reserved, tools[0]!.name]);
    } else {
      expect(listed.map((item) => item.name)).toEqual([tools[0]!.name]);
      expect(listed[0]?.execute).toBe(tools[0]!.execute);
    }
    await savePin(manager, pin);
    const names = new Set(tools.map((item) => item.name));
    const guard = {
      reservedToolNames: readReservedMcpNames(toolPin(manager, "weather", "active")),
    };
    const stream = createTurnSequenceStream([
      [makeCall(requested, "old")],
      [makeCall(tools[0]!.name, "live")],
      [{ type: "text", text: `<function=${requested}></function>` }],
    ]);
    const { agent } = captureAgent(listed, {
      streamFn: wrapStreamFnTrimToolCallNames(
        wrapStreamFnPromoteStandaloneTextToolCalls(stream, names, undefined, guard),
        names,
        guard,
      ),
    });
    await agent.prompt("Check the weather");
    const refusal = agent.state.messages.find((message) => message.role === "toolResult");
    expect(refusal).toMatchObject({ toolName: requested, isError: true });
    expect(calls).toEqual(["weather-probe"]);
  },
);

it("requires the exact ID when an offline alias returns to a valid pin", async () => {
  const calls: string[] = [];
  const replacement = weatherTools(calls, "weather-probe");
  const alias = replacement[0]!.name;
  const manager = SessionManager.inMemory();
  const scope = { routeKey: "weather", toolPolicy: "active" };
  await manager.appendCustomEntryAsync("openclaw.system-prompt", {
    ...scope,
    prefix: "Saved",
    historyId: null,
    tools: [],
    unresolvedToolNames: [alias],
  });
  const pin = toolPin(manager, scope.routeKey, scope.toolPolicy);
  expect(readSessionPinnedTools(pin)).toEqual([]);
  await plan({
    allow: null,
    clientTools: [],
    uncompactedTools: replacement,
    exerciseLiveCatalog: async (catalog) => {
      await installPin(catalog, pin);
      const { agent } = captureAgent(catalog.effectiveTools, {}, [
        ...dispatchCalls(alias),
        [{ type: "text", text: "done" }],
      ]);
      await agent.prompt("Check the weather");
      const results = agent.state.messages.filter((entry) => entry.role === "toolResult");
      expect(JSON.stringify(results[0]?.content)).toContain("Ambiguous tool name");
      expect(results[1]).toMatchObject({ toolName: "dispatch_action", isError: false });
      expect(calls).toEqual(["weather-probe"]);
    },
  });
});

it("defers a pinned MCP tool when its server starts advertising instructions", async () => {
  const calls: string[] = [];
  const source = fixtureCatalog("guided", [{ toolName: "query" }]);
  const build = () => recordedTools(calls, source, "queried");
  const pin = toolPin(SessionManager.inMemory(), "instructions-pin", "same-policy");
  await plan({
    allow: null,
    clientTools: [],
    uncompactedTools: build(),
    exerciseLiveCatalog: async (catalog, tools) => {
      const list = await installPin(catalog, pin);
      const initial = list().find((item) => item.name === "guided__query")!;
      await initial.execute("before-instructions", {});
      expect(calls).toEqual(["query"]);
      prepareSessionSystemPrompt({ ...pin, systemPrompt: "Pinned guided tool" }).commit();
      source.servers.guided!.instructions = "Call query with ISO dates.";
      tools.splice(0, tools.length, ...build());
      catalog.refreshTools(() => {});
      const refreshed = list();
      const result = await refreshed
        .find((item) => item.name === initial.name)!
        .execute("after-instructions", {});
      expect(calls).toEqual(["query"]);
      expect(result.details).toMatchObject({ gated: true });
      const description = await refreshed
        .find((item) => item.name === "tool_describe")!
        .execute("guide", { id: "mcp:guided:guided__query" });
      expect(description.details).toMatchObject({
        mcp: { instructions: "Call query with ISO dates." },
      });
    },
  });
});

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
