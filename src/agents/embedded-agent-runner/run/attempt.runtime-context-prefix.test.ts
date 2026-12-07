import { streamOpenAICompletions } from "@openclaw/ai/internal/openai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import {
  anthropicModel,
  registerParityHostLifecycle,
} from "../../../../packages/ai/src/provider-transport-parity.test-support.js";
import { buildGoogleGenerateContentParams } from "../../../../packages/ai/src/providers/google-shared.js";
import { buildAnthropicRequest } from "../../../../packages/ai/src/transports/anthropic-messages.js";
import { buildOpenAIResponsesParams } from "../../../../packages/ai/src/transports/openai-responses-params-internal.js";
import type { Context, Model } from "../../../llm/types.js";
import { resolveProviderRuntimePlugin } from "../../../plugins/provider-hook-runtime.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { resolveTranscriptPolicy } from "../../transcript-policy.js";
import { submitEmbeddedAttemptPrompt } from "./attempt-prompt-submit.js";
import { createBaseInput } from "./attempt-prompt-submit.test-support.js";
import { prepareEmbeddedAttemptSessionBoundary } from "./attempt-session-prepare.js";
import { buildRuntimeContextCustomMessage } from "./runtime-context-prompt.js";

registerParityHostLifecycle();
registerAgentSessionLoopTestLifecycle();

const routes = [
  ["default", "openai-completions", "fixture", "fixture", "https://api.openai.com/v1"],
  [
    "Google",
    "google-generative-ai",
    "google",
    "gemini-4-neon",
    "https://generativelanguage.googleapis.com",
  ],
  [
    "Anthropic",
    "anthropic-messages",
    "anthropic",
    "claude-sonnet-4-6",
    "https://api.anthropic.com",
  ],
  ["OpenAI Responses", "openai-responses", "openai", "gpt-5.5", "https://api.openai.com/v1"],
  ["Copilot", "openai-completions", "github-copilot", "gpt-5.5", "https://api.githubcopilot.com"],
  [
    "deprecated SDK overrides",
    "openai-completions",
    "legacy-plugin",
    "fixture",
    "https://api.openai.com/v1",
  ],
] as const;

async function payloadInput(model: Model, context: Context): Promise<unknown[]> {
  if (model.api === "google-generative-ai") {
    return buildGoogleGenerateContentParams(model as Model<"google-generative-ai">, context)
      .contents;
  }
  if (model.api === "anthropic-messages") {
    return (
      await buildAnthropicRequest(
        model as Model<"anthropic-messages">,
        context,
        { cacheRetention: "none" },
        "transport",
        false,
        false,
      )
    ).params.messages;
  }
  if (model.api === "openai-responses") {
    return buildOpenAIResponsesParams(model, context, { cacheRetention: "none" }).input;
  }
  let captured: unknown[] | undefined;
  const stream = streamOpenAICompletions(model as Model<"openai-completions">, context, {
    apiKey: "fixture-key",
    cacheRetention: "none",
    onPayload(payload) {
      if (
        payload &&
        typeof payload === "object" &&
        "messages" in payload &&
        Array.isArray(payload.messages)
      ) {
        captured = payload.messages;
      }
      throw new Error("captured request");
    },
  });
  await stream.result();
  expect(captured).toBeDefined();
  return captured!;
}

describe("persisted runtime context request prefixes", () => {
  it.each(routes)(
    "retains every submitted fact and tool-loop input on %s",
    async (_name, api, provider, id, baseUrl) => {
      const model = { ...anthropicModel, api, provider, id, baseUrl } as Model;
      const plugin =
        provider === "legacy-plugin"
          ? {
              id: provider,
              label: provider,
              auth: [],
              buildReplayPolicy: () => ({
                appendOnlyRuntimeContext: false,
                inHistorySystemUpdates: true,
              }),
            }
          : provider === "fixture"
            ? undefined
            : resolveProviderRuntimePlugin({ provider, modelId: id });
      if (provider !== "fixture") {
        expect(plugin?.buildReplayPolicy).toBeTypeOf("function");
      }
      const policy = resolveTranscriptPolicy({
        modelApi: api,
        provider,
        modelId: id,
        model,
        runtimeHandle: { provider, plugin },
      });
      const manager = SessionManager.inMemory();
      const { session } = await createTestSession({
        model,
        sessionManager: manager,
        customTools: [
          {
            name: "read",
            label: "read",
            description: "Read the fixture",
            parameters: Type.Object({}),
            execute: async () => ({
              content: [{ type: "text", text: "fixture result" }],
              details: {},
            }),
          },
        ],
      });
      await prepareEmbeddedAttemptSessionBoundary({
        activeSession: session,
        ...policy,
        attempt: { sessionId: "runtime-prefix", prompt: "first", config: {} },
        getUserTranscriptContexts: () => undefined,
        isRawModelRun: false,
        preparedUserTurnMessage: undefined,
        sessionManager: manager,
        setActiveSessionSystemPrompt: () => {},
      });
      const requests: Context[] = [];
      streamMocks.streamSimple.mockImplementation((activeModel, context) => {
        requests.push({ ...context, messages: structuredClone(context.messages) });
        const toolLoop = requests.length % 2 === 0;
        return createAssistantResultStream(
          createAssistant(
            activeModel,
            toolLoop
              ? "Done."
              : [
                  {
                    type: "toolCall",
                    id: "call_read_" + requests.length,
                    name: "read",
                    arguments: {},
                  },
                ],
            toolLoop ? "stop" : "toolUse",
          ),
        );
      });
      for (let turn = 1; turn <= 3; turn++) {
        await submitEmbeddedAttemptPrompt({
          ...createBaseInput(),
          activeSession: session,
          ...policy,
          attempt: { sessionId: "runtime-prefix", suppressNextUserMessagePersistence: false },
          appendContext: undefined,
          prependContext: undefined,
          transcriptPrompt: "question " + turn,
          modelPrompt: "question " + turn,
          runtimeContextMessage: buildRuntimeContextCustomMessage("UNIQUE_RUNTIME_FACT_" + turn),
          promptActiveSession: (prompt, options) =>
            session.prompt(prompt, { ...options, expandPromptTemplates: false }),
        });
      }
      expect(requests).toHaveLength(6);
      for (let index = 1; index < requests.length; index += 2) {
        expect(requests[index]?.messages).toContainEqual(
          expect.objectContaining({
            role: "toolResult",
            toolName: "read",
            content: [{ type: "text", text: "fixture result" }],
          }),
        );
      }
      let previous: unknown[] = [];
      for (const [index, context] of requests.entries()) {
        const input = await payloadInput(model, context);
        const serialized = JSON.stringify(input);
        for (let turn = 1; turn <= Math.floor(index / 2) + 1; turn++) {
          expect(serialized.split("UNIQUE_RUNTIME_FACT_" + turn)).toHaveLength(2);
        }
        expect(JSON.stringify(input.slice(0, previous.length))).toBe(JSON.stringify(previous));
        previous = input;
      }
      expect(
        manager
          .getEntries()
          .filter(
            (entry) =>
              entry.type === "custom_message" && entry.customType === "openclaw.runtime-context",
          ),
      ).toHaveLength(3);
    },
  );
});
