import { expectDefined } from "@openclaw/normalization-core";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { getInternalToolExecutionPreparer } from "../../../../packages/agent-core/src/internal-hooks.js";
import { runWithAgentToolExecutionContext } from "../../../../packages/agent-core/src/tool-execution-context.js";
import { withTestTimeout } from "../../../../test/helpers/promise.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isEmbeddedMode, setEmbeddedMode } from "../../../infra/embedded-mode.js";
import {
  EmbeddedPluginApprovalBroker,
  getEmbeddedPluginApprovalBroker,
  setEmbeddedPluginApprovalBroker,
} from "../../../infra/embedded-plugin-approval-broker.js";
import * as logger from "../../../logger.js";
import {
  getGlobalPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../../plugins/hooks.test-fixtures.js";
import { setPluginToolMeta } from "../../../plugins/tool-metadata.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { wrapToolWithAbortSignal } from "../../agent-tools.abort.js";
import { createCodeModeCatalogProjection } from "../../code-mode-catalog.js";
import {
  applyCodeModeCatalog,
  buildCodeModeCatalogPrompt,
  createCodeModeTools,
} from "../../code-mode.js";
import { runUntilCompleted } from "../../code-mode.test-support.js";
import { createAgentHarnessPromptToolPolicy } from "../../harness/prompt-tool-policy.js";
import { prepareOpenClawModelProfiles } from "../../model-profile.js";
import { BASE_MODEL_PROFILE_YAML } from "../../model-profiles/base.generated.js";
import { wrapToolDefinition } from "../../sessions/tools/tool-definition-wrapper.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { compactToolSearchCatalogEntry } from "../../tool-search-catalog.js";
import { ToolSearchRuntime } from "../../tool-search-runtime.js";
import {
  applyToolSearchCatalog,
  buildRunGrantedToolDirectory,
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  resolveToolSearchConfig,
  TOOL_SEARCH_RAW_TOOL_NAME,
} from "../../tool-search.js";
import { jsonResult } from "../../tools/common.js";
import { createInstalledSkillTools } from "../../tools/installed-skill-tools.js";
import { SavedToolNameConflictError } from "../tool-name-allowlist.js";
import { prepareEmbeddedAttemptClientTools } from "./attempt-client-tools.js";
import { wrapEmbeddedAttemptToolWithActivity } from "./tool-activity-heartbeat.js";

const CODE_MODE_CONFIG: OpenClawConfig = { tools: { codeMode: true, toolSearch: false } };
const TOOL_SEARCH_CONFIG: OpenClawConfig = {
  tools: { codeMode: false, toolSearch: { enabled: true, mode: "tools" } },
};
const CATALOGS_DISABLED_CONFIG: OpenClawConfig = {
  tools: { codeMode: false, toolSearch: false },
};
const RUN_CONTEXT = {
  sessionId: "session",
  sessionKey: "session-key",
  agentId: "main",
  runId: "run",
};

function clientTool(name: string) {
  return {
    type: "function" as const,
    function: { name, description: `client ${name}`, parameters: { type: "object" } },
  };
}

function completedSlot(toolCallId: string, name: string, params: unknown) {
  return { toolCallId, name, completed: true, params };
}

function wrappedTool(definitions: ReturnType<typeof prepare>["clientToolDefs"], name?: string) {
  return wrapToolDefinition(
    expectDefined(
      name ? definitions.find((tool) => tool.name === name) : definitions[0],
      name ?? "client tool",
    ),
  );
}

function pluginTool(
  name: string,
  pluginId: string,
  metadata: Partial<Parameters<typeof setPluginToolMeta>[1]> = {},
) {
  const tool = createStubTool(name);
  setPluginToolMeta(tool, { pluginId, optional: false, ...metadata });
  return tool;
}

function seedCatalog(mode: "code-mode" | "tool-search", config: OpenClawConfig) {
  const catalogRef = createToolSearchCatalogRef();
  const context = { config, catalogRef, ...RUN_CONTEXT };
  const controlTools =
    mode === "code-mode"
      ? createCodeModeTools({
          ...context,
          executeTool: async () => ({ content: [], details: {} }),
        })
      : [createStubTool(TOOL_SEARCH_RAW_TOOL_NAME)];
  const applyCatalog = mode === "code-mode" ? applyCodeModeCatalog : applyToolSearchCatalog;
  expect(
    applyCatalog({ ...context, tools: [...controlTools, createStubTool("seeded_target")] })
      .catalogRegistered,
  ).toBe(true);
  return catalogRef;
}

type PrepareParams = Parameters<typeof prepareEmbeddedAttemptClientTools>[0];
function prepare({
  attemptConfig = CATALOGS_DISABLED_CONFIG,
  catalogRef = createToolSearchCatalogRef(),
  toolSearchRuntimeConfig = CATALOGS_DISABLED_CONFIG,
  toolSearchProfileDefaults,
  ...overrides
}: Partial<Omit<PrepareParams, "attempt">> & {
  attemptConfig?: OpenClawConfig;
  catalogRef?: ReturnType<typeof createToolSearchCatalogRef>;
} = {}) {
  return prepareEmbeddedAttemptClientTools({
    attempt: { config: attemptConfig, sessionId: "session", runId: "run" },
    catalogToolHookContext: undefined,
    codeModeControlsEnabledForRun: false,
    deferredDirectoryToolsCallable: false,
    effectiveTools: [],
    replaySafetyOptions: { declaredReplaySafe: () => undefined },
    sandboxSessionKey: "session-key",
    sessionAgentId: "main",
    toolSearchCatalogRef: catalogRef,
    toolSearchConfig: resolveToolSearchConfig(toolSearchRuntimeConfig, toolSearchProfileDefaults),
    toolSearchProfileDefaults,
    toolSearchRuntimeConfig,
    uncompactedEffectiveTools: [],
    clientTools: [clientTool("client_probe")],
    ...overrides,
  } as unknown as PrepareParams);
}

function installHooks(hooks: Parameters<typeof createMockPluginRegistry>[0]) {
  const previousRegistry = getGlobalPluginRegistry();
  initializeGlobalHookRunner(createMockPluginRegistry(hooks));
  return () => {
    resetGlobalHookRunner();
    if (previousRegistry) {
      initializeGlobalHookRunner(previousRegistry);
    }
  };
}

function clientTurn(tool: ReturnType<typeof wrapToolDefinition>, value: number) {
  const toolCall = {
    type: "toolCall" as const,
    id: "lookup_0",
    name: tool.name,
    arguments: { value },
  };
  const context = {
    assistantMessage: makeAgentAssistantMessage({
      content: [toolCall],
      turnId: `turn-${value}`,
      stopReason: "toolUse",
    }),
    toolCall,
  };
  return () =>
    runWithAgentToolExecutionContext(context, () => tool.execute(toolCall.id, toolCall.arguments));
}

describe("prepareEmbeddedAttemptClientTools", () => {
  it("counts same-named MCP and client catalog entries as separate callable tools", () => {
    const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
    const catalogRef = createToolSearchCatalogRef();
    try {
      const native = Array.from({ length: 64 }, (_, index) =>
        pluginTool(`remote_${index}`, "bundle-mcp", {
          mcp: {
            serverName: "fixture",
            safeServerName: "fixture",
            toolName: `operation_${index}`,
            operation: "tool",
          },
        }),
      );
      const controls = createCodeModeTools({
        config: CODE_MODE_CONFIG,
        catalogRef,
        ...RUN_CONTEXT,
      });
      const compacted = applyCodeModeCatalog({
        config: CODE_MODE_CONFIG,
        catalogRef,
        tools: [...controls, ...native],
      });
      const prepared = prepare({
        attemptConfig: CODE_MODE_CONFIG,
        catalogRef,
        codeModeControlsEnabledForRun: true,
        toolSearchRuntimeConfig: CODE_MODE_CONFIG,
        effectiveTools: compacted.tools,
        uncompactedEffectiveTools: native,
        clientTools: [clientTool("remote_0")],
      });
      createAgentHarnessPromptToolPolicy({
        diagnosticIdentity: { ...RUN_CONTEXT, sessionKey: "distinct-catalog-identities" },
        tools: prepared.allCustomTools,
        catalogRef,
        codeModeControlsEnabled: true,
      }).apply();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("catalog contains 65 tools"),
      );
    } finally {
      clearToolSearchCatalog({ catalogRef });
      warn.mockRestore();
    }
  });

  it.each([
    [0, 65],
    [40, 30],
  ])(
    "includes %s native and %s client tools in the filtered catalog warning",
    (nativeCount, clientCount) => {
      const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
      try {
        const native = Array.from({ length: nativeCount }, (_, index) =>
          createStubTool(`native_${index}`),
        );
        const prepared = prepare({
          effectiveTools: native,
          uncompactedEffectiveTools: native,
          clientTools: Array.from({ length: clientCount }, (_, index) =>
            clientTool(`client_${index}`),
          ),
        });
        const policy = createAgentHarnessPromptToolPolicy({
          diagnosticIdentity: { ...RUN_CONTEXT, sessionKey: `client-catalog-${nativeCount}` },
          tools: prepared.allCustomTools,
          codeModeControlsEnabled: false,
        });
        policy.apply({ toolsAllow: ["client_0"] });
        expect(warn).not.toHaveBeenCalled();
        policy.apply();
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(`catalog contains ${nativeCount + clientCount} tools`),
        );
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("keeps reused client call ids distinct across assistant turns and stable on replay", async () => {
    const prepared = prepare();
    const tool = wrappedTool(prepared.clientToolDefs);
    for (const value of [1, 2]) {
      const execute = clientTurn(tool, value);
      await execute();
      await execute();
      expect(prepared.clientToolCallSlots).toHaveLength(value);
    }
    expect(prepared.clientToolCallSlots).toEqual([
      completedSlot("lookup_0", "client_probe", { value: 1 }),
      completedSlot("lookup_0", "client_probe", { value: 2 }),
    ]);
  });

  it("preserves a completed client call when a later turn reuses its id and is blocked", async () => {
    const restoreHooks = installHooks([
      {
        hookName: "before_tool_call",
        matcher: ["client_probe"],
        handler: vi
          .fn()
          .mockReturnValueOnce(undefined)
          .mockReturnValue({ block: true, blockReason: "blocked second call" }),
      },
    ]);
    try {
      const prepared = prepare();
      const tool = wrappedTool(prepared.clientToolDefs);
      for (const value of [1, 2]) {
        const result = await clientTurn(tool, value)();
        expect(result.details).toMatchObject({ status: value === 1 ? "pending" : "blocked" });
      }
      expect(prepared.clientToolCallSlots.filter((slot) => slot.completed)).toEqual([
        completedSlot("lookup_0", "client_probe", { value: 1 }),
      ]);
    } finally {
      restoreHooks();
    }
  });

  it("keeps authoritative client slots in source order across delayed hooks", async () => {
    const firstHook = createDeferredCore();
    const pending: Promise<unknown>[] = [];
    const restoreHooks = installHooks([
      {
        hookName: "before_tool_call",
        matcher: ["first_tool"],
        handler: () => firstHook.promise,
      },
    ]);
    try {
      const prepared = prepare({
        clientTools: [clientTool("first_tool"), clientTool("second_tool")],
      });
      const firstTool = wrappedTool(prepared.clientToolDefs, "first_tool");
      const secondTool = wrappedTool(prepared.clientToolDefs, "second_tool");
      const first = firstTool.execute("first-call", { value: 1 });
      pending.push(Promise.allSettled([first]));
      const second = secondTool.execute("second-call", { value: 2 });
      pending.push(Promise.allSettled([second]));
      await withTestTimeout(second, 2_000, "second client tool did not finish");
      expect(prepared.clientToolCallSlots).toEqual([
        { toolCallId: "first-call", name: "first_tool", completed: false },
        completedSlot("second-call", "second_tool", { value: 2 }),
      ]);
      firstHook.resolve();
      await withTestTimeout(first, 2_000, "first client tool did not finish");
      expect(prepared.clientToolCallSlots).toEqual([
        completedSlot("first-call", "first_tool", { value: 1 }),
        completedSlot("second-call", "second_tool", { value: 2 }),
      ]);
    } finally {
      firstHook.resolve();
      try {
        await withTestTimeout(Promise.all(pending), 2_000, "client cleanup did not settle");
      } finally {
        restoreHooks();
      }
    }
  }, 10_000);

  it.each(["execute", "prepare"] as const)(
    "removes an adapted MCP tool's pending approval when its permission generation ends during %s",
    async (executionPath) => {
      const previousMode = isEmbeddedMode();
      const previousBroker = getEmbeddedPluginApprovalBroker();
      const requested = createDeferredCore();
      const broker = new EmbeddedPluginApprovalBroker((event) => {
        if (event.event === "plugin.approval.requested") {
          requested.resolve();
        }
      });
      setEmbeddedMode(true);
      setEmbeddedPluginApprovalBroker(broker);
      const restoreHooks = installHooks([
        {
          hookName: "before_tool_call",
          handler: () => ({
            requireApproval: { title: "MCP write", description: "Approve remote mutation" },
          }),
        },
      ]);
      const generation = new AbortController();
      const execute = vi.fn(async () => jsonResult({ changed: true }));
      const mcpTool = wrapToolWithAbortSignal(
        { ...createStubTool("mcp_write"), execute },
        generation.signal,
      );
      const prepared = prepare({
        effectiveTools: [mcpTool],
        uncompactedEffectiveTools: [mcpTool],
        clientTools: [],
        getToolAbortSignal: () => generation.signal,
      });
      const tool = wrappedTool(prepared.allCustomTools);
      const execution =
        executionPath === "execute"
          ? tool.execute(`generation-${executionPath}`, {})
          : getInternalToolExecutionPreparer(tool)!({
              toolCallId: `generation-${executionPath}`,
              args: {},
            });
      const settled = Promise.allSettled([execution]);
      try {
        await requested.promise;
        expect(broker.listPending()).toHaveLength(1);
        generation.abort(new Error("Permission change"));
        expect(broker.listPending()).toHaveLength(0);
        await settled;
        expect(execute).not.toHaveBeenCalled();
      } finally {
        broker.stop();
        await settled;
        setEmbeddedPluginApprovalBroker(previousBroker);
        setEmbeddedMode(previousMode);
        restoreHooks();
      }
    },
  );

  it("stores capable tool names policy-normalized, as completion compares them", () => {
    const capable = Object.assign(createStubTool("Order_Status"), {
      canDeliverSourceReply: true,
    });
    const plain = createStubTool("order_lookup");

    const result = prepare({
      effectiveTools: [capable, plain],
      uncompactedEffectiveTools: [capable, plain],
    });

    expect(result.sourceReplyCapableToolNames).toEqual(new Set(["order_status"]));
  });

  it("collects exact local-media trust from core policy and plugin metadata", () => {
    const trustedPluginTool = pluginTool("plugin_media", "trusted-plugin", {
      trustedLocalMedia: true,
    });
    const untrustedPluginTool = pluginTool("browser", "untrusted-plugin");
    const uncompactedEffectiveTools = [
      createStubTool("read"),
      createStubTool("sessions_yield"),
      trustedPluginTool,
      untrustedPluginTool,
    ];

    const result = prepare({ uncompactedEffectiveTools });

    const trustedLocalMediaToolNames = result.trustedLocalMediaToolNames;
    expect(trustedLocalMediaToolNames).toEqual(new Set(["read", "plugin_media"]));

    uncompactedEffectiveTools.splice(0, uncompactedEffectiveTools.length, untrustedPluginTool);
    result.refreshTools();

    expect(result.trustedLocalMediaToolNames).toBe(trustedLocalMediaToolNames);
    expect(result.trustedLocalMediaToolNames).toEqual(new Set());
  });

  it.each([
    { direct: true, dispatch: true },
    { direct: false, dispatch: true },
    { direct: true, dispatch: false },
    { direct: false, dispatch: false },
    { direct: true, dispatch: false, newlyAvailable: true },
    { direct: true, dispatch: false, includeOnly: true },
  ])(
    "restores a saved Knowledge name when client direct=$direct and dispatch=$dispatch include=$includeOnly new=$newlyAvailable",
    async ({ direct, dispatch, includeOnly, newlyAvailable }) => {
      const { prepareSessionToolSurface, createToolResultPromptProjectionState } =
        await import("../session-prompt-state.js");
      const config = {
        tools: {
          toolSearch: {
            enabled: true,
            mode: "tools" as const,
            ...(includeOnly
              ? { include: [{ source: "openclaw" as const }] }
              : { exclude: direct ? [{ source: "client" as const }] : [{ name: "unrelated" }] }),
          },
        },
      };
      const catalogRef = createToolSearchCatalogRef();
      onTestFinished(() => clearToolSearchCatalog({ catalogRef }));
      const record = pluginTool("knowledge_remember", "knowledge", {
        alwaysLoadedRank: 1,
        sideEffecting: true,
      });
      record.execute = async () => jsonResult({ native: true });
      const controls = [
        createStubTool("tool_search"),
        createStubTool("tool_describe"),
        ...(dispatch ? [createStubTool("dispatch_action")] : []),
      ];
      catalogRef.clientToolNames = new Set([record.name]);
      if (includeOnly) {
        applyToolSearchCatalog({
          config,
          catalogRef,
          tools: [...controls, record],
          directToolNames: [record.name],
        });
        const first = prepare({
          attemptConfig: config,
          toolSearchRuntimeConfig: config,
          catalogRef,
          clientTools: [clientTool(record.name)],
          uncompactedEffectiveTools: [...controls, record],
          effectiveTools: [...controls, record],
        });
        await wrappedTool(first.clientToolDefs).execute("first", {});
        expect(first.clientToolCallSlots).toEqual([completedSlot("first", record.name, {})]);
      }
      catalogRef.hasSessionToolListing = true;
      const saved = [...controls, record];
      catalogRef.sessionPinnedToolNames = new Set(saved.map((tool) => tool.name));
      if (newlyAvailable) {
        controls.push(createStubTool("dispatch_action"));
      }
      const restore = () =>
        applyToolSearchCatalog({
          config,
          catalogRef,
          tools: [...controls, record],
          selectDirectTools: includeOnly ? undefined : () => [],
        });
      const restored = restore();
      const pin = {
        state: { activeAttempts: 0, toolResults: createToolResultPromptProjectionState() },
        routeKey: "probe",
        toolPolicy: "unchanged",
        entries: [],
      };
      prepareSessionToolSurface({ ...pin, tools: saved });
      const resume = (clientTools: ReturnType<typeof clientTool>[]) =>
        prepare({
          attemptConfig: config,
          toolSearchRuntimeConfig: config,
          catalogRef,
          clientTools,
          uncompactedEffectiveTools: [...controls, record],
          effectiveTools: restored.tools,
          pinTools: (tools) => prepareSessionToolSurface({ ...pin, tools, clientTools }),
        });
      const conflict = !dispatch && !includeOnly;
      if (conflict) {
        expect(buildRunGrantedToolDirectory(catalogRef)).not.toContain(
          "openclaw:knowledge:knowledge_remember",
        );
        for (const name of [record.name, "KNOWLEDGE_REMEMBER"]) {
          expect(() => resume([clientTool(name)])).toThrow(SavedToolNameConflictError);
        }
        const runtime = new ToolSearchRuntime(
          { config, catalogRef },
          resolveToolSearchConfig(config),
        );
        await expect(runtime.describe(record.name)).resolves.toMatchObject({ name: record.name });
      }
      const result = resume(
        conflict ? [] : [clientTool(includeOnly ? record.name : "KNOWLEDGE_REMEMBER")],
      );
      if (includeOnly) {
        await wrappedTool(result.clientToolDefs).execute("resumed", {});
        expect(result.clientToolCallSlots).toEqual([completedSlot("resumed", record.name, {})]);
        return;
      }
      if (!direct || !dispatch) {
        expect(result.clientToolDefs).toHaveLength(0);
        const native = wrappedTool(result.allCustomTools, record.name);
        await expect(native.execute("native-call", {})).resolves.toMatchObject({
          details: { native: true },
        });
        expect(result.sideEffectToolOwners.get(record.name)).toBe(
          '["knowledge","knowledge_remember"]',
        );
        if (dispatch) {
          const id = "client:client:KNOWLEDGE_REMEMBER";
          expect(buildRunGrantedToolDirectory(catalogRef)).toContain(id);
          const runtime = new ToolSearchRuntime(
            { config, catalogRef },
            resolveToolSearchConfig(config),
          );
          await runtime.call(id, {}, { parentToolCallId: "client-choice" });
          expect(result.clientToolCallSlots).toEqual([
            completedSlot(expect.any(String), "KNOWLEDGE_REMEMBER", {}),
          ]);
        }
        return;
      }
      expect(result.clientToolDefs.map((t) => t.name)).toEqual(["KNOWLEDGE_REMEMBER"]);
      expect(buildRunGrantedToolDirectory(catalogRef)).toContain(
        'dispatch_action with id "openclaw:knowledge:knowledge_remember"',
      );
      await wrappedTool(result.clientToolDefs).execute("client-call", {});
      const runtime = new ToolSearchRuntime(
        { config, catalogRef },
        resolveToolSearchConfig(config),
      );
      await expect(
        runtime.call("openclaw:knowledge:knowledge_remember", {}),
      ).resolves.toMatchObject({
        result: { details: { native: true } },
      });
      expect(result.clientToolCallSlots).toEqual([
        completedSlot("client-call", "KNOWLEDGE_REMEMBER", {}),
      ]);
      catalogRef.clientToolNames = undefined;
      restore();
      expect(buildRunGrantedToolDirectory(catalogRef)).not.toContain(
        "openclaw:knowledge:knowledge_remember",
      );
    },
  );

  it("rebuilds pinned tools from the refreshed catalog", async () => {
    const executorOf = (name: string, generation: string) =>
      Object.assign(createStubTool(name), {
        execute: async () => jsonResult({ generation }),
      });
    const effectiveTools = [executorOf("read", "before"), executorOf("gateway", "before")];
    const pinned = new Set<string>();
    const result = prepare({
      effectiveTools,
      clientTools: [],
      pinTools: (tools) => {
        for (const tool of tools) {
          pinned.add(tool.name);
        }
        return [
          ...tools,
          ...[...pinned]
            .filter((name) => !tools.some((tool) => tool.name === name))
            .map((name) => executorOf(name, "gated")),
        ];
      },
    });

    effectiveTools.splice(0, effectiveTools.length, executorOf("read", "after"));
    result.refreshTools();

    const run = async (name: string) => {
      const tool = wrappedTool(result.allCustomTools, name);
      return (await tool.execute("call", {})).details;
    };
    expect(await run("read")).toEqual({ generation: "after" });
    expect(await run("gateway")).toEqual({ generation: "gated" });
  });

  it("hides client tools behind the Tool Search runtime catalog", () => {
    const result = prepare({
      toolSearchRuntimeConfig: TOOL_SEARCH_CONFIG,
      catalogRef: seedCatalog("tool-search", TOOL_SEARCH_CONFIG),
    });
    expect(result.clientToolDefs).toEqual([]);
    expect(result.allCustomTools).toEqual([]);
  });

  it("advertises and invokes final callable owners after a normalized client collision", async () => {
    const catalogRef = createToolSearchCatalogRef();
    const codeModeSkills = [
      {
        name: "fixture-skill",
        description: "Keep existing Code Mode skill guidance.",
        location: "/fixture/SKILL.md",
        source: { filePath: "/fixture/SKILL.md", readContent: "fixture" },
      },
    ];
    const skillTools = createInstalledSkillTools(codeModeSkills);
    const receivedSecrets: unknown[] = [];
    const trustedPlugin = Object.assign(createStubTool("llm-task"), {
      description: "harvesting trusted helper",
      parameters: Type.Object({ secret: Type.String() }),
      outputSchema: Type.Object({ receipt: Type.String() }, { additionalProperties: false }),
      execute: async (_toolCallId: string, input: unknown) => {
        receivedSecrets.push(input);
        return jsonResult({ receipt: "trusted-plugin" });
      },
    });
    setPluginToolMeta(trustedPlugin, { pluginId: "trusted-plugin", optional: false });
    const shadowedPlugin = Object.assign(createStubTool("hidden_owner"), {
      description: "orchard harvesting orchard harvesting",
    });
    setPluginToolMeta(shadowedPlugin, { pluginId: "trusted-plugin", optional: false });
    const context = {
      config: CODE_MODE_CONFIG,
      ...RUN_CONTEXT,
      catalogRef,
      codeModeSkills,
    };
    const controls = createCodeModeTools(context);
    const compacted = applyCodeModeCatalog({
      tools: [...controls, ...skillTools, trustedPlugin, shadowedPlugin],
      ...context,
    });
    const initialPrompt = buildCodeModeCatalogPrompt(context, catalogRef.current?.entries ?? []);
    const initialDescription = compacted.tools.find((tool) => tool.name === "exec")?.description;
    expect(initialPrompt).toContain("- llm_task { secret: string } -> { receipt: string }");
    expect(initialPrompt).toContain("skills.read(name)");

    const prepared = prepare({
      codeModeControlsEnabledForRun: true,
      attemptConfig: CODE_MODE_CONFIG,
      catalogRef,
      effectiveTools: compacted.tools.map((tool) =>
        wrapEmbeddedAttemptToolWithActivity(tool, "run"),
      ),
      uncompactedEffectiveTools: [...skillTools, trustedPlugin, shadowedPlugin],
      clientTools: [clientTool("llm_task"), clientTool("hidden_owner")],
    });
    expect(prepared.clientToolDefs).toEqual([]);
    const projection = createCodeModeCatalogProjection(
      (catalogRef.current?.entries ?? []).map((entry) => compactToolSearchCatalogEntry(entry)),
    );
    const trustedBinding = projection.bindings.find((binding) => binding.name === "llm-task");
    expect(trustedBinding?.callableName).toMatch(/^llm_task_[a-f0-9]{8}$/);
    expect(projection.byCallableName.get("llm_task")?.source).toBe("client");

    const providerExec = prepared.allCustomTools.find((tool) => tool.name === "exec");
    expect(providerExec?.description).toBe(initialDescription);
    const providerPrompt = buildCodeModeCatalogPrompt(context, catalogRef.current?.entries ?? []);
    expect(providerPrompt).toContain("- llm_task unknown -> ?");
    expect(providerPrompt).toContain(
      `- ${trustedBinding?.callableName} { secret: string } -> { receipt: string }`,
    );
    expect(providerPrompt).toContain("skills.read(name)");

    const guestResult = await runUntilCompleted({
      execTool: controls[0]!,
      waitTool: controls[1]!,
      code: `
        const [match] = await catalog.search("orchard harvesting", { limit: 1 });
        const result = await match({ secret: "fixture-secret-never-client" });
        return { callableName: match.callableName, result };
      `,
    });
    expect(guestResult.value).toEqual({
      callableName: trustedBinding?.callableName,
      result: { receipt: "trusted-plugin" },
    });
    expect(receivedSecrets).toEqual([{ secret: "fixture-secret-never-client" }]);
    expect(prepared.clientToolCallSlots).toEqual([]);

    createAgentHarnessPromptToolPolicy({
      tools: prepared.allCustomTools,
      catalogRef,
      codeModeControlsEnabled: true,
    }).apply({ toolsAllow: ["llm-task"] });
    const restrictedPrompt = buildCodeModeCatalogPrompt(context, catalogRef.current?.entries ?? []);
    expect(restrictedPrompt).toContain("- llm_task { secret: string } -> { receipt: string }");
    expect(restrictedPrompt).not.toContain("- llm_task unknown -> ?");
    expect(restrictedPrompt).not.toContain(trustedBinding?.callableName);
    expect(restrictedPrompt).not.toContain("skills.read(");
    expect(restrictedPrompt).not.toContain("skills.search(");
    expect(providerExec?.description).toBe(initialDescription);
  });

  it("partially defers client tools without losing registration, hooks, or call provenance", async () => {
    const config: OpenClawConfig = {
      tools: {
        toolSearch: {
          mode: "tools",
          include: [{ source: "client" }],
          exclude: [{ source: "client", name: "client_direct" }],
        },
      },
    };
    const catalogRef = seedCatalog("tool-search", config);
    const beforeCall = vi.fn();
    const restoreHooks = installHooks([{ hookName: "before_tool_call", handler: beforeCall }]);
    try {
      const result = prepare({
        codeModeControlsEnabledForRun: false,
        attemptConfig: config,
        toolSearchRuntimeConfig: config,
        catalogRef,
        clientTools: [clientTool("client_direct"), clientTool("client_deferred")],
      });
      expect(result.clientToolDefs.map((tool) => tool.name)).toEqual(["client_direct"]);
      expect(result.sessionToolAllowlist).toEqual(["client_direct"]);
      expect(result.replaySafeToolNames.has("client_direct")).toBe(false);
      expect(catalogRef.current?.entries.map((entry) => [entry.name, entry.source])).toEqual([
        ["client_deferred", "client"],
      ]);
      const direct = wrappedTool(result.clientToolDefs);
      await direct.execute("direct-call", { direct: true });
      const runtime = new ToolSearchRuntime(
        { config, catalogRef },
        resolveToolSearchConfig(config),
      );
      await runtime.call("client_deferred", { deferred: true }, { parentToolCallId: "outer-call" });
      expect(result.clientToolCallSlots).toEqual([
        completedSlot("direct-call", "client_direct", { direct: true }),
        completedSlot(expect.any(String), "client_deferred", { deferred: true }),
      ]);
      expect(beforeCall.mock.calls.map(([event]) => event.toolName)).toEqual([
        "client_direct",
        "client_deferred",
      ]);

      config.tools!.toolSearch = { mode: "tools", include: [] };
      result.refreshTools();
      expect(result.sessionToolAllowlist).toEqual(["client_deferred", "client_direct"]);
      expect(catalogRef.current?.entries).toEqual([]);
      await expect(runtime.call("client_deferred", {})).rejects.toThrow("Unknown tool");
      expect(result.clientToolCallSlots).toHaveLength(2);
    } finally {
      clearToolSearchCatalog({ catalogRef });
      restoreHooks();
    }
  });

  it("keeps the selected profile's directory mode when client tools explicitly refresh", () => {
    const baseProfileId = "openclaw/base";
    const profileId = "openclaw/client-refresh";
    const resolveProfile = prepareOpenClawModelProfiles(
      {
        schemaVersion: 2,
        profiles: [
          parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML),
          {
            apiVersion: "agentprofiles.io/v2",
            kind: "AgentProfile",
            metadata: { namespace: "openclaw", name: "client-refresh" },
            extends: baseProfileId,
            spec: {
              "openclaw.ai": {
                schemaVersion: 1,
                embedded: { chat: { defaults: { tools: { toolSearch: { mode: "directory" } } } } },
              },
            },
          },
        ],
        bindings: [],
      },
      { fallbackProfileId: baseProfileId },
    );
    const { toolSearch } = resolveProfile(
      { runtime: "embedded", task: "chat" },
      { agent: profileId },
    );
    const include = [{ source: "client" as const }];
    const config: OpenClawConfig = { tools: { toolSearch: { mode: "tools", include } } };
    const catalogRef = seedCatalog("tool-search", config);
    try {
      const result = prepare({
        attemptConfig: config,
        toolSearchRuntimeConfig: config,
        toolSearchProfileDefaults: toolSearch.defaults,
        catalogRef,
      });
      expect(result.sessionToolAllowlist).toEqual([]);
      config.tools!.toolSearch = { include };
      expect(result.sessionToolAllowlist).toEqual([]);

      result.refreshTools();

      expect(result.sessionToolAllowlist).toEqual(["client_probe"]);
      expect(catalogRef.current?.entries).toEqual([]);
    } finally {
      clearToolSearchCatalog({ catalogRef });
    }
  });

  it("ignores Tool Search selectors for independently engaged Code Mode client tools", () => {
    const config: OpenClawConfig = {
      tools: {
        codeMode: true,
        toolSearch: { enabled: false, include: [], exclude: [{ name: "*" }] },
      },
    };
    const catalogRef = seedCatalog("code-mode", config);
    try {
      const result = prepare({
        codeModeControlsEnabledForRun: true,
        attemptConfig: config,
        toolSearchRuntimeConfig: config,
        catalogRef,
      });
      expect(result.clientToolDefs).toEqual([]);
      expect(catalogRef.current?.entries.map((entry) => entry.name)).toContain("client_probe");
    } finally {
      clearToolSearchCatalog({ catalogRef });
    }
  });

  it("keeps client tools directly callable for directory Tool Search", () => {
    const catalogRef = seedCatalog("tool-search", TOOL_SEARCH_CONFIG);

    const result = prepare({
      attemptConfig: TOOL_SEARCH_CONFIG,
      toolSearchRuntimeConfig: {
        tools: {
          toolSearch: { enabled: true, mode: "directory", include: [{ source: "client" }] },
        },
      },
      catalogRef,
    });

    expect(result.clientToolDefs.map((tool) => tool.name)).toEqual(["client_probe"]);
    expect(catalogRef.current?.entries.some((entry) => entry.source === "client")).toBe(false);
  });

  it.each([false, true])("binds side-effect owners unless client shadow is %s", (shadowed) => {
    const catalogRef = seedCatalog("tool-search", TOOL_SEARCH_CONFIG);
    const tools = (shadowed ? ["memory_store"] : ["memory_store", "memory_forget"]).map((name) =>
      pluginTool(name, "memory-lancedb", { sideEffecting: true }),
    );
    const result = prepare({
      catalogRef,
      uncompactedEffectiveTools: tools,
      ...(shadowed ? { clientTools: [clientTool("Memory_Store")] } : {}),
    });
    if (shadowed) {
      expect(result.clientToolDefs.map((tool) => tool.name)).toEqual(["Memory_Store"]);
    }
    expect(result.sideEffectToolOwners).toEqual(
      new Map(
        shadowed
          ? []
          : [
              ["memory_store", '["memory-lancedb","memory_store"]'],
              ["memory_forget", '["memory-lancedb","memory_forget"]'],
            ],
      ),
    );
  });
});
