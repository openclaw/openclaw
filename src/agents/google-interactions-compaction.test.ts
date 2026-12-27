import { describe, expect, it } from "vitest";
import { buildGoogleInteractionsParams } from "../../packages/ai/src/providers/google-interactions-request.js";
import { transformMessages } from "../../packages/ai/src/transcript-transform.js";
import { createAssistantOutput } from "../../packages/ai/src/transports/assistant-output.js";
import { sanitizeCompactionReplayMessages } from "./compaction-replay.js";
import { sanitizeSessionMessagesImages } from "./embedded-agent-helpers/images.js";
import {
  providerRequiresSignedThinking,
  shouldAllowProviderOwnedThinkingReplay,
} from "./embedded-agent-helpers/turns.js";
import { sanitizeGenericReplayHistory } from "./embedded-agent-runner/replay-history-sanitization.js";
import {
  dropReasoningFromHistory,
  dropThinkingBlocks,
  shouldPreserveLatestAssistantThinking,
  stripInvalidThinkingSignatures,
} from "./embedded-agent-runner/thinking.js";
import { resolveImageSanitizationLimits } from "./image-sanitization.js";
import type { AgentMessage } from "./runtime/index.js";
import { convertToLlm } from "./sessions/messages.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";
import { resolveTranscriptPolicy } from "./transcript-policy.js";

describe("Google Interactions compaction replay", () => {
  const google = makeProviderModelFixture<"google-interactions">({
    id: "gemini-test",
    api: "google-interactions",
    provider: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoning: true,
  });
  const anthropic = makeProviderModelFixture<"anthropic-messages">({
    id: "claude-sonnet-4-6",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
  });
  const signatures = ["AQ+/Ag==", "Aw+/BA==", "BQ+/Bg=="];
  const turns = signatures.map((thinkingSignature, index) => {
    const id = `exec${index}`;
    const result = [{ type: "text" as const, text: `Output ${index}` }];
    const call = { type: "toolCall" as const, id, name: "exec", arguments: {} };
    return {
      assistant: {
        ...createAssistantOutput(google),
        usage: { ...createAssistantOutput(google).usage, totalTokens: 123 },
        stopReason: "toolUse",
        content: [{ type: "thinking", thinking: "", thinkingSignature }, call],
        timestamp: 2 + index * 2,
      } satisfies AgentMessage,
      result: {
        role: "toolResult",
        toolCallId: id,
        toolName: "exec",
        content: result,
        isError: false,
        timestamp: 3 + index * 2,
      } satisfies AgentMessage,
      expectedSteps: [
        { type: "thought", signature: thinkingSignature },
        { type: "function_call", id, name: "exec", arguments: {} },
        { type: "function_result", call_id: id, name: "exec", result, is_error: false },
      ],
    };
  });
  const history: AgentMessage[] = [
    { role: "compactionSummary", summary: "Earlier context", tokensBefore: 1000, timestamp: 10 },
    { role: "user", content: "Inspect the workspace.", timestamp: 1 },
    ...turns.flatMap(({ assistant, result }) => [assistant, result]),
  ];

  function policyFor(model: typeof google | typeof anthropic) {
    const { api: modelApi, provider, id: modelId } = model;
    return resolveTranscriptPolicy({ modelApi, provider, modelId, model });
  }

  function compact(messages: AgentMessage[], model: typeof google | typeof anthropic) {
    const policy = policyFor(model);
    return sanitizeCompactionReplayMessages(messages, {
      preserveSignedThinking: policy.preserveSignedThinkingBeforeCompaction,
    });
  }

  async function replayInput(model: typeof google | typeof anthropic, messages: AgentMessage[]) {
    const { api: modelApi, provider } = model;
    const policy = policyFor(model);
    const sanitized = await sanitizeGenericReplayHistory(
      {
        messages,
        allowedToolNames: ["exec"],
        policy,
        imageLimits: resolveImageSanitizationLimits(),
        signedThinkingProvider: providerRequiresSignedThinking(provider),
        allowProviderOwnedThinkingReplay: shouldAllowProviderOwnedThinkingReplay({
          modelApi,
          provider,
          policy,
        }),
        isOpenAIResponsesApi: false,
        route: model,
      },
      {
        sanitizeSessionMessagesImages,
        shouldPreserveLatestAssistantThinking,
        stripInvalidThinkingSignatures,
        dropReasoningFromHistory,
        dropThinkingBlocks,
      },
    );
    return convertToLlm(sanitized);
  }

  it("replays each signed thought before its function call in the stateless request", async () => {
    const once = compact(history, google);
    const twice = compact(once, google);
    expect(twice).toEqual(once);
    expect(
      once
        .filter((message) => message.role === "assistant")
        .map((message) => message.usage.totalTokens),
    ).toEqual([0, 0, 0]);
    expect(turns[0]?.assistant.usage.totalTokens).toBe(123);
    for (const messages of [history, once, twice]) {
      const body = buildGoogleInteractionsParams(google, {
        messages: transformMessages(await replayInput(google, messages), google),
      });
      expect(body.store).toBe(false);
      expect(body.input.slice(2)).toEqual(turns.flatMap(({ expectedSteps }) => expectedSteps));
    }
  });

  it("rejects malformed and unsigned retained thoughts without changing newer turns", async () => {
    const { assistant, result } = turns[0]!;
    const mixed = {
      ...assistant,
      content: [
        { type: "thinking" as const, thinking: "unsigned" },
        { type: "thinking" as const, thinking: "", thinkingSignature: "not valid!" },
        { type: "thinking" as const, thinking: "", thinkingSignature: "msg_abcd" },
        ...assistant.content,
      ],
    };
    const fresh = { ...mixed, timestamp: 11 };
    const messages = [...history.slice(0, 2), mixed, result];
    expect(compact([...messages, fresh], google).at(-1)).toBe(fresh);
    for (const input of [messages, compact(messages, google)]) {
      const projected = await replayInput(google, input);
      expect(projected.find((message) => message.role === "assistant")?.content).toEqual(
        assistant.content,
      );
    }
  });

  it("replays the tool calls to Anthropic without any Google thinking signatures", async () => {
    const compacted = compact(history, anthropic);
    expect(compacted).toEqual(sanitizeCompactionReplayMessages(history));
    const assistants = transformMessages(await replayInput(anthropic, compacted), anthropic).filter(
      (message) => message.role === "assistant",
    );
    expect(assistants.map(({ content }) => content)).toEqual(
      turns.map(({ assistant }) => [assistant.content[1]]),
    );
  });

  it("replays Anthropic tool calls to Google without sending foreign signatures", async () => {
    const foreignHistory = history.map((message) =>
      message.role === "assistant"
        ? Object.assign(createAssistantOutput(anthropic), {
            content: message.content,
            stopReason: message.stopReason,
            timestamp: message.timestamp,
          })
        : message,
    );
    const compacted = compact(foreignHistory, google);
    const projected = await replayInput(google, compacted);
    expect(
      projected.filter((message) => message.role === "assistant").map(({ content }) => content),
    ).toEqual(turns.map(({ assistant }) => [assistant.content[1]]));
    const body = buildGoogleInteractionsParams(google, {
      messages: transformMessages(projected, google),
    });
    expect(body.input.slice(2)).toEqual(
      turns.flatMap(({ expectedSteps }) => expectedSteps.slice(1)),
    );
    for (const signature of signatures) {
      expect(JSON.stringify(body)).not.toContain(signature);
    }
  });
});
