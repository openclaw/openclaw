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
import {
  createFastModeUnsupportedAnswers,
  createFastModeUnsupportedModels,
} from "./fast-mode-unsupported.js";
import { makeModel } from "./model-contract-cases.test-support.js";
import { registerAnthropicPlugin } from "./register.runtime.js";

function models(rows: Map<string, { learnedAt: number }>) {
  return createFastModeUnsupportedModels({
    answers: createFastModeUnsupportedAnswers(),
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
  setLearnedFastModeUnsupported({ has: () => false, record: () => {} });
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
    answers: createFastModeUnsupportedAnswers(),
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

  function register(storedUnsupported: string[], options: { failWrites?: boolean } = {}) {
    let retired = false;
    let failWrites = options.failWrites ?? false;
    const warn = vi.fn();
    let provider: ProviderPlugin | undefined;
    const openKeyedStoreV2 = () => {
      if (retired) {
        throw new Error('Plugin "anthropic" runtime is no longer active.');
      }
      return {
        entries: async () => storedUnsupported.map((key) => ({ key })),
        register: async (key: string) => {
          if (retired) {
            throw new Error('Plugin "anthropic" runtime is no longer active.');
          }
          if (failWrites) {
            throw new Error("state write failed");
          }
          storedUnsupported.push(key);
        },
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
      recoverWrites: () => {
        failWrites = false;
      },
    };
  }

  async function send(provider: ProviderPlugin, modelId: string, rejectSpeed = false) {
    const payload: Record<string, unknown> = {};
    const base: StreamFn = (model, _context, options) => {
      options?.onPayload?.(payload as never, model);
      if (rejectSpeed && payload.speed === "fast") {
        (options as { onFastModeUnsupported?: (modelId: string) => void })?.onFastModeUnsupported?.(
          model.id,
        );
      }
      return {} as never;
    };
    const stream = provider.wrapStreamFn!({
      provider: "anthropic",
      modelId,
      streamFn: base,
      extraParams: { fastMode: true },
    } as never)!;
    await stream(makeModel(modelId), {} as never, { apiKey: "sk-ant-api03-test-key" });
    return payload;
  }

  it("reads stored fast-mode answers through the registration serving the request", async () => {
    const live = register(["claude-opus-5"]);
    const prepared = register([]);
    prepared.retire();

    expect(await send(live.provider, "claude-opus-5")).not.toHaveProperty("speed");
    expect([live.warn.mock.calls, prepared.warn.mock.calls]).toEqual([[], []]);
  });

  it("saves an answer learned through a retired registration through the live store", async () => {
    const stored: string[] = [];
    const retiring = register(stored);
    const live = register(stored);
    retiring.retire();

    expect(await send(retiring.provider, "claude-opus-4-8", true)).toHaveProperty("speed", "fast");
    await vi.waitFor(() => expect(stored).toEqual(["claude-opus-4-8"]));
    expect(live.warn).not.toHaveBeenCalled();
  });

  it("keeps an answer one live registration learned for requests through another", async () => {
    const stored: string[] = [];
    const first = register(stored);
    const second = register(stored);

    expect(await send(first.provider, "claude-fable-5-2")).toHaveProperty("speed", "fast");
    expect(await send(second.provider, "claude-fable-5-2", true)).toHaveProperty("speed", "fast");
    expect(await send(first.provider, "claude-fable-5-2")).not.toHaveProperty("speed");
  });

  it("saves an answer whose store write failed once a live store accepts writes", async () => {
    const stored: string[] = [];
    const learning = register(stored, { failWrites: true });
    expect(await send(learning.provider, "claude-opus-5-5", true)).toHaveProperty("speed", "fast");

    const serving = register(stored, { failWrites: true });
    expect(await send(serving.provider, "claude-opus-5-5")).not.toHaveProperty("speed");
    serving.recoverWrites();
    expect(await send(serving.provider, "claude-opus-5-5")).not.toHaveProperty("speed");
    await vi.waitFor(() => expect(stored).toEqual(["claude-opus-5-5"]));
  });

  it("does not let a warmed registration that retired take over from a live one", async () => {
    const stored: string[] = [];
    const warmed = register(stored);
    const live = register(stored);
    await send(warmed.provider, "claude-opus-5-1");
    await send(live.provider, "claude-opus-5-1");
    warmed.retire();

    expect(await send(warmed.provider, "claude-fable-5-3", true)).toHaveProperty("speed", "fast");
    await vi.waitFor(() => expect(stored).toEqual(["claude-fable-5-3"]));
    expect(warmed.warn).not.toHaveBeenCalled();
  });

  it("reads stored fast-mode answers through the live registration for a model list", async () => {
    const live = register(["claude-opus-5-2"]);
    const prepared = register([]);
    prepared.retire();
    const context = {
      provider: "anthropic",
      modelId: "claude-opus-5-2",
      api: "anthropic-messages",
      authMode: "api_key",
      requestCapabilities: { endpointClass: "anthropic-public", allowsAnthropicServiceTier: true },
    } as const;

    live.provider.resolveFastModeSupport!(context);
    await vi.waitFor(() => expect(live.provider.resolveFastModeSupport!(context)).toBe(false));
    expect([live.warn.mock.calls, prepared.warn.mock.calls]).toEqual([[], []]);
  });
});
