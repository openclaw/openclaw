import { streamSimpleOpenAIResponses } from "@openclaw/ai/internal/openai";
import {
  createAssistantMessageEventStream,
  streamSimple,
  type Model,
} from "openclaw/plugin-sdk/llm";
import { describe, expect, it, vi } from "vitest";
import { OPENAI_API_BASE_URL, OPENAI_CODEX_RESPONSES_BASE_URL } from "./base-url.js";
import { buildOpenAIProvider } from "./openai-provider.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { wrapOpenAIResponsesStream } from "./responses-stream.runtime.js";
import { createOpenAIResponsesTestModel } from "./test-support/responses-model.test-support.js";

const params = vi.hoisted(() => [] as unknown[]);

vi.mock("openai", () => ({
  default: class MockOpenAI {
    chat = {
      completions: {
        create: vi.fn((request: unknown) => {
          params.push(request);
          throw new Error("captured before sending");
        }),
      },
    };
    responses = {
      create: vi.fn((request: unknown) => {
        params.push(request);
        throw new Error("captured before sending");
      }),
    };
  },
}));

describe("Daybreak Responses requests", () => {
  it.each(["gpt-daybreak-blue-latest", "gpt-daybreak-red-latest"])(
    "preserves %s and its advanced efforts through simple Responses requests",
    async (id) => {
      const row = manifest.modelCatalog.providers.openai.models.find((entry) => entry.id === id);
      if (!row) {
        throw new Error("Missing Daybreak catalog row");
      }
      const model: Model<"openai-responses"> = {
        id: row.id,
        name: row.name,
        reasoning: row.reasoning,
        contextWindow: row.contextWindow,
        maxTokens: row.maxTokens,
        compat: row.compat,
        api: "openai-responses",
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        input: ["text"],
        cost: {
          input: row.cost.input,
          output: row.cost.output,
          cacheRead: row.cost.cacheRead,
          cacheWrite: row.cost.cacheWrite,
        },
      };
      for (const fastMode of [
        false,
        true,
        "ultrafast",
        "ULTRAFAST",
        () => "ULTRAFAST",
        () => false,
        () => true,
        () => "ultrafast",
      ] as const) {
        const stream = wrapOpenAIResponsesStream({
          provider: "openai",
          modelId: id,
          model,
          streamFn: streamSimple,
          nativeWebSearchAllowedByToolPolicy: false,
          extraParams: { fastMode },
        });
        const output = await stream(
          model,
          { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
          { apiKey: "synthetic-test-key" },
        );
        await output.result();
        expect(params.at(-1)).toMatchObject({ model: id });
        expect(params.at(-1)).not.toHaveProperty("access_programs");
        const requested = typeof fastMode === "function" ? fastMode() : fastMode;
        if (id === "gpt-daybreak-blue-latest" && requested !== false) {
          expect(params.at(-1)).toHaveProperty("service_tier", "priority");
        } else {
          expect(params.at(-1)).not.toHaveProperty("service_tier");
        }
      }
      for (const reasoning of ["xhigh", "max"] as const) {
        const result = await streamSimpleOpenAIResponses(
          model,
          { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
          { apiKey: "synthetic-test-key", reasoning },
        ).result();
        expect(result.errorMessage).toBe("captured before sending");
        expect(params.at(-1)).toMatchObject({ model: id, reasoning: { effort: reasoning } });
      }
    },
  );
});

it("declares Astra image pricing only for its native Responses routes", () => {
  const provider = buildOpenAIProvider();
  const imageProfile = (
    api: "openai-chatgpt-responses" | "openai-responses",
    baseUrl: string,
    id = "gpt-6-astra",
  ) => {
    const model = {
      ...createOpenAIResponsesTestModel(),
      api,
      baseUrl,
      id,
      name: id,
      input: ["image" as const],
    };
    return provider.normalizeResolvedModel?.({ provider: "openai", modelId: id, model })
      ?.imageTokenProfile;
  };
  expect(imageProfile("openai-chatgpt-responses", OPENAI_CODEX_RESPONSES_BASE_URL)).toBe(
    "openai-astra-patches",
  );
  expect(imageProfile("openai-responses", OPENAI_API_BASE_URL)).toBe("openai-astra-patches");
  expect(imageProfile("openai-responses", "https://proxy.example/v1")).toBeUndefined();
  expect(imageProfile("openai-responses", OPENAI_API_BASE_URL, "gpt-6.2-astra")).toBeUndefined();
});

it("owns replay policy for OpenAI and Codex transports", () => {
  const provider = buildOpenAIProvider();
  const codexProvider = buildOpenAIProvider();

  expect(
    provider.buildReplayPolicy?.({
      provider: "openai",
      modelApi: "openai",
      modelId: "gpt-5.4",
    } as never),
  ).toEqual({
    sanitizeMode: "images-only",
    applyAssistantFirstOrderingFix: false,
    sanitizeToolCallIds: false,
    validateGeminiTurns: false,
    validateAnthropicTurns: false,
  });

  expect(
    provider.buildReplayPolicy?.({
      provider: "openai",
      modelApi: "openai-completions",
      modelId: "gpt-5.4",
    } as never),
  ).toEqual({
    sanitizeMode: "images-only",
    applyAssistantFirstOrderingFix: false,
    sanitizeToolCallIds: true,
    toolCallIdMode: "strict",
    duplicateToolCallIdStyle: "openai",
    validateGeminiTurns: false,
    validateAnthropicTurns: false,
  });

  expect(
    codexProvider.buildReplayPolicy?.({
      provider: "openai",
      modelApi: "openai-chatgpt-responses",
      modelId: "gpt-5.4",
    } as never),
  ).toEqual({
    sanitizeMode: "images-only",
    applyAssistantFirstOrderingFix: false,
    sanitizeToolCallIds: false,
    validateGeminiTurns: false,
    validateAnthropicTurns: false,
    allowSyntheticToolResults: true,
  });
});

describe("configured speed defaults", () => {
  const model: Model<"openai-responses"> = {
    id: "speed-fixture",
    name: "Speed fixture",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    reasoning: false,
    contextWindow: 1_050_000,
    maxTokens: 4096,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };

  it.each([
    { tiers: ["default", "priority"], requested: "ultrafast", expected: "priority" },
    { tiers: ["default"], requested: "ultrafast", expected: "default" },
    { tiers: ["default"], requested: true, expected: "default" },
    { tiers: ["default", "priority"], requested: true, expected: "priority" },
    { tiers: ["default", "ultrafast"], requested: true, expected: "default" },
    { tiers: ["default", "ultrafast"], requested: "ultrafast", expected: "ultrafast" },
  ])(
    "sends $expected for a saved $requested speed on $tiers",
    async ({ tiers, requested, expected }) => {
      const selected = { ...model, compat: { supportedServiceTiers: tiers } };
      const send = wrapOpenAIResponsesStream({
        provider: "openai",
        modelId: selected.id,
        model: selected,
        streamFn: streamSimple,
        nativeWebSearchAllowedByToolPolicy: false,
        extraParams: { fastMode: () => requested },
      });
      const before = params.length;
      await (await send(selected, { messages: [] }, { apiKey: "synthetic-test-key" })).result();
      expect(params.slice(before)).toMatchObject([{ service_tier: expected }]);
    },
  );

  it("refuses an explicit service tier excluded by the selected model", async () => {
    const astra = {
      ...model,
      id: "fast-only-model",
      compat: { supportedServiceTiers: ["default", "priority"] },
    };
    for (const extraParams of [{ serviceTier: "ultrafast" }, { service_tier: "ultrafast" }]) {
      const stream = wrapOpenAIResponsesStream({
        provider: "openai",
        modelId: astra.id,
        model: astra,
        streamFn: streamSimple,
        nativeWebSearchAllowedByToolPolicy: false,
        extraParams,
      });
      const before = params.length;
      const output = await stream(astra, { messages: [] }, { apiKey: "synthetic-test-key" });
      const result = await output.result();
      expect(result.errorMessage).toContain("does not support Ultrafast");
      expect(result.errorType).toBe("invalid_request_error");
      expect(result.errorCode).toBe("unsupported_service_tier");
      expect(params).toHaveLength(before);
    }
  });

  it.each([
    ["gpt-daybreak-blue-latest", ["default"], { serviceTier: "priority" }],
    ["gpt-daybreak-red-latest", ["default", "priority", "ultrafast"], { serviceTier: "priority" }],
    [
      "gpt-daybreak-blue-latest",
      ["default", "priority", "ultrafast"],
      { serviceTier: "ultrafast" },
    ],
  ] as const)(
    "rejects a paid speed outside either the alias or the account ceiling on %s",
    async (id, tiers, extraParams) => {
      const selected = { ...model, id, compat: { supportedServiceTiers: [...tiers] } };
      const before = params.length;
      const send = wrapOpenAIResponsesStream({
        provider: "openai",
        modelId: id,
        model: selected,
        streamFn: streamSimple,
        nativeWebSearchAllowedByToolPolicy: false,
        extraParams,
      });
      const message = await (
        await send(selected, { messages: [] }, { apiKey: "synthetic-test-key" })
      ).result();
      expect(message.errorMessage).toContain("does not support");
      expect(params).toHaveLength(before);
    },
  );

  it("adopts the declared tiers without substituting a paid tier on withdrawal", async () => {
    for (const allowed of [["priority"], ["priority", "ultrafast"], [], ["priority"]]) {
      const selected = {
        ...model,
        id: "future-platform-model",
        compat: { supportedServiceTiers: allowed },
      };
      for (const tier of ["ultrafast", "priority", "default"]) {
        const send = wrapOpenAIResponsesStream({
          provider: "openai",
          modelId: selected.id,
          model: selected,
          streamFn: streamSimple,
          nativeWebSearchAllowedByToolPolicy: false,
          extraParams: { serviceTier: tier },
        });
        const before = params.length;
        const result = await (
          await send(selected, { messages: [] }, { apiKey: "synthetic-test-key" })
        ).result();
        if (tier === "default" || allowed.includes(tier)) {
          expect(params.slice(before)).toMatchObject([{ service_tier: tier }]);
        } else {
          expect(result.errorMessage).toContain("does not support");
          expect(params).toHaveLength(before);
        }
      }
    }
  });

  it("snapshots speed until the current payload finishes, then reads the next preference", async () => {
    let fastMode: boolean | "ultrafast" = "ultrafast";
    const stream = wrapOpenAIResponsesStream({
      provider: "openai",
      modelId: model.id,
      model,
      streamFn: streamSimple,
      nativeWebSearchAllowedByToolPolicy: false,
      extraParams: { serviceTier: "flex", fastMode: () => fastMode },
    });
    const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 0 }] };
    const first = await stream(model, context, {
      apiKey: "synthetic-test-key",
      onPayload: async (payload) => {
        fastMode = false;
        await Promise.resolve();
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          throw new Error("Expected a Responses request object");
        }
        return { ...payload };
      },
    });
    expect((await first.result()).errorMessage).toBe("captured before sending");
    expect(params.at(-1)).toMatchObject({
      service_tier: "ultrafast",
    });
    const next = await stream(model, context, { apiKey: "synthetic-test-key" });
    expect((await next.result()).errorMessage).toBe("captured before sending");
    expect(params.at(-1)).toMatchObject({
      service_tier: "default",
    });
  });

  it.each(["serviceTier", "service_tier"])(
    "preserves inherited %s and lets each explicit speed override its request payload",
    async (key) => {
      for (const tier of ["auto", "default", "flex", "priority", "ultrafast"]) {
        for (const [fastMode, expected] of [
          [undefined, tier],
          [false, "default"],
          [true, "priority"],
          ["ultrafast", "ultrafast"],
        ] as const) {
          const stream = wrapOpenAIResponsesStream({
            provider: "openai",
            modelId: model.id,
            model,
            streamFn: streamSimple,
            nativeWebSearchAllowedByToolPolicy: false,
            extraParams: { [key]: tier, fastMode },
          });
          const output = await stream(
            model,
            { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
            { apiKey: "synthetic-test-key" },
          );
          expect((await output.result()).errorMessage).toBe("captured before sending");
          expect(params.at(-1)).toMatchObject({ model: model.id, service_tier: expected });
        }
      }
    },
  );
});

it.each([
  ["priority", { cyber: "daybreak_blue" }, true],
  ["ultrafast", { cyber: "daybreak_blue" }, "ultrafast"],
  ["priority", { cyber: "daybreak_red" }, undefined],
  ["default", { cyber: "standard" }, undefined],
  ["priority", {}, true],
] as const)(
  "combines %s with %j without substituting the model",
  async (serviceTier, accessPrograms, fastMode) => {
    const row = manifest.modelCatalog.providers.openai.models[0];
    if (!row) {
      throw new Error("Missing synthetic model template");
    }
    const model: Model<"openai-responses"> = {
      name: row.name,
      reasoning: row.reasoning,
      contextWindow: row.contextWindow,
      maxTokens: row.maxTokens,
      compat: row.compat,
      cost: {
        input: row.cost.input,
        output: row.cost.output,
        cacheRead: row.cost.cacheRead,
        cacheWrite: row.cost.cacheWrite,
      },
      id: "gpt-daybreak-fixture-2026-10-01",
      api: "openai-responses",
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      input: ["text"],
    };
    const stream = wrapOpenAIResponsesStream({
      provider: "openai",
      modelId: model.id,
      model,
      streamFn: streamSimple,
      nativeWebSearchAllowedByToolPolicy: false,
      extraParams: { serviceTier, fastMode, accessPrograms },
    });
    const output = await stream(
      model,
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      { apiKey: "synthetic-test-key", reasoning: "max" },
    );
    expect((await output.result()).errorMessage).toBe("captured before sending");
    expect(params.at(-1)).toMatchObject({
      model: "gpt-daybreak-fixture-2026-10-01",
      reasoning: { effort: "max" },
      service_tier: serviceTier,
    });
    expect(params.at(-1)).toHaveProperty("access_programs", accessPrograms);
  },
);

it.each([
  ["openai-completions", "https://api.openai.com/v1"],
  ["openai-responses", "https://proxy.example/v1"],
] as const)("keeps Standard usable on %s at %s without enabling Daybreak", async (api, baseUrl) => {
  const model: Model<typeof api> = {
    id: "standard-fixture",
    name: "Standard fixture",
    api,
    provider: "openai",
    baseUrl,
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 0 }] };
  const options = { apiKey: "synthetic-test-key" };
  for (const cyber of ["standard", "daybreak_blue", "daybreak_red"] as const) {
    const stream = wrapOpenAIResponsesStream({
      provider: "openai",
      modelId: model.id,
      model,
      streamFn: streamSimple,
      nativeWebSearchAllowedByToolPolicy: false,
      extraParams: { accessPrograms: { cyber } },
    });
    const before = params.length;
    if (cyber === "standard") {
      const output = await stream(model, context, options);
      expect((await output.result()).errorMessage).toBe("captured before sending");
      expect(params).toHaveLength(before + 1);
      expect(params.at(-1)).toHaveProperty("model", model.id);
      expect(params.at(-1)).not.toHaveProperty("access_programs");
    } else {
      await expect(async () => await stream(model, context, options)).rejects.toThrow(
        "requires an official OpenAI Platform or ChatGPT Responses endpoint",
      );
      expect(params).toHaveLength(before);
    }
  }
});

it.each([null, { cyber: null }, { cyber: "unknown" }, { cyber: "daybreak_blue", extra: true }])(
  "rejects invalid access-program settings before making a request: %j",
  (accessPrograms) => {
    const before = params.length;
    expect(() =>
      wrapOpenAIResponsesStream({
        provider: "openai",
        modelId: "synthetic-model",
        streamFn: streamSimple,
        nativeWebSearchAllowedByToolPolicy: false,
        extraParams: { accessPrograms },
      }),
    ).toThrow("params.accessPrograms");
    expect(params).toHaveLength(before);
  },
);

it.each(["priority", "ultrafast"])(
  "preserves subscription endpoint and %s alongside Daybreak",
  async (serviceTier) => {
    const model: Model<"openai-chatgpt-responses"> = {
      id: "gpt-6.1-sol",
      name: "Synthetic subscription",
      provider: "openai",
      api: "openai-chatgpt-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      reasoning: true,
      input: ["text"],
      contextWindow: 128000,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const underlying = vi.fn<typeof streamSimple>((_model, _context, options) => {
      void Promise.resolve(
        options?.onPayload?.({ model: model.id, service_tier: serviceTier }, model),
      ).then((request) => params.push(request));
      return createAssistantMessageEventStream();
    });
    const stream = wrapOpenAIResponsesStream({
      provider: "openai",
      modelId: model.id,
      model,
      streamFn: underlying,
      nativeWebSearchAllowedByToolPolicy: false,
      extraParams: { accessPrograms: { cyber: "daybreak_blue" } },
    });
    await stream(model, { messages: [] }, {});
    await vi.waitFor(() =>
      expect(params.at(-1)).toEqual({
        model: model.id,
        service_tier: serviceTier,
        access_programs: { cyber: "daybreak_blue" },
      }),
    );
    expect(underlying.mock.calls[0]?.[0]).toBe(model);
  },
);

it("inlines input_audio as audio_url for official Platform and ChatGPT Responses endpoints only", async () => {
  const wavBlock = {
    type: "input_audio",
    input_audio: { data: "UklGRgQAAABXQVZF", format: "wav" },
  };
  for (const [api, baseUrl, expectedAudio] of [
    [
      "openai-responses",
      "https://api.openai.com/v1",
      { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRgQAAABXQVZF" },
    ],
    [
      "openai-chatgpt-responses",
      "https://chatgpt.com/backend-api/codex",
      { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRgQAAABXQVZF" },
    ],
    ["openai-responses", "https://proxy.example/v1", wavBlock],
    ["openai-chatgpt-responses", "https://proxy.example/v1", wavBlock],
  ] as const) {
    const model: Model<typeof api> = {
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      provider: "openai",
      api,
      baseUrl,
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1_050_000,
      maxTokens: 16384,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const captured: unknown[] = [];
    const underlying = vi.fn<typeof streamSimple>((_model, _context, options) => {
      const payload = {
        model: model.id,
        input: [{ role: "user", content: [wavBlock] }],
      };
      void Promise.resolve(options?.onPayload?.(payload, model)).then((next) =>
        captured.push(next ?? payload),
      );
      return createAssistantMessageEventStream();
    });
    const stream = wrapOpenAIResponsesStream({
      provider: "openai",
      modelId: model.id,
      model,
      streamFn: underlying,
      nativeWebSearchAllowedByToolPolicy: false,
    });
    await stream(model, { messages: [] }, {});
    await vi.waitFor(() =>
      expect(captured.at(-1)).toMatchObject({
        model: model.id,
        input: [{ role: "user", content: [expectedAudio] }],
      }),
    );
  }
});
