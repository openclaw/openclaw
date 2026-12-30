import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { Type } from "typebox";
import { afterEach, assert, expect, it, vi } from "vitest";
import {
  createTurnSequenceStream,
  makeCall,
} from "../../../packages/agent-core/src/agent-loop.test-support.js";
import { attachInternalToolExecutionPreparer } from "../../../packages/agent-core/src/internal-hooks.js";
import { projectProviderError } from "../../../packages/ai/src/utils/provider-error.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { getStreamLlmRuntime } from "../../llm/model-runtime-binding.js";
import type { ImageContent, Model, SimpleStreamOptions } from "../../llm/types.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import { resetSecretRedactionRegistryForTest } from "../../logging/secret-redaction-registry.test-support.js";
import {
  attachRuntimePromptMediaFacts,
  readRuntimePromptMediaFacts,
} from "../../media/media-facts.js";
import { finalizeRuntimePromptImages } from "../../media/runtime-prompt-image-provenance.js";
import { toToolDefinitions } from "../agent-tool-definition-adapter.js";
import { createLazyExecTool } from "../lazy-exec-tool.js";
import type { AgentTool, AgentMessage } from "../runtime/index.js";
import { createZeroUsageFixture } from "../test-helpers/usage-fixtures.js";
import {
  createAssistant,
  createAssistantResultStream,
  testModel as loopTestModel,
} from "./agent-session-loop-correctness.test-support.js";
import {
  createCompactionExtension,
  createResourceLoader,
} from "./agent-session-loop-resource-loader.test-support.js";
import { AuthStorage } from "./auth-storage.js";
import type {
  ExtensionFactory,
  MessageEndEvent,
  ToolDefinition,
  ToolResultEvent,
} from "./extensions/types.js";
import { getModelRegistryRuntime } from "./model-registry-runtime.js";
import { ModelRegistry } from "./model-registry.js";
import { createAgentSession } from "./sdk.js";
import { withSessionState } from "./session-manager-fixtures.test-support.js";
import { SessionManager } from "./session-manager.js";
import { text as textContent, toolResult } from "./session-message-fixtures.test-support.js";
import { SettingsManager } from "./settings-manager.js";

const streamMocks = { streamSimple: vi.fn() };
const testModel: Model = { ...loopTestModel, contextWindow: 1000, maxTokens: 1000 };

function createModelWithoutBaseUrl(overrides: Partial<Model>): Model {
  const { baseUrl: _baseUrl, ...model } = { ...testModel, ...overrides };
  return model as unknown as Model;
}

function createAssistantError(errorMessage: string): AssistantMessage {
  return {
    ...createAssistant(testModel, [], "error"),
    usage: createZeroUsageFixture(),
    errorMessage,
    timestamp: 1,
  };
}

function createRecoveredAssistantStream() {
  return createAssistantResultStream({
    ...createAssistantError(""),
    content: [{ type: "text", text: "recovered" }],
    stopReason: "stop",
    errorMessage: undefined,
  });
}

function createTestModelRegistry(authStorage = AuthStorage.inMemory()): ModelRegistry {
  const modelRegistry = ModelRegistry.inMemory(authStorage);
  for (const api of ["openai-responses", "bedrock-converse-stream"] as const) {
    modelRegistry.registerProvider(`test-${api}`, {
      api,
      streamSimple: streamMocks.streamSimple,
    });
  }
  return modelRegistry;
}

function createAuthenticatedRegistry() {
  const auth = AuthStorage.inMemory();
  auth.setRuntimeApiKey(testModel.provider, "test-api-key");
  return createTestModelRegistry(auth);
}

function mockRecovery(error: AssistantMessage) {
  streamMocks.streamSimple
    .mockReset()
    .mockImplementationOnce(() => createAssistantResultStream(error))
    .mockImplementationOnce(createRecoveredAssistantStream);
}

const toolResults = (messages: AgentMessage[]) =>
  messages.filter((message) => message.role === "toolResult");

async function createSdkSession(options: Partial<Parameters<typeof createAgentSession>[0]> = {}) {
  return await createAgentSession({
    ...options,
    systemPrompt: options.systemPrompt ?? "Test session prompt",
    thinkingLevel: options.thinkingLevel ?? "medium",
    model: options.model ?? testModel,
    tools: options.tools ?? options.customTools?.map((tool) => tool.name) ?? [],
    resourceLoader: options.resourceLoader ?? (await createResourceLoader()),
    sessionManager: options.sessionManager ?? SessionManager.inMemory(),
    settingsManager: options.settingsManager ?? SettingsManager.inMemory(),
    modelRegistry: options.modelRegistry ?? ModelRegistry.inMemory(AuthStorage.inMemory()),
  });
}

async function createSessionAndStreamModel(model: Model): Promise<SimpleStreamOptions> {
  streamMocks.streamSimple.mockReset().mockImplementation(createRecoveredAssistantStream);
  const { session } = await createSdkSession({
    model,
    modelRegistry: createTestModelRegistry(),
  });

  await session.agent.streamFn?.(model, { messages: [], systemPrompt: "", tools: [] }, {});

  return streamMocks.streamSimple.mock.lastCall?.[2] ?? {};
}

function createSessionManagerWithPersistedAssistantMessages(
  messages: Array<{
    content: unknown;
    stopReason?: "stop" | "aborted";
  }>,
): SessionManager {
  const timestamp = new Date().toISOString();
  return SessionManager.fromEntries([
    SessionManager.inMemory().getHeader(),
    ...messages.map((message, index) => ({
      type: "message",
      id: `assistant-${String(index + 1)}`,
      parentId: index === 0 ? null : `assistant-${String(index)}`,
      timestamp,
      message: {
        ...createAssistant(testModel, [], message.stopReason ?? "stop"),
        content: message.content,
        usage: createZeroUsageFixture(),
      },
    })),
  ]);
}

function createTool(overrides: Partial<ToolDefinition>): ToolDefinition {
  return {
    name: "custom_lookup",
    label: "Custom Lookup",
    description: "Looks up a test value.",
    promptSnippet: "Lookup test values",
    promptGuidelines: ["Use custom_lookup for test values."],
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
    ...overrides,
  };
}

async function createSettledSession(hook?: "after_provider_response" | "tool_call") {
  const events: string[] = [];
  const sessionManager = SessionManager.inMemory();
  const { session } = await createSdkSession({
    sessionManager,
    resourceLoader: await createResourceLoader((api) => {
      if (hook) {
        const record = async () => {
          events.push("hook");
        };
        if (hook === "tool_call") {
          api.on("tool_call", record);
        } else {
          api.on("after_provider_response", record);
        }
      }
    }),
    withSessionWriteSettlement: async (run) => {
      events.push("settlement:start");
      try {
        return await run();
      } finally {
        events.push("settlement:end");
      }
    },
  });
  return { session, sessionManager, events };
}

it.each([
  [[{ content: null }], undefined],
  [[{ content: "previous answer" }, { content: null, stopReason: "aborted" }], "previous answer"],
] as const)("reads assistant text from malformed history: %j", async (messages, expected) => {
  const manager = createSessionManagerWithPersistedAssistantMessages([...messages]);
  const { session } = await createSdkSession({ sessionManager: manager });
  expect(session.getLastAssistantText()).toBe(expected);
});

it("applies changing image settings to inline and deferred images without altering parent facts", async () => {
  const settingsManager = SettingsManager.inMemory();
  const { session } = await createSdkSession({ settingsManager });
  const image: ImageContent = { type: "image", data: "cHJpdmF0ZQ==", mimeType: "image/png" };
  const user = attachRuntimePromptMediaFacts(makeUserMessage("Deferred attachment", 1), [
    { path: "/synthetic/private.png", contentType: "image/png" },
    { path: "/synthetic/video.mp4", contentType: "video/mp4" },
  ]);
  const messages: AgentMessage[] = [
    user,
    { ...toolResult("", "read-image", 2), content: [image, image] },
    { role: "user", content: [image], timestamp: 3 },
  ];
  expect((await session.agent.convertToLlm(messages))[0]).toBe(user);
  settingsManager.applyOverrides({ images: { blockImages: true } });
  const blocked = await session.agent.convertToLlm(messages);
  const disabled = textContent("Image reading is disabled.");
  expect(blocked.map((message) => message.content)).toEqual([
    [...textContent("Deferred attachment"), ...disabled],
    disabled,
    disabled,
  ]);
  expect(readRuntimePromptMediaFacts(blocked[0]!)).toEqual([
    expect.objectContaining({ path: "/synthetic/private.png", hydrationSuppressed: true }),
    expect.objectContaining({ path: "/synthetic/video.mp4", kind: "video" }),
  ]);
  expect(readRuntimePromptMediaFacts(blocked[0]!)?.[1]?.hydrationSuppressed).toBeUndefined();
  expect(readRuntimePromptMediaFacts(user)?.[0]?.hydrationSuppressed).toBeUndefined();
  expect(messages[1]).toMatchObject({ content: [image, image] });
  settingsManager.applyOverrides({ images: { blockImages: false } });
  expect((await session.agent.convertToLlm(messages))[1]?.content).toEqual([image, image]);
});

it("preserves prompt image ownership across steered and follow-up messages", async () => {
  const { session } = await createSdkSession();
  const steer = vi.spyOn(session.agent, "admitSteeringMessage").mockImplementation(() => () => {});
  const followUp = vi.spyOn(session.agent, "followUp").mockImplementation(() => undefined);
  const media = [{ path: "/tmp/a.png", contentType: "image/png" }];
  const imageOrder = ["inline"] as const;
  const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
  const { images } = finalizeRuntimePromptImages([{ image, factIndex: 0 }]);

  await session.steer("[media attached: /tmp/a.png (image/png)]", images, undefined, media, [
    ...imageOrder,
  ]);

  const runtimeMessage = steer.mock.calls[0]?.[0];
  assert(runtimeMessage, "expected runtime prompt media message");
  expect(readRuntimePromptMediaFacts(runtimeMessage)).toEqual([
    expect.objectContaining({ path: "/tmp/a.png", contentType: "image/png", kind: "image" }),
  ]);
  expect(readRuntimePromptMediaFacts(runtimeMessage)).toHaveProperty("imageOrder", imageOrder);
  expect(Reflect.get(runtimeMessage, "__openclaw")).toEqual({
    mediaImageBlockFactIndexes: [0],
  });
  expect(JSON.stringify(runtimeMessage)).not.toContain("runtimePromptMediaFacts");
  await session.followUp("inspect queued attachment", images);
  expect(followUp.mock.calls[0]?.[0]).toMatchObject({
    __openclaw: { mediaImageBlockFactIndexes: [0] },
  });
});
const cloudflare = { "User-Agent": "openclaw" };
const openrouter = {
  "HTTP-Referer": "https://openclaw.ai",
  "X-OpenRouter-Title": "OpenClaw",
  "X-OpenRouter-Categories": "personal-agent,cli-agent",
};
it.each([
  ["amazon-bedrock", undefined, false, undefined],
  ["openrouter", "https://example.test", true, undefined],
  ["custom-openai", "https://openrouter.ai/api/v1", true, openrouter],
  ["cloudflare-workers-ai", "https://example.test", false, cloudflare],
  [
    "custom-openai",
    "https://gateway.ai.cloudflare.com/v1/account/gateway/openai",
    false,
    cloudflare,
  ],
] as const)(
  "selects %s attribution for endpoint %s (telemetry off=%s)",
  async (provider, baseUrl, telemetryOff, headers) => {
    if (telemetryOff) {
      vi.stubEnv("OPENCLAW_TELEMETRY", "0");
    }
    try {
      const model =
        baseUrl === undefined
          ? createModelWithoutBaseUrl({
              id: "global.anthropic.claude-sonnet-4-6",
              provider,
              api: "bedrock-converse-stream",
            })
          : { ...testModel, provider, baseUrl };
      const options = await createSessionAndStreamModel(model);
      expect(streamMocks.streamSimple).toHaveBeenCalledOnce();
      if (headers === undefined) {
        expect(options.headers).toBeUndefined();
      } else {
        expect(options.headers).toMatchObject(headers);
      }
    } finally {
      if (telemetryOff) {
        vi.unstubAllEnvs();
      }
    }
  },
);
it.each([
  [undefined, undefined, 30_000, 60_000],
  [1234, 5678, 1234, 5678],
] as const)(
  "preserves registry stream request policy (%s, %s)",
  async (timeoutMs, maxRetryDelayMs, expectedTimeout, expectedRetryDelay) => {
    const model = { ...testModel, baseUrl: "https://openrouter.ai/api/v1" };
    const auth = AuthStorage.inMemory();
    auth.setRuntimeApiKey(model.provider, "synthetic-registry-key");
    const registry = ModelRegistry.inMemory(auth);
    streamMocks.streamSimple.mockReset().mockImplementation(createRecoveredAssistantStream);
    registry.registerProvider(model.provider, {
      api: model.api,
      baseUrl: model.baseUrl,
      headers: { "X-OpenRouter-Title": "Synthetic registry title", "X-Provider": "synthetic" },
      streamSimple: streamMocks.streamSimple,
    });
    const { session } = await createSdkSession({
      model,
      modelRegistry: registry,
      settingsManager: SettingsManager.inMemory({
        retry: { provider: { timeoutMs: 30_000, maxRetryDelayMs: 60_000 } },
      }),
      thinkingExplicit: true,
    });
    const stream = session.agent.streamFn;
    if (!stream) {
      throw new Error("Expected the SDK provider stream");
    }
    const context = { systemPrompt: "Synthetic prompt", messages: [] };
    const signal = new AbortController().signal;
    const onPayload = vi.fn();
    const onResponse = vi.fn();
    const headers = { "HTTP-Referer": "https://caller.example.invalid", "X-Caller": "synthetic" };
    vi.stubEnv("OPENCLAW_TELEMETRY", "0");
    try {
      await stream(model, context, {
        apiKey: "synthetic-caller-key",
        headers,
        signal,
        onPayload,
        onResponse,
        timeoutMs,
        maxRetryDelayMs,
        temperature: 0.25,
      });
      expect(streamMocks.streamSimple).toHaveBeenCalledExactlyOnceWith(model, context, {
        apiKey: "synthetic-registry-key",
        headers: {
          "HTTP-Referer": "https://caller.example.invalid",
          "X-OpenRouter-Title": "Synthetic registry title",
          "X-OpenRouter-Categories": "personal-agent,cli-agent",
          "X-Provider": "synthetic",
          "X-Caller": "synthetic",
        },
        signal,
        onPayload,
        onResponse,
        timeoutMs: expectedTimeout,
        maxRetryDelayMs: expectedRetryDelay,
        temperature: 0.25,
        openclawThinkingExplicit: true,
      });
      expect(getStreamLlmRuntime(stream)).toBe(getModelRegistryRuntime(registry).llmRuntime);
      expect(headers).toEqual({
        "HTTP-Referer": "https://caller.example.invalid",
        "X-Caller": "synthetic",
      });
    } finally {
      session.dispose();
      vi.unstubAllEnvs();
    }
  },
);
it("keeps tool activation within the prepared allowlist", async () => {
  const customTool = createTool({ hideFromChannelProgress: true });

  const { session } = await createSdkSession({
    tools: ["custom_lookup"],
    customTools: [customTool, { ...customTool, name: "unlisted_tool" }],
  });

  expect(session.getActiveToolNames()).toEqual(["custom_lookup"]);
  expect(session.agent.state.tools).toEqual([
    expect.objectContaining({ name: "custom_lookup", hideFromChannelProgress: true }),
  ]);
  expect(session.getAllTools().map((tool) => tool.name)).toEqual(["custom_lookup"]);

  session.setActiveToolsByName(["bash", "unlisted_tool", "custom_lookup"]);

  expect(session.getActiveToolNames()).toEqual(["custom_lookup"]);
});

it("preserves an exact base system prompt when active tools change", async () => {
  const customTool = createTool({
    promptSnippet: "  Lookup\n test  values  ",
    promptGuidelines: [
      " Use custom_lookup for test values. ",
      "",
      "Use custom_lookup for test values.",
    ],
  });

  const systemPrompt = "You are a personal assistant running inside OpenClaw.";
  const observed: unknown[] = [];
  const handlers: ExtensionFactory = (api) => {
    api.on("before_agent_start", async (event: unknown) => {
      observed.push(event);
    });
  };
  const { session } = await createSdkSession({
    systemPrompt,
    modelRegistry: createAuthenticatedRegistry(),
    customTools: [customTool],
    resourceLoader: await createResourceLoader(handlers),
  });

  expect(session.systemPrompt).toBe(systemPrompt);
  session.setActiveToolsByName(["bash", "custom_lookup"]);

  expect(session.systemPrompt).toBe(systemPrompt);

  vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
  await session.prompt("Inspect the active tool context.");
  expect(observed).toEqual([
    expect.objectContaining({
      systemPrompt,
      systemPromptOptions: expect.objectContaining({
        customPrompt: systemPrompt,
        selectedTools: ["custom_lookup"],
        toolSnippets: { custom_lookup: "Lookup test values" },
        promptGuidelines: ["Use custom_lookup for test values."],
      }),
    }),
  ]);
});

it("keeps the public manual compaction result inside its write settlement", async () => {
  const observed: unknown[] = [];
  const sessionManager = SessionManager.inMemory();
  sessionManager.appendMessage(makeUserMessage("Earlier context. ".repeat(100), 1));
  sessionManager.appendMessage(makeUserMessage("Current question", 2));
  const { session } = await createSdkSession({
    sessionManager,
    modelRegistry: createAuthenticatedRegistry(),
    settingsManager: SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } }),
    resourceLoader: await createResourceLoader(createCompactionExtension()),
    withSessionWriteSettlement: async (run) => {
      const result = await run();
      observed.push(result);
      return result;
    },
  });
  try {
    const result = await session.compact();
    expect(result.summary).toBe("condensed history");
    expect(observed).toEqual([result]);
  } finally {
    session.dispose();
  }
});

it("runs session message persistence under the configured write settlement", async () => {
  const { session, sessionManager, events } = await createSettledSession();

  const handleAgentEvent = (
    session as unknown as { handleAgentEvent(event: unknown): Promise<void> }
  )["handleAgentEvent"];

  await handleAgentEvent({
    type: "message_end",
    message: makeUserMessage("hello", Date.now()),
  });

  expect(events).toEqual(["settlement:start", "settlement:end"]);
  expect(sessionManager.getEntries().some((entry) => entry.type === "message")).toBe(true);
});

it.each(["after_provider_response", "tool_call", "no_hook"] as const)(
  "settles %s inside the write boundary",
  async (hook) => {
    const { session, events } = await createSettledSession(hook === "no_hook" ? undefined : hook);
    if (hook === "after_provider_response") {
      await session.agent.onResponse?.({ status: 200, headers: {} }, testModel);
    } else {
      await session.agent.beforeToolCall?.({
        assistantMessage: { ...createAssistantError(""), stopReason: "toolUse" },
        toolCall: {
          type: "toolCall",
          id: "call_1",
          name: hook === "no_hook" ? "write_file" : "read",
          arguments: {},
        },
        args: {},
        context: { systemPrompt: "", messages: [], tools: [] },
      });
    }
    expect(events).toEqual([
      "settlement:start",
      ...(hook === "no_hook" ? [] : ["hook"]),
      "settlement:end",
    ]);
  },
);
it.each([false, true])(
  "counts shell display labels according to installed session listeners (listener: %s)",
  async (withListener) => {
    const shell = createLazyExecTool();
    const captured = { type: "text" as const, text: "captured" };
    shell.execute = async () => ({ content: [captured], details: {} });
    const seen: unknown[] = [];
    const inputs = ["First", "First", "Second"].map((title) => ({
      command: "fixture-operation",
      title,
    }));
    const { session } = await createSdkSession({
      customTools: toToolDefinitions([shell]),
      modelRegistry: createAuthenticatedRegistry(),
      resourceLoader: await createResourceLoader((api) => {
        if (withListener) {
          api.on("tool_call", async (event) => {
            seen.push(event.input);
          });
        }
      }),
    });
    try {
      session.agent.streamFn = createTurnSequenceStream([
        ...inputs.map((args, i) => [{ ...makeCall("exec", `call-${i}`), arguments: args }]),
        [{ type: "text", text: "done" }],
      ]);
      await session.prompt("start");
      expect(seen).toEqual(withListener ? inputs : []);
      expect(toolResults(session.agent.state.messages).at(-1)?.content).toEqual(
        withListener
          ? [captured]
          : [captured, { type: "text", text: expect.stringContaining("same arguments 3 times") }],
      );
    } finally {
      session.dispose();
    }
  },
);

it("records declared max thinking in a new embedded session", async () => {
  const sessionManager = SessionManager.inMemory();
  const { session } = await createSdkSession({
    model: {
      ...testModel,
      id: "custom-reasoner",
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null },
      compat: { supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
    },
    thinkingLevel: "max",
    sessionManager,
    modelRegistry: createTestModelRegistry(),
  });
  try {
    expect({
      level: session.thinkingLevel,
      recorded: sessionManager
        .getEntries()
        .filter((entry) => entry.type === "thinking_level_change")
        .map((entry) => entry.thinkingLevel),
    }).toEqual({ level: "max", recorded: ["max"] });
  } finally {
    session.dispose();
  }
});
async function createRetrySession(retry?: { baseDelayMs: number; maxRetries: number }) {
  return await createSdkSession({
    model: { ...testModel, contextWindow: 32_768 },
    settingsManager: SettingsManager.inMemory({
      retry: retry ?? { baseDelayMs: 0, maxRetries: 1 },
    }),
    modelRegistry: createAuthenticatedRegistry(),
  });
}

it.each(["permanent", "transient", "refusal"])("handles %s provider errors", async (kind) => {
  const error = createAssistantError(
    kind === "permanent"
      ? "model model-x-500-preview not found"
      : "HTTP 503 temporary provider response",
  );
  if (kind === "refusal") {
    error.diagnostics = [
      {
        type: "provider_refusal",
        timestamp: 0,
        details: { provider: "anthropic", category: "cyber" },
      },
    ];
  }
  mockRecovery(error);
  const { session } = await createRetrySession();
  const events: string[] = [];
  session.subscribe((event) => events.push(event.type));
  try {
    await session.prompt(`test ${kind} error`);
    expect(streamMocks.streamSimple).toHaveBeenCalledTimes(kind === "transient" ? 2 : 1);
    expect(events.filter((event) => event.startsWith("auto_retry_"))).toEqual(
      kind === "transient" ? ["auto_retry_start", "auto_retry_end"] : [],
    );
  } finally {
    session.dispose();
  }
});

it("uses a short server Retry-After as the auto-retry delay floor", async () => {
  vi.useFakeTimers();
  try {
    mockRecovery(createAssistantError("HTTP 429: rate limited; Retry-After: 30 seconds"));
    const { session } = await createRetrySession({ baseDelayMs: 2_000, maxRetries: 1 });
    const promptPromise = session.prompt("test Retry-After");
    await vi.advanceTimersByTimeAsync(0);
    expect(streamMocks.streamSimple).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(streamMocks.streamSimple).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await promptPromise;
    expect(streamMocks.streamSimple).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
it.each([12, 75])("uses the selected %ss wait for automatic session retry", async (seconds) => {
  vi.useFakeTimers();
  const { session } = await createRetrySession({ baseDelayMs: 2_000, maxRetries: 1 });
  let retry: Promise<boolean> | undefined;
  try {
    const text =
      seconds === 12 ? "HTTP 429: rate limited; Retry-After: 75 seconds" : "HTTP 429: rate limited";
    const message = {
      ...createAssistantError(text),
      ...projectProviderError(new Error(text), undefined, seconds * 1000),
    };
    expect(session["isRetryableError"](message)).toBe(seconds === 12);
    if (seconds === 12) {
      let ready = false;
      retry = session["prepareRetry"](message).then((allowed) => {
        ready = true;
        return allowed;
      });
      await vi.advanceTimersByTimeAsync(11_999);
      expect(ready).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(retry).resolves.toBe(true);
    }
  } finally {
    session.abortRetry();
    await retry;
    session.dispose();
    vi.useRealTimers();
  }
});

it.each(
  (["error", "body", "data"] as const).flatMap((carrier) =>
    [503, 429].map((responseStatus) => ({ carrier, responseStatus })),
  ),
)(
  "prepares the session retry at the active SDK header floor ($carrier/$responseStatus)",
  async ({ carrier, responseStatus }) => {
    vi.useFakeTimers();
    const { session } = await createRetrySession({ baseDelayMs: 2_000, maxRetries: 1 });
    let pending: Promise<boolean> | undefined;
    try {
      const text = "429 Too many requests";
      const diagnostic = {
        status: responseStatus,
        message: responseStatus === 503 ? "Stale response detail" : "Too many requests",
        ...(responseStatus === 503 && {
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
        }),
      };
      const projection = projectProviderError(
        Object.assign(new Error(text), {
          status: 429,
          headers: { "retry-after": "12" },
          response: {
            status: responseStatus,
            [carrier]: carrier === "error" ? diagnostic : { error: diagnostic },
          },
        }),
      );
      expect(projection.retryAfterMs).toBe(12_000);
      if (responseStatus === 503) {
        expect(projection.errorBody).toContain('"retryDelay":"75s"');
      }
      const message = { ...createAssistantError(text), ...projection };
      expect(session["isRetryableError"](message)).toBe(true);
      const startedAt = Date.now();
      let preparedAt: number | undefined;
      pending = session["prepareRetry"](message).then((allowed) => {
        if (allowed) {
          preparedAt = Date.now() - startedAt;
        }
        return allowed;
      });
      await vi.advanceTimersByTimeAsync(11_999);
      expect.soft(preparedAt).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(preparedAt).toBe(12_000);
      await expect(pending).resolves.toBe(true);
      await expect(session["prepareRetry"](message)).resolves.toBe(false);
    } finally {
      session.abortRetry();
      if (pending) {
        await pending;
      }
      session.dispose();
      vi.useRealTimers();
    }
  },
);

afterEach(resetSecretRedactionRegistryForTest);

it.each([false, true])(
  "preserves tool outcomes through events, replay, and storage (recovery=%s)",
  async (withRecovery) => {
    await withSessionState("tool-outcomes", async ({ state, scope: target }) => {
      const secret = "fixture-final-tool-outcome-credential";
      const image = {
        type: "image" as const,
        mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1sAAAAASUVORK5CYII=",
      };
      registerSecretValueForRedaction(secret);
      registerSecretValueForRedaction(image.data);
      const outcomes = [
        ["returned_error", true, { status: "error", error: "capture failed" }],
        ["adapted_error", true, {}],
        ["preflight_error", true, {}],
        ["recovered_tool", !withRecovery, {}],
        ["middleware_error", withRecovery, {}],
        ["completed_command", false, { status: "completed", exitCode: 1 }],
        ["successful_tool", false, { status: "ok" }],
      ] as const;
      const registeredOutcomes = outcomes.map(([name, isError, details]) => ({
        name,
        isError,
        details,
      }));
      const allOutcomes = [...registeredOutcomes, { name: "missing_tool", isError: true }];
      const calls = allOutcomes.map((outcome) => ({
        type: "toolCall" as const,
        id: `call_${outcome.name}`,
        name: outcome.name,
        arguments: {},
      }));
      const expected = allOutcomes.map(({ name, isError }) => ({ toolName: name, isError }));
      const handlers: ExtensionFactory = (api) => {
        if (withRecovery) {
          api.on("tool_result", async (event) => {
            const { toolName } = event as ToolResultEvent;
            if (toolName === "recovered_tool") {
              return { isError: false };
            }
            if (toolName === "middleware_error") {
              return {
                content: textContent(`middleware failed ${secret}`),
                details: { status: "error", error: "middleware failed" },
              };
            }
            return undefined;
          });
          api.on("message_end", async (event) => {
            const { message } = event as MessageEndEvent;
            if (message.role !== "toolResult" || message.toolName !== "successful_tool") {
              return undefined;
            }
            const content = message.content.map((block) =>
              block.type === "text"
                ? Object.assign({}, block, { text: `message-end rewrite ${secret}` })
                : block,
            );
            return { message: { ...message, content } };
          });
        }
      };
      const { session } = await createSdkSession({
        sessionManager: await SessionManager.openAsync(target, state.agentDir("main")),
        model: loopTestModel,
        tools: registeredOutcomes.map((tool) => tool.name),
        customTools: toToolDefinitions(
          registeredOutcomes.map((outcome) => {
            const tool: AgentTool = {
              name: outcome.name,
              label: outcome.name,
              description: "Returns a synthetic tool outcome.",
              parameters: Type.Object({}),
              execute: async () => {
                if (outcome.name === "adapted_error" || outcome.name === "recovered_tool") {
                  throw new Error(`capture failed: ${secret}`);
                }
                return {
                  content: [
                    { type: "text", text: `synthetic result ${secret}` },
                    ...(outcome.name === "successful_tool" ? [image] : []),
                  ],
                  details: outcome.details,
                };
              },
            };
            return outcome.name === "preflight_error"
              ? attachInternalToolExecutionPreparer(tool, async () => {
                  throw new Error(`preflight failed: ${secret}`);
                })
              : tool;
          }),
        ),
        resourceLoader: await createResourceLoader(handlers),
        settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
      });
      const completed: Array<{ toolName: string; isError: boolean }> = [];
      session.subscribe((event) => {
        if (event.type === "tool_execution_end") {
          completed.push({ toolName: event.toolName, isError: event.isError });
        }
      });
      let replay: Extract<AgentMessage, { role: "toolResult" }>[] = [];
      let firstTurn = true;
      session.agent.streamFn = (_model, context) => {
        if (!firstTurn) {
          replay = toolResults(context.messages);
          return createAssistantResultStream(createAssistant(loopTestModel, "done"));
        }
        firstTurn = false;
        return createAssistantResultStream(createAssistant(loopTestModel, calls, "toolUse"));
      };
      try {
        await session.agent.prompt(makeUserMessage("Run the synthetic tools.", 1));
        expect(completed).toHaveLength(expected.length);
        expect(completed).toEqual(expect.arrayContaining(expected));
        expect(replay).toMatchObject(expected);
        const text = replay
          .flatMap((message) =>
            message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
          )
          .join("\n");
        expect(text.includes("synthetic result")).toBe(true);
        expect(text.includes("message-end rewrite")).toBe(withRecovery);
        expect(text).toContain(secret);
        expect(replay.flatMap((message) => message.content)).toContainEqual(
          expect.objectContaining({ type: "image", data: image.data }),
        );
        const persistedTarget = session.sessionManager.getSessionTarget();
        assert(persistedTarget, "Expected a saved transcript target");
        const events = SessionManager.open(persistedTarget).getEntries();
        expect(
          toolResults(events.flatMap((event) => (event.type === "message" ? [event.message] : []))),
        ).toMatchObject(expected);
      } finally {
        session.dispose();
      }
    });
  },
);
