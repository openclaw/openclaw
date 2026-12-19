import { responsesServiceTierObserver } from "@openclaw/ai/internal/openai";
import { createAssistantMessageEventStream, type StreamFn } from "@openclaw/llm-core";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { createOpenAIResponsesTransportStreamFn } from "../../../../packages/ai/src/transports/openai-responses-client.js";
import { makeProviderModelFixture } from "../../../agents/test-helpers/provider-model-fixture.js";
import type { ProviderPlugin } from "../../../plugins/types.js";
import { loadBundledPluginFacade } from "../../../test-utils/bundled-plugin-public-surface.js";
import { createOpenAIServiceTierObservationWrapper } from "./openai-service-tier-observation.js";
import { createOpenAIFastModeWrapper } from "./openai.js";

const log = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  isEnabled: () => false,
}));
// mock-isolation: Capture records without opening process-global file/console sinks.
vi.mock("../../../logging/subsystem.js", () => ({ createSubsystemLogger: () => log }));
const provider = vi.hoisted(() => ({
  tiers: [] as unknown[],
  rejectUltrafast: true,
  responseTier: undefined as string | undefined,
}));
// Fake provider I/O; request assembly, recovery, parsing, and observations stay real.
vi.mock("openai", () => {
  class FakeOpenAI {
    responses = {
      create: (request: Record<string, unknown>) => {
        provider.tiers.push(request.service_tier);
        const rejected = provider.rejectUltrafast && request.service_tier === "ultrafast";
        return {
          withResponse: async () => ({
            response: new Response(null, { status: 200 }),
            data: (async function* () {
              yield {
                type: rejected ? "response.failed" : "response.completed",
                response: {
                  output: [],
                  ...(rejected
                    ? {
                        error: { code: "invalid_prompt", message: "Invalid service_tier argument" },
                      }
                    : {
                        id: "resp_fixture",
                        status: "completed",
                        service_tier: provider.responseTier ?? request.service_tier,
                        usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
                      }),
                },
              };
            })(),
          }),
        };
      },
    };
  }
  return { default: FakeOpenAI, AzureOpenAI: FakeOpenAI };
});
beforeEach(() => {
  log.info.mockClear();
  log.debug.mockClear();
  provider.tiers.length = 0;
  provider.rejectUltrafast = true;
  provider.responseTier = undefined;
});
afterEach(() => {
  vi.useRealTimers();
});
const attribution = {
  runId: "run-fixture",
  sessionId: "session-fixture",
  authScope: "/agents/fixture",
  accountRoute: "profile:openai:fixture",
};
const retry = ["ultrafast", "priority"];
const observation = (responseTier: string) => ({ requestedTier: "ultrafast", responseTier });

const model = makeProviderModelFixture<"openai-responses">({
  id: "fixture",
  provider: "openai",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
});

it("attributes a successful slower retry to the original rejected tier without altering overrides", async () => {
  const record = vi.fn(() => true);
  let captured: Parameters<StreamFn>[2];
  const base: StreamFn = (_model, _context, options) => {
    captured = options;
    return createAssistantMessageEventStream();
  };
  const wrapped = createOpenAIServiceTierObservationWrapper(base, record, attribution);
  const replacement = { service_tier: "ultrafast" };
  const previous = vi.fn();
  const options = { onPayload: async () => replacement };
  responsesServiceTierObserver.set(options, previous);
  await wrapped(model, { messages: [] }, options);
  responsesServiceTierObserver.reject(captured, "ultrafast");
  responsesServiceTierObserver.reject(captured, "priority");
  responsesServiceTierObserver.observe(captured, "default", "default", {
    id: "resp-fixture",
    model: "fixture-served",
    usage: {
      input_tokens: 12_000,
      input_tokens_details: { cached_tokens: 8_000, cache_write_tokens: 0 },
      output_tokens: 100,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 12_100,
    },
  });
  expect(record).toHaveBeenLastCalledWith(model, observation("default"));
  expect(log.info.mock.lastCall?.[1]).toMatchObject({
    ...attribution,
    requestedTier: "ultrafast",
    wireRequestedTier: "default",
    responseTier: "default",
    responseId: "resp-fixture",
    responseModel: "fixture-served",
    inputTokens: 12_000,
    cachedTokens: 8_000,
  });
  expect(await captured?.onPayload?.({}, model)).toBe(replacement);
  expect(replacement.service_tier).toBe("ultrafast");
  record.mockReturnValueOnce(false);
  responsesServiceTierObserver.observe(captured, "default", "default");
  expect(log.debug).toHaveBeenCalledTimes(1);
  expect(log.info).toHaveBeenCalledTimes(3);
  expect(previous).toHaveBeenCalledTimes(4);
  await wrapped(model, { messages: [] }, {});
  responsesServiceTierObserver.observe(captured, "ultrafast", "ultrafast");
  expect(record).toHaveBeenLastCalledWith(model, observation("ultrafast"));
});

async function providerTurn(
  scope: Partial<typeof attribution>,
  options: Parameters<StreamFn>[2] = {},
  record: Parameters<typeof createOpenAIServiceTierObservationWrapper>[1] = () => true,
  fastMode: true | "ultrafast" = "ultrafast",
) {
  // Worker inference recreates the wrapper for each model call in the same run.
  const stream = createOpenAIServiceTierObservationWrapper(
    createOpenAIFastModeWrapper(createOpenAIResponsesTransportStreamFn(), fastMode),
    record,
    { ...attribution, ...scope },
  );
  const result = await stream(model, { messages: [] }, { apiKey: "synthetic-key", ...options });
  expect((await result.result()).stopReason).toBe("stop");
}

it("accepts a Fast response for priority but reports it as a downgrade for Ultrafast", async () => {
  provider.rejectUltrafast = false;
  provider.responseTier = "fast";
  const record = vi.fn(() => true);
  await providerTurn({}, {}, record, true);
  expect(provider.tiers).toEqual(["priority"]);
  expect(record).not.toHaveBeenCalledWith(model, {
    requestedTier: "priority",
    responseTier: "fast",
  });
  for (const logger of [log.info, log.debug]) {
    expect(logger).not.toHaveBeenCalledWith(
      expect.stringContaining("OpenAI priority requested; served as fast"),
      expect.anything(),
    );
  }

  await providerTurn({}, {}, record);
  expect(provider.tiers).toEqual(["priority", "ultrafast"]);
  expect(record).toHaveBeenLastCalledWith(model, observation("fast"));
});

it("bounds persistent rejections across 30 model calls and probes after 20 cooldown calls", async () => {
  const record = vi.fn(() => true);
  const options = {
    onPayload: async (payload: unknown) => ({ ...Object(payload), service_tier: "ultrafast" }),
  };
  for (let turn = 0; turn < 30; turn++) {
    await providerTurn({ accountRoute: "profile:openai:bounded" }, options, record);
  }
  expect(record).toHaveBeenLastCalledWith(model, observation("priority"));
  expect(provider.tiers).toEqual([
    ...retry,
    ...retry,
    ...Array(20).fill("priority"),
    ...retry,
    ...Array(7).fill("priority"),
  ]);
});

it("does not hide a withdrawn tier from the provider guard during an active cooldown", async () => {
  const scope = { ...attribution, accountRoute: "profile:openai:withdrawn" };
  await providerTurn(scope);
  await providerTurn(scope);
  let tier: unknown;
  const base: StreamFn = async (selected, _ctx, options) => {
    const body = { service_tier: "ultrafast" };
    await options?.onPayload?.(body, selected);
    tier = body.service_tier;
    return createAssistantMessageEventStream();
  };
  await createOpenAIServiceTierObservationWrapper(base, () => true, scope, ["priority"])(model, {
    messages: [],
  });
  expect(tier).toBe("ultrafast");
});

it.each([
  { tiers: ["default", "priority"], fastMode: () => "ultrafast", expected: ["priority"] },
  { tiers: ["default"], fastMode: "ultrafast", expected: ["default"] },
  { tiers: ["default"], fastMode: true, expected: ["default"] },
  { tiers: [], fastMode: true, expected: ["default"] },
  { tiers: ["default"], fastMode: () => true, expected: ["default"] },
  { tiers: ["default", "ultrafast"], fastMode: "ultrafast", expected: ["ultrafast", "default"] },
  { tiers: ["default", "priority", "ultrafast"], fastMode: "ultrafast", expected: retry },
])(
  "respects the selected account's $tiers with saved $fastMode",
  async ({ tiers, fastMode, expected }) => {
    const { buildOpenAIProvider } = await loadBundledPluginFacade<{
      buildOpenAIProvider: () => ProviderPlugin;
    }>({ pluginId: "openai", artifactBasename: "api.js" });
    const selected = { ...model, compat: { supportedServiceTiers: tiers } };
    const send = buildOpenAIProvider().wrapStreamFn?.({
      provider: "openai",
      modelId: model.id,
      model: selected,
      streamFn: createOpenAIResponsesTransportStreamFn(),
      nativeWebSearchAllowedByToolPolicy: false,
      extraParams: { fastMode },
    });
    assert(send);
    const result = await send(model, { messages: [] }, { apiKey: "synthetic-key" });
    expect((await result.result()).stopReason).toBe("stop");
    expect(provider.tiers).toEqual(expected);
  },
);

it("uses the fastest allowed alias tier even during a previous cooldown", async () => {
  const { buildOpenAIProvider } = await loadBundledPluginFacade<{
    buildOpenAIProvider: () => ProviderPlugin;
  }>({ pluginId: "openai", artifactBasename: "api.js" });
  const selected = {
    ...model,
    id: "gpt-daybreak-blue-latest",
    compat: { supportedServiceTiers: ["default", "priority", "ultrafast"] },
  };
  const scope = { ...attribution, accountRoute: "profile:openai:alias-cooldown" };
  const transport = createOpenAIResponsesTransportStreamFn();
  const observe = (base: StreamFn) =>
    createOpenAIServiceTierObservationWrapper(
      base,
      () => true,
      scope,
      selected.compat.supportedServiceTiers,
    );
  for (let turn = 0; turn < 2; turn++) {
    const result = await observe(createOpenAIFastModeWrapper(transport, "ultrafast"))(
      selected,
      { messages: [] },
      { apiKey: "synthetic-key" },
    );
    expect((await result.result()).stopReason).toBe("stop");
  }
  expect(provider.tiers).toEqual([...retry, ...retry]);
  const send = buildOpenAIProvider().wrapStreamFn?.({
    provider: "openai",
    modelId: selected.id,
    model: selected,
    streamFn: observe(transport),
    nativeWebSearchAllowedByToolPolicy: false,
    extraParams: { fastMode: "ultrafast" },
  });
  assert(send, "OpenAI must provide its Responses wrapper");
  const result = await send(selected, { messages: [] }, { apiKey: "synthetic-key" });
  expect((await result.result()).stopReason).toBe("stop");
  expect(provider.tiers).toEqual([...retry, ...retry, "priority"]);
});

it("probes after ten minutes, resets on success, and keeps the cooldown for later runs", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_000);
  const account = { accountRoute: "profile:openai:probe" };
  await providerTurn(account);
  await providerTurn(account);
  vi.setSystemTime(600_999);
  await providerTurn(account);
  expect(provider.tiers.at(-1)).toBe("priority");
  vi.setSystemTime(601_000);
  provider.rejectUltrafast = false;
  await providerTurn(account);
  expect(provider.tiers.at(-1)).toBe("ultrafast");
  provider.rejectUltrafast = true;
  await providerTurn(account);
  await providerTurn(account);
  await providerTurn(account);
  expect(provider.tiers.slice(-5)).toEqual([...retry, ...retry, "priority"]);
  // A rejected tier belongs to the account/model route, so a later turn does not pay for it again.
  await providerTurn({ ...account, runId: "later-run" });
  expect(provider.tiers.at(-1)).toBe("priority");
  await providerTurn({ accountRoute: "profile:openai:other", runId: "later-run" });
  expect(provider.tiers.slice(-2)).toEqual(retry);
  // Another agent's auth store may hold a different key under the same profile id.
  await providerTurn({ ...account, authScope: "/agents/other", runId: "later-run" });
  expect(provider.tiers.slice(-2)).toEqual(retry);
});
