import type { Context, Model, UserMessage } from "@openclaw/llm-core";
import { expect, it } from "vitest";
import { convertMessages } from "../../../../packages/ai/src/openai-completions-messages.js";
import { buildAnthropicRequest } from "../../../../packages/ai/src/transports/anthropic-messages.js";
import { resolveOpenAICompletionsCompat } from "../../../../packages/ai/src/transports/openai-completions-compat.js";
import { convertResponsesMessages } from "../../../../packages/ai/src/transports/openai-responses-replay-internal.js";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { applyInputProvenanceToUserMessage } from "../../../sessions/input-provenance.js";
import { buildCopilotDynamicHeaders } from "../../copilot-dynamic-headers.js";
import { resolveProviderRequestCapabilities } from "../../provider-attribution.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { applySessionForkRequest } from "../session-fork-request.js";
import { wrapStreamFnSanitizeMalformedToolCalls } from "./attempt-tool-call-replay-sanitization.js";

const model: Model = {
  id: "test-model",
  name: "Test model",
  api: "openai-completions",
  provider: "fixture",
  baseUrl: "https://api.openai.com/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32_000,
  maxTokens: 1024,
};
const user = (content: string): UserMessage => ({ role: "user", content, timestamp: 1 });
const current = user("CURRENT user text");
const carrier: UserMessage = {
  ...user("OpenClaw runtime context: CTX"),
  runtimeContext: { retained: false },
};
const history: Context["messages"] = [
  user("Earlier question"),
  makeAgentAssistantMessage({ content: [{ type: "text", text: "Earlier answer" }] }),
  current,
];

function sanitize(
  activeModel: Model,
  messages: Context["messages"] = [...history, carrier],
): Context {
  let sent: Context = { messages: [] };
  const wrapped = wrapStreamFnSanitizeMalformedToolCalls(
    (_model, context) => {
      sent = context;
      return undefined as never;
    },
    new Set(["lookup"]),
    {
      validateAnthropicTurns: true,
      validateGeminiTurns: false,
      preserveSignatures: false,
      dropThinkingBlocks: false,
      appendOnlyRuntimeContext: false,
    },
    activeModel.provider,
  );
  void wrapped(activeModel, { messages });
  return sent;
}

it.each([
  { baseUrl: "https://api.openai.com/v1", carrierRole: "developer" },
  { baseUrl: "http://127.0.0.1:11434/v1", carrierRole: "user" },
])("keeps ordinary input separate from the $carrierRole carrier at $baseUrl", (route) => {
  const activeModel = { ...model, baseUrl: route.baseUrl };
  const optOut = new Set<number>();
  const wire = convertMessages(
    activeModel,
    sanitize(activeModel),
    resolveOpenAICompletionsCompat(activeModel, resolveProviderRequestCapabilities),
    { cacheOptOutIndexes: optOut },
  );
  expect(JSON.stringify(wire)).toBe(
    JSON.stringify([
      { role: "user", content: "Earlier question" },
      { role: "assistant", content: "Earlier answer" },
      { role: "user", content: current.content },
      { role: route.carrierRole, content: carrier.content },
    ]),
  );
  expect([...optOut]).toEqual([3]);
});

it("appends a live fork question after the complete Chat Completions parent request", () => {
  const activeModel = { ...model, baseUrl: "http://127.0.0.1:11434/v1" };
  const question = applyInputProvenanceToUserMessage(user("Review the conversation"), {
    kind: "internal_system",
    sourceTool: "session_fork",
    sourceSessionKey: "agent:main:explicit:parent",
  });
  const encode = (messages: Context["messages"]) =>
    convertMessages(
      activeModel,
      sanitize(activeModel, messages),
      resolveOpenAICompletionsCompat(activeModel, resolveProviderRequestCapabilities),
    );
  const parent = { messages: encode([...history, carrier]) };
  const fork = { messages: encode([...history, question, carrier]) };
  applySessionForkRequest(
    fork,
    { preparedRequest: parent, ownOutputLimit: false },
    { api: "openai-completions", allowedTools: [] },
  );
  expect(fork.messages).toEqual([
    ...parent.messages,
    { role: "user", content: "Review the conversation" },
  ]);
  expect(encode([current, user("Ordinary follow-up")])).toEqual([
    {
      role: "user",
      content: [
        { type: "text", text: current.content },
        { type: "text", text: "Ordinary follow-up" },
      ],
    },
  ]);
  expect(
    sanitize({ ...model, api: "bedrock-converse-stream" }, [current, question]).messages,
  ).toMatchObject([
    {
      role: "user",
      content: [
        { type: "text", text: current.content },
        { type: "text", text: question.content },
      ],
    },
  ]);
});

it("preserves the provider's call ID in both full-history Responses tool items", () => {
  const activeModel = { ...model, api: "openai-responses" };
  const id = "call_demo|" + "X".repeat(424);
  const context = sanitize(activeModel, [
    current,
    makeAgentAssistantMessage({
      provider: activeModel.provider,
      model: activeModel.id,
      content: [{ type: "toolCall", id, name: "lookup", arguments: {} }],
      stopReason: "toolUse",
    }),
    makeTextToolResult(id, "lookup", "found", false, 2),
  ]);
  expect(convertResponsesMessages(activeModel, context, new Set()).slice(-2)).toMatchObject([
    { type: "function_call", call_id: "call_demo" },
    { type: "function_call_output", call_id: "call_demo", output: "found" },
  ]);
});

it("keeps the user's Anthropic cache breakpoint and bytes through a tool loop", async () => {
  const activeModel: Model<"anthropic-messages"> = {
    ...model,
    api: "anthropic-messages",
    provider: "anthropic",
    id: "claude-sonnet-4-6",
    baseUrl: "https://api.anthropic.com",
  };
  const request = async (messages: Context["messages"]) =>
    (
      await buildAnthropicRequest(
        activeModel,
        sanitize(activeModel, messages),
        { cacheRetention: "short" },
        "provider",
        false,
        false,
      )
    ).params.messages;
  const first = await request([current, carrier]);
  const second = await request([
    current,
    makeAgentAssistantMessage({
      api: "anthropic-messages",
      provider: "anthropic",
      model: activeModel.id,
      content: [{ type: "toolCall", id: "lookup_1", name: "lookup", arguments: {} }],
      stopReason: "toolUse",
    }),
    makeTextToolResult("lookup_1", "lookup", "Tool answer", false, 2),
    carrier,
  ]);
  const expectedUser = {
    role: "user",
    content: [{ type: "text", text: current.content, cache_control: { type: "ephemeral" } }],
  };
  expect(JSON.stringify(first)).toBe(
    JSON.stringify([expectedUser, { role: "user", content: carrier.content }]),
  );
  expect(second[0]).toEqual(expectedUser);
  expect(second.at(-1)).toEqual(first[1]);
  expect(JSON.stringify(second[0])).toBe(JSON.stringify(first[0]));
});

it("keeps Copilot's x-initiator user fact after an earlier completed turn", () => {
  const activeModel = { ...model, api: "anthropic-messages", provider: "github-copilot" };
  expect(
    buildCopilotDynamicHeaders({
      messages: sanitize(activeModel).messages,
      hasImages: false,
    })["x-initiator"],
  ).toBe("user");
});

it("keeps synthetic context rows and stored input media facts separate", () => {
  const summary: UserMessage = { ...user("Compaction summary"), synthetic: true };
  const kept = user("Kept input");
  expect(sanitize(model, [summary, kept]).messages).toEqual([summary, kept]);
  const withMedia = { ...kept, __openclaw: { mediaFacts: [{ path: "stored.png" }] } };
  const extension: UserMessage = { ...user("Extension context"), synthetic: true };
  expect(sanitize(model, [withMedia, extension]).messages).toEqual([withMedia, extension]);
});

it("keeps operator updates separate while Bedrock still merges every adjacent user", () => {
  const update: UserMessage = { ...user("Operator update"), operatorMessage: { turnScoped: true } };
  expect(sanitize(model, [current, update, user("Steering")]).messages).toEqual([
    current,
    update,
    user("Steering"),
  ]);
  expect(
    sanitize({ ...model, api: "bedrock-converse-stream" }, [current, carrier]).messages,
  ).toMatchObject([
    {
      role: "user",
      content: [
        { type: "text", text: current.content },
        { type: "text", text: carrier.content },
      ],
    },
  ]);
});
