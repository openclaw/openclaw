import { afterEach, expect, it, vi } from "vitest";
import {
  anthropicEvents,
  createAnthropicResponse,
  userMessage,
} from "../../../packages/ai/src/provider-transport-parity.test-support.js";
import { createAnthropicMessagesTransportStreamFn } from "../../../packages/ai/src/transports/anthropic-transport-stream.js";
import {
  createAnthropicTransportTestHostFixture,
  makeAnthropicTransportModel,
} from "../../../packages/ai/src/transports/anthropic-transport-stream.test-support.js";
import type { CacheRetention, SimpleStreamOptions } from "../../llm/types.js";
import { attachModelProviderRuntimePluginHandle } from "../../plugins/provider-hook-runtime.js";
import { applyExtraParamsToAgent } from "./extra-params.js";

const fixture = createAnthropicTransportTestHostFixture();
fixture.registerHooks();
afterEach(() => vi.unstubAllEnvs());

async function capture(params: {
  preference?: CacheRetention;
  prepared?: Record<string, unknown>;
  late?: SimpleStreamOptions;
  changedRoute?: boolean;
}) {
  const selected = makeAnthropicTransportModel();
  const model = attachModelProviderRuntimePluginHandle(selected, {
    provider: selected.provider,
    modelId: selected.id,
  });
  let body: unknown;
  const intercept: typeof fetch = async (input, init) => {
    body = await new Request(input, init).json();
    return createAnthropicResponse(anthropicEvents);
  };
  fixture.guardedFetchMock.mockImplementation(intercept);
  const transport = vi.fn(createAnthropicMessagesTransportStreamFn());
  const agent = { streamFn: transport };
  applyExtraParamsToAgent(
    agent,
    undefined,
    model.provider,
    model.id,
    undefined,
    undefined,
    undefined,
    undefined,
    model,
    undefined,
    undefined,
    {
      preparedExtraParams: params.prepared ?? {},
      cachePreference: params.preference ? { retention: params.preference } : undefined,
    },
  );
  const stream = await agent.streamFn(
    params.changedRoute ? { ...model, id: "other-model" } : model,
    { systemPrompt: "Stable prefix", messages: [userMessage("hello")] },
    { apiKey: "fixture-key", ...params.late },
  );
  expect((await stream.result()).stopReason).toBe("stop");
  expect(fixture.guardedFetchMock).toHaveBeenCalledOnce();
  return { forwarded: transport.mock.calls[0]?.[2], body };
}

it.each([
  { name: "no preference", input: {}, expected: undefined },
  { name: "profile only", input: { preference: "short" }, expected: "short" },
  {
    name: "changed route",
    input: { preference: "short", changedRoute: true },
    expected: undefined,
  },
  {
    name: "caller default",
    input: { preference: "short", late: { cacheRetentionDefault: "none" } },
    expected: "none",
  },
] as const)("keeps Anthropic retention omitted with $name", async ({ input, expected }) => {
  vi.stubEnv("OPENCLAW_CACHE_RETENTION", "long");
  const { forwarded, body } = await capture(input);
  expect(forwarded).not.toHaveProperty("cacheRetention");
  if (expected === undefined) {
    expect(forwarded).not.toHaveProperty("cacheRetentionDefault");
  } else {
    expect(forwarded).toHaveProperty("cacheRetentionDefault", expected);
  }
  expect(body).toHaveProperty("system.0.cache_control", { type: "ephemeral", ttl: "1h" });
});

it("leaves the default TTL to Anthropic when the environment is unset", async () => {
  vi.stubEnv("OPENCLAW_CACHE_RETENTION", undefined);
  const { forwarded, body } = await capture({ preference: "short" });
  expect(forwarded).not.toHaveProperty("cacheRetention");
  expect(body).toHaveProperty("system.0.cache_control", { type: "ephemeral" });
});

it.each([{ fastMode: false }, { cacheRetention: "short" }])(
  "preserves short Anthropic retention for nonempty prepared params %j",
  async (prepared) => {
    vi.stubEnv("OPENCLAW_CACHE_RETENTION", "long");
    const { forwarded, body } = await capture({ preference: "none", prepared });
    expect(forwarded?.cacheRetention).toBe("short");
    expect(body).toHaveProperty("system.0.cache_control", { type: "ephemeral" });
  },
);

it("keeps a caller's explicit Anthropic opt-out above the profile and environment", async () => {
  vi.stubEnv("OPENCLAW_CACHE_RETENTION", "long");
  const { forwarded, body } = await capture({
    preference: "short",
    late: { cacheRetention: "none" },
  });
  expect(forwarded?.cacheRetention).toBe("none");
  expect(body).toHaveProperty("system.0.text", "Stable prefix");
  expect(body).not.toHaveProperty("system.0.cache_control");
});
