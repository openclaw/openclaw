import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { OpenClawPluginApi, ProviderPlugin } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { resolveProviderEndpoint } from "openclaw/plugin-sdk/provider-model-shared";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  recordFastModeUnsupported,
  resolveAnthropicFastModePlan,
  setLearnedFastModeUnsupported,
} from "./fast-mode-policy.js";
import { createFastModeUnsupportedModels } from "./fast-mode-unsupported.js";
import { makeModel } from "./model-contract-cases.test-support.js";
import { registerAnthropicPlugin } from "./register.runtime.js";

function models(rows: Map<string, { learnedAt: number }>) {
  return createFastModeUnsupportedModels({
    openStore: () => ({
      entries: async () => [...rows.keys()].map((key) => ({ key })),
      register: async (key, value) => rows.set(key, value),
    }),
    warn: vi.fn(),
  });
}

const plan = (modelId: string) =>
  resolveAnthropicFastModePlan({
    provider: "anthropic",
    modelId,
    api: "anthropic-messages",
    authMode: "api_key",
    requestCapabilities: { endpointClass: "anthropic-public", allowsAnthropicServiceTier: true },
  });

afterEach(() => {
  setLearnedFastModeUnsupported({ ready: async () => {}, has: () => false, record: () => {} });
});

it("offers native fast mode to an unknown Claude model until Anthropic rejects it", async () => {
  const rows = new Map<string, { learnedAt: number }>();
  const learned = models(rows);
  await learned.ready();
  setLearnedFastModeUnsupported(learned);
  expect(plan("claude-zzz-9-9")).toBe("native");
  expect(plan("claude-fable-5-2")).toBe("native");
  expect(plan("claude-sonnet-5-5")).not.toBe("native");

  recordFastModeUnsupported("claude-zzz-9-9");
  expect(plan("claude-zzz-9-9")).not.toBe("native");
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

  const restarted = models(rows);
  await restarted.ready();
  setLearnedFastModeUnsupported(restarted);
  expect(plan("claude-zzz-9-9")).not.toBe("native");
  expect(plan("claude-fable-5-2")).toBe("native");
});

it("keeps the static answer when plugin state is unavailable", async () => {
  const learned = createFastModeUnsupportedModels({
    openStore: () => {
      throw new Error("state closed");
    },
    warn: vi.fn(),
  });
  await learned.ready();
  setLearnedFastModeUnsupported(learned);
  expect(plan("claude-opus-5-5")).toBe("native");
  learned.record("claude-opus-5-5");
  expect(plan("claude-opus-5-5")).not.toBe("native");
});

describe("after a plugin reload", () => {
  const initialTransportHost = getAiTransportHost();
  beforeAll(() => {
    configureAiTransportHost({
      ...initialTransportHost,
      resolveProviderRequestCapabilities: (input) => ({
        ...initialTransportHost.resolveProviderRequestCapabilities(input),
        endpointClass: resolveProviderEndpoint(input.baseUrl).endpointClass,
        allowsAnthropicServiceTier: input.provider === "anthropic",
      }),
    });
  });
  afterAll(() => configureAiTransportHost(initialTransportHost));

  /** One plugin registration whose state store stops working once its registry is retired. */
  function register(storedUnsupported: string[]) {
    let retired = false;
    const warn = vi.fn();
    let provider: ProviderPlugin | undefined;
    const openKeyedStoreV2 = () => {
      if (retired) {
        throw new Error('Plugin "anthropic" runtime is no longer active.');
      }
      return {
        entries: async () => storedUnsupported.map((key) => ({ key })),
        register: async () => {},
      };
    };
    registerAnthropicPlugin(
      createTestPluginApi({
        id: "anthropic",
        runtime: { state: { openKeyedStoreV2 } } as unknown as OpenClawPluginApi["runtime"],
        logger: { info() {}, warn, error() {}, debug() {} },
        registerProvider: (registered: ProviderPlugin) => {
          provider = registered;
        },
      }),
    );
    return {
      provider: provider!,
      warn,
      retire: () => {
        retired = true;
      },
    };
  }

  it("reads stored fast-mode answers through the registration serving the request", async () => {
    // The Gateway's registration stays live; a prepared model runtime registers again and is retired.
    const live = register(["claude-opus-5"]);
    const prepared = register([]);
    prepared.retire();

    const payload: Record<string, unknown> = {};
    const base: StreamFn = (model, _context, options) => {
      options?.onPayload?.(payload as never, model);
      return {} as never;
    };
    const stream = live.provider.wrapStreamFn!({
      provider: "anthropic",
      modelId: "claude-opus-5",
      streamFn: base,
      extraParams: { fastMode: true },
    } as never)!;
    await stream(makeModel("claude-opus-5"), {} as never, { apiKey: "sk-ant-api03-test-key" });

    expect(payload).not.toHaveProperty("speed");
    expect([live.warn.mock.calls, prepared.warn.mock.calls]).toEqual([[], []]);
  });
});
