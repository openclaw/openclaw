import type { Model, SimpleStreamOptions } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it } from "vitest";
import type { AnthropicOptions } from "./provider-options.js";
import {
  anthropicEvents,
  createAnthropicResponse,
  userMessage,
} from "./provider-transport-parity.test-support.js";
import { streamAnthropic, streamSimpleAnthropic } from "./providers/anthropic.js";
import { createAnthropicMessagesTransportStreamFn } from "./transports/anthropic-transport-stream.js";
import {
  createAnthropicTransportTestHostFixture,
  makeAnthropicTransportModel,
} from "./transports/anthropic-transport-stream.test-support.js";

type Caller = "managed" | "simple" | "raw";
const callers = ["managed", "simple", "raw"] as const;
const fixture = createAnthropicTransportTestHostFixture();

async function captureBudgetRequest(
  caller: Caller,
  options: SimpleStreamOptions & AnthropicOptions = {},
  modelOverrides: Partial<Model<"anthropic-messages">> = {},
) {
  const model = makeAnthropicTransportModel({
    id: "claude-3-7-sonnet-20250219",
    name: "Manual budget fixture",
    maxTokens: 65_536,
    params: { claudeCapabilities: { adaptiveThinking: false } },
    ...modelOverrides,
  });
  let payload: Record<string, unknown> | undefined;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    expect(request.url).toBe("https://api.anthropic.com/v1/messages");
    const body: unknown = await request.json();
    if (!isRecord(body)) {
      throw new Error("Expected an Anthropic request object");
    }
    payload = body;
    return createAnthropicResponse(anthropicEvents);
  };
  fixture.guardedFetchMock.mockClear().mockImplementation(fetch);
  const context = { messages: [userMessage("hello")] };
  const streamOptions = { apiKey: "sk-test", ...options };
  const stream = await (caller === "managed"
    ? createAnthropicMessagesTransportStreamFn()(model, context, streamOptions)
    : caller === "simple"
      ? streamSimpleAnthropic(model, context, streamOptions)
      : streamAnthropic(model, context, streamOptions));
  const result = await stream.result();
  expect(result.stopReason).toBe("stop");
  expect(fixture.guardedFetchMock).toHaveBeenCalledTimes(1);
  if (!payload) {
    throw new Error("Expected one serialized Anthropic request");
  }
  expect(payload.model).toBe(model.id);
  return payload;
}

function expectBudget(
  payload: Record<string, unknown>,
  caller: Caller,
  budget: number,
  maxTokens: number,
) {
  expect(payload.max_tokens).toBe(maxTokens);
  expect(payload.thinking).toEqual({
    type: "enabled",
    budget_tokens: budget,
    ...(caller === "managed" ? {} : { display: "summarized" }),
  });
  expect(payload).not.toHaveProperty("output_config");
}

describe("Anthropic legacy budget caller contracts", () => {
  fixture.registerHooks();

  it.each(callers)("preserves omitted controls through %s", async (caller) => {
    const payload = await captureBudgetRequest(caller);
    expect(payload.max_tokens).toBe(caller === "managed" ? 32_000 : 65_536);
    if (caller === "raw") {
      expect(payload).not.toHaveProperty("thinking");
    } else {
      expect(payload.thinking).toEqual({ type: "disabled" });
    }
    expect(payload).not.toHaveProperty("output_config");
  });

  it.each(callers)("keeps explicit off ahead of a budget through %s", async (caller) => {
    const payload = await captureBudgetRequest(caller, {
      maxTokens: 4096,
      ...(caller === "raw"
        ? { thinkingEnabled: false, thinkingBudgetTokens: 3072 }
        : { reasoning: "off", thinkingBudgets: { low: 3072 } }),
    });
    expect(payload.max_tokens).toBe(4096);
    expect(payload.thinking).toEqual({ type: "disabled" });
  });

  it("supplies only the raw enabled caller's omitted budget", async () => {
    expectBudget(
      await captureBudgetRequest("raw", { thinkingEnabled: true, maxTokens: 4096 }),
      "raw",
      1024,
      4096,
    );
  });

  it.each([
    { reasoning: "minimal", simple: 1024, managed: 1024 },
    { reasoning: "low", simple: 2048, managed: 2048 },
    { reasoning: "medium", simple: 8192, managed: 8192 },
    { reasoning: "high", simple: 16_384, managed: 16_384 },
    { reasoning: "xhigh", simple: 16_384, managed: 16_384 },
    { reasoning: "max", simple: 32_768, managed: 16_384 },
  ] as const)("preserves $reasoning budget mapping and output expansion", async (row) => {
    for (const caller of ["managed", "simple"] as const) {
      const budget = row[caller];
      expectBudget(
        await captureBudgetRequest(caller, { reasoning: row.reasoning, maxTokens: 4096 }),
        caller,
        budget,
        4096 + budget,
      );
    }
  });

  it.each(callers)("honors the caller's explicit budget through %s", async (caller) => {
    expectBudget(
      await captureBudgetRequest(caller, {
        maxTokens: caller === "raw" ? 7168 : 4096,
        ...(caller === "raw"
          ? { thinkingEnabled: true, thinkingBudgetTokens: 3072 }
          : { reasoning: "low", thinkingBudgets: { low: 3072 } }),
      }),
      caller,
      3072,
      7168,
    );
  });

  it.each([0, 512])(
    "does not replace explicit subminimum budget %s with a default",
    async (budget) => {
      for (const caller of callers) {
        const payload = await captureBudgetRequest(caller, {
          maxTokens: 4096,
          ...(caller === "raw"
            ? { thinkingEnabled: true, thinkingBudgetTokens: budget }
            : { reasoning: "low", thinkingBudgets: { low: budget } }),
        });
        expect(payload.thinking).toEqual({ type: "disabled" });
        expect(payload.max_tokens).toBe(caller === "managed" ? 4096 + budget : 4096);
      }
    },
  );

  it("fits mapped budgets inside the output cap but rejects an equal raw budget", async () => {
    for (const caller of callers) {
      const payload = await captureBudgetRequest(
        caller,
        {
          maxTokens: 4096,
          ...(caller === "raw"
            ? { thinkingEnabled: true, thinkingBudgetTokens: 4096 }
            : { reasoning: "high" }),
        },
        { maxTokens: 4096 },
      );
      if (caller === "raw") {
        expect(payload.max_tokens).toBe(4096);
        expect(payload.thinking).toEqual({ type: "disabled" });
      } else {
        expectBudget(payload, caller, 3072, 4096);
      }
    }
  });

  it("preserves caller-specific output caps when thinking cannot fit", async () => {
    for (const caller of callers) {
      const payload = await captureBudgetRequest(
        caller,
        {
          maxTokens: 32,
          ...(caller === "raw"
            ? { thinkingEnabled: true, thinkingBudgetTokens: 1024 }
            : { reasoning: "low" }),
        },
        { maxTokens: 500 },
      );
      expect(payload.max_tokens).toBe(caller === "managed" ? 500 : 32);
      expect(payload.thinking).toEqual({ type: "disabled" });
    }
  });
});
