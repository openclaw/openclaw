import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, beforeAll, expect, it } from "vitest";
import { loadBundledProviderPlugin } from "../../test/helpers/media-generation/bundled-provider-builders.js";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import type { ProviderPlugin } from "../plugins/types.js";
import {
  registerProviderPlugins,
  requireRegisteredProvider,
} from "../test-utils/plugin-registration.js";
import { createOpenAICompletionsPayloadPolicyWrapper } from "./openai-completions-payload-policy.js";
import type { StreamFn } from "./runtime/index.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

let providers: ProviderPlugin[];
beforeAll(async () => {
  providers = await registerProviderPlugins(
    await loadBundledProviderPlugin("qwen"),
    await loadBundledProviderPlugin("xiaomi"),
    await loadBundledProviderPlugin("zai"),
  );
});

const models = [
  ["qwen", "qwen3.8-flash"],
  ["xiaomi", "mimo-v2.5"],
  ["zai", "glm-5.2"],
] as const;
type Body = Record<string, unknown>;
function capture(
  provider: string,
  id: string,
  extraParams: Body,
  thinkingLevel: "high" | "off" = "high",
) {
  const model = makeProviderModelFixture<"openai-completions">({
    id,
    provider,
    api: "openai-completions",
    baseUrl: "https://example.invalid/v1",
    reasoning: true,
  });
  let result: unknown;
  const streamFn: StreamFn = async (selected, _context, options) => {
    const payload = { model: id, messages: [] };
    result = (await options?.onPayload?.(payload, selected)) ?? payload;
    return createAssistantMessageEventStream();
  };
  const wrapped = requireRegisteredProvider(providers, provider).wrapStreamFn?.({
    provider,
    modelId: id,
    model,
    streamFn,
    thinkingLevel,
    extraParams,
  });
  assert(wrapped);
  const stream = createOpenAICompletionsPayloadPolicyWrapper(wrapped, [extraParams]);
  return async (hook?: (body: Body) => unknown) => {
    await stream(
      model,
      { messages: [] },
      hook
        ? {
            onPayload: (value) => {
              const body = asOptionalRecord(value);
              assert(body);
              return hook(body);
            },
          }
        : undefined,
    );
    return result;
  };
}

it.each(models)("keeps configured clears on copies, not edits for %s/%s", async (provider, id) => {
  const send = capture(provider, id, { extra_body: { reasoning_effort: null } });
  const direct = await send();
  expect(direct).toHaveProperty("reasoning_effort", null);
  expect(await send((body) => ({ ...body }))).toEqual(direct);
  expect(await send(async (body) => structuredClone(body))).toEqual(direct);
  expect(await send((body) => ({ ...body, note: "added" }))).toEqual({
    ...asOptionalRecord(direct),
    note: "added",
  });
  for (const change of [
    { model: "routed" },
    { messages: [{ role: "user", content: "new" }] },
    { reasoning_effort: "low" },
    { reasoning: { effort: "high" } },
  ]) {
    expect(await send((body) => ({ ...body, ...change }))).not.toHaveProperty(
      "reasoning_effort",
      null,
    );
  }
});

it.each(models)(
  "keeps disabled requests and omitted effort distinct for %s/%s",
  async (provider, id) => {
    const send = capture(provider, id, {}, "off");
    const direct = await send();
    expect(direct).not.toHaveProperty("reasoning_effort");
    expect(await send((body) => ({ ...body }))).toEqual(direct);
    const configured = capture(provider, id, { extra_body: { reasoning_effort: "high" } });
    const expected = provider === "qwen" ? "xhigh" : "high";
    expect(await configured()).toHaveProperty("reasoning_effort", expected);
    expect(await configured((body) => ({ ...body }))).toHaveProperty("reasoning_effort", expected);
    const cleared = capture(provider, id, { extra_body: { reasoning_effort: null } }, "off");
    const disabled = await cleared();
    expect(disabled).toHaveProperty("reasoning_effort", null);
    expect(await cleared((body) => ({ ...body }))).toEqual(disabled);
  },
);

it("keeps native Qwen budgets mutually exclusive with effort", async () => {
  const send = capture("qwen", "qwen3.8-flash", {
    extra_body: { reasoning_effort: null, thinking_budget: 1024 },
  });
  expect(await send((body) => ({ ...body }))).not.toHaveProperty("reasoning_effort");
});
