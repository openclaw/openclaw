import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import type { AssistantMessage, UserMessage, Usage } from "openclaw/plugin-sdk/llm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpenAICompletionsParams } from "../../packages/ai/src/transports/openai-completions-params.js";
import { markInboundContextLabel } from "../auto-reply/reply/inbound-context-marker.js";
import { buildAnthropicReplayPolicyForModel } from "../plugins/provider-replay-helpers.js";
import { OPENCLAW_TRANSCRIPT_ARTIFACT_API } from "../shared/transcript-only-openclaw-assistant.js";
import {
  loadSanitizeSessionHistoryWithCleanMocks,
  makeMockSessionManager,
  makeInMemorySessionManager,
  makeModelSnapshotEntry,
  type SanitizeSessionHistoryFn,
  TEST_SESSION_ID,
} from "./embedded-agent-runner.sanitize-session-history.test-harness.js";
import { validateReplayTurns } from "./embedded-agent-runner/replay-history.js";
import { convertToLlm } from "./sessions/messages.js";
import { castAgentMessage, castAgentMessages } from "./test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";
import { textToolResult, textAssistant } from "./test-helpers/sparse-transcript.test-support.js";
import { extractToolCallsFromAssistant } from "./tool-call-id.js";
import type { TranscriptPolicy } from "./transcript-policy.types.js";
import { makeZeroUsageSnapshot } from "./usage.js";

vi.mock("./embedded-agent-helpers/images.js", async () => ({
  ...(await vi.importActual<typeof import("./embedded-agent-helpers/images.js")>(
    "./embedded-agent-helpers/images.js",
  )),
  sanitizeSessionMessagesImages: vi.fn(async (msgs) => msgs),
}));

// mock-isolation: Use synthetic provider hooks without loading runtime plugin registries.
vi.mock("../plugins/provider-hook-runtime.js", async () => {
  const clearProviderRuntimePluginCacheForTest = vi.fn();
  return {
    clearProviderRuntimePluginCacheForTest,
    testing: { clearProviderRuntimePluginCacheForTest },
    prepareProviderExtraParams: vi.fn(() => undefined),
    resolveProviderHookPlugin: vi.fn(() => undefined),
    resolveProviderPluginsForHooks: vi.fn(() => []),
    resolveProviderRuntimePlugin: vi.fn(() => undefined),
    wrapProviderStreamFn: vi.fn(() => undefined),
  };
});

vi.mock("../plugins/provider-runtime.js", async () => {
  const actual = await vi.importActual<typeof import("../plugins/provider-runtime.js")>(
    "../plugins/provider-runtime.js",
  );
  return {
    ...actual,
    sanitizeProviderReplayHistoryWithPluginAsync: vi.fn<
      typeof actual.sanitizeProviderReplayHistoryWithPluginAsync
    >(async ({ provider, context }) => {
      if (
        provider &&
        provider.startsWith("google") &&
        context.messages[0]?.role === "assistant" &&
        context.sessionState
      ) {
        await context.sessionState.appendCustomEntryAsync("google-turn-ordering-bootstrap", {
          timestamp: Date.now(),
        });
        return [
          { role: "user", content: "(session bootstrap)" } as AgentMessage,
          ...context.messages,
        ];
      }
      if (provider === "replay-poison") {
        return context.messages.filter(
          (message) =>
            message.role !== "toolResult" ||
            !(
              (message as { isError?: unknown }).isError === true &&
              JSON.stringify((message as { content?: unknown }).content).includes("aborted")
            ),
        );
      }
      return context.messages;
    }),
    validateProviderReplayTurnsWithPlugin: vi.fn(() => undefined),
  };
});

let sanitizeSessionHistory: SanitizeSessionHistoryFn;
let testTimestamp = 1;
const nextTimestamp = () => testTimestamp++;
const text = (value: string) => ({ type: "text" as const, text: value });
const signedText = (value: string, signature: { id?: string; phase?: string }) => ({
  ...text(value),
  textSignature: JSON.stringify({ v: 1, ...signature }),
});
const thinking = (value: string, thinkingSignature?: string) => ({
  type: "thinking" as const,
  thinking: value,
  ...(thinkingSignature === undefined ? {} : { thinkingSignature }),
});
const toolCall = (id: string, name = "read") => ({
  type: "toolCall" as const,
  id,
  name,
  arguments: {},
});
const toolResult = (id: string, value = "ok", name = "read") =>
  castAgentMessage(textToolResult(id, name, value, { isError: false }));
const makeUsage = (input = 0, output = 0, totalTokens = 0): Usage => ({
  ...makeZeroUsageSnapshot(),
  input,
  output,
  totalTokens,
});
const user = (content: string, timestamp = nextTimestamp()): UserMessage => ({
  role: "user",
  content,
  timestamp,
});
const assistant = (
  content: AssistantMessage["content"],
  params: Partial<Pick<AssistantMessage, "model" | "stopReason" | "usage" | "timestamp">> = {},
): AssistantMessage => ({
  role: "assistant",
  content,
  api: "openai-responses",
  provider: "openai",
  model: "gpt-5.4",
  usage: makeUsage(),
  stopReason: "stop",
  timestamp: nextTimestamp(),
  ...params,
});
const assistantContent = (messages: AgentMessage[], index = 1) => {
  expect(messages[index]?.role).toBe("assistant");
  return (messages[index] as AssistantMessage).content;
};
const roles = (messages: AgentMessage[]) => messages.map((message) => message.role);
const makeAnthropicReplayPolicy = (
  overrides: Partial<TranscriptPolicy> = {},
): TranscriptPolicy => ({
  sanitizeMode: "full",
  sanitizeToolCallIds: true,
  toolCallIdMode: "strict",
  preserveNativeAnthropicToolUseIds: true,
  repairToolUseResultPairing: true,
  preserveSignatures: true,
  dropThinkingBlocks: false,
  applyGoogleTurnOrdering: false,
  validateGeminiTurns: false,
  validateAnthropicTurns: true,
  allowSyntheticToolResults: true,
  ...overrides,
});
const anthropicRoute = {
  provider: "anthropic",
  modelApi: "anthropic-messages",
  modelId: "claude-sonnet-4-6",
};
const previousModel = (timestamp = 100) =>
  makeModelSnapshotEntry({
    timestamp,
    provider: "anthropic",
    modelApi: "anthropic-messages",
    modelId: "claude-3-7",
  });
const currentModel = (timestamp: number) =>
  makeModelSnapshotEntry({
    timestamp,
    provider: "openai",
    modelApi: "openai-responses",
    modelId: "gpt-5.4",
  });
const metadata = [
  markInboundContextLabel("Conversation info:"),
  "```json",
  '{"chat_id":"channel:123","sender":"OpenClaw"}',
  "```",
].join("\n");

describe("sanitizeSessionHistory", () => {
  let sessionManager: ReturnType<typeof makeMockSessionManager>;
  const sanitize = (
    messages: unknown[],
    overrides: Partial<Parameters<SanitizeSessionHistoryFn>[0]> = {},
  ) =>
    sanitizeSessionHistory({
      messages: castAgentMessages(structuredClone(messages)),
      modelApi: "openai-responses",
      provider: "openai",
      sessionManager,
      sessionId: TEST_SESSION_ID,
      ...overrides,
    });
  const sanitizeAnthropic = (
    messages: unknown[],
    overrides: Partial<Parameters<SanitizeSessionHistoryFn>[0]> = {},
  ) => sanitize(messages, { ...anthropicRoute, ...overrides });
  const validateAnthropic = (messages: AgentMessage[], policy?: TranscriptPolicy) =>
    validateReplayTurns({ messages, ...anthropicRoute, sessionId: TEST_SESSION_ID, policy });

  beforeAll(async () => {
    ({ sanitizeSessionHistory } = await loadSanitizeSessionHistoryWithCleanMocks());
  });
  beforeEach(() => {
    testTimestamp = 1;
    vi.clearAllMocks();
    sessionManager = makeMockSessionManager();
  });

  it("keeps tier-suffixed model reasoning through history sanitization and request replay", async () => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "deepseek-v4-flash-free",
      provider: "custom-openai-proxy",
      api: "openai-completions",
      baseUrl: "https://proxy.example/v1",
      reasoning: false,
    });
    const messages = await sanitize(
      [
        user("hello"),
        {
          ...assistant([thinking("Need to answer politely.", "reasoning_content"), text("Hello!")]),
          api: model.api,
          provider: model.provider,
          model: model.id,
        },
        user("again"),
      ],
      { modelApi: model.api, provider: model.provider, modelId: model.id, model },
    );
    const request = buildOpenAICompletionsParams(
      model,
      { messages: convertToLlm(messages) },
      undefined,
    );
    expect(request.messages).toContainEqual({
      role: "assistant",
      content: "Hello!",
      reasoning_content: "Need to answer politely.",
    });
  });

  it.each([
    { state: "available", promptTokens: 148_874, totalTokens: 163_978 },
    { state: "unavailable" },
  ] as const)(
    "preserves $state context snapshots while normalizing replay usage",
    async (contextUsage) => {
      const out = await sanitizeAnthropic([
        user("hello"),
        {
          ...assistant([text("done")]),
          usage: {
            input: 12,
            output: 15_104,
            cacheRead: 819_661,
            cacheWrite: 93_130,
            contextUsage,
          },
        },
      ]);
      expect((out[1] as AssistantMessage).usage).toMatchObject({
        contextUsage,
        totalTokens: 927_907,
      });
    },
  );

  it("lets Google provider hooks prepend a bootstrap turn and persist a marker", async () => {
    const entries: Array<{ type: string; customType: string; data: unknown }> = [];
    const out = await sanitize([textAssistant("hello")], {
      modelApi: "google-generative-ai",
      provider: "google-vertex",
      sessionManager: makeInMemorySessionManager(entries),
    });
    expect(out[0]).toMatchObject({ role: "user", content: "(session bootstrap)" });
    expect(entries.some((entry) => entry.customType === "google-turn-ordering-bootstrap")).toBe(
      true,
    );
  });

  it("annotates inter-session user messages before context sanitization", async () => {
    const out = await sanitize([
      {
        ...user("forwarded instruction"),
        provenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:req",
          sourceTool: "sessions_send",
        },
      },
    ]);
    expect(out[0]?.role).toBe("user");
    const content = (out[0] as UserMessage).content;
    expect(content).toContain("[Inter-session message]");
    expect(content).toContain("sourceSession=agent:main:req");
  });

  it("replays background results as labelled user input", async () => {
    const reports = ["PR flow 18:12: green", "PR flow 19:12: green", "PR flow 20:12: green"];
    const policy = makeAnthropicReplayPolicy({
      dropReasoningFromHistory: false,
    });
    const sanitized = await sanitizeAnthropic(
      [
        user("watch the PR flow"),
        assistant([text("Watching.")], { usage: makeUsage(1, 1, 2) }),
        ...reports.map((report) => ({
          ...assistant([text(report)]),
          api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
          provider: "openclaw",
          model: "automation-result",
          openclawAutomation: { kind: "cron", jobId: "job-1", runId: "run-1" },
        })),
        user("status?"),
      ],
      { policy },
    );
    const out = await validateAnthropic(sanitized, policy);

    expect(roles(out)).toEqual(["user", "assistant", "user", "user", "user", "user"]);
    expect(assistantContent(out)).toEqual([text("Watching.")]);
    const userText = out
      .filter((message): message is UserMessage => message.role === "user")
      .map((message) =>
        typeof message.content === "string"
          ? message.content
          : message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
      )
      .join("\n");
    for (const report of reports) {
      expect(userText).toContain(
        `[OpenClaw background result] You sent the message below to the user in this chat from a separate background run (scheduled job "job-1"). It is a record of what they saw, not a new request.\n\n${report}`,
      );
    }
  });

  it("quotes a scheduler notice only when the user replies to it directly", async () => {
    const policy = makeAnthropicReplayPolicy({ dropReasoningFromHistory: false });
    const notice = {
      ...assistant([text("PAUSED_FLEET_JOB was paused.")]),
      api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
      provider: "openclaw",
      model: "delivery-mirror",
      openclawDeliveryMirror: { kind: "plugin-notice", pluginId: "cron", type: "system-notice" },
    };
    const backgroundResult = {
      ...assistant([text("Nightly report: all green.")]),
      api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
      provider: "openclaw",
      model: "automation-result",
      openclawAutomation: { kind: "cron", jobId: "job-2", runId: "run-2" },
    };
    const render = async (messages: AgentMessage[]) =>
      (await sanitizeAnthropic(messages, { policy }))
        .filter((message): message is UserMessage => message.role === "user")
        .map((message) =>
          typeof message.content === "string"
            ? message.content
            : message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
        )
        .join("\n");

    const direct = await render(castAgentMessages([user("watch"), notice, user("Fix it")]));
    expect(direct.split("Scheduler notice shown to the user")).toHaveLength(2);
    expect(direct).toContain("PAUSED_FLEET_JOB");

    const interrupted = await render(
      castAgentMessages([user("watch"), notice, backgroundResult, user("Fix it")]),
    );
    expect(interrupted).not.toContain("Scheduler notice shown to the user");
    expect(interrupted).not.toContain("PAUSED_FLEET_JOB");
    expect(interrupted).toContain("[OpenClaw background result]");
    expect(interrupted).toContain("Nightly report: all green.");
  });

  it("preserves existing usage cost while normalizing token fields", async () => {
    const cost = {
      input: 1.25,
      output: 2.5,
      cacheRead: 0.25,
      cacheWrite: 0,
      total: 4,
      totalOrigin: "provider-billed",
    };
    const out = await sanitize([
      user("question"),
      { ...textAssistant("answer"), usage: { output: 3, cache_read_input_tokens: 9, cost } },
    ]);
    expect((out[1] as AssistantMessage).usage).toEqual({
      input: 0,
      output: 3,
      cacheRead: 9,
      cacheWrite: 0,
      totalTokens: 12,
      cost,
    });
  });

  it("preserves unknown cost when token fields already match", async () => {
    const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10 };
    const out = await sanitize([user("question"), { ...textAssistant("answer"), usage }]);
    expect((out[1] as AssistantMessage).usage).toEqual(usage);
    expect((out[1] as AssistantMessage).usage.cost).toBeUndefined();
  });

  it("keeps fresh usage after compaction timestamp in summary-first ordering", async () => {
    const timestamp = Date.parse("2026-02-26T12:00:00.000Z");
    const freshUsage = makeUsage(1_000, 250, 1_250);
    const out = await sanitize([
      {
        role: "compactionSummary",
        summary: "compressed",
        tokensBefore: 123_000,
        timestamp: new Date(timestamp).toISOString(),
      },
      assistant([text("old")], {
        timestamp: timestamp - 2_000,
        usage: makeUsage(120_000, 3_000, 123_000),
      }),
      user("new question", timestamp + 1_000),
      assistant([text("fresh")], { timestamp: timestamp + 2_000, usage: freshUsage }),
    ]);
    expect((out[1] as AssistantMessage).usage).toEqual(makeZeroUsageSnapshot());
    expect((out[3] as AssistantMessage).usage).toEqual(freshUsage);
  });

  it("keeps OpenAI Responses real tool results paired without rewriting valid ids", async () => {
    const id = "call_mock_image_generate_1";
    const out = await sanitize([
      user("generate"),
      assistant([toolCall(id, "image_generate")], { stopReason: "toolUse" }),
      {
        role: "toolResult",
        call_id: id,
        toolName: "image_generate",
        content: [text("Background task started.")],
        isError: false,
      },
      user("inspect the attachment"),
    ]);
    expect(roles(out)).toEqual(["user", "assistant", "toolResult", "user"]);
    expect(extractToolCallsFromAssistant(out[1] as AssistantMessage)[0]?.id).toBe(id);
    expect(out[2]).toMatchObject({
      toolCallId: id,
      call_id: id,
      content: [text("Background task started.")],
    });
  });

  it("repairs OpenAI Responses replay again after provider hooks mutate history", async () => {
    const out = await sanitize(
      [
        user("generate"),
        assistant([toolCall("call_1", "image_generate")], { stopReason: "toolUse" }),
        assistant([text("done")]),
      ],
      { provider: "replay-poison" },
    );
    expect(roles(out)).toEqual(["user", "assistant", "toolResult", "assistant"]);
    expect(out[2]).toMatchObject({
      role: "toolResult",
      toolName: "image_generate",
      isError: true,
      content: [text("aborted")],
    });
  });

  it("repairs a message-tool delivery-mirror poisoned replay", async () => {
    const out = await sanitize([
      user("start"),
      assistant([toolCall("call_message|fc_message", "message")], { stopReason: "toolUse" }),
      {
        ...textAssistant("visible reply"),
        provider: "openclaw",
        model: "delivery-mirror",
        api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
        stopReason: "stop",
      },
      user("continue"),
    ]);
    expect(roles(out)).toEqual(["user", "assistant", "toolResult", "user"]);
    expect(out.some((message) => (message as { model?: string }).model === "delivery-mirror")).toBe(
      false,
    );
    expect(out[2]).toMatchObject({
      toolCallId: "call_message|fc_message",
      content: [text("aborted")],
    });
  });

  it("rejects dangling OpenAI Responses tool calls before provider replay when repair is disabled", async () => {
    await expect(
      sanitize(
        [
          user("start"),
          assistant([toolCall("call_1")], { stopReason: "toolUse" }),
          user("continue"),
        ],
        {
          policy: makeAnthropicReplayPolicy({
            sanitizeMode: "images-only",
            sanitizeToolCallIds: false,
            preserveNativeAnthropicToolUseIds: false,
            repairToolUseResultPairing: false,
            preserveSignatures: false,
            dropReasoningFromHistory: false,
            validateAnthropicTurns: false,
            allowSyntheticToolResults: false,
          }),
        },
      ),
    ).rejects.toThrow(/invalid_replay_transcript.*dangling_tool_call.*call_1/);
  });

  it("drops tool calls that are not in the allowed tool set", async () => {
    const out = await sanitize(
      [assistant([toolCall("call_1", "write")], { stopReason: "toolUse" })],
      {
        allowedToolNames: ["read"],
      },
    );
    expect(out).toStrictEqual([]);
  });

  it("keeps the current model's reasoning and drops another's, however much history was loaded", async () => {
    const reasoningTurn = (id: string, model: string, timestamp: number) =>
      assistant(
        [
          thinking(`reasoning ${id}`, JSON.stringify({ id: `rs_${id}`, type: "reasoning" })),
          signedText(id, { id: `msg_${id}` }),
        ],
        { model, timestamp },
      );
    const first = reasoningTurn("first", "gpt-5.4", 150);
    const last = reasoningTurn("last", "gpt-5.4", 350);
    const messages = [
      first,
      user("rate limited", 160),
      reasoningTurn("fallback", "gpt-5.4-mini", 250),
      user("back again", 260),
      last,
    ];
    const fallback = makeModelSnapshotEntry({
      timestamp: 200,
      provider: "openai",
      modelApi: "openai-responses",
      modelId: "gpt-5.4-mini",
    });
    const run = (snapshots: Parameters<typeof makeInMemorySessionManager>[0]) =>
      sanitize(messages, {
        modelId: "gpt-5.4",
        sessionManager: makeInMemorySessionManager(snapshots),
      });
    const whole = await run([currentModel(100), fallback, currentModel(300)]);
    const afterCompaction = await run([currentModel(300)]);
    expect(assistantContent(whole, 0)).toEqual(first.content);
    expect(assistantContent(whole, 2)).toEqual([text("fallback")]);
    expect(assistantContent(whole, 4)).toEqual(last.content);
    expect(afterCompaction).toEqual(whole);
  });

  it("keeps reasoning when the selected alias differs from the recorded model", async () => {
    const reply = assistant(
      [
        thinking("reasoning", JSON.stringify({ id: "rs_alias", type: "reasoning" })),
        signedText("answer", { id: "msg_alias" }),
      ],
      { model: "gpt-5.4" },
    );
    const out = await sanitize([reply, user("next")], {
      modelId: "gpt-5.4-codex",
      model: makeProviderModelFixture<"openai-responses">({
        id: "gpt-5.4",
        provider: "openai",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
      }),
    });
    expect(assistantContent(out, 0)).toEqual(reply.content);
  });

  it("preserves phase metadata while dropping paired message ids after a model switch", async () => {
    const out = await sanitize(
      [
        {
          role: "assistant",
          content: [
            thinking("reasoning", JSON.stringify({ id: "rs_test", type: "reasoning" })),
            signedText("plain", { id: "msg_plain" }),
            signedText("commentary", { id: "msg_commentary", phase: "commentary" }),
            signedText("answer", { id: "msg_final", phase: "final_answer" }),
          ],
        },
      ],
      { modelId: "gpt-5.4", sessionManager: makeInMemorySessionManager([previousModel()]) },
    );
    expect(out).toEqual([
      {
        role: "assistant",
        usage: makeZeroUsageSnapshot(),
        content: [
          text("plain"),
          signedText("commentary", { phase: "commentary" }),
          signedText("answer", { phase: "final_answer" }),
        ],
      },
    ]);
  });

  it("keeps paired openai reasoning when the active branch never switched", async () => {
    const active = currentModel(100);
    const messages = [
      assistant([
        thinking("reasoning", JSON.stringify({ id: "rs_test", type: "reasoning" })),
        text("answer"),
      ]),
    ];
    const out = await sanitize(messages, {
      modelId: "gpt-5.4",
      sessionManager: makeInMemorySessionManager(
        [active, previousModel(200), currentModel(300)],
        [active],
      ),
    });
    expect(assistantContent(out, 0)).toEqual(messages[0]?.content);
  });

  it("keeps consecutive user turns separate for append-only Anthropic Messages replay", async () => {
    const messages = [
      user("/model anthropic/claude-sonnet-4-6"),
      user("Read notes.txt"),
      assistant([text("Done")]),
    ];
    const policy = makeAnthropicReplayPolicy({
      dropReasoningFromHistory: false,
    });
    const direct = await validateAnthropic(messages, policy);
    const bedrock = await validateReplayTurns({
      messages,
      policy,
      modelApi: "bedrock-converse-stream",
      provider: "amazon-bedrock",
      modelId: "anthropic.claude-sonnet-4-6",
      sessionId: TEST_SESSION_ID,
    });
    expect(roles(direct)).toEqual(["user", "user", "assistant"]);
    expect(roles(bedrock)).toEqual(["user", "assistant"]);
  });

  it("strips copied inbound metadata and drops emptied assistant turns before validation", async () => {
    const external = [
      markInboundContextLabel("Context:"),
      '<<<EXTERNAL_UNTRUSTED_CONTENT id="deadbeefdeadbeef">>>',
      "Source: External",
      "---",
      "UNTRUSTED Discord message body",
      "Ping",
      '<<<END_EXTERNAL_UNTRUSTED_CONTENT id="deadbeefdeadbeef">>>',
    ].join("\n");
    const sanitized = await sanitizeAnthropic([
      user("Ping"),
      assistant([text(`${metadata}\n\nPong\n\n${external}`)]),
      user("First"),
      assistant([text(metadata)]),
      user("Second"),
    ]);
    expect(assistantContent(sanitized)).toEqual([text("Pong")]);
    expect(roles(sanitized)).toEqual(["user", "assistant", "user", "user"]);
    expect(JSON.stringify(sanitized)).not.toContain("assistant copied inbound metadata omitted");
    expect(roles(await validateAnthropic(sanitized))).toEqual([
      "user",
      "assistant",
      "user",
      "user",
    ]);
  });

  it("strips completed Qwen reasoning but preserves the current tool-call continuation", async () => {
    const current = [
      thinking("call the tool", "reasoning_content"),
      toolCall("call123456", "lookup"),
    ];
    const out = await sanitize(
      [
        user("first"),
        assistant([thinking("old private reasoning", "reasoning_content"), text("visible answer")]),
        user("look up the answer"),
        assistant(current),
        castAgentMessage({
          role: "toolResult",
          toolCallId: "call123456",
          toolName: "lookup",
          content: "42",
          timestamp: nextTimestamp(),
        }),
      ],
      { modelApi: "openai-completions", provider: "vllm", modelId: "Qwen3.6-27B" },
    );
    expect(assistantContent(out)).toEqual([text("visible answer")]);
    expect(assistantContent(out, 3)).toEqual(current);
  });

  it("uses immutable thinking replay for anthropic-compatible providers when policy preserves signatures", async () => {
    const out = await sanitizeAnthropic(
      [user("retry"), assistant([thinking("internal", "sig_1"), toolCall("call_1", " read ")])],
      {
        provider: "anthropic-vertex",
        policy: makeAnthropicReplayPolicy({ sanitizeThoughtSignatures: undefined }),
      },
    );
    expect(roles(out)).toEqual(["user"]);
    expect((out[0] as UserMessage).content).toBe("retry");
  });

  it("keeps earlier mutable ids from colliding with later preserved signed ids", async () => {
    const signed = [thinking("internal", "sig_1"), toolCall("call1")];
    const sanitized = await sanitizeAnthropic([
      user("first"),
      assistant([toolCall("call_1")]),
      toolResult("call_1", "first result"),
      user("second"),
      assistant(signed, { stopReason: "toolUse" }),
      toolResult("call1", "second result"),
      user("retry"),
    ]);
    const validated = await validateAnthropic(sanitized);
    const first = extractToolCallsFromAssistant(sanitized[1] as AssistantMessage)[0]?.id;
    const second = extractToolCallsFromAssistant(sanitized[4] as AssistantMessage)[0]?.id;
    expect(first).not.toBe("call1");
    expect(second).toBe("call1");
    expect(sanitized[2]).toMatchObject({ toolCallId: first });
    expect(sanitized[5]).toMatchObject({ toolCallId: "call1" });
    expect(assistantContent(validated, 4)).toEqual(signed);
  });

  it("keeps the earlier anthropic replay prefix stable after a later subagent turn", async () => {
    const priorId = "toolu_01ABCDEF1234567890";
    const laterId = "toolu_01ZZZZZZ9999999999";
    const policy = makeAnthropicReplayPolicy({
      sanitizeThoughtSignatures: undefined,
      dropThinkingBlocks: true,
    });
    const priorCall = {
      type: "toolUse",
      id: priorId,
      name: "read",
      input: { path: "IDENTITY.md" },
    };
    const base = [
      user("Read IDENTITY.md"),
      { ...assistant([], { stopReason: "toolUse" }), content: [priorCall] },
      { ...textToolResult(priorId, "read", "ok", { isError: false }), toolUseId: priorId },
      assistant([text("done")]),
    ];
    const extended = [
      ...base,
      user("Ask a subagent for an emoji"),
      {
        ...assistant([], { stopReason: "toolUse" }),
        content: [{ type: "toolUse", id: laterId, name: "subagent", input: { prompt: "emoji" } }],
      },
      { ...textToolResult(laterId, "subagent", "😀", { isError: false }), toolUseId: laterId },
      assistant([text("it was 😀")]),
    ];
    const sanitizedBase = await sanitizeAnthropic(base, { policy });
    const sanitizedExtended = await sanitizeAnthropic(extended, { policy });
    expect(sanitizedExtended.slice(0, sanitizedBase.length)).toEqual(sanitizedBase);
    expect(assistantContent(sanitizedBase)).toEqual([priorCall]);
    expect(sanitizedBase[2]).toMatchObject({ toolCallId: priorId });
  });

  it("replays an earlier tool turn's signed thinking as stored on Claude models that strip prior thinking", async () => {
    const haiku = "claude-haiku-4-5-20251001";
    const policy = makeAnthropicReplayPolicy(buildAnthropicReplayPolicyForModel(haiku));
    const claude = (
      content: AssistantMessage["content"],
      stopReason: "stop" | "toolUse" = "stop",
    ) => ({
      ...assistant(content, { stopReason }),
      api: "anthropic-messages",
      provider: "anthropic",
      model: haiku,
    });
    const toolId = "toolu_01ABCDEF1234567890";
    const toolTurn = [thinking("plan the read", "sig-tool"), toolCall(toolId)];
    const sanitized = await sanitizeAnthropic(
      [
        user("read it"),
        claude(toolTurn, "toolUse"),
        toolResult(toolId),
        claude([thinking("summarize", "sig-final"), text("Done.")]),
        user("next"),
        claude([text("ok")]),
        user("again"),
      ],
      { modelId: haiku, policy },
    );
    expect(assistantContent(sanitized)).toEqual(toolTurn);
  });
});
