// Shared fixtures for asserting payload mutations from extra-params wrappers.
import { expect } from "vitest";
import type { Context, Model, SimpleStreamOptions } from "../llm/types.js";
import { applyExtraParamsToAgent } from "./embedded-agent-runner/extra-params.js";
import type { StreamFn } from "./runtime/index.js";

export function runExtraParamsPayloadCase(params: {
  provider: string;
  modelId: string;
  thinkingLevel?: "off" | "low" | "medium" | "high";
  payload?: Record<string, unknown>;
  cfg?: Record<string, unknown>;
}) {
  // Captures the model-provider payload after applyExtraParamsToAgent wraps the
  // stream function, without invoking a real provider runtime.
  const payloads: Record<string, unknown>[] = [];
  const baseStreamFn: StreamFn = (model, _context, options) => {
    const payload = { ...params.payload };
    options?.onPayload?.(payload, model);
    payloads.push(payload);
    return {} as ReturnType<StreamFn>;
  };
  const agent = { streamFn: baseStreamFn };

  applyExtraParamsToAgent(
    agent,
    params.cfg as Parameters<typeof applyExtraParamsToAgent>[1],
    params.provider,
    params.modelId,
    undefined,
    params.thinkingLevel,
  );

  const model = {
    api: "openai-completions",
    provider: params.provider,
    id: params.modelId,
  } as Model<"openai-completions">;
  const context: Context = { messages: [] };
  void agent.streamFn?.(model, context, {});

  return payloads[0] ?? {};
}

export function runResponsesPayloadMutationCase(params: {
  model:
    | Model<"openai-responses">
    | Model<"azure-openai-responses">
    | Model<"openai-chatgpt-responses">
    | Model<"openai-completions">
    | Model<"anthropic-messages">
    | Model<"google-generative-ai">;
  options?: SimpleStreamOptions;
  cfg?: Record<string, unknown>;
  extraParamsOverride?: Record<string, unknown>;
  payload?: Record<string, unknown>;
  thinkingLevel?: Parameters<typeof applyExtraParamsToAgent>[5];
}) {
  // Mutates a caller-owned payload through onPayload, matching how the runtime
  // finalizes provider request bodies.
  const payload = params.payload ?? { store: false };
  let calls = 0;
  const baseStreamFn: StreamFn = (model, _context, options) => {
    calls += 1;
    options?.onPayload?.(payload, model);
    return {} as ReturnType<StreamFn>;
  };
  const agent = { streamFn: baseStreamFn };
  applyExtraParamsToAgent(
    agent,
    params.cfg as Parameters<typeof applyExtraParamsToAgent>[1],
    params.model.provider,
    params.model.id,
    params.extraParamsOverride,
    params.thinkingLevel,
  );
  const context: Context = { messages: [] };
  void agent.streamFn?.(params.model, context, params.options ?? {});
  expect(calls).toBe(1);
  return payload;
}
