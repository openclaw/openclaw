import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream, type Model } from "openclaw/plugin-sdk/llm";
import { describe, expect, it, vi } from "vitest";
import { QWEN_38_FLASH_DEFAULT_THINKING_LEVELS } from "./model-profiles/qwen-3-8-flash.generated.js";
import { QWEN_38_MAX_DEFAULT_THINKING_LEVELS } from "./model-profiles/qwen-3-8-max.generated.js";
import { QWEN_4_MAX_DEFAULT_THINKING_LEVELS } from "./model-profiles/qwen-4-max.generated.js";
import { QWEN_TOKEN_PLAN_QWEN_38_FLASH_DEFAULT_THINKING_LEVELS } from "./model-profiles/token-plan-qwen-3-8-flash.generated.js";
import { QWEN_TOKEN_PLAN_QWEN_38_MAX_DEFAULT_THINKING_LEVELS } from "./model-profiles/token-plan-qwen-3-8-max.generated.js";
import { QWEN_TOKEN_PLAN_QWEN_4_MAX_DEFAULT_THINKING_LEVELS } from "./model-profiles/token-plan-qwen-4-max.generated.js";
import { QWEN_TOKEN_PLAN_CN_BASE_URL, QWEN_TOKEN_PLAN_GLOBAL_BASE_URL } from "./models.js";
import { createQwenThinkingWrapper, wrapQwenProviderStream } from "./stream.js";

type ThinkingLevel = Parameters<typeof wrapQwenProviderStream>[0]["thinkingLevel"];

function createModel(id = "qwen3.6-plus", overrides: Partial<Model> = {}): Model {
  return {
    api: "openai-completions",
    provider: "qwen",
    id,
    name: id,
    baseUrl: "https://example.test/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    maxTokens: 8192,
    ...overrides,
  };
}

function tokenPlanModel(id: string, overrides: Partial<Model> = {}): Model {
  return createModel(id, { provider: "qwen-token-plan", ...overrides });
}

function wrap(
  model: Model,
  streamFn?: StreamFn,
  thinkingLevel?: ThinkingLevel,
  modelId = model.id,
) {
  return wrapQwenProviderStream({
    provider: model.provider,
    modelId,
    model,
    streamFn,
    thinkingLevel,
  });
}

function overridePayload(patch: Record<string, unknown>): NonNullable<Parameters<StreamFn>[2]> {
  return {
    onPayload: (payload) => {
      if (!payload || typeof payload !== "object") {
        throw new Error("Expected a Qwen request payload");
      }
      Object.assign(payload, patch);
    },
  };
}

function captureProviderPayload(
  model: Model,
  thinkingLevel: ThinkingLevel,
  payload: Record<string, unknown> = {},
  options: NonNullable<Parameters<StreamFn>[2]> & { reasoningEffort?: ThinkingLevel | "none" } = {},
  modelId = model.id,
): Record<string, unknown> {
  let captured: Record<string, unknown> | undefined;
  const streamFn: StreamFn = (_model, _context, streamOptions) => {
    streamOptions?.onPayload?.(payload, _model);
    captured = payload;
    return {} as ReturnType<StreamFn>;
  };
  const wrapped = wrap(model, streamFn, thinkingLevel, modelId);
  void wrapped?.(model, { messages: [] }, options);
  if (!captured) {
    throw new Error("Qwen wrapper did not invoke the underlying stream");
  }
  return captured;
}

function createAsyncPayloadCapture(
  model: Model,
  thinkingLevel: ThinkingLevel,
  createPayload: () => Record<string, unknown>,
  modelId = model.id,
) {
  let captured: Record<string, unknown> = {};
  const streamFn: StreamFn = async (_model, _context, options) => {
    const payload = createPayload();
    const replacement = await options?.onPayload?.(payload, _model);
    captured =
      replacement && typeof replacement === "object"
        ? (replacement as Record<string, unknown>)
        : payload;
    return {} as Awaited<ReturnType<StreamFn>>;
  };
  const wrapped = wrap(model, streamFn, thinkingLevel, modelId);
  return async (onPayload: NonNullable<Parameters<StreamFn>[2]>["onPayload"]) => {
    await wrapped?.(model, { messages: [] }, { onPayload });
    return captured;
  };
}

function readToolMessage(id = "call_1", reasoningContent?: string) {
  return {
    role: "assistant",
    tool_calls: [{ id, type: "function", function: { name: "read", arguments: "{}" } }],
    ...(reasoningContent === undefined ? {} : { reasoning_content: reasoningContent }),
  };
}

describe("Qwen streams", () => {
  it.each([
    ["qwen", "qwen3.8-max", QWEN_38_MAX_DEFAULT_THINKING_LEVELS],
    ["qwen", "qwen3.8-flash", QWEN_38_FLASH_DEFAULT_THINKING_LEVELS],
    ["qwen-token-plan", "qwen3.8-max", QWEN_TOKEN_PLAN_QWEN_38_MAX_DEFAULT_THINKING_LEVELS],
    ["qwen-token-plan", "qwen3.8-flash", QWEN_TOKEN_PLAN_QWEN_38_FLASH_DEFAULT_THINKING_LEVELS],
  ] as const)(
    "uses the generated default for omitted effort on %s/%s",
    (provider, logical, defaults) => {
      using lookup = vi
        .spyOn(defaults, "get")
        .mockImplementation((id) => (defaults.has(id) ? "low" : undefined));
      const model = createModel("proxy/physical", { provider });
      const payload = (level?: ThinkingLevel) =>
        captureProviderPayload(model, level, {}, {}, logical);
      expect(payload()).toEqual({ enable_thinking: true, reasoning_effort: "low" });
      expect(payload("medium")).toEqual({ enable_thinking: true, reasoning_effort: "medium" });
      lookup.mockReturnValue("off");
      expect(payload()).toEqual({ enable_thinking: false });
      for (const [authored, selected] of [
        ["minimal", "low"],
        ["high", "medium"],
        ["max", "xhigh"],
      ] as const) {
        lookup.mockReturnValue(authored);
        expect(payload()).toEqual({ enable_thinking: true, reasoning_effort: selected });
      }
    },
  );

  it.each([
    ["qwen", "qwen-token-plan", QWEN_4_MAX_DEFAULT_THINKING_LEVELS],
    ["qwen-token-plan", "qwen", QWEN_TOKEN_PLAN_QWEN_4_MAX_DEFAULT_THINKING_LEVELS],
  ] as const)(
    "applies the authored Qwen4 %s default before caller payload overrides",
    (provider, other, defaults) => {
      using lookup = vi
        .spyOn(defaults, "get")
        .mockImplementation((id) => (defaults.has(id) ? "low" : undefined));
      const selected = createModel("proxy/physical", { provider });
      const logical = "qwen4-max";
      expect(
        captureProviderPayload(
          selected,
          undefined,
          {},
          {
            onPayload: (payload) => {
              expect(payload).toEqual({ enable_thinking: true, reasoning_effort: "low" });
              if (!payload || typeof payload !== "object") {
                throw new Error("Expected Qwen payload");
              }
              Object.assign(payload, { enable_thinking: false });
            },
          },
          logical,
        ),
      ).toEqual({ enable_thinking: false });
      expect(captureProviderPayload(selected, undefined, {}, {}, logical)).toEqual({
        enable_thinking: true,
        reasoning_effort: "low",
      });
      for (const level of ["medium", "high"] as const) {
        expect(captureProviderPayload(selected, level, {}, {}, logical)).toEqual({
          enable_thinking: true,
          reasoning_effort: "high",
        });
      }
      expect(
        captureProviderPayload(selected, undefined, {}, { reasoningEffort: "none" }, logical),
      ).toEqual({ enable_thinking: false });
      for (const peer of [other, "bailian-token-plan"]) {
        expect(captureProviderPayload(createModel(logical, { provider: peer }), undefined)).toEqual(
          {
            enable_thinking: true,
            reasoning_effort: "high",
          },
        );
      }
      expect(captureProviderPayload(selected, undefined, {}, {}, " QWEN4-MAX ")).toEqual({
        enable_thinking: true,
        reasoning_effort: "high",
      });
      lookup.mockReturnValue("off");
      expect(captureProviderPayload(selected, undefined, {}, {}, logical)).toEqual({
        enable_thinking: false,
      });
    },
  );
  it("preserves Qwen4-Max effort tiers through both payload passes", () => {
    const model = tokenPlanModel("qwen4-max");
    for (const [level, effort] of [
      ["off", undefined],
      ["minimal", "low"],
      ["low", "low"],
      ["medium", "high"],
      ["high", "high"],
      ["xhigh", "xhigh"],
      ["max", "xhigh"],
      [undefined, "high"],
    ] as const) {
      expect(captureProviderPayload(model, level, { messages: [] })).toStrictEqual({
        messages: [],
        enable_thinking: level !== "off",
        ...(effort ? { reasoning_effort: effort } : {}),
      });
    }
  });

  it.each(
    ["qwen", "qwen-token-plan"].flatMap((provider) =>
      ["qwen3.8-flash", "qwen3.8-max", "qwen4-max"].map((modelId) => [provider, modelId] as const),
    ),
  )("keeps selected Low for %s/%s with an opaque physical alias", (provider, modelId) => {
    const model = createModel("proxy/selected-model", { provider });
    expect(captureProviderPayload(model, "low", { messages: [] }, {}, modelId)).toStrictEqual({
      messages: [],
      enable_thinking: true,
      reasoning_effort: "low",
    });
    expect(captureProviderPayload(model, "off", { messages: [] }, {}, modelId)).toStrictEqual({
      messages: [],
      enable_thinking: false,
    });
  });

  it.each([
    ["qwen", "qwen3.8-flash", "qwen4-max", "medium", "medium"],
    ["qwen", "qwen3.8-max", "qwen4-max", "medium", "medium"],
    ["qwen", "qwen4-max", "qwen3.8-flash", "medium", "high"],
    ["qwen-token-plan", "glm-5.2", "qwen3.8-max", "max", "max"],
  ] as const)(
    "uses the prepared %s/%s contract before and after caller hooks over physical %s",
    (provider, modelId, wireId, level, effort) => {
      const expected = { messages: [], enable_thinking: true, reasoning_effort: effort };
      expect(
        captureProviderPayload(
          createModel(wireId, { provider }),
          level,
          { messages: [] },
          {
            onPayload: (payload) => {
              expect(payload).toStrictEqual(expected);
            },
          },
          modelId,
        ),
      ).toStrictEqual(expected);
    },
  );

  it.each([
    ["qwen3.8-flash", "medium"],
    ["qwen3.8-max", "medium"],
    ["qwen4-max", "high"],
  ] as const)("keeps the standalone helper's physical %s contract", (modelId, effort) => {
    const model = createModel(modelId);
    const payload = { messages: [] };
    const streamFn: StreamFn = (wireModel, _context, options) => {
      options?.onPayload?.(payload, wireModel);
      return {} as ReturnType<StreamFn>;
    };
    void createQwenThinkingWrapper(streamFn, "medium")(model, { messages: [] });
    expect(payload).toStrictEqual({
      messages: [],
      enable_thinking: true,
      reasoning_effort: effort,
    });
  });

  it.each([
    "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    "https://coding.dashscope.aliyuncs.com/v1",
    "https://coding-intl.dashscope.aliyuncs.com/v1",
  ])("translates thinking for a custom provider on %s", (baseUrl) => {
    const captured = captureProviderPayload(
      createModel("qwen3.8-flash", { provider: "custom-dashscope", baseUrl }),
      "medium",
      { messages: [], thinking: { type: "enabled" } },
    );
    expect(captured).toStrictEqual({
      messages: [],
      enable_thinking: true,
      reasoning_effort: "medium",
    });
  });

  it.each([
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
  ])("applies Token Plan constraints for a custom provider on %s", (baseUrl) => {
    const captured = captureProviderPayload(
      createModel("deepseek-v4-pro", { provider: "custom-dashscope", baseUrl }),
      "medium",
      { messages: [], thinking: { type: "enabled" } },
    );
    expect(captured).toStrictEqual({
      messages: [],
      enable_thinking: true,
      reasoning_effort: "high",
    });
  });

  it.each(["max", "custom-tier"])(
    "preserves an admitted %s hook edit without generating it",
    async (effort) => {
      for (const provider of ["qwen", "qwen-token-plan"]) {
        const model = createModel("qwen3.8-flash", {
          provider,
          compat: { supportedReasoningEfforts: [effort] },
        });
        const send = createAsyncPayloadCapture(model, "high", () => ({}));
        expect(await send(undefined)).toEqual({ enable_thinking: true });
        const edited = await send(overridePayload({ reasoning_effort: effort }).onPayload);
        expect(edited).toEqual({ enable_thinking: true, reasoning_effort: effort });
        expect(await send(overridePayload({ reasoning_effort: "unlisted" }).onPayload)).toEqual({
          enable_thinking: true,
        });
        const body = {};
        const stream: StreamFn = (wire, _context, options) => {
          options?.onPayload?.(body, wire);
          return createAssistantMessageEventStream();
        };
        await createQwenThinkingWrapper(stream, "high")(
          model,
          { messages: [] },
          overridePayload({ reasoning_effort: effort }),
        );
        expect(body).toEqual(edited);
      }
    },
  );

  it("applies the standalone model's account constraints before and after a payload hook", () => {
    const model = createModel("qwen3.8-max", { compat: { supportedReasoningEfforts: ["low"] } });
    const body = {};
    const stream: StreamFn = (wire, _context, options) => {
      options?.onPayload?.(body, wire);
      return {} as ReturnType<StreamFn>;
    };
    void createQwenThinkingWrapper(stream, "max")(
      model,
      { messages: [] },
      {
        onPayload: (payload) => {
          expect(payload).toEqual({ enable_thinking: true, reasoning_effort: "low" });
          Object.assign(body, { reasoning_effort: "xhigh" });
        },
      },
    );
    expect(body).toEqual({ enable_thinking: true, reasoning_effort: "low" });
  });

  it.each(["in place", "returned", "replacement"] as const)(
    "keeps a disabled Qwen alias across a switch-only hook (%s)",
    async (kind) => {
      const model = createModel("qwen3.8-max", {
        compat: { reasoningEffortMap: { high: "none" } },
      });
      let body: unknown;
      const stream: StreamFn = async (wire, _context, options) => {
        const payload = {};
        body = (await options?.onPayload?.(payload, wire)) ?? payload;
        return createAssistantMessageEventStream();
      };
      await createQwenThinkingWrapper(stream, "high")(
        model,
        { messages: [] },
        {
          onPayload: (payload) => {
            expect(payload).toEqual({ enable_thinking: false });
            if (kind === "replacement") {
              return { enable_thinking: true };
            }
            Object.assign(payload as object, { enable_thinking: true });
            return kind === "returned" ? payload : undefined;
          },
        },
      );
      expect(body).toEqual({ enable_thinking: false });
    },
  );

  it("does not apply Qwen payload policy to an unrelated custom endpoint", () => {
    expect(wrap(createModel("qwen3.8-flash", { provider: "custom-provider" }))).toBeUndefined();
  });

  it("uses the runtime model qwen-chat-template format when the wrapper context omits it", () => {
    const payload = { chat_template_kwargs: { enable_thinking: true }, enable_thinking: true };
    const stream: StreamFn = (model, _context, options) => {
      options?.onPayload?.(payload, model);
      return {} as ReturnType<StreamFn>;
    };
    void createQwenThinkingWrapper(stream, "off")(
      createModel(undefined, { compat: { thinkingFormat: "qwen-chat-template" } }),
      { messages: [] },
    );
    expect(payload).toEqual({
      chat_template_kwargs: { enable_thinking: false, preserve_thinking: true },
    });
  });
  it.each([QWEN_TOKEN_PLAN_GLOBAL_BASE_URL, QWEN_TOKEN_PLAN_CN_BASE_URL])(
    "keeps Token Plan Flash budgets and pinned tool choices authoritative on %s",
    (baseUrl) => {
      const model = tokenPlanModel("proxy/selected-flash", { baseUrl });
      const modelId = "qwen3.8-flash";
      const capture = (options: NonNullable<Parameters<StreamFn>[2]> = {}) =>
        captureProviderPayload(model, "xhigh", {}, options, modelId);
      const ordinary = { enable_thinking: true, reasoning_effort: "xhigh" };
      expect(capture()).toStrictEqual(ordinary);
      expect(captureProviderPayload(model, undefined, {}, {}, modelId)).toStrictEqual(ordinary);
      expect(capture({ reasoning: "low" })).toStrictEqual({
        enable_thinking: true,
        reasoning_effort: "low",
      });
      expect(capture({ reasoning: "off" })).toStrictEqual({ enable_thinking: false });
      expect(capture(overridePayload({ thinking_budget: 512 }))).toStrictEqual({
        enable_thinking: true,
        thinking_budget: 512,
      });
      const tool = { type: "function", function: { name: "read" } };
      expect(capture(overridePayload({ tool_choice: tool }))).toStrictEqual({
        enable_thinking: false,
        tool_choice: tool,
      });
    },
  );

  it.each([
    ["qwen", "qwen3.8-max", "medium"],
    ["qwen", "qwen3.8-flash", "medium"],
    ["qwen-token-plan", "qwen3.8-max", "medium"],
    ["qwen-token-plan", "qwen3.8-flash", "medium"],
    ["qwen", "qwen4-max", "high"],
  ] as const)("limits both payload passes for %s/%s", async (provider, id, next) => {
    const model = createModel("proxy/selected", { provider, thinkingLevelMap: { xhigh: null } });
    const capture = createAsyncPayloadCapture(model, "max", () => ({}), id);
    const expected = { enable_thinking: true, reasoning_effort: next };
    expect(
      await capture((body) => {
        expect(body).toEqual(expected);
        Object.assign(body as object, { reasoning_effort: "xhigh" });
      }),
    ).toEqual(expected);
    expect(await capture(async () => ({ reasoning_effort: "xhigh" }))).toEqual(expected);
    const declared = createAsyncPayloadCapture(
      { ...model, compat: { supportedReasoningEfforts: ["low", next, "xhigh"] } },
      "low",
      () => ({}),
      id,
    );
    expect(await declared(overridePayload({ reasoning_effort: "xhigh" }).onPayload)).toEqual(
      expected,
    );
    expect(await capture(async () => ({ thinking_budget: 512 }))).toEqual({
      enable_thinking: true,
      thinking_budget: 512,
    });
    const remapped = { ...model, compat: { reasoningEffortMap: { max: "low" } } };
    const disabled = { ...model, compat: { reasoningEffortMap: { max: "none" } } };
    const sendDisabled = createAsyncPayloadCapture(disabled, "max", () => ({}), id);
    expect(
      await sendDisabled(async () => ({ enable_thinking: true, reasoning_effort: "xhigh" })),
    ).toEqual({ enable_thinking: false });
    expect(captureProviderPayload(remapped, "max", {}, {}, id)).toEqual({
      enable_thinking: true,
      reasoning_effort: "low",
    });
    const alias = { ...model, thinkingLevelMap: { max: "xhigh", xhigh: null } };
    expect(captureProviderPayload(alias, "max", {}, {}, id)).toEqual({
      enable_thinking: true,
      reasoning_effort: "xhigh",
    });
    for (const compat of [
      { supportsReasoningEffort: false },
      { supportedReasoningEfforts: [] },
      { supportedReasoningEfforts: ["low"] },
    ]) {
      const limited = { ...alias, compat };
      const send = createAsyncPayloadCapture(limited, "max", () => ({}), id);
      const allowed = compat.supportedReasoningEfforts?.length
        ? { enable_thinking: true, reasoning_effort: "low" }
        : { enable_thinking: true };
      expect(await send(overridePayload({ reasoning_effort: "xhigh" }).onPayload)).toEqual(allowed);
      expect(await send(async () => ({ reasoning_effort: "max" }))).toEqual(allowed);
      expect(captureProviderPayload(limited, "off", {}, {}, id)).toEqual({
        enable_thinking: false,
      });
    }
  });

  it("maps qwen-token-plan/qwen3.8-flash medium without changing reasoning replay", () => {
    const messages = [
      { role: "assistant", content: "done", reasoning_content: "original reasoning" },
    ];
    const captured = captureProviderPayload(tokenPlanModel("qwen3.8-flash"), "medium", {
      messages,
      thinking: { type: "enabled" },
    });
    expect(captured).toEqual({ messages, enable_thinking: true, reasoning_effort: "medium" });
    expect(messages[0]?.reasoning_content).toBe("original reasoning");
  });

  it.each(
    ["qwen3.8-max", "qwen3.8-flash", "qwen4-max"].flatMap((id) =>
      (["canonical", "alias"] as const).flatMap((wire) =>
        (["in-place mutation", "sync replacement", "async replacement"] as const).map(
          (mode) => [id, wire, mode] as const,
        ),
      ),
    ),
  )("honors %s caller budgets and reasoning overrides with %s after %s", async (id, wire, mode) => {
    const capture = createAsyncPayloadCapture(
      createModel(wire === "canonical" ? id : "proxy/selected-model"),
      id === "qwen3.8-max" ? "high" : "xhigh",
      () => ({ messages: [] }),
      id,
    );
    for (const [replacement, expected] of [
      [{ thinking_budget: 512 }, { thinking_budget: 512, enable_thinking: true }],
      [{ reasoning_effort: "low" }, { reasoning_effort: "low", enable_thinking: true }],
      [{ reasoning_effort: "none" }, { enable_thinking: false }],
    ]) {
      const captured = await capture((payload) => {
        expect(payload).toEqual({
          messages: [],
          enable_thinking: true,
          reasoning_effort: "xhigh",
        });
        if (mode === "in-place mutation") {
          if (!payload || typeof payload !== "object") {
            throw new Error("Expected a Qwen request payload");
          }
          Object.assign(payload, replacement);
          return undefined;
        }
        const next = { ...replacement };
        return mode === "async replacement" ? Promise.resolve(next) : next;
      });
      expect(captured).toEqual({
        ...(mode === "in-place mutation" ? { messages: [] } : {}),
        ...expected,
      });
    }
  });

  it("only registers for Qwen-family OpenAI-compatible providers", () => {
    expect(wrap(createModel(undefined, { provider: "qwencloud" }))).toBeTypeOf("function");
    expect(wrap(createModel("gpt-5.4", { provider: "openai" }))).toBeUndefined();
  });

  it("preserves Token Plan Max budgets and pinned tools across a different wire model", () => {
    const model = tokenPlanModel("qwen4-max");
    const capture = (options: NonNullable<Parameters<StreamFn>[2]> = {}) =>
      captureProviderPayload(model, "xhigh", {}, options, "qwen3.8-max");
    expect(capture()).toStrictEqual({ enable_thinking: true, reasoning_effort: "xhigh" });
    expect(capture({ reasoning: "medium" })).toStrictEqual({
      enable_thinking: true,
      reasoning_effort: "medium",
    });
    expect(capture(overridePayload({ thinking_budget: 512 }))).toStrictEqual({
      enable_thinking: true,
      thinking_budget: 512,
    });
    const tool = { type: "function", function: { name: "read" } };
    expect(capture(overridePayload({ tool_choice: tool }))).toStrictEqual({
      enable_thinking: false,
      tool_choice: tool,
    });
  });

  it("strips DeepSeek V4 replay reasoning when Token Plan thinking is off", () => {
    const captured = captureProviderPayload(tokenPlanModel("deepseek-v4-pro"), "off", {
      messages: [
        { role: "assistant", content: "earlier answer", reasoning_content: "earlier reasoning" },
      ],
      thinking: { type: "disabled" },
      reasoning_effort: "max",
    });

    expect(captured).toStrictEqual({
      messages: [{ role: "assistant", content: "earlier answer" }],
      enable_thinking: false,
    });
  });

  it.each(["deepseek-v4-pro", "glm-5", "glm-5.1", "glm-5.2"])(
    "keeps %s thinking binary when the model disallows scalar effort",
    async (id) => {
      for (const compat of [
        { supportsReasoningEffort: false },
        { supportedReasoningEfforts: [] },
      ]) {
        const model = tokenPlanModel(id, { compat });
        const capture = createAsyncPayloadCapture(model, "high", () => ({
          reasoning_effort: "high",
        }));
        const enabled = { enable_thinking: true };
        expect(
          await capture(async (payload) => {
            expect(payload).toEqual(enabled);
            return { reasoning_effort: "max" };
          }),
        ).toEqual(enabled);
        expect(captureProviderPayload(model, "off")).toEqual({ enable_thinking: false });
      }
    },
  );

  it.each([
    ["deepseek-v4-pro", "xhigh", "high"],
    ["glm-5", "high", "low"],
    ["glm-5.1", "xhigh", "high"],
    ["glm-5.2", "high", "max"],
  ] as const)("maps %s effort once across payload hooks", async (id, requested, expected) => {
    const map = { [requested]: expected, [expected]: requested };
    for (const fields of [{ thinkingLevelMap: map }, { compat: { reasoningEffortMap: map } }]) {
      const model = tokenPlanModel(id, fields);
      const capture = createAsyncPayloadCapture(model, requested, () => ({}));
      const mapped = { enable_thinking: true, reasoning_effort: expected };
      expect(
        await capture((payload) => {
          expect(payload).toEqual(mapped);
          return payload;
        }),
      ).toEqual(mapped);
      expect(await capture(async () => ({}))).toEqual(mapped);
    }
  });

  it.each(["deepseek-v4-pro", "glm-5.2"])(
    "keeps an excluded %s level unavailable even with a conflicting effort map",
    (id) => {
      const model = tokenPlanModel(id, {
        thinkingLevelMap: { xhigh: null, max: "max" },
        compat: { reasoningEffortMap: { xhigh: "max" } },
      });
      expect(captureProviderPayload(model, "xhigh")).toEqual({
        enable_thinking: true,
        reasoning_effort: "high",
      });
    },
  );

  it("honors the declared GLM effort ladder and allowed caller replacements", async () => {
    const model = tokenPlanModel("glm-5.2", {
      compat: { supportedReasoningEfforts: ["low", "medium"] },
    });
    const capture = createAsyncPayloadCapture(model, "max", () => ({}));
    expect(
      await capture(async (payload) => {
        expect(payload).toEqual({ enable_thinking: true, reasoning_effort: "medium" });
        return { reasoning_effort: "low" };
      }),
    ).toEqual({ enable_thinking: true, reasoning_effort: "low" });
  });

  it.each(["deepseek-v4-pro", "glm-5.2"])(
    "distinguishes native none from logical off for %s",
    (id) => {
      const model = tokenPlanModel(id, {
        compat: {
          supportedReasoningEfforts: ["none", "high", "max"],
          reasoningEffortMap: { off: "high" },
        },
      });
      expect(captureProviderPayload(model, "high", {}, { reasoningEffort: "none" })).toEqual({
        enable_thinking: false,
      });
      expect(captureProviderPayload(model, "high", {}, { reasoning: "off" })).toEqual({
        enable_thinking: true,
        reasoning_effort: "high",
      });
      const mapped = tokenPlanModel(id, {
        compat: { reasoningEffortMap: { off: "max", none: "low" } },
      });
      expect(captureProviderPayload(mapped, "high", {}, { reasoningEffort: "none" })).toEqual({
        enable_thinking: true,
        reasoning_effort: id === "deepseek-v4-pro" ? "high" : "low",
      });
    },
  );

  it.each(["deepseek-v4-pro", "glm-5.1", "glm-5.2"])(
    "clamps only logical %s levels at a null cap",
    (id) => {
      const model = tokenPlanModel("proxy/alias", { thinkingLevelMap: { max: null } });
      expect(captureProviderPayload(model, "high", {}, { reasoning: "max" }, id)).toEqual({
        enable_thinking: true,
        reasoning_effort: "high",
      });
      const binary = { enable_thinking: true };
      expect(
        captureProviderPayload(
          model,
          "high",
          {},
          {
            reasoningEffort: "max",
            onPayload: (payload) => {
              expect(payload).toEqual(binary);
            },
          },
          id,
        ),
      ).toEqual(binary);
    },
  );

  it.each(["deepseek-v4-pro", "glm-5.2"])(
    "rejects a hook-injected excluded %s effort but keeps authorized wire aliases",
    async (id) => {
      const model = tokenPlanModel(id, { thinkingLevelMap: { xhigh: null, max: "max" } });
      const override = { reasoning_effort: "xhigh" };
      const capture = createAsyncPayloadCapture(model, "high", () => ({}));
      expect(await capture(overridePayload(override).onPayload)).toEqual({ enable_thinking: true });
      expect(await capture(async () => override)).toEqual({ enable_thinking: true });
      const alias = tokenPlanModel(id, { thinkingLevelMap: { xhigh: "max", max: null } });
      expect(captureProviderPayload(alias, "xhigh")).toEqual({
        enable_thinking: true,
        reasoning_effort: "max",
      });
    },
  );

  it.each(["glm-5", "glm-5.1"])(
    "checks %s downgrade targets while preserving mapped aliases",
    async (id) => {
      const model = tokenPlanModel(id, { thinkingLevelMap: { xhigh: null, max: "max" } });
      const capture = createAsyncPayloadCapture(model, "high", () => ({}));
      expect(await capture(async () => ({ reasoning_effort: "max" }))).toEqual({
        enable_thinking: true,
      });
      const mapped = tokenPlanModel(id, { thinkingLevelMap: { high: "xhigh", xhigh: null } });
      expect(captureProviderPayload(mapped, "high")).toEqual({
        enable_thinking: true,
        reasoning_effort: "xhigh",
      });
    },
  );

  it("keeps response options when a disabled alias restores the template after a hook", async () => {
    const model = tokenPlanModel("qwen3.8-flash", {
      compat: {
        thinkingFormat: "qwen-chat-template",
        reasoningEffortMap: { high: "none" },
      },
    });
    const capture = createAsyncPayloadCapture(model, "high", () => ({}));
    const reasoning = { enabled: true, effort: "high", max_tokens: 128, exclude: true };
    const body = await capture(overridePayload({ reasoning }).onPayload);
    expect(body.reasoning).toEqual({ exclude: true });
    expect(body).toHaveProperty("chat_template_kwargs.enable_thinking", false);
    expect(reasoning.effort).toBe("high");
  });

  it("disables a selected Qwen alias even if the chat template receives a different level", () => {
    const model = tokenPlanModel("qwen3.8-flash", {
      compat: {
        thinkingFormat: "qwen-chat-template",
        supportedReasoningEfforts: ["high"],
        reasoningEffortMap: { xhigh: "none" },
      },
    });
    expect(
      captureProviderPayload(
        model,
        "xhigh",
        { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high" } },
        { reasoning: "max" },
      ),
    ).toEqual({
      chat_template_kwargs: { enable_thinking: false, preserve_thinking: true },
    });
  });

  it("keeps DeepSeek's top-level encoding out of chat-template effort checks", async () => {
    const model = tokenPlanModel("deepseek-v4-pro", {
      thinkingLevelMap: { low: "low", high: null },
      compat: { thinkingFormat: "qwen-chat-template", supportedReasoningEfforts: ["low", "high"] },
    });
    const capture = createAsyncPayloadCapture(model, "low", () => ({
      chat_template_kwargs: { reasoning_effort: "low" },
    }));
    expect(
      await capture(async (payload) => {
        expect(payload).toMatchObject({ chat_template_kwargs: { reasoning_effort: "low" } });
        return { chat_template_kwargs: { reasoning_effort: "high" } };
      }),
    ).toEqual({ chat_template_kwargs: { enable_thinking: true, preserve_thinking: true } });
  });

  it("resolves mapped effort against the logical Token Plan model on a physical alias", () => {
    const model = tokenPlanModel("gpt-5.1", { thinkingLevelMap: { high: "max" } });
    expect(captureProviderPayload(model, "high", {}, {}, "glm-5.2")).toEqual({
      enable_thinking: true,
      reasoning_effort: "max",
    });
  });

  it.each(["deepseek-v4-pro", "glm-5.2"])(
    "keeps %s explicit Qwen formats free of top-level effort",
    (id) => {
      const binary = tokenPlanModel(id, { compat: { thinkingFormat: "qwen" } });
      expect(
        captureProviderPayload(binary, "high", {}, overridePayload({ reasoning_effort: "max" })),
      ).toEqual({ enable_thinking: true });
      const template = tokenPlanModel(id, {
        compat: { thinkingFormat: "qwen-chat-template", supportedReasoningEfforts: ["high"] },
      });
      expect(
        captureProviderPayload(template, "high", {
          chat_template_kwargs: { reasoning_effort: "high" },
        }),
      ).toEqual({
        chat_template_kwargs: {
          enable_thinking: true,
          preserve_thinking: true,
          reasoning_effort: "high",
        },
      });
      const disabled = tokenPlanModel(id, {
        compat: { thinkingFormat: "qwen-chat-template", supportsReasoningEffort: false },
      });
      expect(
        captureProviderPayload(
          disabled,
          "high",
          {},
          overridePayload({ chat_template_kwargs: { reasoning_effort: "high" } }),
        ),
      ).toEqual({ chat_template_kwargs: { enable_thinking: true, preserve_thinking: true } });
    },
  );

  it("backfills Kimi thinking tool-call replay", () => {
    const user = { role: "user", content: "continue" };
    const done = { role: "assistant", content: "done" };
    const native = readToolMessage("call_2", "native reasoning");
    const captured = captureProviderPayload(tokenPlanModel("kimi-k2.6"), "high", {
      thinking: { type: "enabled" },
      reasoning_effort: "high",
      tool_choice: "required",
      messages: structuredClone([user, readToolMessage(), native, done]),
    });

    expect(captured).toStrictEqual({
      messages: [user, readToolMessage("call_1", ""), native, done],
      enable_thinking: true,
      tool_choice: "auto",
    });
  });

  it.each([
    ["glm-5.2", { reasoning_effort: "none" }, { reasoning_effort: "none" }],
    ["deepseek-v4-pro", { reasoning_effort: "xhigh" }, { reasoning_effort: "max" }],
    ["qwen3.7-plus", { tool_choice: { type: "none" } }, { tool_choice: "none" }],
  ] as const)(
    "reapplies Token Plan wire constraints after caller hooks for %s",
    (modelId, callerOverride, expected) => {
      const captured = captureProviderPayload(
        tokenPlanModel(modelId),
        "high",
        { messages: [] },
        overridePayload({ enable_thinking: true, ...callerOverride }),
      );

      expect(captured).toStrictEqual({ messages: [], enable_thinking: true, ...expected });
    },
  );

  it("keeps pinned Kimi tool choice by disabling thinking before replay backfill", () => {
    const captured = captureProviderPayload(tokenPlanModel("kimi-k2.6"), "high", {
      messages: [readToolMessage()],
      tool_choice: { type: "function", function: { name: "read" } },
    });

    expect(captured).toStrictEqual({
      messages: [readToolMessage()],
      enable_thinking: false,
      tool_choice: { type: "function", function: { name: "read" } },
    });
  });

  it("leaves non-reasoning legacy custom models untouched", () => {
    const payload = { messages: [], reasoning_effort: "custom", tool_choice: "required" };
    const captured = captureProviderPayload(
      tokenPlanModel("custom-model", { provider: "bailian-token-plan", reasoning: false }),
      "high",
      structuredClone(payload),
    );

    expect(captured).toStrictEqual(payload);
  });

  it("preserves explicit qwen-chat-template transport for bailian-token-plan/qwen3.7-plus", () => {
    const captured = captureProviderPayload(
      tokenPlanModel("qwen3.7-plus", {
        provider: "bailian-token-plan",
        compat: { thinkingFormat: "qwen-chat-template" },
      }),
      "off",
      {
        chat_template_kwargs: { enable_thinking: true },
        enable_thinking: true,
      },
    );

    expect(captured).toStrictEqual({
      chat_template_kwargs: { enable_thinking: false, preserve_thinking: true },
    });
  });

  it("defers explicit non-Qwen legacy thinking formats to the configured transport", () => {
    const baseStreamFn: StreamFn = () => ({}) as ReturnType<StreamFn>;
    const model = createModel("deepseek-v4-pro", { provider: "bailian-token-plan" });

    expect(wrap({ ...model, compat: { thinkingFormat: "deepseek" } }, baseStreamFn, "high")).toBe(
      baseStreamFn,
    );
  });

  it.each([
    ["glm-5", QWEN_TOKEN_PLAN_GLOBAL_BASE_URL, "xhigh"],
    ["glm-5", QWEN_TOKEN_PLAN_CN_BASE_URL, "xhigh"],
    ["glm-5.2", QWEN_TOKEN_PLAN_GLOBAL_BASE_URL, "max"],
    ["glm-5.2", QWEN_TOKEN_PLAN_CN_BASE_URL, "max"],
  ] as const)("preserves %s wire controls with a physical alias on %s", (modelId, baseUrl, max) => {
    const model = tokenPlanModel("proxy/selected-glm", { baseUrl });
    expect(captureProviderPayload(model, "max", {}, {}, modelId)).toStrictEqual({
      enable_thinking: true,
      reasoning_effort: max,
    });
    expect(captureProviderPayload(model, "high", {}, {}, modelId)).toStrictEqual({
      enable_thinking: true,
      reasoning_effort: "high",
    });
    const low = captureProviderPayload(model, "high", {}, { reasoning: "low" }, modelId);
    expect(low).toStrictEqual({
      enable_thinking: true,
      reasoning_effort: "low",
    });
    const off = captureProviderPayload(model, "high", {}, { reasoning: "off" }, modelId);
    expect(off).toStrictEqual({ enable_thinking: false });
    expect(captureProviderPayload(model, undefined, {}, {}, modelId)).toStrictEqual({
      enable_thinking: true,
    });
  });

  it.each(["glm-5", "glm-5.2"])(
    "leaves %s routes without compatible reasoning controls alone",
    (modelId) => {
      expect(wrap(tokenPlanModel(modelId, { api: "anthropic-messages" }))).toBeUndefined();
      const disabled = tokenPlanModel(modelId, { reasoning: false });
      expect(captureProviderPayload(disabled, "high")).toStrictEqual({});
    },
  );

  it("forces GLM tool streaming after caller hooks", () => {
    const tools = [{ type: "function", function: { name: "read", parameters: {} } }];
    const captured = captureProviderPayload(
      tokenPlanModel("glm-5.2"),
      "high",
      { messages: [], tools: structuredClone(tools) },
      overridePayload({ tool_stream: false }),
    );

    expect(captured).toStrictEqual({
      messages: [],
      tools,
      enable_thinking: true,
      reasoning_effort: "high",
      tool_stream: true,
    });
  });

  it("preserves requested thinking when caller hooks replace the glm-5.2 payload", async () => {
    const capture = createAsyncPayloadCapture(tokenPlanModel("glm-5.2"), "max", () => ({
      messages: [{ role: "user", content: "hi" }],
    }));
    const captured = await capture(async () => ({ messages: [] }));

    expect(captured).toStrictEqual({
      messages: [],
      enable_thinking: true,
      reasoning_effort: "max",
    });
  });

  it("uses the runtime reasoning override for glm-5.2 (max)", () => {
    const captured = captureProviderPayload(
      tokenPlanModel("glm-5.2"),
      "max",
      {},
      { reasoning: "medium" },
    );
    expect(captured).toStrictEqual({ enable_thinking: true, reasoning_effort: "medium" });
  });

  it.each([
    ["bailian-token-plan", "glm-5.1", "max", "xhigh"],
    ["bailian-token-plan", "glm-5.2", "off", undefined],
  ] as const)(
    "maps Token Plan GLM reasoning for %s/%s at %s",
    (providerId, modelId, thinkingLevel, expectedEffort) => {
      const messages = [
        { role: "assistant", content: "earlier answer", reasoning_content: "earlier reasoning" },
      ];
      const captured = captureProviderPayload(
        tokenPlanModel(modelId, { provider: providerId }),
        thinkingLevel,
        {
          messages: structuredClone(messages),
          thinking: { type: "enabled" },
          reasoning_effort: "stale",
        },
      );

      expect(captured).toStrictEqual({
        messages,
        enable_thinking: thinkingLevel !== "off",
        ...(expectedEffort ? { reasoning_effort: expectedEffort } : {}),
      });
    },
  );
});
