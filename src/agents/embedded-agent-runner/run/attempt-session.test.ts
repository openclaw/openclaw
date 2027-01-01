import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AssistantMessageEventStream } from "@openclaw/llm-core";
import { Type } from "typebox";
import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  captureAgent,
  createTurnSequenceStream,
  makeCall,
  makeTool,
} from "../../../../packages/agent-core/src/agent-loop.test-support.js";
import { setInternalToolRepeatPolicy } from "../../../../packages/agent-core/src/internal-hooks.js";
import { createAiTransportHost, runWithAiTransportHost } from "../../../../packages/ai/src/host.js";
import {
  anthropicEvents,
  createAnthropicResponse,
} from "../../../../packages/ai/src/provider-transport-parity.test-support.js";
import { createAnthropicMessagesTransportStreamFn } from "../../../../packages/ai/src/transports/anthropic-transport-stream.js";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isEmbeddedMode, setEmbeddedMode } from "../../../infra/embedded-mode.js";
import {
  EmbeddedPluginApprovalBroker,
  getEmbeddedPluginApprovalBroker,
  setEmbeddedPluginApprovalBroker,
} from "../../../infra/embedded-plugin-approval-broker.js";
import { registerMemoryPromptPreparation } from "../../../plugins/memory-state.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../../../plugins/runtime/gateway-request-scope.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { wrapToolWithAbortSignal } from "../../agent-tools.abort.js";
import { applyCodeModeCatalog } from "../../code-mode.js";
import {
  createCodeModeHarness,
  jsonTool,
  mcpTool,
  resetCodeModeTestState,
} from "../../code-mode.test-support.js";
import { model as makeCatalogModel } from "../../model-catalog-fixtures.test-support.js";
import type { AgentTool } from "../../runtime/index.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import {
  agentSessionQueuePromptContext,
  agentSessionSetPromptPreparation,
} from "../../sessions/agent-session-prompting.js";
import type { AgentSession } from "../../sessions/index.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import { createWriteTool } from "../../sessions/tools/write.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import * as toolSearch from "../../tool-search.js";
import { createEmptyAgentDiscoveryStores, resolveModelAsync } from "../model.js";
import {
  clearEmbeddedSessionPromptStates,
  retainEmbeddedSessionPromptState,
  prepareSessionSystemPrompt,
} from "../session-prompt-state.js";
import { withPromptFixture } from "./attempt-system-prompt.sandbox-info.test-support.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const hoisted = vi.hoisted(() => ({
  buildEmbeddedExtensionFactories: vi.fn(),
  createAgentSession: vi.fn(),
  DefaultResourceLoader: vi.fn<new () => { reload: () => Promise<void> }>(),
  createPreparedEmbeddedAgentSettingsManager: vi.fn(),
  getGlobalHookRunner: vi.fn(),
  installMessageToolTerminalHook: vi.fn(),
  prepareEmbeddedAttemptClientTools: vi.fn(),
  resolveToolSearchCatalogTool: vi.fn(),
  toToolDefinitions: vi.fn(),
  wrapToolDefinition: vi.fn(),
}));

vi.mock("../../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: hoisted.getGlobalHookRunner,
}));
vi.mock("../../agent-project-settings.js", () => ({
  createPreparedEmbeddedAgentSettingsManager: hoisted.createPreparedEmbeddedAgentSettingsManager,
}));
vi.mock("../../agent-tool-definition-adapter.js", () => ({
  toToolDefinitions: hoisted.toToolDefinitions,
}));
// mock-isolation: Keep session storage and provider runtime outside the preparation fixture.
vi.mock("../../sessions/sdk.js", () => ({
  createAgentSession: hoisted.createAgentSession,
}));
vi.mock("../../sessions/tools/tool-definition-wrapper.js", () => ({
  wrapToolDefinition: hoisted.wrapToolDefinition,
}));
vi.mock("../extensions.js", () => ({
  buildEmbeddedExtensionFactories: hoisted.buildEmbeddedExtensionFactories,
}));
vi.mock("../../sessions/resource-loader.js", () => ({
  DefaultResourceLoader: hoisted.DefaultResourceLoader,
}));
vi.mock("./attempt-client-tools.js", () => ({
  prepareEmbeddedAttemptClientTools: hoisted.prepareEmbeddedAttemptClientTools,
}));
vi.mock("./message-tool-terminal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./message-tool-terminal.js")>()),
  installMessageToolTerminalHook: hoisted.installMessageToolTerminalHook,
}));

import { prepareEmbeddedAttemptAgentSession } from "./attempt-session-prepare.js";
import { RequestBoundaryCompactedSignal } from "./request-boundary-signal.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const sessionPreparationEvents = [
  "resource-reload",
  "stage:session-resource-loader",
  "create-session",
  "publish-session",
  "publish-system-prompt",
  "install-terminal-hook",
];

const attempt = {
  authStorage: { id: "auth" },
  config: {},
  contextTokenBudget: 32_000,
  model: { id: "model-1", api: "anthropic-messages" },
  modelId: "model-1",
  modelRegistry: { id: "registry" },
  provider: "anthropic",
  prompt: "prompt",
  runId: "run-1",
  sessionId: "session-1",
  sourceReplyDeliveryMode: "message_tool_only",
  timeoutMs: 30_000,
  workspaceDir: "/workspace",
} as unknown as EmbeddedRunAttemptParams;

function createInput(options?: {
  terminalHookError?: Error;
  codeModeCatalogRef?: toolSearch.ToolSearchCatalogRef;
}) {
  const events: string[] = [];
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = {
    reload: vi.fn(async () => {
      events.push("resource-reload");
    }),
  };
  const setPromptPreparation = vi.fn<AgentSession[typeof agentSessionSetPromptPreparation]>();
  const queuePromptContext = vi.fn<
    (message: Parameters<AgentSession[typeof agentSessionQueuePromptContext]>[0]) => () => void
  >((message) => {
    const messages: unknown = Reflect.get(activeSession.agent.state, "messages");
    if (Array.isArray(messages)) {
      messages.push(message);
    }
    return () => {};
  });
  const activeSession = {
    [agentSessionSetPromptPreparation]: setPromptPreparation,
    [agentSessionQueuePromptContext]: queuePromptContext,
    agent: { id: "agent", subscribe: vi.fn(), state: { systemPrompt: "", tools: [] } },
    setBaseSystemPrompt: vi.fn((prompt: string) => {
      activeSession.agent.state.systemPrompt = prompt;
      events.push("apply-system-prompt");
    }),
    replaceCustomTools: vi.fn(),
  } as unknown as AgentSession;
  const sessionManager = { id: "session-manager" };
  const transcriptLifecycle = {
    withTranscriptWrite: vi.fn(async (operation: () => unknown) => await operation()),
  };
  const hookRunner = { id: "hooks" };
  const sessionToolAllowlist = [{ name: "read" }];
  const allCustomTools = [{ name: "custom" }];
  const clientToolRuntime = {
    builtinToolNames: new Set(["read"]),
    coreBuiltinToolNames: new Set(["read"]),
    clientToolCallSlots: [],
    clientToolDefs: [],
    replaySafeToolNames: new Set(["read"]),
    replaySafeTools: new Set(allCustomTools),
    trustedLocalMediaToolNames: new Set(["read"]),
    sourceReplyCapableToolNames: new Set(["order_status"]),
  };
  let onDeliveredSourceReply: (() => void) | undefined;

  hoisted.createPreparedEmbeddedAgentSettingsManager.mockReturnValue(settingsManager);
  hoisted.buildEmbeddedExtensionFactories.mockReturnValue([{ id: "extension" }]);
  hoisted.DefaultResourceLoader.mockImplementation(
    class {
      reload = resourceLoader.reload;
    },
  );
  hoisted.getGlobalHookRunner.mockReturnValue(hookRunner);
  hoisted.prepareEmbeddedAttemptClientTools.mockReturnValue({
    allCustomTools,
    sessionToolAllowlist,
    ...clientToolRuntime,
    refreshTools: vi.fn(),
  });
  hoisted.createAgentSession.mockImplementation(
    async (sessionOptions: { systemPrompt: string }) => {
      events.push("create-session");
      activeSession.agent.state.systemPrompt = sessionOptions.systemPrompt;
      return { session: activeSession };
    },
  );
  hoisted.installMessageToolTerminalHook.mockImplementation(
    (input: { onDeliveredSourceReply?: () => void }) => {
      events.push("install-terminal-hook");
      if (options?.terminalHookError) {
        throw options.terminalHookError;
      }
      onDeliveredSourceReply = input.onDeliveredSourceReply;
    },
  );

  return {
    activeSession,
    setPromptPreparation,
    queuePromptContext,
    allCustomTools,
    clientToolRuntime,
    events,
    hookRunner,
    input: {
      attempt,
      agentCoreThinkingLevel: "high" as const,
      agentDir: "/agent",
      callableToolNames: new Set<string>(),
      clientToolPreparation: {
        codeModeControlsEnabledForRun: true,
        deferredDirectoryToolsCallable: false,
        toolSearchCatalogRef: options?.codeModeCatalogRef,
      } as never,
      effectiveCwd: "/workspace",
      effectiveWorkspace: "/workspace",
      getCurrentAttemptPluginMetadataSnapshot: () => undefined,
      initialSystemPrompt: "system prompt",
      markStage: (stage: string) => events.push(`stage:${stage}`),
      onSessionCreated: (session: AgentSession) => {
        expect(session).toBe(activeSession);
        events.push("publish-session");
      },
      onSystemPromptChanged: (systemPrompt: string) => {
        expect(systemPrompt).toBe("system prompt");
        events.push("publish-system-prompt");
      },
      runAbortSignal: new AbortController().signal,
      sessionAgentId: "agent-1",
      transcriptLifecycle: transcriptLifecycle as never,
      sessionManager: sessionManager as never,
    },
    onDeliveredSourceReply: () => onDeliveredSourceReply?.(),
    resourceLoader,
    sessionToolAllowlist,
    settingsManager,
  };
}

describe("required Messages thinking from configured model to foreground request", () => {
  it.each([
    { thinkingRequired: true, expected: "high" },
    { thinkingRequired: false, expected: "off" },
  ])(
    "keeps $expected with account requirement $thinkingRequired",
    async ({ thinkingRequired, expected }) => {
      const workspace = tempDirs.make("messages-thinking-session-");
      const provider = "messages-fixture";
      const modelId = "claude-sonnet-5-5";
      const authored = makeCatalogModel(modelId, "Messages fixture", {
        reasoning: false,
        compat: { thinkingRequired },
      });
      const config: OpenClawConfig = {
        models: {
          mode: "replace",
          providers: {
            [provider]: {
              api: "anthropic-messages",
              baseUrl: "https://messages.example.test",
              models: [authored],
            },
          },
        },
      };
      const resolved = await resolveModelAsync(provider, modelId, workspace, config, {
        ...createEmptyAgentDiscoveryStores(),
        skipAgentDiscovery: true,
        workspaceDir: workspace,
      });
      if (!resolved.model) {
        throw new Error(resolved.error);
      }
      const model = resolved.model;
      expect(authored.reasoning).toBe(false);
      expect(model).toMatchObject({ id: modelId, provider, reasoning: thinkingRequired });
      expect(model.params?.canonicalModelId).toBeUndefined();

      const requests: Request[] = [];
      const host = createAiTransportHost({
        buildModelFetch: () => async (input, init) => {
          requests.push(new Request(input, init));
          return createAnthropicResponse(anthropicEvents);
        },
      });
      const transport = createAnthropicMessagesTransportStreamFn();
      const streamSimple = vi.fn((...args: Parameters<typeof transport>) => {
        const stream = runWithAiTransportHost(host, () => transport(...args));
        assert(stream instanceof AssistantMessageEventStream);
        return stream;
      });
      resolved.authStorage.setRuntimeApiKey(provider, "fixture-key");
      resolved.modelRegistry.registerProvider(provider, {
        api: "anthropic-messages",
        streamSimple,
      });

      const { createAgentSession } =
        await vi.importActual<typeof import("../../sessions/sdk.js")>("../../sessions/sdk.js");
      const { DefaultResourceLoader } = await vi.importActual<
        typeof import("../../sessions/resource-loader.js")
      >("../../sessions/resource-loader.js");
      const resourceLoader = new DefaultResourceLoader({ cwd: workspace, agentDir: workspace });
      await resourceLoader.reload();

      const fixture = createInput();
      hoisted.getGlobalHookRunner.mockReturnValue(undefined);
      hoisted.prepareEmbeddedAttemptClientTools.mockReturnValueOnce({
        ...fixture.clientToolRuntime,
        allCustomTools: [],
        sessionToolAllowlist: [],
      });
      hoisted.createAgentSession.mockImplementationOnce(
        (options: Parameters<typeof createAgentSession>[0]) =>
          createAgentSession({ ...options, resourceLoader }),
      );
      const sessionManager = guardSessionManager(SessionManager.inMemory(workspace), {
        contextWindowTokens: model.contextWindow,
      });
      const { activeSession } = await prepareEmbeddedAttemptAgentSession({
        ...fixture.input,
        attempt: {
          ...fixture.input.attempt,
          config,
          provider,
          modelId,
          model,
          modelRegistry: resolved.modelRegistry,
          compactionForbidden: true,
        },
        agentCoreThinkingLevel: "high",
        agentDir: workspace,
        effectiveCwd: workspace,
        effectiveWorkspace: workspace,
        onSessionCreated: () => {},
        sessionManager,
      });
      try {
        await activeSession.prompt("Hi");
        expect(activeSession.thinkingLevel).toBe(expected);
        expect(sessionManager.getEntries()).toContainEqual(
          expect.objectContaining({ type: "thinking_level_change", thinkingLevel: expected }),
        );
        expect(streamSimple).toHaveBeenCalledOnce();
        expect(streamSimple.mock.lastCall?.[0]).toMatchObject(model);
        expect(streamSimple.mock.lastCall?.[2]).toMatchObject({
          reasoning: expected,
          onPayload: expect.any(Function),
        });
        expect(activeSession.agent.state.messages.at(-1)).toMatchObject({
          role: "assistant",
          stopReason: "stop",
        });
        expect(requests).toHaveLength(1);
        const [request] = requests;
        assert(request);
        const payload: unknown = await request.json();
        expect(request.method).toBe("POST");
        expect(payload).toMatchObject({ model: modelId });
        if (thinkingRequired) {
          expect(payload).toMatchObject({
            thinking: { type: "adaptive", display: "summarized" },
            output_config: { effort: "high" },
          });
        } else {
          expect(payload).toMatchObject({ thinking: { type: "between_tools" } });
          expect(payload).not.toHaveProperty("output_config");
        }
      } finally {
        activeSession.dispose();
      }
    },
  );
});

function createSystemUpdateInput() {
  const fixture = createInput();
  const pinnedPrompt = "## Tools\nread, write";
  fixture.input.initialSystemPrompt = pinnedPrompt;
  fixture.input.onSystemPromptChanged = vi.fn();
  fixture.activeSession.agent.state.messages = [
    makeTextToolResult("read-1", "read", "Read complete.", false, 1),
  ];
  const steer = fixture.queuePromptContext;
  const promptStateLease = retainEmbeddedSessionPromptState("permission-system-updates");
  onTestFinished(() => promptStateLease[Symbol.dispose]());
  const state = promptStateLease.state;
  const prepareSystemPromptUpdate = vi.fn(
    (systemPrompt: string, _freshlyRendered?: boolean, permissionNotice?: string) =>
      prepareSessionSystemPrompt({
        state,
        routeKey: "anthropic/claude-opus-5/anthropic-messages",
        systemPrompt,
        permissionNotice,
        entries: [],
      }),
  );
  prepareSystemPromptUpdate(pinnedPrompt).commit();
  prepareSystemPromptUpdate.mockClear();
  const prepareNextRequest = async (signal: AbortSignal) => {
    const snapshot = await fixture.activeSession.agent.prepareNextTurn?.(signal);
    return snapshot?.prepareContinuation
      ? snapshot.prepareContinuation(
          snapshot.context ?? {
            systemPrompt: fixture.activeSession.agent.state.systemPrompt,
            messages: fixture.activeSession.agent.state.messages,
            tools: fixture.activeSession.agent.state.tools,
          },
        )
      : snapshot;
  };
  return { fixture, pinnedPrompt, steer, state, prepareSystemPromptUpdate, prepareNextRequest };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(toolSearch, "resolveToolSearchCatalogTool").mockImplementation(
    hoisted.resolveToolSearchCatalogTool,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  clearEmbeddedSessionPromptStates(["permission-system-updates"]);
});

describe("prepareEmbeddedAttemptAgentSession", () => {
  it.each(["replay", "internal", "followUp"])(
    "preserves the input boundary after compaction (%s)",
    async (mode) => {
      const executed: string[] = [];
      const tools = [makeTool("read", executed)];
      const work = {};
      const prepare = async (resumed: boolean) => {
        const { input } = createInput();
        const preparedAttempt = {
          ...input.attempt,
          config: {
            tools: { loopDetection: { recoveryAttempts: 2 } },
            agents: {
              entries: { "agent-1": { tools: { loopDetection: { recoveryAttempts: 1 } } } },
            },
          },
          toolRepeatScope: work,
          enforceFinalTag: true,
          replayCurrentTranscript: resumed && mode !== "internal" ? (true as const) : undefined,
          skipPreparedUserTurnMessage: resumed && mode === "internal",
        };
        await prepareEmbeddedAttemptAgentSession({ ...input, attempt: preparedAttempt });
        const policy = hoisted.createAgentSession.mock.lastCall?.[0].toolRepeatPolicy;
        expect(policy?.enforceFinalTag).toBe(true);
        return policy;
      };
      const first = captureAgent(tools, {
        streamFn: createTurnSequenceStream(
          Array.from({ length: 20 }, (_, i) => [makeCall("read", "read-" + i)]),
          [],
          (_, n) => {
            if (n === 21) {
              throw new RequestBoundaryCompactedSignal();
            }
          },
        ),
      });
      setInternalToolRepeatPolicy(first.agent, await prepare(false));
      await first.agent.prompt("read the file");
      expect(first.requests).toHaveLength(21);
      expect(first.requests.at(-1)?.at(-1)).toMatchObject({
        operatorMessage: { turnScoped: true },
        content: expect.stringContaining("different approach"),
      });
      expect(executed).toHaveLength(19);

      const resumed = captureAgent(tools, {}, [
        [makeCall("read", "retry")],
        [makeCall("read", "fresh")],
        [{ type: "text", text: "done" }],
      ]);
      setInternalToolRepeatPolicy(resumed.agent, await prepare(true));
      if (mode === "followUp") {
        resumed.agent.state.messages = first.agent.state.messages.slice(0, -1);
        expect(resumed.agent.state.messages.at(-1)).toMatchObject({
          role: "custom",
          display: false,
        });
        resumed.agent.followUp({ role: "user", content: "Read it again", timestamp: 2 });
        await resumed.agent.continue();
        expect(resumed.requests[0]?.at(-1)).toMatchObject({
          role: "user",
          content: "Read it again",
        });
        expect(executed).toHaveLength(21);
        expect(resumed.agent.state.messages.at(-1)).toMatchObject({ content: [{ text: "done" }] });
        return;
      }
      if (mode === "replay") {
        resumed.agent.state.messages = first.agent.state.messages.slice(0, -1);
        await resumed.agent.prompt([]);
      } else {
        await resumed.agent.prompt("Continue the current task from the existing transcript.");
      }
      expect(executed).toHaveLength(19);
      expect(resumed.requests).toHaveLength(1);
      expect(JSON.stringify(resumed.requests[0]).match(/different approach/gu)).toHaveLength(1);
      expect(resumed.agent.state.messages.at(-1)).toMatchObject({ errorCode: "tool_repeat_limit" });

      await resumed.agent.prompt("new input");
      expect(executed).toHaveLength(20);
      expect(resumed.requests[1]?.slice(0, resumed.requests[0]?.length)).toEqual(
        resumed.requests[0],
      );
      expect(resumed.requests[1]?.at(-1)).toMatchObject({
        role: "user",
        content: [{ type: "text", text: "new input" }],
      });
      expect(JSON.stringify(resumed.requests[1]).match(/different approach/gu)).toHaveLength(1);
      expect(resumed.agent.state.messages.at(-1)).toMatchObject({ content: [{ text: "done" }] });
    },
  );

  it("recovers a native hidden write through exec without executing or exposing it directly", async () => {
    const harness = createCodeModeHarness();
    const fixture = createInput({ codeModeCatalogRef: harness.catalogRef });
    const workspace = tempDirs.make("code-mode-hidden-write-");
    hoisted.getGlobalHookRunner.mockReturnValue(undefined);
    const { wrapToolDefinition } = await vi.importActual<
      typeof import("../../sessions/tools/tool-definition-wrapper.js")
    >("../../sessions/tools/tool-definition-wrapper.js");
    hoisted.wrapToolDefinition.mockImplementation(wrapToolDefinition);
    const write = createWriteTool(workspace);
    const execute = vi.spyOn(write, "execute");
    const direct = {
      ...jsonTool("computer", { observed: true }),
      catalogMode: "direct-only" as const,
    };
    onTestFinished(async () => {
      toolSearch.clearToolSearchCatalog(harness.ctx);
      await resetCodeModeTestState();
    });
    const surface = applyCodeModeCatalog({
      ...harness.ctx,
      tools: [...harness.tools, write, direct],
    });
    await prepareEmbeddedAttemptAgentSession(fixture.input);
    const input = { path: "result.txt", content: "written through the bridge\n" };
    const { agent } = captureAgent(surface.tools, {
      resolveDeferredTool: hoisted.createAgentSession.mock.calls[0]![0].resolveDeferredTool,
      streamFn: createTurnSequenceStream(
        [
          [{ ...makeCall("write"), arguments: input }, makeCall("computer")],
          [
            {
              ...makeCall("exec"),
              arguments: {
                code: "return await write(" + JSON.stringify(input) + ");",
                awaitResults: true,
              },
            },
          ],
          [{ type: "text", text: "done" }],
        ],
        [],
        (context, turn) => {
          expect(context.tools?.map((tool) => tool.name)).toEqual(["exec", "wait", "computer"]);
          if (turn === 2) {
            expect(execute).not.toHaveBeenCalled();
          }
        },
      ),
    });
    await agent.prompt("write the result");
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    expect(results[0]).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Use exec with JavaScript") }],
    });
    expect(results[1]).toMatchObject({ toolName: "computer", isError: false });
    expect(results[2], JSON.stringify(results[2])).toMatchObject({
      toolName: "exec",
      isError: false,
      details: { status: "completed", value: { changed: true, created: true } },
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(await readFile(join(workspace, "result.txt"), "utf8")).toBe(input.content);
  });

  it("limits Code Mode recovery hints to current catalog names, including collisions and MCP", async () => {
    const harness = createCodeModeHarness();
    const fixture = createInput({ codeModeCatalogRef: harness.catalogRef });
    onTestFinished(() => toolSearch.clearToolSearchCatalog(harness.ctx));
    const targets = [
      jsonTool("llm-task", {}),
      jsonTool("llm_task", {}),
      mcpTool({ name: "mcp_remote_write", serverName: "remote", toolName: "write" }),
      jsonTool("denied_write", {}),
      jsonTool("policy_denied_write", {}),
    ];
    const surface = applyCodeModeCatalog({
      ...harness.ctx,
      config: {
        tools: {
          gatewayPolicy: { allow: ["llm-task", "llm_task", "mcp_remote_write", "denied_write"] },
        },
      },
      tools: [...harness.tools, ...targets],
    });
    await prepareEmbeddedAttemptAgentSession(fixture.input);
    toolSearch.restrictToolSearchCatalog({
      catalogRef: harness.catalogRef,
      allowedToolNames: new Set(["llm-task", "llm_task", "mcp_remote_write"]),
    });
    const { agent } = captureAgent(
      surface.tools,
      {
        resolveDeferredTool: hoisted.createAgentSession.mock.calls[0]![0].resolveDeferredTool,
      },
      [
        [
          "llm-task",
          "llm_task",
          "mcp_remote_write",
          "denied_write",
          "policy_denied_write",
          "unknown_tool",
        ].map((name) => makeCall(name)),
        [{ type: "text", text: "done" }],
      ],
    );
    await agent.prompt("inspect the available tools");
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    for (const result of results.slice(0, 3)) {
      expect(result).toMatchObject({
        isError: true,
        content: [{ type: "text", text: expect.stringContaining("catalog.search") }],
      });
    }
    expect(results.slice(3).map((result) => result.content)).toEqual([
      [{ type: "text", text: "Tool denied_write not found" }],
      [{ type: "text", text: "Tool policy_denied_write not found" }],
      [{ type: "text", text: "Tool unknown_tool not found" }],
    ]);
    for (const target of targets) {
      expect(target.execute).not.toHaveBeenCalled();
    }
  });
  it("cancels a hydrated directory tool's approval with its captured permission generation", async () => {
    const fixture = createInput();
    const generation = new AbortController();
    fixture.input.clientToolPreparation = {
      codeModeControlsEnabledForRun: false,
      deferredDirectoryToolsCallable: true,
      getToolAbortSignal: () => generation.signal,
    } as never;
    await prepareEmbeddedAttemptAgentSession(fixture.input);
    const { toToolDefinitions } = await vi.importActual<
      typeof import("../../agent-tool-definition-adapter.js")
    >("../../agent-tool-definition-adapter.js");
    const { wrapToolDefinition } = await vi.importActual<
      typeof import("../../sessions/tools/tool-definition-wrapper.js")
    >("../../sessions/tools/tool-definition-wrapper.js");
    hoisted.toToolDefinitions.mockImplementation(toToolDefinitions);
    hoisted.wrapToolDefinition.mockImplementation(wrapToolDefinition);
    hoisted.getGlobalHookRunner.mockReturnValue({
      hasHooks: (name: string) => name === "before_tool_call",
      runBeforeToolCall: async () => ({
        requireApproval: { title: "MCP write", description: "Approve remote mutation" },
      }),
    });
    const execute = vi.fn(async () => ({ content: [], details: { changed: true } }));
    hoisted.resolveToolSearchCatalogTool.mockReturnValue(
      wrapToolWithAbortSignal(
        {
          name: "mcp_write",
          label: "Write",
          description: "Write",
          parameters: Type.Object({}),
          execute,
        },
        generation.signal,
      ),
    );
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
    const resolveDeferredTool = hoisted.createAgentSession.mock.calls[0]![0].resolveDeferredTool;
    const tool = resolveDeferredTool({ toolCall: { name: "mcp_write" } });
    const settled = Promise.allSettled([tool.execute("deferred-write", {})]);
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
    }
  });

  it.each(["live", "closed"] as const)(
    "publishes prepared memory through the registered session consumer only for a %s admission",
    async (lifetime) => {
      await withPluginRuntimeRegistryScope(createEmptyPluginRegistry(), async () => {
        await withPromptFixture(
          {
            name: "disabled elevation",
            elevated: { enabled: false, allowed: false, defaultLevel: "off" },
            required: false,
          },
          async (promptFixture) => {
            const preparedPrompt = await promptFixture.prepare();
            const fixture = createInput();
            fixture.input.attempt = {
              ...fixture.input.attempt,
              config: promptFixture.attempt.config,
              admittedRunContext: promptFixture.attempt.admittedRunContext,
              abortSignal: promptFixture.abort.signal,
              sessionId: promptFixture.attempt.sessionId,
              sessionKey: promptFixture.attempt.sessionKey,
              runId: promptFixture.attempt.runId,
              workspaceDir: promptFixture.attempt.workspaceDir,
              model: promptFixture.attempt.model,
              modelId: promptFixture.attempt.modelId,
              provider: promptFixture.attempt.provider,
            };
            fixture.input.initialSystemPrompt = preparedPrompt.systemPromptText;
            fixture.input.effectiveCwd = promptFixture.attempt.workspaceDir;
            fixture.input.sessionAgentId = "main";
            fixture.input.runAbortSignal = promptFixture.abort.signal;
            const publishPrompt = vi.fn();
            fixture.input.onSystemPromptChanged = publishPrompt;
            const session = await prepareEmbeddedAttemptAgentSession(fixture.input);
            const promptBefore = fixture.activeSession.agent.state.systemPrompt;
            const report = preparedPrompt.systemPromptReport;
            if (!report) {
              throw new Error("Expected the actual prompt report");
            }
            const reportBefore = structuredClone(report);
            publishPrompt.mockClear();
            const entered = createDeferredCore();
            const releaseMemory = createDeferredCore();
            registerMemoryPromptPreparation("refresh-publication-fixture", async () => {
              entered.resolve();
              await releaseMemory.promise;
              return ["## Late memory fixture", "Memory prepared for this permission refresh."];
            });
            let refresh:
              | ReturnType<NonNullable<typeof preparedPrompt.prepareToolPrompt>>
              | undefined;
            const preparePermission = vi.fn(() => {
              if (!preparedPrompt.prepareToolPrompt) {
                throw new Error("Expected the real refreshable prompt owner");
              }
              refresh = preparedPrompt.prepareToolPrompt(promptFixture.tools, {
                permissionChanged: true,
              });
              return refresh;
            });
            session.setPermissionPromptPreparation(preparePermission);
            const nextTurnSignal = new AbortController();
            const prepareNextTurn = fixture.activeSession.agent.prepareNextTurn;
            if (!prepareNextTurn) {
              throw new Error("Expected the registered session next-turn consumer");
            }
            const nextTurn = Promise.resolve(
              prepareNextTurn.call(fixture.activeSession.agent, nextTurnSignal.signal),
            );
            const nextTurnSettled = Promise.allSettled([nextTurn]);
            try {
              await Promise.race([
                entered.promise,
                nextTurn.then(() => {
                  throw new Error("Registered consumer finished before memory preparation");
                }),
              ]);
              if (lifetime === "closed") {
                promptFixture.admission.close();
              }
              expect(promptFixture.abort.signal.aborted).toBe(false);
              expect(nextTurnSignal.signal.aborted).toBe(false);
              releaseMemory.resolve();
              const [outcome] = await nextTurnSettled;
              await Promise.allSettled(refresh ? [refresh] : []);
              expect(preparePermission).toHaveBeenCalledTimes(1);
              if (lifetime === "closed") {
                expect({ prompt: fixture.activeSession.agent.state.systemPrompt, report }).toEqual({
                  prompt: promptBefore,
                  report: reportBefore,
                });
                expect(publishPrompt).not.toHaveBeenCalled();
                expect(outcome).toMatchObject({
                  status: "rejected",
                  reason: {
                    message: "This agent run is no longer active. Start a new turn to retry.",
                  },
                });
              } else {
                expect(outcome.status).toBe("fulfilled");
                expect(fixture.activeSession.agent.state.systemPrompt).toContain(
                  "Late memory fixture",
                );
                expect(fixture.activeSession.agent.state.systemPrompt).not.toBe(promptBefore);
                expect(report.systemPrompt.hash).not.toBe(reportBefore.systemPrompt.hash);
                expect(report.systemPrompt.chars).toBe(
                  fixture.activeSession.agent.state.systemPrompt.length,
                );
                expect(publishPrompt).toHaveBeenCalledTimes(1);
              }
            } finally {
              releaseMemory.resolve();
              await Promise.allSettled([nextTurn, ...(refresh ? [refresh] : [])]);
            }
          },
        );
      });
    },
  );

  it("refreshes permission guidance with in-history updates", async () => {
    const { fixture, pinnedPrompt, steer, prepareSystemPromptUpdate, prepareNextRequest } =
      createSystemUpdateInput();
    const prepared = await prepareEmbeddedAttemptAgentSession({
      ...fixture.input,
      prepareSystemPromptUpdate,
    });
    let currentPrompt = pinnedPrompt;
    prepared.setPermissionPromptPreparation(async () => () => currentPrompt);
    const signal = new AbortController().signal;
    await prepareNextRequest(signal);
    expect(steer).not.toHaveBeenCalled();
    expect(prepareSystemPromptUpdate).toHaveBeenLastCalledWith(pinnedPrompt, false, undefined);

    currentPrompt = "## Tools\nread";
    const permissionNotice =
      "## Workspace permissions\nThe current workspace permission mode is read-only.";
    prepared.setPermissionPromptPreparation(async () =>
      Object.assign(() => `${currentPrompt}\n\n${permissionNotice}`, {
        freshlyRendered: true,
        permissionNotice,
      }),
    );
    await prepareNextRequest(signal);
    expect(fixture.activeSession.agent.state.systemPrompt).toBe(pinnedPrompt);
    expect(prepareSystemPromptUpdate).toHaveBeenLastCalledWith(
      `${currentPrompt}\n\n${permissionNotice}`,
      true,
      permissionNotice,
    );
    expect(steer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        role: "custom",
        customType: "openclaw.system-update",
        content: expect.stringContaining("## Tools\nread"),
        details: { kind: "prompt-update", turnScoped: false },
      }),
    );
    expect(steer.mock.calls[0]?.[0].content).toContain(permissionNotice);
    await prepareNextRequest(signal);
    expect(steer).toHaveBeenCalledTimes(1);

    fixture.activeSession.agent.state.messages.push(
      makeAgentAssistantMessage({
        content: [{ type: "text", text: "Done." }],
      }),
    );
    currentPrompt = "## Tools\nnone";
    await fixture.activeSession.agent.prepareNextTurn?.(signal);
    expect(fixture.activeSession.agent.state.systemPrompt).toBe(pinnedPrompt);
    expect(steer).toHaveBeenCalledTimes(1);
  });

  it("keeps an initial update pending until replay admission succeeds", async () => {
    const { fixture, pinnedPrompt, steer, state, prepareSystemPromptUpdate } =
      createSystemUpdateInput();
    const prepareReplay = vi
      .fn()
      .mockRejectedValueOnce(new Error("replay changed"))
      .mockResolvedValue(undefined);
    const prepared = await prepareEmbeddedAttemptAgentSession({
      ...fixture.input,
      prepareSystemPromptUpdate,
      prepareInitialUserTurnReplay: prepareReplay,
    });
    prepared.setPermissionPromptPreparation(async () => () => "## Tools\nread");
    const prepare = fixture.setPromptPreparation.mock.lastCall?.[0];
    await expect(prepare!()).rejects.toThrow("replay changed");
    expect(state.pendingSystemPrompt?.renderedPrefix).toBe(pinnedPrompt);
    expect(steer).not.toHaveBeenCalled();

    const admit = await prepare!();
    expect(state.pendingSystemPrompt?.renderedPrefix).toBe(pinnedPrompt);
    expect(steer).not.toHaveBeenCalled();
    await admit?.((commit) => commit?.());
    expect(state.pendingSystemPrompt?.renderedPrefix).toBe("## Tools\nread");
    expect(steer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        content: expect.stringContaining("## Tools\nread"),
      }),
    );
    expect(fixture.activeSession.agent.state.systemPrompt).toBe(pinnedPrompt);
  });

  it.each(["replace", "abort"] as const)(
    "does not commit an awaited system update after %s",
    async (closure) => {
      const { fixture, pinnedPrompt, steer, state, prepareSystemPromptUpdate, prepareNextRequest } =
        createSystemUpdateInput();
      const entered = createDeferredCore();
      const release = createDeferredCore();
      let first = true;
      const prepared = await prepareEmbeddedAttemptAgentSession({
        ...fixture.input,
        prepareSystemPromptUpdate: async (prompt) => {
          const projection = prepareSystemPromptUpdate(prompt);
          if (first) {
            first = false;
            entered.resolve();
            await release.promise;
          }
          return projection;
        },
      });
      prepared.setPermissionPromptPreparation(async () => () => "## Tools\nstale");
      const controller = new AbortController();
      const nextTurn = prepareNextRequest(controller.signal);
      const settled = Promise.allSettled([nextTurn]);
      await entered.promise;
      if (closure === "abort") {
        controller.abort(new Error("run closed"));
      } else {
        prepared.setPermissionPromptPreparation(async () => () => "## Tools\nread");
      }
      release.resolve();
      const [result] = await settled;
      expect(fixture.activeSession.agent.state.systemPrompt).toBe(pinnedPrompt);
      if (closure === "abort") {
        expect(result).toMatchObject({ status: "rejected", reason: { message: "run closed" } });
        expect(state.pendingSystemPrompt?.renderedPrefix).toBe(pinnedPrompt);
        expect(steer).not.toHaveBeenCalled();
      } else {
        expect(result.status).toBe("fulfilled");
        expect(state.pendingSystemPrompt?.renderedPrefix).toBe("## Tools\nread");
        expect(steer).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            content: expect.stringContaining("## Tools\nread"),
          }),
        );
        expect(steer.mock.calls[0]?.[0].content).not.toContain("stale");
      }
    },
  );

  it("keeps updated permission tools and prompt when an older next-turn hook finishes later", async () => {
    const fixture = createInput();
    fixture.input.onSystemPromptChanged = vi.fn();
    type Snapshot = Awaited<
      ReturnType<NonNullable<typeof fixture.activeSession.agent.prepareNextTurn>>
    >;
    const pending = createDeferredCore<Snapshot>();
    fixture.activeSession.agent.prepareNextTurn = () => pending.promise;
    const prepared = await prepareEmbeddedAttemptAgentSession(fixture.input);
    const nextTurn = fixture.activeSession.agent.prepareNextTurn?.(new AbortController().signal);
    const readTool: AgentTool = {
      name: "read",
      label: "Read",
      description: "Current read-only tool",
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: {} }),
    };
    const currentTools = [readTool];
    fixture.activeSession.agent.state.tools = currentTools;

    prepared.refreshTools();
    prepared.setPermissionPromptPreparation(
      async () => (prompt) => `Permission change: read-only\n${prompt}`,
    );
    pending.resolve({
      context: {
        systemPrompt: "old hook prompt",
        messages: [],
        tools: [{ ...readTool, name: "stale_write" }],
      },
    });

    const snapshot = await nextTurn;
    expect(snapshot?.context?.systemPrompt).toBe("Permission change: read-only\nold hook prompt");
    expect(snapshot?.context?.tools).toEqual(currentTools);
    expect(fixture.activeSession.agent.state.systemPrompt).toBe(snapshot?.context?.systemPrompt);
  });

  it.each([false, true])("prepares resources with compaction forbidden=%s", async (forbidden) => {
    const fixture = createInput();
    fixture.input.attempt = { ...fixture.input.attempt, compactionForbidden: forbidden };
    fixture.input.initialSystemPrompt = "  system prompt\n";
    fixture.input.onSystemPromptChanged = vi.fn(() => fixture.events.push("publish-system-prompt"));

    const result = await prepareEmbeddedAttemptAgentSession(fixture.input);

    expect(result.compactionEnabled).toBe(!forbidden);
    expect(fixture.events).toEqual([...sessionPreparationEvents, "stage:agent-session"]);
    const sessionCall = hoisted.createAgentSession.mock.calls[0];
    expect(sessionCall?.[0]).toMatchObject({ resourceLoader: fixture.resourceLoader });
    expect(sessionCall?.[0]).toMatchObject({
      toolRepeatPolicy: expect.objectContaining({ enabled: true }),
    });
    expect(fixture.activeSession.agent.state.systemPrompt).toBe("system prompt");
    expect(fixture.input.onSystemPromptChanged).toHaveBeenCalledWith("  system prompt\n");
    expect(sessionCall?.[0]).toMatchObject({ tools: fixture.sessionToolAllowlist });
    expect(result).toMatchObject({
      activeSession: fixture.activeSession,
      allCustomTools: fixture.allCustomTools,
      hookRunner: fixture.hookRunner,
      settingsManager: fixture.settingsManager,
      ...fixture.clientToolRuntime,
    });
    expect(result.hasDeliveredSourceReply()).toBe(false);
    fixture.onDeliveredSourceReply();
    expect(result.hasDeliveredSourceReply()).toBe(true);
  });

  it("refreshes replacement permissions while replay preparation waits", async () => {
    const fixture = createInput();
    fixture.input.onSystemPromptChanged = vi.fn();
    const entered = createDeferredCore();
    const release = createDeferredCore<(onAdmitted: () => void) => Promise<void>>();
    const originalAdmission = vi.fn(async (onAdmitted: () => void) => onAdmitted());
    const currentAdmission = vi.fn(async (onAdmitted: () => void) => onAdmitted());
    const prepareReplay = vi
      .fn()
      .mockImplementationOnce(() => {
        entered.resolve();
        return release.promise;
      })
      .mockResolvedValue(currentAdmission);
    const prepared = await prepareEmbeddedAttemptAgentSession({
      ...fixture.input,
      prepareInitialUserTurnReplay: prepareReplay,
    });
    prepared.setPermissionPromptPreparation(async () => () => "old permissions");
    const preparation = fixture.setPromptPreparation.mock.lastCall?.[0];
    const pending = preparation!();
    await entered.promise;
    prepared.setPermissionPromptPreparation(async () => () => "current permissions");
    release.resolve(originalAdmission);
    const admit = await pending;
    expect(fixture.activeSession.agent.state.systemPrompt).toBe("current permissions");
    expect(originalAdmission).not.toHaveBeenCalled();
    expect(currentAdmission).not.toHaveBeenCalled();
    await admit?.((commit) => commit?.());
    expect(currentAdmission).toHaveBeenCalledOnce();
  });

  it.each(["replace", "replace-reject", "replace-pending", "abort", "current-error"] as const)(
    "discards permission prompt preparation after %s",
    async (closure) => {
      const fixture = createInput();
      fixture.input.onSystemPromptChanged = vi.fn();
      const prepared = await prepareEmbeddedAttemptAgentSession(fixture.input);
      const pending = createDeferredCore<(prompt: string) => string>();
      const entered = createDeferredCore();
      const staleRenderer = vi.fn(() => "stale permission prompt");
      prepared.setPermissionPromptPreparation(() => {
        entered.resolve();
        return pending.promise;
      });
      const controller = new AbortController();
      const nextTurn = fixture.activeSession.agent.prepareNextTurn!(controller.signal);
      const settled = Promise.allSettled([nextTurn]);
      await entered.promise;
      if (closure === "abort") {
        controller.abort();
      } else if (closure !== "current-error") {
        prepared.setPermissionPromptPreparation(async () => () => "current permission prompt");
      }
      if (closure === "replace-reject" || closure === "current-error") {
        pending.reject(new Error("obsolete memory preparation failed"));
      } else if (closure !== "replace-pending") {
        pending.resolve(staleRenderer);
      }
      const [result] = await settled;
      pending.resolve(staleRenderer);
      expect(staleRenderer).not.toHaveBeenCalled();
      const rejected = closure === "abort" || closure === "current-error";
      expect(result.status).toBe(rejected ? "rejected" : "fulfilled");
      if (closure === "current-error") {
        expect(result).toMatchObject({ reason: { message: "obsolete memory preparation failed" } });
      }
      if (!rejected) {
        expect(fixture.activeSession.agent.state.systemPrompt).toBe("current permission prompt");
      }
    },
  );

  it("fences initial prompt preparation after run cancellation without a policy change", async () => {
    const fixture = createInput();
    const controller = new AbortController();
    fixture.input.runAbortSignal = controller.signal;
    await prepareEmbeddedAttemptAgentSession(fixture.input);
    const prepare = fixture.setPromptPreparation.mock.lastCall?.[0];
    expect(prepare).toBeTypeOf("function");
    const reason = new Error("run closed during SDK prompt hooks");
    controller.abort(reason);
    await expect(prepare!()).rejects.toBe(reason);
  });

  it.each([false, true])(
    "checks replay ownership before admission with cancellation %s",
    async (cancel) => {
      const fixture = createInput();
      const controller = new AbortController();
      const assertInitialUserTurnReplay = vi.fn(async (onAdmitted: () => void) => onAdmitted());
      await prepareEmbeddedAttemptAgentSession({
        ...fixture.input,
        runAbortSignal: controller.signal,
        prepareInitialUserTurnReplay: async () => assertInitialUserTurnReplay,
      });
      const admit = await fixture.setPromptPreparation.mock.lastCall?.[0]?.();
      expect(assertInitialUserTurnReplay).not.toHaveBeenCalled();
      const reason = new Error("closed after preparation");
      if (cancel) {
        controller.abort(reason);
        await expect(admit?.((commit) => commit?.())).rejects.toThrow(reason);
        expect(assertInitialUserTurnReplay).not.toHaveBeenCalled();
      } else {
        await admit?.((commit) => commit?.());
        expect(assertInitialUserTurnReplay).toHaveBeenCalledOnce();
      }
    },
  );

  it.each(["abort", "replace"] as const)(
    "rechecks permission ownership inside awaited replay admission: %s",
    async (closure) => {
      const { fixture, pinnedPrompt, steer, state, prepareSystemPromptUpdate } =
        createSystemUpdateInput();
      const controller = new AbortController();
      const entered = createDeferredCore();
      const release = createDeferredCore();
      const prepared = await prepareEmbeddedAttemptAgentSession({
        ...fixture.input,
        runAbortSignal: controller.signal,
        prepareSystemPromptUpdate,
        prepareInitialUserTurnReplay: async () => async (onAdmitted) => {
          entered.resolve();
          await release.promise;
          onAdmitted();
        },
      });
      prepared.setPermissionPromptPreparation(async () => () => "## Tools\nread");
      const admit = await fixture.setPromptPreparation.mock.lastCall?.[0]?.();
      const start = vi.fn();
      const admission = admit?.((commit) => {
        commit?.();
        start();
      });
      const settled = Promise.allSettled([admission]);
      await entered.promise;
      expect(state.pendingSystemPrompt?.renderedPrefix).toBe(pinnedPrompt);
      if (closure === "abort") {
        controller.abort(new Error("run closed during replay admission"));
      } else if (closure === "replace") {
        prepared.setPermissionPromptPreparation(async () => () => "replacement permissions");
      }
      release.resolve();
      const [result] = await settled;
      expect(result.status).toBe("rejected");
      expect(start).not.toHaveBeenCalled();
      expect(steer).not.toHaveBeenCalled();
      expect(state.pendingSystemPrompt?.renderedPrefix).toBe(pinnedPrompt);
    },
  );

  it("publishes session ownership before terminal-hook installation can fail", async () => {
    const fixture = createInput({ terminalHookError: new Error("terminal hook failed") });

    await expect(prepareEmbeddedAttemptAgentSession(fixture.input)).rejects.toThrow(
      "terminal hook failed",
    );

    expect(fixture.events).toEqual(sessionPreparationEvents);
  });
});
