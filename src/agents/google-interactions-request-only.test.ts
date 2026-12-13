import type { Model } from "@openclaw/ai/types";
import { expectDefined } from "@openclaw/normalization-core/expect";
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
  buildRuntimeContextCustomMessage,
  buildSystemUpdateMessage,
  projectSystemUpdateMessage,
} from "./embedded-agent-runner/run/runtime-context-prompt.js";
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
    id: "gemini-4-neon",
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
    for (const messages of [history, once, twice]) {
      const body = buildGoogleInteractionsParams(google, {
        messages: transformMessages(await replayInput(google, messages), google),
      });
      expect(body.store).toBe(false);
      expect(body.input.slice(2)).toEqual(turns.flatMap(({ expectedSteps }) => expectedSteps));
    }
  });

  it("replays the tool calls to Anthropic without any Google thinking signatures", async () => {
    const compacted = compact(history, anthropic);
    expect(
      compacted.filter((message) => message.role === "assistant").map(({ content }) => content),
    ).toEqual(turns.map(({ assistant }) => [assistant.content[1]]));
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
    ).toEqual(turns.map(({ assistant }) => assistant.content));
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

describe("Google Interactions request-only eligibility", () => {
  it.each(["error", "aborted"] as const)(
    "keeps same-user retry wire bytes identical for %s assistant metadata",
    (stopReason) => {
      const model: Model<"google-interactions"> = makeProviderModelFixture({
        id: "gemini-4-neon",
        api: "google-interactions",
        provider: "google",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      });
      const history: AgentMessage[] = [
        { role: "user", content: "Earlier question.", timestamp: 1000 },
        {
          ...createAssistantOutput(model),
          content: [{ type: "text", text: "Earlier answer." }],
          timestamp: 2000,
        },
      ];
      const currentUser: AgentMessage = {
        role: "user",
        content: "Current question.",
        timestamp: 4000,
      };
      const currentContext = expectDefined(
        buildRuntimeContextCustomMessage("Current runtime context."),
        "context",
      );
      // Dispatched fallbacks append context without duplicating the committed user.
      const fallbackContext = expectDefined(
        projectSystemUpdateMessage(
          buildSystemUpdateMessage("Refreshed runtime context.", "runtime-context", true, "append"),
        ),
        "fallback context",
      );
      const empty = {
        ...createAssistantOutput(model),
        content: [],
        timestamp: 5000,
      };
      const serialize = (messages: AgentMessage[]) =>
        buildGoogleInteractionsParams(
          model,
          { systemPrompt: "Stable instructions.", messages: convertToLlm(messages) },
          { maxTokens: 128, temperature: 0 },
        );
      const positive = serialize([...history, currentUser, currentContext, fallbackContext]);
      const emptySuccessful = serialize([
        ...history,
        currentUser,
        currentContext,
        empty,
        fallbackContext,
      ]);
      const emptyUnsuccessful = serialize([
        ...history,
        currentUser,
        currentContext,
        { ...empty, stopReason },
        fallbackContext,
      ]);

      expect(JSON.stringify(emptySuccessful)).toBe(JSON.stringify(positive));
      expect(JSON.stringify(emptyUnsuccessful)).toBe(JSON.stringify(positive));
      expect(JSON.stringify(positive)).toContain("Current runtime context.");
      expect(JSON.stringify(positive)).toContain("Refreshed runtime context.");
      expect(positive.input.slice(-3).map((step) => step.type)).toEqual([
        "user_input",
        "user_input",
        "user_input",
      ]);
    },
  );
});
