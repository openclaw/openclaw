import { ConverseStreamCommand } from "@aws-sdk/client-bedrock-runtime";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "@openclaw/ai/internal/shared";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { Context, Model } from "openclaw/plugin-sdk/llm";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { withEnvAsync } from "openclaw/plugin-sdk/test-env";
import { createZeroUsageFixture } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BedrockOptions } from "./bedrock-options.js";
import {
  bedrockModel,
  checkpoint,
  mockStream,
  replayAssistant,
  runtimeUser,
  userContext,
  wireText,
  wireUser,
} from "./bedrock.test-support.js";
import amazonBedrockPlugin from "./index.js";

type InferenceProfileResult =
  | { models: Array<{ modelArn?: string }> }
  | { stall: (signal: AbortSignal) => void }
  | { error: Error };
const inferenceProfileGetResults: InferenceProfileResult[] = [];
const bedrockClientConfigs: Array<Record<string, unknown>> = [];
const destroyBedrockClient = vi.fn();
const ANTHROPIC_MODEL = "us.anthropic.claude-sonnet-4-6-v1";
const NON_ANTHROPIC_MODEL = "amazon.nova-sonic-v1:0";
const BEDROCK_RUNTIME_CONTEXT = "OpenClaw runtime context:\nTransient context";
const profileArn = (name: string, region = "us-east-1") =>
  `arn:aws:bedrock:${region}:123456789012:application-inference-profile/${name}`;
const APP_INFERENCE_PROFILE_ARN = profileArn("my-claude-profile");
const profileTargets = (...targets: string[]): InferenceProfileResult => ({
  models: targets.map((target) => ({
    modelArn: `arn:aws:bedrock:us-east-1::foundation-model/${target}`,
  })),
});

const sendBedrockCommand = vi.fn(
  async (command: unknown, options?: { abortSignal?: AbortSignal }) => {
    if (command?.constructor?.name === "ListFoundationModelsCommand") {
      return {
        modelSummaries: [
          {
            modelId: NON_ANTHROPIC_MODEL,
            modelName: "Nova Sonic",
            providerName: "Amazon",
            inputModalities: ["TEXT"],
            outputModalities: ["TEXT"],
            responseStreamingSupported: true,
            modelLifecycle: { status: "ACTIVE" },
          },
        ],
      };
    }
    if (command?.constructor?.name === "ListInferenceProfilesCommand") {
      return { inferenceProfileSummaries: [] };
    }
    const next = inferenceProfileGetResults.shift();
    if (next && "error" in next) {
      throw next.error;
    }
    if (next && "stall" in next) {
      const signal = options?.abortSignal;
      if (!signal) {
        throw new Error("expected Bedrock control-plane abort signal");
      }
      next.stall(signal);
      return await new Promise<never>((_resolve, reject) => {
        const rejectFromSignal = () => {
          const reason = signal.reason;
          reject(reason instanceof Error ? reason : new Error("Bedrock request aborted"));
        };
        if (signal.aborted) {
          rejectFromSignal();
        } else {
          signal.addEventListener("abort", rejectFromSignal, { once: true });
        }
      });
    }
    return next ?? profileTargets("anthropic.claude-sonnet-4-6");
  },
);

vi.mock("@aws-sdk/client-bedrock", () => {
  class GetInferenceProfileCommand {
    constructor(readonly input: { inferenceProfileIdentifier: string }) {}
  }
  class ListFoundationModelsCommand {
    constructor(readonly input: Record<string, unknown> = {}) {}
  }
  class ListInferenceProfilesCommand {
    constructor(readonly input: Record<string, unknown> = {}) {}
  }
  class BedrockClient {
    constructor(config: Record<string, unknown> = {}) {
      bedrockClientConfigs.push(config);
    }
    send = sendBedrockCommand;
    destroy = destroyBedrockClient;
  }
  return {
    BedrockClient,
    GetInferenceProfileCommand,
    ListFoundationModelsCommand,
    ListInferenceProfilesCommand,
  };
});

type RegisteredProviderPlugin = Awaited<ReturnType<typeof registerSingleProviderPlugin>>;
function registerWithConfig(
  pluginConfig?: Record<string, unknown>,
): Promise<RegisteredProviderPlugin> {
  return registerSingleProviderPlugin({
    register(api) {
      amazonBedrockPlugin.register({ ...api, pluginConfig });
    },
  });
}
function runtimePluginConfig(config?: Record<string, unknown>): OpenClawConfig {
  return { plugins: { entries: config ? { "amazon-bedrock": { config } } : {} } } as OpenClawConfig;
}
function descriptor(id: string, overrides: Partial<Model> = {}): never {
  return { api: "openai-completions", provider: "amazon-bedrock", id, ...overrides } as never;
}
function cachePayload(
  text = "Hello",
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...overrides,
    system: [wireText("You are helpful.")],
    messages: [wireUser(wireText(text))],
  };
}

async function callStream(
  {
    provider,
    modelId = NON_ANTHROPIC_MODEL,
    model,
    config,
    extraParams,
    thinkingLevel,
    options = {},
    context = { messages: [] },
  }: {
    provider?: RegisteredProviderPlugin;
    modelId?: string;
    model?: Model;
    config?: OpenClawConfig;
    extraParams?: Record<string, unknown>;
    thinkingLevel?: string;
    options?: Record<string, unknown>;
    context?: Context;
  },
  payload?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const streamModel = model ?? descriptor(modelId);
  const registered = provider ?? (await registerWithConfig());
  const wrapped = registered.wrapStreamFn?.({
    provider: "amazon-bedrock",
    modelId,
    model,
    config,
    extraParams,
    thinkingLevel,
    streamFn: (_model: unknown, _context: unknown, opts: Record<string, unknown>) => opts,
  } as never);
  const result = (await wrapped?.(streamModel, context, options)) as unknown as Record<
    string,
    unknown
  >;
  if (payload && typeof result?.onPayload === "function") {
    await (result.onPayload as (p: Record<string, unknown>, model: unknown) => Promise<unknown>)(
      payload,
      streamModel,
    );
    if (Object.keys(payload).length > 0) {
      return { ...result, capturedPayload: payload };
    }
  }
  return result;
}
async function callBedrockConverse(
  extraParams: Record<string, unknown>,
  payload: Record<string, unknown> = {},
  modelId = NON_ANTHROPIC_MODEL,
) {
  return callStream(
    {
      modelId,
      model: descriptor(modelId, { api: "bedrock-converse-stream" }),
      config: runtimePluginConfig(),
      extraParams,
    },
    payload,
  );
}
async function patchProfile(
  payload: Record<string, unknown>,
  {
    modelId = APP_INFERENCE_PROFILE_ARN,
    model = descriptor(modelId),
    options = { cacheRetention: "short" },
    context,
    provider,
  }: {
    modelId?: string;
    model?: Model;
    options?: Record<string, unknown>;
    context?: Context;
    provider?: RegisteredProviderPlugin;
  } = {},
) {
  await callStream({ provider, modelId, model, options, context }, payload);
  return payload;
}
function expectClientRegion(region: string) {
  expect(bedrockClientConfigs).toEqual([
    { region, credentialDefaultProvider: expect.any(Function) },
  ]);
}

describe("amazon-bedrock provider plugin", () => {
  beforeEach(() => {
    inferenceProfileGetResults.length = 0;
    bedrockClientConfigs.length = 0;
    destroyBedrockClient.mockClear();
    sendBedrockCommand.mockClear();
  });
  afterAll(() => {
    vi.doUnmock("@aws-sdk/client-bedrock");
    vi.resetModules();
  });

  it("publishes its stream through the provider lifecycle", async () => {
    const provider = await registerSingleProviderPlugin(amazonBedrockPlugin);
    expect(
      provider.createStreamFn?.({ model: { api: "bedrock-converse-stream" } } as never),
    ).toBeTypeOf("function");
    expect(
      provider.createStreamFn?.({ model: { api: "anthropic-messages" } } as never),
    ).toBeUndefined();
  });

  it("returns raw discovery for the host to merge with materialized config", async () => {
    const provider = await registerWithConfig();
    const configured = { models: [{ id: NON_ANTHROPIC_MODEL, input: ["text", "image"] }] };
    const result = await provider.catalog?.run({
      config: { models: { providers: { "amazon-bedrock": configured } } },
      env: { AWS_PROFILE: "default", AWS_REGION: "us-east-1" } as NodeJS.ProcessEnv,
    } as never);
    if (!result || !("provider" in result)) {
      throw new Error("expected single provider catalog result");
    }
    expect(result.provider.baseUrl).toBe("https://bedrock-runtime.us-east-1.amazonaws.com");
    expect(result.provider.models[0]).toMatchObject({ id: NON_ANTHROPIC_MODEL, input: ["text"] });
  });

  it("normalizes explicit Claude 4.6 rows with native max metadata", async () => {
    const provider = await registerSingleProviderPlugin(amazonBedrockPlugin);
    const modelId = "us.anthropic.claude-opus-4-6-v1";
    const normalize = (model: Model) =>
      provider.normalizeResolvedModel?.({ provider: "amazon-bedrock", modelId, model } as never);
    const normalized = normalize(
      bedrockModel({ id: modelId, name: "Claude Opus 4.6", contextWindow: 1_000_000 }),
    );
    expect(normalized?.thinkingLevelMap).toEqual({ xhigh: null, max: "max" });
    const restricted = normalize({
      ...(normalized as NonNullable<typeof normalized>),
      thinkingLevelMap: { max: null },
    });
    expect(restricted?.thinkingLevelMap).toEqual({ xhigh: null, max: null });
  });

  it("advertises native GPT efforts without overriding an explicit restriction", async () => {
    const provider = await registerSingleProviderPlugin(amazonBedrockPlugin);
    const modelId = "us.openai.gpt-6.2-sol";
    const normalize = (model: Model) =>
      provider.normalizeResolvedModel?.({ provider: "amazon-bedrock", modelId, model } as never);
    expect(normalize(bedrockModel({ id: modelId }))?.thinkingLevelMap).toEqual({
      xhigh: "xhigh",
      max: "max",
    });
    expect(
      normalize(bedrockModel({ id: modelId, thinkingLevelMap: { max: null } }))?.thinkingLevelMap,
    ).toEqual({ xhigh: "xhigh", max: null });
    expect(normalize(bedrockModel({ id: modelId, reasoning: false }))).toBeUndefined();
  });

  it("keeps unsupported provider routes disabled with the runtime cache override", async () => {
    await withEnvAsync({ AWS_BEDROCK_FORCE_CACHE: "1" }, async () => {
      expect(await callStream({})).toMatchObject({ cacheRetention: "none" });
    });
  });

  it("omits temperature for canonical Bedrock Opus aliases", async () => {
    const modelId = "production-claude";
    const result = await callStream({
      modelId,
      model: descriptor(modelId, {
        api: "bedrock-converse-stream",
        params: { canonicalModelId: "claude-opus-4-8" },
      }),
      options: { temperature: 0.2, maxTokens: 10 },
    });
    expect(result).toMatchObject({ maxTokens: 10 });
    expect(result).not.toHaveProperty("temperature");
    expect(result).not.toHaveProperty("cacheRetention", "none");
  });

  it.each(["claude-haiku-5-5", "claude-sonnet-5", "claude-opus-6"])(
    "omits temperature for %s, which the shared Claude contract runs on default sampling",
    async (canonicalModelId) => {
      const modelId = "production-claude";
      const result = await callStream({
        modelId,
        model: descriptor(modelId, {
          api: "bedrock-converse-stream",
          params: { canonicalModelId },
        }),
        options: { temperature: 0.2, maxTokens: 10 },
      });
      expect(result).not.toHaveProperty("temperature");
    },
  );

  it("uses plugin discovery region when provider URLs do not encode one", async () => {
    const result = await callStream({
      model: descriptor(NON_ANTHROPIC_MODEL, {
        api: "bedrock-converse-stream",
        baseUrl: "https://bedrock-runtime.internal.example",
      }),
      config: runtimePluginConfig({ discovery: { region: "eu-central-1" } }),
    });
    expect(result).toMatchObject({ region: "eu-central-1" });
  });

  it("preserves Bedrock Opus 4.6 max thinking in the final payload", async () => {
    const modelId = "us.anthropic.claude-opus-4-6-v1";
    const payload = {
      additionalModelRequestFields: {
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
      },
    };
    await callStream(
      {
        modelId,
        thinkingLevel: "max",
        options: { reasoning: "high" },
        model: descriptor(modelId, { api: "bedrock-converse-stream" }),
      },
      payload,
    );
    expect(payload.additionalModelRequestFields).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
    });
  });

  it("classifies nested Bedrock deprecated-temperature validation as format failover", async () => {
    const provider = await registerSingleProviderPlugin(amazonBedrockPlugin);
    expect(
      provider.classifyFailoverReason?.({
        provider: "amazon-bedrock",
        modelId: "us.anthropic.claude-opus-4-7",
        errorMessage:
          'ValidationException: The model returned the following errors: {"type":"error","error":{"type":"invalid_request_error","message":"`temperature` is deprecated for this model."}}',
      } as never),
    ).toBe("format");
  });

  it.each([
    {
      anthropic: true,
      guardrail: {
        guardrailIdentifier: "guardrail-anthropic",
        guardrailVersion: "2",
        streamProcessingMode: "async",
        trace: "disabled",
      },
    },
    {
      anthropic: false,
      guardrail: { guardrailIdentifier: "guardrail-nova", guardrailVersion: "3" },
    },
  ])("injects guardrails with Anthropic=$anthropic", async ({ guardrail, anthropic }) => {
    const result = await callStream(
      {
        provider: await registerWithConfig({ guardrail }),
        modelId: anthropic ? ANTHROPIC_MODEL : NON_ANTHROPIC_MODEL,
      },
      {},
    );
    expect(result.capturedPayload).toEqual({ guardrailConfig: guardrail });
    if (anthropic) {
      expect(result).not.toHaveProperty("cacheRetention", "none");
    } else {
      expect(result).toMatchObject({ cacheRetention: "none" });
    }
  });

  it.each([false, true])(
    "uses current guardrail config after changing startup enabled=%s",
    async (startupEnabled) => {
      const guardrail = { guardrailIdentifier: "configured-guardrail", guardrailVersion: "7" };
      const result = await callStream(
        {
          provider: await registerWithConfig(startupEnabled ? { guardrail } : undefined),
          config: runtimePluginConfig(startupEnabled ? undefined : { guardrail }),
        },
        {},
      );
      expect(result.capturedPayload).toEqual(
        startupEnabled ? undefined : { guardrailConfig: guardrail },
      );
      expect(result).toMatchObject({ cacheRetention: "none" });
    },
  );

  it.each([
    [{ serviceTier: " PRIORITY ", service_tier: "flex" }, {}, "priority"],
    [{ serviceTier: null, service_tier: " FLEX " }, {}, "flex"],
    [{ serviceTier: 42 }, {}, undefined],
    [{ serviceTier: "not-a-tier" }, {}, undefined],
    [{ serviceTier: "priority" }, { serviceTier: { type: "reserved" } }, "reserved"],
  ] as const)(
    "preserves tier input precedence and authored payloads: %j",
    async (params, payload, expected) => {
      const result = await callBedrockConverse(params, { ...payload });
      expect(result.capturedPayload).toEqual(
        expected ? { serviceTier: { type: expected } } : undefined,
      );
      if (!expected) {
        expect(result).not.toHaveProperty("capturedPayload");
      }
    },
  );

  it.each(["fable", "opus", "sonnet"])(
    "omits unsupported service tiers for Claude %s 5",
    async (family) => {
      expect(
        await callBedrockConverse({ serviceTier: "flex" }, {}, `us.anthropic.claude-${family}-5`),
      ).not.toHaveProperty("capturedPayload");
    },
  );

  it("defaults to short cache retention when not explicitly set", async () => {
    const payload = await patchProfile(cachePayload(), { options: {} });
    expect(payload.system).toEqual([wireText("You are helpful."), checkpoint]);
  });

  it("keeps opaque-profile fallback checkpoints before dynamic system context and out of transient history", async () => {
    const payload = {
      system: [wireText("Stable workspace"), wireText("Dynamic suffix")],
      messages: [wireUser(wireText(BEDROCK_RUNTIME_CONTEXT))],
    };
    await patchProfile(payload, {
      options: { cacheRetention: "long" },
      context: {
        systemPrompt: `Stable workspace${SYSTEM_PROMPT_CACHE_BOUNDARY}Dynamic suffix`,
        messages: [runtimeUser(BEDROCK_RUNTIME_CONTEXT, 0)],
      },
    });
    expect(payload.system).toEqual([
      wireText("Stable workspace"),
      { cachePoint: { type: "default", ttl: "1h" } },
      wireText("Dynamic suffix"),
    ]);
    expect(payload.messages[0]?.content).toEqual([wireText(BEDROCK_RUNTIME_CONTEXT)]);
  });

  it("leaves canonical-profile runtime checkpoints unchanged", async () => {
    const payload = {
      system: [wireText("Stable workspace"), checkpoint, wireText("Dynamic suffix")],
      messages: [
        wireUser(wireText("Stable request"), checkpoint),
        wireUser(wireText(BEDROCK_RUNTIME_CONTEXT)),
      ],
    };
    const expected = structuredClone(payload);
    await patchProfile(payload, {
      model: bedrockModel({
        id: APP_INFERENCE_PROFILE_ARN,
        params: { canonicalModelId: "claude-haiku-4-5" },
      }),
      context: {
        messages: [
          { role: "user", content: "Stable request", timestamp: 0 },
          runtimeUser(BEDROCK_RUNTIME_CONTEXT, 1),
        ],
      },
    });
    expect(payload).toEqual(expected);
  });

  it("keeps the latest two user checkpoints across a large new content batch", async () => {
    const payload = {
      system: [wireText("You are helpful.")],
      messages: [
        wireUser(wireText("First question")),
        { role: "assistant", content: [wireText("Answer")] },
        wireUser(...Array.from({ length: 21 }, (_, index) => wireText(`Follow-up ${index}`))),
      ],
    };
    await patchProfile(payload);
    expect(payload.messages[0]?.content).toEqual([wireText("First question"), checkpoint]);
    expect(payload.messages[1]?.content).toHaveLength(1);
    expect(payload.messages[2]?.content).toHaveLength(22);
    expect(payload.messages[2]?.content.at(-1)).toEqual(checkpoint);
  });

  it("resolves retention per request for an opaque profile with distinct long-cache targets", async () => {
    const modelId = profileArn("cache-ttl-shared");
    inferenceProfileGetResults.push(
      profileTargets("anthropic.claude-fable-5", "anthropic.claude-opus-4-8"),
    );
    const longPoint = { cachePoint: { type: "default", ttl: "1h" } };
    await withEnvAsync({ OPENCLAW_CACHE_RETENTION: "long" }, async () => {
      for (const [options, points] of [
        [{}, [longPoint]],
        [{ cacheRetention: "short" }, [checkpoint]],
        [{ cacheRetention: "none" }, []],
      ] as const) {
        const payload = await patchProfile(cachePayload(), {
          modelId,
          model: descriptor(modelId, { api: "bedrock-converse-stream" }),
          options,
        });
        expect(payload.system).toEqual([wireText("You are helpful."), ...points]);
        expect(payload.messages).toEqual([wireUser(wireText("Hello"), ...points)]);
      }
    });
    expect(sendBedrockCommand).toHaveBeenCalledTimes(1);
  });

  it("uses the shortest supported cache TTL for mixed opaque targets", async () => {
    inferenceProfileGetResults.push(
      profileTargets("anthropic.claude-sonnet-4-6", "anthropic.claude-3-7-sonnet-20250219-v1:0"),
    );
    const payload = await patchProfile(cachePayload(), {
      modelId: profileArn("cache-ttl-mixed"),
      options: { cacheRetention: "long" },
    });
    expect(payload.system).toEqual([wireText("You are helpful."), checkpoint]);
    expect(payload.messages).toEqual([wireUser(wireText("Hello"), checkpoint)]);
    expectClientRegion("us-east-1");
    expect(destroyBedrockClient).toHaveBeenCalledTimes(1);
  });

  it("omits temperature after resolving an unnamed opaque profile", async () => {
    inferenceProfileGetResults.push({
      models: [
        { modelArn: "arn:aws:bedrock:us-west-2::foundation-model/anthropic.claude-opus-4.7-v1:0" },
      ],
    });
    const payload = await patchProfile(
      cachePayload("Hello", { inferenceConfig: { temperature: 0.3, maxTokens: 10 } }),
      {
        modelId: profileArn("opus-temperature-unnamed", "us-west-2"),
        options: { temperature: 0.3, maxTokens: 10, cacheRetention: "none" },
      },
    );
    expect(payload.inferenceConfig).toEqual({ maxTokens: 10 });
    expectClientRegion("us-west-2");
  });

  describe("application profile sampling", () => {
    const nova = "amazon.nova-pro-v1:0";
    const claude = "anthropic.claude-sonnet-4-6";
    const grok = "xai.grok-4.6";

    async function captureProfile(
      model: Model<"bedrock-converse-stream">,
      options: BedrockOptions,
      context: Context = userContext(),
    ) {
      const provider = await registerWithConfig();
      const streamContext = { provider: "amazon-bedrock", modelId: model.id, model };
      const wrapped = provider.wrapStreamFn?.({
        ...streamContext,
        streamFn: provider.createStreamFn?.(streamContext) ?? undefined,
      });
      if (!wrapped) {
        throw new Error("expected a wrapped Bedrock profile stream");
      }
      const send = mockStream();
      try {
        const stream = await wrapped(model, context, { temperature: 0.3, ...options });
        await stream.result();
        const command = send.mock.calls[0]?.[0];
        if (!(command instanceof ConverseStreamCommand)) {
          throw new Error("expected ConverseStreamCommand");
        }
        return command.input;
      } finally {
        send.mockRestore();
      }
    }

    it.each(["Nova deployment", "Nova replacement for Claude"])(
      "adds topP before the caller hook for %s",
      async (name) => {
        inferenceProfileGetResults.push(profileTargets(nova));
        const model = bedrockModel({ id: profileArn(name.replaceAll(" ", "-")), name });
        const onPayload = vi.fn((payload: unknown) => {
          expect(payload).toHaveProperty("inferenceConfig.topP", 0.4);
        });
        const input = await captureProfile(model, { topP: 0.4, onPayload });
        expect(onPayload).toHaveBeenCalledOnce();
        expect(input.inferenceConfig).toEqual({ temperature: 0.3, topP: 0.4 });
        expect(sendBedrockCommand).toHaveBeenCalledOnce();
      },
    );

    it.each([
      ["claude", profileTargets(claude)],
      ["gpt-5-6", profileTargets("openai.gpt-5.6-sol")],
      ["grok", profileTargets(grok)],
      ["mixed", profileTargets(nova, claude)],
      ["no-targets", profileTargets()],
      ["missing-arn", { models: [{}] }],
      ["lookup-failure", { error: new Error("profile lookup failed") }],
    ] satisfies [string, InferenceProfileResult][])(
      "omits topP and keeps temperature for %s",
      async (name, targets) => {
        inferenceProfileGetResults.push(targets);
        const input = await captureProfile(bedrockModel({ id: profileArn(name) }), { topP: 0.4 });
        expect(input.inferenceConfig).toEqual({ temperature: 0.3 });
        expect(sendBedrockCommand).toHaveBeenCalled();
      },
    );

    it("omits an out-of-range topP after resolving a Nova profile", async () => {
      inferenceProfileGetResults.push(profileTargets(nova));
      const input = await captureProfile(bedrockModel({ id: profileArn("nova-range") }), {
        topP: 1.2,
      });
      expect(input.inferenceConfig).toEqual({ temperature: 0.3 });
      expect(sendBedrockCommand).toHaveBeenCalledOnce();
    });

    it("omits topP on the path that skips profile identity resolution", async () => {
      const input = await captureProfile(
        bedrockModel({
          id: profileArn("canonical-profile"),
          params: { canonicalModelId: "claude-sonnet-4-6" },
        }),
        { topP: 0.4 },
      );
      expect(input.inferenceConfig).toEqual({ temperature: 0.3 });
      expect(sendBedrockCommand).not.toHaveBeenCalled();
    });

    it.each<[string, string | null, string | undefined, boolean, number | undefined]>([
      ["qwen", "qwen.qwen3-32b-v1:0", undefined, true, 0.4],
      ["gpt-oss", "openai.gpt-oss-120b-1:0", undefined, false, 0.4],
      ["kimi", "moonshotai.kimi-k3.1", undefined, true, undefined],
      ["denied", null, undefined, false, undefined],
      ["denied-qwen", null, "qwen.qwen3-32b-v1:0", true, undefined],
      ["claude-qwen", "qwen.qwen3-32b-v1:0", "claude-sonnet-4-6", true, undefined],
      ["claude-denied", null, "claude-sonnet-4-6", false, undefined],
    ])(
      "shares one lookup between topP and unsigned reasoning for %s",
      async (name, target, canonicalModelId, replaysReasoning, topP) => {
        inferenceProfileGetResults.push(
          target ? profileTargets(target) : { error: new Error("AccessDeniedException") },
        );
        const id = profileArn(`shared-${name}`);
        const input = await captureProfile(
          bedrockModel({ id, params: { canonicalModelId } }),
          { topP: 0.4 },
          {
            messages: [
              {
                ...replayAssistant(id, [
                  { type: "thinking" as const, thinking: "private notes" },
                  { type: "text" as const, text: "visible" },
                ]),
                usage: createZeroUsageFixture(),
                stopReason: "stop",
                timestamp: 0,
              },
              ...userContext().messages,
            ],
          },
        );
        expect(input.messages?.[0]?.content).toEqual([
          ...(replaysReasoning
            ? [{ reasoningContent: { reasoningText: { text: "private notes" } } }]
            : []),
          wireText("visible"),
        ]);
        expect(input.inferenceConfig).toEqual({ temperature: 0.3, ...(topP && { topP }) });
        expect(sendBedrockCommand).toHaveBeenCalledOnce();
      },
    );

    it("keeps the Grok profile payload unchanged when prompt caching is forced", async () => {
      await withEnvAsync({ AWS_BEDROCK_FORCE_CACHE: "1" }, async () => {
        inferenceProfileGetResults.push(profileTargets(grok));
        const model = bedrockModel({ id: profileArn("grok-forced-cache") });
        const expected = await captureProfile(model, {});
        const input = await captureProfile(model, { topP: 0.4 });
        expect(input).toEqual(expected);
        expect(input.inferenceConfig).toEqual({ temperature: 0.3 });
      });
    });
  });

  it("stamps an opaque profile's backing Claude model instead of reading its name", async () => {
    inferenceProfileGetResults.push(profileTargets("anthropic.claude-opus-5-5-v1:0"));
    const provider = await registerWithConfig();
    const modelId = profileArn("named-opus-5");
    let streamed: Model | undefined;
    await provider.wrapStreamFn?.({
      provider: "amazon-bedrock",
      modelId,
      model: descriptor(modelId, { name: "Claude Opus 5 prod" }),
      streamFn: (model: Model) => {
        streamed = model;
        return {} as never;
      },
    } as never)?.(descriptor(modelId, { name: "Claude Opus 5 prod" }), {} as Context, {});
    expect(streamed?.params).toEqual({ canonicalModelId: "claude-opus-5-5-v1:0" });
    expect(
      provider.resolveThinkingProfile?.({ modelId, params: streamed?.params } as never),
    ).toEqual(
      provider.resolveThinkingProfile?.({ modelId: "anthropic.claude-opus-5-5-v1:0" } as never),
    );
  });

  it("falls back to the profile name when the backing model lookup is denied", async () => {
    inferenceProfileGetResults.push({ error: new Error("AccessDeniedException") });
    const provider = await registerWithConfig();
    const modelId = profileArn("denied-fable");
    let streamed: Model | undefined;
    await provider.wrapStreamFn?.({
      provider: "amazon-bedrock",
      modelId,
      model: descriptor(modelId, { name: "US Claude Fable 5.1" }),
      streamFn: (model: Model) => {
        streamed = model;
        return {} as never;
      },
    } as never)?.(descriptor(modelId, { name: "US Claude Fable 5.1" }), {} as Context, {});
    expect(streamed?.params).toEqual({ canonicalModelId: "claude-fable-5-1" });
  });

  const kimi = "moonshotai.kimi-k3.1";
  const gptOss = "openai.gpt-oss-120b-1:0";
  const claude = "anthropic.claude-sonnet-4-6";
  const denied = null;
  const marker = "reasoning_content";
  const native = { reasoningContent: { reasoningText: { text: "private notes" } } };
  const signed = {
    reasoningContent: { reasoningText: { text: "private notes", signature: "sig" } },
  };
  let replayProfileCount = 0;
  async function captureReplay(
    provider: Awaited<ReturnType<typeof registerWithConfig>>,
    model: ReturnType<typeof bedrockModel>,
    authorId: string,
    thinkingSignature: string,
  ) {
    let messages: { content?: unknown }[] | undefined;
    const stream = await provider.wrapStreamFn?.({
      provider: "amazon-bedrock",
      modelId: model.id,
      model,
      streamFn: provider.createStreamFn?.({ model } as never),
    } as never)?.(
      model,
      {
        messages: [
          {
            ...replayAssistant(authorId, [
              { type: "thinking", thinking: "private notes", thinkingSignature },
              { type: "text", text: "visible" },
            ]),
            stopReason: "stop",
            timestamp: 0,
          },
        ],
      } as never,
      {
        onPayload: (payload) => {
          messages = (payload as { messages: typeof messages }).messages;
          throw new Error("captured");
        },
      },
    );
    await stream?.result();
    return messages;
  }

  const names = ["Production deployment", "Claude migration backup", "US Claude Fable 5.1"];
  it.each<[string[] | null, string, string | undefined, unknown[]]>([
    [[gptOss], "", undefined, []],
    [["amazon.nova-pro-v1:0"], "", undefined, []],
    [["deepseek.r1-v1:0"], "", undefined, []],
    [[kimi, gptOss], "", undefined, []],
    [[kimi, claude], "", undefined, []],
    [[kimi], "", undefined, [native]],
    [[kimi], marker, undefined, [native]],
    [[claude], "sig", undefined, [signed]],
    [[claude], "", undefined, [wireText("private notes")]],
    [[claude], marker, undefined, []],
    [denied, "", undefined, []],
    [denied, marker, undefined, []],
    [denied, "sig", undefined, [signed]],
    [denied, "", kimi, [native]],
    [[gptOss], "", kimi, []],
    [[claude], "", "claude-opus-4-8", [wireText("private notes")]],
    [[gptOss], "", "claude-opus-4-8", []],
    [denied, "", "claude-opus-4-8", []],
    [denied, "sig", "claude-opus-4-8", [signed]],
  ])(
    "replays reasoning for backing %j, signature %j, configured %s under any name",
    async (backing, thinkingSignature, canonicalModelId, expected) => {
      const provider = await registerWithConfig();
      for (const name of names) {
        inferenceProfileGetResults.length = 0;
        inferenceProfileGetResults.push(
          backing ? profileTargets(...backing) : { error: new Error("AccessDeniedException") },
        );
        const modelId = profileArn(`replay-${replayProfileCount++}`);
        const model = bedrockModel({ id: modelId, name, params: { canonicalModelId } });
        const messages = await captureReplay(provider, model, modelId, thinkingSignature);
        expect(messages?.[0]?.content, name).toEqual([...expected, wireText("visible")]);
        const skipsLookup = canonicalModelId?.startsWith("claude-") && thinkingSignature;
        expect(inferenceProfileGetResults).toHaveLength(skipsLookup ? 1 : 0);
      }
    },
  );

  it.each([
    { canonicalModelId: "claude-sonnet-4", authorId: undefined, lookups: 1 },
    { canonicalModelId: "claude-opus-4-8", authorId: undefined, lookups: 1 },
    { canonicalModelId: "claude-opus-4-8", authorId: kimi, lookups: 0 },
  ])(
    "makes $lookups denied lookups for $canonicalModelId with thinking from $authorId",
    async ({ canonicalModelId, authorId, lookups }) => {
      inferenceProfileGetResults.push(
        { error: new Error("AccessDeniedException") },
        { error: new Error("AccessDeniedException") },
      );
      const id = profileArn(`replay-${replayProfileCount++}`);
      const model = bedrockModel({ id, params: { canonicalModelId } });
      const messages = await captureReplay(await registerWithConfig(), model, authorId ?? id, "");
      expect(messages?.[0]?.content).toEqual(
        authorId ? [wireText("private notes"), wireText("visible")] : [wireText("visible")],
      );
      expect(inferenceProfileGetResults).toHaveLength(2 - lookups);
    },
  );

  it("keeps an unparsed profile name out of the fallback identity", async () => {
    inferenceProfileGetResults.push({ error: new Error("AccessDeniedException") });
    const provider = await registerWithConfig();
    const modelId = profileArn("denied-production");
    const model = descriptor(modelId, { name: "Claude Production Opus 4.8" });
    let streamed: Model | undefined;
    await provider.wrapStreamFn?.({
      provider: "amazon-bedrock",
      modelId,
      model,
      streamFn: (next: Model) => {
        streamed = next;
        return {} as never;
      },
    } as never)?.(model, {} as Context, {});
    expect(streamed?.params).toBeUndefined();
  });

  it("keeps opaque profile caching disabled when a target is not Claude", async () => {
    inferenceProfileGetResults.push(
      profileTargets("anthropic.claude-sonnet-4-6-20250514-v1:0", "amazon.nova-pro-v1:0"),
    );
    const payload = await patchProfile(cachePayload(), { modelId: profileArn("opaque-nova") });
    expect(payload.system).toEqual([wireText("You are helpful.")]);
    expect(payload.messages).toEqual([wireUser(wireText("Hello"))]);
  });

  it("times out stalled profile lookup, destroys its client, and retries next request", async () => {
    vi.useFakeTimers();
    try {
      const modelId = profileArn("timeout-retry");
      const firstStarted = createDeferred<AbortSignal>();
      inferenceProfileGetResults.push(
        { stall: firstStarted.resolve },
        profileTargets("anthropic.claude-sonnet-4-6-20250514-v1:0"),
      );
      const provider = await registerWithConfig();
      const firstPayload = cachePayload();
      const firstRequest = patchProfile(firstPayload, { provider, modelId });
      const firstSignal = await firstStarted.promise;
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(firstRequest).resolves.toBe(firstPayload);
      expect(firstSignal.aborted).toBe(true);
      expect(firstSignal.reason).toMatchObject({ name: "TimeoutError" });
      expect(firstPayload.system).toEqual([wireText("You are helpful.")]);
      expect(destroyBedrockClient).toHaveBeenCalledTimes(1);
      const secondPayload = await patchProfile(cachePayload("Hello again"), { provider, modelId });
      expect(secondPayload.system).toEqual([wireText("You are helpful."), checkpoint]);
      expect(sendBedrockCommand).toHaveBeenCalledTimes(2);
      expect(destroyBedrockClient).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves caller cancellation across both profile lookup paths", async () => {
    for (const name of ["opaque-abort", "claude-abort"]) {
      const started = createDeferred<AbortSignal>();
      inferenceProfileGetResults.push({ stall: started.resolve });
      const controller = new AbortController();
      const reason = new Error(`caller cancelled ${name}`);
      const request = patchProfile(
        cachePayload("Hello", { inferenceConfig: { temperature: 0.3 } }),
        {
          modelId: profileArn(name),
          options: { cacheRetention: "short", temperature: 0.3, signal: controller.signal },
        },
      );
      await started.promise;
      controller.abort(reason);
      await expect(request).rejects.toBe(reason);
    }
    expect(sendBedrockCommand).toHaveBeenCalledTimes(2);
    expect(destroyBedrockClient).toHaveBeenCalledTimes(2);
  });
});
