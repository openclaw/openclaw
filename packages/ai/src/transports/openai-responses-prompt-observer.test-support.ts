import { zstdDecompressSync } from "node:zlib";
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  ProviderReplayState,
  UserMessage,
} from "@openclaw/llm-core";
import { makeProviderModel } from "../providers/provider-model.test-support.js";
import { createZeroUsage } from "../usage.test-support.js";
import { OPENAI_RESPONSES_REASONING_REPLAY_META_KEY } from "./openai-responses-contracts.js";
import { buildOpenAIResponsesReasoningReplayMetadata as replayMetadata } from "./provider-replay-context.js";

export const SDK_FULL_HISTORY_PREFIX = "full history";
export const SDK_REASONING_CIPHERTEXT = "opaque-sdk-reasoning";
export const createReplayModel = () =>
  createModel({ id: "gpt-5.6-luna", name: "GPT-5.6 Luna", contextWindow: 1_000_000 });
export function createReplayState(
  model: Model,
  identity: { sessionId: string },
  state: Pick<ProviderReplayState, "type" | "data"> & Partial<ProviderReplayState>,
): ProviderReplayState {
  const { source: _source, ...metadata } = replayMetadata(model, identity);
  return { ...metadata, ...state };
}

export const responseUsage = { input_tokens: 5, output_tokens: 3, total_tokens: 8 };
export const userMessage = <T extends UserMessage["content"]>(
  content: T,
  timestamp = 1,
  extra: Partial<UserMessage> = {},
) => ({
  ...extra,
  role: "user" as const,
  content,
  timestamp,
});
export const inputMessage = (text: string, role: "user" | "developer" = "user") => ({
  type: "message" as const,
  role,
  content: [{ type: "input_text" as const, text }],
});
export const outputMessage = (text: string, id?: string) => ({
  type: "message" as const,
  role: "assistant" as const,
  status: "completed" as const,
  ...(id ? { id } : {}),
  content: [{ type: "output_text" as const, text, annotations: [] }],
});
export const completedResponse = (id: string, output: unknown[] = [], extra = {}) => ({
  type: "response.completed",
  response: { id, status: "completed", output, ...extra },
});
export async function* responseEvents(...events: Record<string, unknown>[]) {
  yield* events;
}
export function sseResponse(events: unknown[], headers: Record<string, string> = {}) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream", ...headers },
  });
}
export async function requestBody(init?: RequestInit): Promise<Record<string, unknown>> {
  const raw = Buffer.from(await new Response(init?.body).arrayBuffer());
  return JSON.parse(
    (new Headers(init?.headers).get("content-encoding") === "zstd"
      ? zstdDecompressSync(raw)
      : raw
    ).toString(),
  );
}
export function createAssistant(
  model: Model,
  content: string | AssistantMessage["content"] = [],
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    content: typeof content === "string" ? [{ type: "text", text: content }] : content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: createZeroUsage(),
    stopReason: "stop",
    timestamp: 0,
    ...overrides,
  };
}

export function completedSdkResponse(responseId: string, extra: Record<string, unknown> = {}) {
  return {
    data: responseEvents(completedResponse(responseId, [], { usage: responseUsage, ...extra })),
    response: new Response(null, { status: 200 }),
  };
}

type ReplayIdentity = { sessionId: string };
/** A prior assistant turn, optionally carrying encrypted reasoning, followed by a new user turn. */
export function createPriorTurnContext(
  model: Model,
  identity: ReplayIdentity,
  includeReasoning = false,
): Context {
  const content: AssistantMessage["content"] = includeReasoning
    ? [
        {
          type: "thinking",
          thinking: "prior reasoning",
          thinkingSignature: JSON.stringify({
            type: "reasoning",
            id: "rs_sdk_retry",
            encrypted_content: SDK_REASONING_CIPHERTEXT,
            summary: [],
            [OPENAI_RESPONSES_REASONING_REPLAY_META_KEY]: replayMetadata(model, identity),
          }),
        },
      ]
    : [];
  return {
    systemPrompt: "PRIVATE-PRIOR-TURN-PROMPT",
    messages: [
      userMessage(SDK_FULL_HISTORY_PREFIX, 0),
      createAssistant(model, content, { timestamp: 1 }),
      userMessage("continue", 2),
    ],
  };
}

export function createModel<TApi extends Api = "openai-responses">(
  overrides: Partial<Model<TApi>> = {},
): Model<TApi> {
  return {
    ...makeProviderModel("openai-responses", "openai", "gpt-5.4", {
      name: "GPT-5.4",
      baseUrl: "https://api.openai.com/v1",
      contextWindow: 200_000,
    }),
    ...overrides,
  } as Model<TApi>;
}

export function createContext(systemPrompt: string, overrides: Partial<Context> = {}): Context {
  return {
    systemPrompt,
    messages: [{ role: "user", content: "hello", timestamp: 1 }],
    tools: [],
    ...overrides,
  } as Context;
}
