import { afterEach, expect, it, vi } from "vitest";
import { resolveBedrockCacheRetention, type BedrockOptions } from "./bedrock-options.js";
import {
  bedrockModel,
  capturePayload,
  checkpoint,
  mockStream,
  userContext,
  wireText,
} from "./bedrock.test-support.js";
import { createConverseStreamFn } from "./stream.runtime.js";

vi.mock("./model-profiles/claude.generated.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-profiles/claude.generated.js")>()),
  AMAZON_BEDROCK_CLAUDE_CACHE_RETENTION: "long",
}));

const model = bedrockModel({ id: "anthropic.claude-sonnet-5" });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("uses a changed native Claude fallback below a selected preference", async () => {
  vi.stubEnv("OPENCLAW_CACHE_RETENTION", undefined);
  const native = await capturePayload(model, userContext());
  expect(native.messages?.[0]?.content).toEqual([
    wireText("Hello"),
    { cachePoint: { type: "default", ttl: "1h" } },
  ]);
  const selected = await capturePayload(model, userContext(), { cacheRetentionDefault: "short" });
  expect(selected.messages?.[0]?.content).toEqual([wireText("Hello"), checkpoint]);
  const alias = bedrockModel({ id: "deployment", params: { canonicalModelId: "claude-sonnet-5" } });
  const indirect = await capturePayload(alias, userContext());
  expect(indirect.messages?.[0]?.content).toEqual([wireText("Hello"), checkpoint]);
});

it.each([
  { id: model.id, params: { canonicalModelId: "" } },
  { id: model.id, params: { canonicalModelId: "claude-sonnet-5-v1preview" } },
  { id: "anthropic.claude-sonnet-5-v123abc" },
])("keeps unsupported identities on the existing native fallback %j", async (route) => {
  vi.stubEnv("OPENCLAW_CACHE_RETENTION", undefined);
  const target = bedrockModel({ ...route, name: "Claude Sonnet 5" });
  const payload = await capturePayload(target, userContext(), { cacheRetentionDefault: "none" });
  expect(payload.modelId).toBe(target.id);
  expect(payload.messages?.[0]?.content).toEqual([wireText("Hello"), checkpoint]);
});

it("leaves other APIs on their existing fallback", () => {
  vi.stubEnv("OPENCLAW_CACHE_RETENTION", undefined);
  const other = { ...model, api: "openai-completions" as const };
  expect(resolveBedrockCacheRetention("claude", { cacheRetentionDefault: "none" }, other)).toBe(
    "short",
  );
});

it("keeps both generated and prepared Claude preferences off Converse proxies", async () => {
  vi.stubEnv("OPENCLAW_CACHE_RETENTION", undefined);
  const send = mockStream();
  const stream = createConverseStreamFn(async () => ({
    endpoint: "https://converse.example.invalid",
    apiKey: "fixture",
    send: async () => {
      throw new Error("Unexpected network request");
    },
  }));
  const result = await stream(model, userContext(), { cacheRetentionDefault: "none" });
  await result.result();
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    input: { messages: [{ content: [wireText("Hello"), checkpoint] }] },
  });
});

it("omits topP for an application profile on a Converse proxy", async () => {
  const profile = bedrockModel({
    id: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/nova-profile",
    params: { canonicalModelId: "amazon.nova-pro-v1:0" },
  });
  const send = mockStream();
  const stream = createConverseStreamFn(async () => ({
    endpoint: "https://converse.example.invalid",
    apiKey: "fixture",
    send: async () => {
      throw new Error("Unexpected network request");
    },
  }));
  const options: BedrockOptions = { temperature: 0.3, topP: 0.4 };
  const result = await stream(profile, userContext(), options);
  await result.result();
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    input: { modelId: profile.id, inferenceConfig: { temperature: 0.3 } },
  });
  expect(send.mock.calls[0]?.[0]).not.toHaveProperty("input.inferenceConfig.topP");
});
