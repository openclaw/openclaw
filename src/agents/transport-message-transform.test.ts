import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { DEFAULT_MISSING_TOOL_RESULT_TEXT } from "@openclaw/llm-core/types";
import type { Api, Context } from "openclaw/plugin-sdk/llm";
import { expect, it } from "vitest";
import { transformMessages } from "../../packages/ai/src/transcript-transform.js";
import { buildAnthropicRequest } from "../../packages/ai/src/transports/anthropic-messages.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";
import { transformTransportMessages } from "./transport-message-transform.js";

const EXPECTED_FAILURE_MARKER =
  "[This turn failed before it completed. Do not redo its work without confirming with the user first.]";

const makeModel = (api: Api, provider: string, id: string) =>
  makeProviderModelFixture({ api, provider, id, baseUrl: "https://example.test" });

type ToolResultMessage = Extract<Context["messages"][number], { role: "toolResult" }>;
type AssistantMessage = Extract<Context["messages"][number], { role: "assistant" }>;
const userMessage = (content: string, timestamp = Date.now()) => ({
  role: "user" as const,
  content,
  timestamp,
});
const text = (value: string) => ({ type: "text" as const, text: value });
const openai = makeModel("openai-responses", "openai", "gpt-5.4");

it.each([
  ["anthropic-messages", "anthropic"],
  ["openai-completions", "openai"],
  ["google-generative-ai", "google"],
  ["google-interactions", "google"],
  ["bedrock-converse-stream", "amazon-bedrock"],
  ["mistral-conversations", "mistral"],
] as const)(
  "bounds saved tool arguments for %s across host and library replay",
  (api, provider) => {
    const model = makeModel(api, provider, "fixture-model");
    const saved = assistantToolCall("saved");
    saved.api = api;
    saved.provider = provider;
    saved.model = model.id;
    saved.content = [
      { type: "toolCall", id: "saved", name: "read", arguments: { text: "x".repeat(1_178_636) } },
    ];
    const messages: Context["messages"] = [saved, toolResult("saved", "already completed")];
    const stored = JSON.stringify(messages);
    for (const transform of [transformMessages, transformTransportMessages]) {
      const replay = transform(messages, model);
      expect(JSON.stringify(replay).length).toBeLessThan(2_048);
      expect(JSON.stringify(replay)).toContain("[Saved tool arguments omitted");
      expect(replay[0]).toMatchObject({
        content: [{ type: "toolCall", id: "saved", name: "read" }],
      });
      expect(replay[1]).toEqual(messages[1]);
      expect(transform(replay, model)).toEqual(replay);
      expect(JSON.stringify(messages) === stored).toBe(true);
    }
  },
);

function toolResult(
  toolCallId: string,
  output: string,
  toolName = "read",
  isError = false,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [text(output)],
    isError,
    timestamp: Date.now(),
  };
}
function thinkingMessage(
  overrides: Partial<AssistantMessage>,
  thinking: string,
  thinkingSignature: string,
  visible?: string,
) {
  return {
    ...assistantToolCall("unused"),
    api: "anthropic-messages" as const,
    stopReason: "stop" as const,
    ...overrides,
    content: [
      { type: "thinking" as const, thinking, thinkingSignature },
      ...(visible ? [text(visible)] : []),
    ],
  };
}

function assistantToolCall(
  id: string,
  name = "read",
  stopReason: AssistantMessage["stopReason"] = "toolUse",
): AssistantMessage {
  return makeAgentAssistantMessage({
    model: "gpt-5.4",
    stopReason,
    content: [{ type: "toolCall", id, name, arguments: {} }],
  });
}

it("compacts sparse history without changing the source or sharing assistant arrays", () => {
  const api = "openai-completions";
  const assistant = (
    content: AssistantMessage["content"],
    stopReason?: AssistantMessage["stopReason"],
  ) => makeAssistantMessageFixture({ api, content, ...(stopReason ? { stopReason } : {}) });
  const hidden = assistant([{ type: "thinking", thinking: "unfinished reasoning" }]);
  const failed = assistant([text("unfinished answer")]);
  const retained = assistant([text("completed answer")], "stop");
  const user = userMessage("continue", 1);
  const messages: Context["messages"] = [];
  messages[1] = hidden;
  messages[3] = failed;
  messages[4] = retained;
  messages[6] = user;
  messages.length = 8;
  const original = structuredClone(messages);

  const result = transformTransportMessages(messages, makeModel(api, "openai", "test-model"));

  expect(result).toStrictEqual([
    { ...failed, content: [text(EXPECTED_FAILURE_MARKER)] },
    retained,
    user,
  ]);
  const replayedAssistant = result[1];
  if (replayedAssistant?.role !== "assistant") {
    throw new Error("expected the completed assistant turn");
  }
  replayedAssistant.stopReason = "length";
  replayedAssistant.content.push(text("replay-only addition"));
  result.pop();
  expect(messages).toStrictEqual(original);
});

it("preserves unframed tool results only for a selected compaction replay window", () => {
  const messages = [
    assistantToolCall("call_early"),
    userMessage("continue"),
    assistantToolCall("call_after"),
    toolResult("call_early", "displaced retained result"),
    toolResult("call_before", "real result after compaction"),
  ] as Context["messages"];

  const normal = transformTransportMessages(messages, openai);
  const compactionReplay = transformTransportMessages(messages, openai, undefined, {
    preserveUnframedToolResults: true,
  });

  const expected = [
    { toolCallId: "call_early", content: [text("displaced retained result")] },
    { toolCallId: "call_after", content: [text("aborted")] },
  ];
  expect(normal.filter((message) => message.role === "toolResult")).toMatchObject(expected);
  expect(compactionReplay.filter((message) => message.role === "toolResult")).toMatchObject([
    ...expected,
    { toolCallId: "call_before", content: [text("real result after compaction")] },
  ]);
  expect(
    compactionReplay.filter(
      (message) => message.role === "toolResult" && message.toolCallId === "call_early",
    ),
  ).toHaveLength(1);
});

it.each(["provider", "transport"] as const)(
  "keeps only valid narration signatures when a deployment is retargeted (%s)",
  async (profile) => {
    const originalHost = getAiTransportHost();
    configureAiTransportHost({ ...originalHost, transformTransportMessages });
    try {
      const api = "anthropic-messages";
      const provider = "microsoft-foundry";
      const id = "test-deployment";
      const sourceModel = "claude-fable-5-1";
      const note = "Public progress";
      const signature = "synthetic-narration";
      const saved = thinkingMessage(
        { api, provider, model: id, responseModel: sourceModel },
        "private",
        "synthetic-thinking",
      );
      const assistant: AssistantMessage = {
        ...saved,
        content: [
          ...saved.content,
          {
            ...text(note),
            textSignature: JSON.stringify({ v: 1, anthropicProgressUpdate: signature }),
          },
        ],
      };
      const context = {
        messages: [userMessage("start", 0), assistant, userMessage("continue", 2)],
      };
      const originalContent = structuredClone(assistant.content);
      for (const canonicalModelId of [sourceModel, "claude-sonnet-5-5"]) {
        const model = makeProviderModelFixture<"anthropic-messages">({
          api,
          provider,
          id,
          baseUrl: "https://example.test",
          reasoning: true,
          params: { canonicalModelId },
        });
        const { params } = await buildAnthropicRequest(
          model,
          context,
          { thinkingEnabled: true, cacheRetention: "none" },
          profile,
          false,
          false,
        );
        const replay = params.messages.find((message) => message.role === "assistant");
        expect(replay?.content).toEqual(
          canonicalModelId === sourceModel
            ? [
                { type: "thinking", thinking: "private", signature: "synthetic-thinking" },
                { type: "thinking", thinking: note, signature },
              ]
            : [text(note)],
        );
      }
      expect(assistant.content).toEqual(originalContent);
    } finally {
      configureAiTransportHost(originalHost);
    }
  },
);

// Unbound Claude thinking crosses model switches; prefix-bound thinking stays with its model.
// Live-verified 2026-09-02: equivalent response-model bindings retain usable reasoning.
it.each([
  {
    source: { provider: "anthropic", model: "claude-sonnet-4-6" },
    target: "claude-fable-5",
    keepThinking: true,
  },
  {
    source: { provider: "anthropic", model: "claude-fable-5-2" },
    target: "claude-zzz-9-9",
    keepThinking: false,
  },
  {
    source: { provider: "openai", model: "gpt-6-astra" },
    target: "claude-zzz-9-9",
    keepThinking: false,
  },
  {
    source: {
      provider: "microsoft-foundry",
      model: "prod-primary",
      responseModel: "claude-opus-5",
    },
    target: "claude-fable-5-1",
    keepThinking: true,
  },
])("applies thinking binding when switching to $target", ({ source, target, keepThinking }) => {
  for (const transform of [transformTransportMessages, transformMessages]) {
    let targetReads = 0;
    const model = {
      ...makeModel("anthropic-messages", "anthropic", target),
      get params() {
        targetReads++;
        return undefined;
      },
    };
    const result = transform(
      Array.from({ length: 40 }, () =>
        thinkingMessage(source, "earlier reasoning", "sig_readable", "visible answer"),
      ),
      model,
    );

    expect(targetReads).toBe(1);
    expect(result[0]).toMatchObject({
      role: "assistant",
      content: [
        ...(keepThinking
          ? [{ type: "thinking", thinking: "earlier reasoning", thinkingSignature: "sig_readable" }]
          : []),
        text("visible answer"),
      ],
    });
  }
});

it.each([
  {
    name: "object",
    content: { type: "text", text: "legacy object" },
    expected: [text("legacy object")],
  },
  { name: "null", content: null, expected: [] },
])("normalizes $name assistant content before transport conversion", ({ content, expected }) => {
  const messages = [
    {
      ...assistantToolCall("call_object"),
      stopReason: "stop",
      content,
    },
    userMessage("continue"),
  ] as unknown as Context["messages"];
  const result = transformTransportMessages(messages, openai);
  expect(result[0]).toMatchObject({ role: "assistant", content: expected });
  expect(result[1]).toMatchObject({ role: "user" });
});

it("drops max-token reasoning-only transport assistant turns before replay", () => {
  const messages: Context["messages"] = [
    thinkingMessage(
      {
        provider: "amazon-bedrock",
        api: "bedrock-converse-stream",
        model: "global.anthropic.claude-sonnet-4-6",
        stopReason: "length",
      },
      "partial hidden reasoning",
      "partial-signature",
    ),
    userMessage("retry after max token thinking"),
  ];

  const result = transformTransportMessages(
    messages,
    makeModel(
      "bedrock-converse-stream" as Api,
      "amazon-bedrock",
      "global.anthropic.claude-sonnet-4-6",
    ),
  );

  expect(result.map((msg) => msg.role)).toEqual(["user"]);
  expect(JSON.stringify(result)).not.toContain("partial-signature");
});

it("does not reassign a dropped errored turn's repeated-id result to an older turn", () => {
  const messages: Context["messages"] = [
    assistantToolCall("call_repeated"),
    assistantToolCall("call_repeated", "exec", "error"),
    toolResult("call_repeated", "failed turn output", "exec", true),
    userMessage("retry after error"),
  ];

  const result = transformTransportMessages(
    messages,
    makeModel("anthropic-messages", "anthropic", "claude-opus-4-6"),
  );

  expect(result.map((message) => message.role)).toEqual(["assistant", "toolResult", "user"]);
  expect(result[1]).toMatchObject({
    role: "toolResult",
    toolCallId: "call_repeated",
    isError: true,
    content: [text(DEFAULT_MISSING_TOOL_RESULT_TEXT)],
  });
  expect(JSON.stringify(result)).not.toContain("failed turn output");
});
