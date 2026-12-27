import { afterEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/io.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import * as providerRuntime from "../../../plugins/provider-runtime.js";
import { setActivePluginRegistry } from "../../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../../test-utils/channel-plugins.js";
import { normalizeSessionDeliveryState } from "../../../utils/delivery-context.shared.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import { isAgentToolExecutionAvailable } from "../../agent-tool-availability.js";
import { isCodeModeControlTool } from "../../code-mode-control-tools.js";
import { runUntilCompleted } from "../../code-mode.test-support.js";
import { buildAgentRuntimePlan } from "../../runtime-plan/build.js";
import { PROMPT_BUDGET_BYTES } from "../../system-prompt-manifest.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { withRuntimeToolSchemaQuarantine } from "../../tool-schema-quarantine.js";
import { TOOL_SEARCH_CONTROL_TOOL_NAMES } from "../../tool-search-protocol.js";
import { prepareEmbeddedAttemptBundleTools } from "./attempt-bundle-tools.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";
import { prepareEmbeddedAttemptSystemPrompt } from "./attempt-system-prompt-prepare.js";
import { createEmptyPromptBootstrap } from "./attempt-system-prompt.test-support.js";
import { prepareEmbeddedAttemptToolCatalog } from "./attempt-tool-catalog.js";
import { prepareEmbeddedAttemptToolBase } from "./attempt-tool-prepare.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";

// mock-isolation: Prompt assembly consumes the prepared provider handle; discovery belongs to attempt setup.
vi.mock("../../../plugins/providers.runtime-core.js", () => {
  const reject = () => {
    throw new Error("Prompt budget fixture unexpectedly discovered provider runtime");
  };
  return {
    createProviderRegistryResolver: () => ({
      isPluginProvidersLoadInFlight: reject,
      resolvePluginProvidersCore: reject,
    }),
  };
});
vi.mock("../../openclaw-plugin-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../openclaw-plugin-tools.js")>()),
  resolveOpenClawPluginToolsForOptions: () => [],
  resolveOpenClawPluginToolsForOptionsAsync: async () => [],
}));
vi.mock("../../agent-bundle-mcp-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agent-bundle-mcp-tools.js")>()),
  acquireSessionMcpRuntime: async () => undefined,
}));
vi.mock("../../computer-use-node-capabilities.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../computer-use-node-capabilities.js")>()),
  loadPairedComputerUseAvailabilityForSurface: async () => undefined,
}));

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
  setActivePluginRegistry(createTestRegistry([]));
});

const defaultConfig: OpenClawConfig = { agents: { entries: { main: {} } } };
const skillsPrompt = [
  "<available_skills>",
  "- github: Use the gh CLI for issues and pull requests.",
  "- weather: Current weather and forecasts.",
  "</available_skills>",
].join("\n");

async function prepareRoute(route: {
  sessionKey: string;
  attempt: Partial<EmbeddedRunAttemptInternalParams>;
  contextFiles: Array<{ path: string; content: string }>;
  bootstrapMode: "full" | "none";
  checkTools?: (
    base: Awaited<ReturnType<typeof prepareEmbeddedAttemptToolBase>>,
    bundle: Awaited<ReturnType<typeof prepareEmbeddedAttemptBundleTools>>,
    catalog: Awaited<ReturnType<typeof prepareEmbeddedAttemptToolCatalog>>,
  ) => Promise<void>;
}) {
  const config = route.attempt.config ?? defaultConfig;
  setRuntimeConfigSnapshot(config);
  await using resources = new AsyncDisposableStack();
  const admission = prepareSystemAgentRunAdmission(config, "run-budget", "main", "test");
  resources.defer(() => admission.close());
  const attempt = {
    config,
    runId: "run-budget",
    sessionId: "budget",
    sessionKey: route.sessionKey,
    trigger: "user",
    senderIsOwner: true,
    provider: "openai",
    modelId: "gpt-5.4",
    model: makeProviderModelFixture({
      id: "gpt-5.4",
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
    }),
    workspaceDir: "/workspace",
    permissionMode: "full",
    promptMode: "full",
    authProfileStore: { version: 1, profiles: {} },
    admittedRunContext: await admission.admit("embedded"),
    ...route.attempt,
  } as EmbeddedRunAttemptInternalParams;
  const setup = createAttemptSetupFixture({
    effectiveCwd: "/workspace",
    effectiveWorkspace: "/workspace",
    resolvedWorkspace: "/workspace",
    sessionPermissionRoot: "/workspace",
    sessionPermissionPolicy: route.attempt.permissionMode
      ? { root: "/workspace", mode: route.attempt.permissionMode }
      : undefined,
    sandboxSessionKey: route.sessionKey,
    getProviderRuntimeHandle: () => ({
      provider: attempt.provider,
      modelId: attempt.modelId,
      workspaceDir: "/workspace",
      prepared: true,
    }),
  });
  const toolBase = await prepareEmbeddedAttemptToolBase({
    attempt,
    agentDir: "/agent",
    setup,
    markCoreToolStage: () => {},
    onYield: async () => {},
    runAbortController: new AbortController(),
    runTrace: { traceId: "1234567890abcdef1234567890abcdef" },
    skillUsagePaths: [],
    skillsSnapshot: undefined,
    skillEnv: undefined,
    codeModeSkills: [],
    toolSearchCatalogExecutor: async () => ({ content: [], details: {} }),
  });
  resources.defer(() => toolBase.toolSurfaceRuntime.cleanup());
  resources.defer(() => toolBase.releaseTools("test-complete"));
  const bundle = await prepareEmbeddedAttemptBundleTools({
    agentDir: "/agent",
    attempt,
    setup,
    isRawModelRun: false,
    preparedToolBase: toolBase,
  });
  const catalog = await prepareEmbeddedAttemptToolCatalog({
    attempt,
    setup,
    preparedToolBase: toolBase,
    bundleTools: bundle,
    abortSignal: toolBase.toolAbortSignal ?? new AbortController().signal,
    executeCodeModeTool: async () => ({ content: [], details: {} }),
  });
  const prepared = await prepareEmbeddedAttemptSystemPrompt({
    attempt,
    activeContextEngine: undefined,
    bootstrap: {
      ...createEmptyPromptBootstrap(),
      contextFiles: route.contextFiles,
      bootstrapMode: route.bootstrapMode,
      bootstrapCompleted: route.bootstrapMode === "none",
    },
    referencePaths: { docsPath: "/repo/docs", sourcePath: "/repo" },
    capabilityToolNames: catalog.toolSearchRunPlan.capabilityToolNames,
    effectiveTools: catalog.effectiveTools,
    setup,
    isRawModelRun: false,
    modelToolsEnabled: toolBase.toolsEnabled,
    skillsPrompt,
    codeModeActive: toolBase.codeModeControlsEnabledForRun,
    webSearchUnconfigured: () => toolBase.webSearchUnconfigured,
    toolSearchCatalogRef: toolBase.toolSearchCatalogRef,
    toolSearchDirectoryEnabled:
      toolBase.toolSearchControlsEnabledForRun && catalog.toolSearch.catalogRegistered,
    deferredToolsDirectlyCallable: catalog.deferredDirectoryToolsCallable,
    toolSearchConfig: toolBase.toolSearchConfig,
    toolSearchRuntimeConfig: toolBase.toolSearchRuntimeConfig,
  });
  const definitions = catalog.effectiveTools.map(({ name, description, parameters }) => ({
    name,
    description,
    parameters,
  }));
  await route.checkTools?.(toolBase, bundle, catalog);
  return {
    prompt: prepared.systemPromptText,
    definitions,
    promptBytes: Buffer.byteLength(prepared.systemPromptText, "utf8"),
    toolBytes: Buffer.byteLength(JSON.stringify(definitions), "utf8"),
  };
}

it.each(["preferred", "off"] as const)(
  "refreshes real tools across full, read-only and full with Code Mode %s",
  async (mode) => {
    const preferred = mode === "preferred";
    const compat = { codeMode: "preferred", supportsTemperature: false } as const;
    await prepareRoute({
      sessionKey: `agent:main:dashboard:refresh-${mode}`,
      contextFiles: [],
      bootstrapMode: "none",
      attempt: {
        permissionMode: "full",
        model: makeProviderModelFixture<"openai-responses">({
          id: "gpt-5.4",
          provider: "openai",
          api: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          compat,
        }),
        config: {
          ...defaultConfig,
          tools: {
            deny: ["edit"],
            toolSearch: { mode: "tools" },
            ...(preferred ? {} : { codeMode: false as const }),
          },
        },
      },
      checkTools: async (base, bundle, catalog) => {
        const { effectiveTools, toolSearchRunPlan: plan } = catalog;
        const refresh = (permission: "read-only" | "full") =>
          withRuntimeToolSchemaQuarantine(async (record) => {
            const revoke = vi.fn();
            await base.refreshPermissionMode(permission, revoke);
            expect(revoke).toHaveBeenCalledOnce();
            bundle.refreshTools(record);
            catalog.refreshTools(record);
          });
        const check = async (stage: string, writable: boolean) => {
          const controls = effectiveTools.filter(
            (tool) => isCodeModeControlTool(tool) || TOOL_SEARCH_CONTROL_TOOL_NAMES.has(tool.name),
          );
          expect(controls.map((tool) => tool.name).toSorted()).toEqual(
            preferred ? ["exec", "wait"] : ["dispatch_action", "tool_describe", "tool_search"],
          );
          expect(plan.visibleAllowedToolNames.has("write")).toBe(!preferred && writable);
          expect(plan.replayAllowedToolNames.has("write")).toBe(true);
          expect(plan.replayAllowedToolNames.has("edit")).toBe(false);
          const expected = { read: true, write: writable, edit: false };
          for (const [name, allowed] of Object.entries(expected)) {
            expect(plan.liveAllowedToolNames.has(name), `${stage} ${name}`).toBe(allowed);
            expect(plan.capabilityToolNames.has(name)).toBe(allowed);
            const entry = base.toolSearchCatalogRef?.current?.entries.find((e) => e.name === name);
            expect(entry !== undefined && isAgentToolExecutionAvailable(entry.tool)).toBe(allowed);
          }
          if (preferred) {
            const result = await runUntilCompleted({
              execTool: controls.find((tool) => tool.name === "exec")!,
              waitTool: controls.find((tool) => tool.name === "wait")!,
              code: `const found = {};
                for (const name of ["read", "write", "edit"]) {
                  const hits = await catalog.search(name, { limit: 1 });
                  found[name] = hits.some((hit) => hit.toolName === name);
                }
                return found;`,
            });
            expect(result).toMatchObject({ status: "completed", value: expected });
          } else {
            const search = controls.find((tool) => tool.name === "tool_search")!;
            for (const [query, allowed] of Object.entries(expected)) {
              const { details } = await search.execute(`${stage}-${query}`, { query, limit: 1 });
              expect(Array.isArray(details)).toBe(true);
              const hit = expect.objectContaining({ name: query });
              expect(details).toEqual(allowed ? [hit] : expect.not.arrayContaining([hit]));
            }
          }
        };
        await check("initial", true);
        const write = bundle.uncompactedEffectiveTools.find((tool) => tool.name === "write")!;
        await refresh("read-only");
        await check("restricted", false);
        await expect(write.execute("retired", {})).rejects.toThrow("Aborted");
        await refresh("full");
        await check("restored", true);
        expect(bundle.uncompactedEffectiveTools.find((tool) => tool.name === "write")).not.toBe(
          write,
        );
        await expect(write.execute("still-retired", {})).rejects.toThrow("Aborted");
      },
    });
  },
);

it("does not repeat provider resolution when the prepared plan returns no contribution", async () => {
  const runtimePlan = buildAgentRuntimePlan({
    provider: "openai",
    modelId: "gpt-5.4",
    preparedAuthPlan: { providerForAuth: "openai", authProfileProviderForAuth: "openai" },
    providerRuntimeHandle: { provider: "openai", modelId: "gpt-5.4", prepared: true },
  });
  const prepared = vi
    .spyOn(runtimePlan.prompt, "resolveSystemPromptContribution")
    .mockReturnValue(undefined);
  const fallback = vi.spyOn(providerRuntime, "resolveProviderSystemPromptContribution");
  await prepareRoute({
    sessionKey: "agent:main:dashboard:prepared-prompt",
    attempt: { runtimePlan },
    contextFiles: [],
    bootstrapMode: "none",
  });
  expect(prepared).toHaveBeenCalledTimes(1);
  expect(fallback).not.toHaveBeenCalled();
});

it("keeps a fresh Gateway WebChat turn within its prompt and tool budgets", async () => {
  const { promptBytes, toolBytes } = await prepareRoute({
    sessionKey: "agent:main:dashboard:budget",
    attempt: {
      messageProvider: "webchat",
      messageChannel: "webchat",
      sourceReplyDeliveryMode: "automatic",
      sessionPromptDelivery: normalizeSessionDeliveryState({
        context: { channel: "webchat" },
        origin: { provider: "webchat", surface: "webchat", chatType: "direct" },
      }),
    },
    bootstrapMode: "full",
    contextFiles: [
      { path: "/workspace/AGENTS.md", content: "[MISSING] Expected at: /workspace/AGENTS.md" },
    ],
  });
  expect.soft(promptBytes).toBeLessThanOrEqual(PROMPT_BUDGET_BYTES.gatewayWebChatSystemPrompt);
  expect.soft(toolBytes).toBeLessThanOrEqual(PROMPT_BUDGET_BYTES.gatewayWebChatTools);
});

it("keeps a configured Telegram agent within its prompt and tool budgets", async () => {
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "telegram",
        source: "test",
        plugin: {
          ...createChannelTestPluginBase({ id: "telegram" }),
          actions: { describeMessageTool: () => ({ actions: ["send", "react"] }) },
        },
      },
    ]),
  );
  const { prompt, definitions, promptBytes, toolBytes } = await prepareRoute({
    sessionKey: "agent:main:telegram:direct:10001",
    attempt: {
      messageProvider: "telegram",
      messageChannel: "telegram",
      messageTo: "telegram:10001",
      chatType: "direct",
      sourceReplyDeliveryMode: "automatic",
      sessionPromptDelivery: normalizeSessionDeliveryState({
        context: { channel: "telegram", to: "telegram:10001" },
        origin: { provider: "telegram", surface: "telegram", chatType: "direct" },
      }),
    },
    bootstrapMode: "none",
    contextFiles: [
      { path: "/workspace/AGENTS.md", content: "# AGENTS.md\n\nRead SOUL.md first." },
      { path: "/workspace/SOUL.md", content: "# SOUL.md\n\nYou are Pip." },
      { path: "/workspace/USER.md", content: "# USER.md\n\nName: Sam." },
      { path: "/workspace/MEMORY.md", content: "# MEMORY.md\n\n- Sam ships on Fridays." },
    ],
  });
  expect
    .soft(
      prompt.includes("Sam ships on Fridays."),
      "configured prompt is missing the MEMORY.md note",
    )
    .toBe(true);
  const message = definitions.find((tool) => tool.name === "message");
  expect
    .soft(message, "configured Telegram message actions")
    .toHaveProperty("parameters.properties.action.enum", expect.arrayContaining(["send", "react"]));
  expect.soft(promptBytes).toBeLessThanOrEqual(PROMPT_BUDGET_BYTES.configuredAgentSystemPrompt);
  expect.soft(toolBytes).toBeLessThanOrEqual(PROMPT_BUDGET_BYTES.configuredAgentTools);
});
