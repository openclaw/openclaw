import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { OpenClawPluginApi, ProviderPlugin } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { resolveProviderEndpoint } from "openclaw/plugin-sdk/provider-model-shared";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { makeModel } from "./model-contract-cases.test-support.js";
import { registerAnthropicPlugin } from "./register.runtime.js";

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

function register(
  storedUnsupported: string[],
  options: {
    failWrites?: boolean;
    retireOnRead?: boolean;
    registerPlugin?: typeof registerAnthropicPlugin;
  } = {},
) {
  let retired = false;
  let failWrites = options.failWrites ?? false;
  const warn = vi.fn();
  let provider: ProviderPlugin | undefined;
  const registerService = vi.fn<OpenClawPluginApi["registerService"]>();
  const openKeyedStoreV2 = () => {
    if (retired) {
      throw new Error('Plugin "anthropic" runtime is no longer active.');
    }
    return {
      entries: async () => {
        retired ||= options.retireOnRead ?? false;
        if (retired) {
          throw new Error('Plugin "anthropic" runtime is no longer active.');
        }
        return storedUnsupported.map((key) => ({ key }));
      },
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
  (options.registerPlugin ?? registerAnthropicPlugin)(
    createTestPluginApi({
      id: "anthropic",
      runtime: { state: { openKeyedStoreV2 } } as unknown as OpenClawPluginApi["runtime"],
      logger: { info() {}, warn, error() {}, debug() {} },
      registerProvider: (registered: ProviderPlugin) => {
        provider = registered;
      },
      registerService,
    }),
  );
  return {
    provider: provider!,
    startServices: () =>
      Promise.all(registerService.mock.calls.map(([service]) => service.start({} as never))),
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

it.each([
  { retired: "before the request", modelId: "claude-fable-5-5", retireOnRead: false },
  { retired: "while it reads its store", modelId: "claude-fable-5-6", retireOnRead: true },
])("waits for the live store when the serving registration retired $retired", async (testCase) => {
  const stored = [testCase.modelId];
  const retiring = register(stored, { retireOnRead: testCase.retireOnRead });
  const live = register(stored);
  if (!testCase.retireOnRead) {
    retiring.retire();
  }

  expect(await send(retiring.provider, testCase.modelId)).not.toHaveProperty("speed");
  expect(live.warn).not.toHaveBeenCalled();
  expect(retiring.warn).toHaveBeenCalledTimes(testCase.retireOnRead ? 1 : 0);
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

it("uses the started registration for requests through one that registered later and retired", async () => {
  const stored = ["claude-fable-5-7"];
  const live = register(stored);
  const prepared = register([]);
  prepared.retire();
  await live.startServices();

  expect(await send(prepared.provider, "claude-fable-5-7")).not.toHaveProperty("speed");
  expect(await send(prepared.provider, "claude-fable-5-8", true)).toHaveProperty("speed", "fast");
  await vi.waitFor(() => expect(stored).toEqual(["claude-fable-5-7", "claude-fable-5-8"]));
  expect([live.warn.mock.calls, prepared.warn.mock.calls]).toEqual([[], []]);
});

it("reads stored fast-mode answers through the live registration for a model list", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const live = register(["claude-opus-5-2"], { registerPlugin });
  const prepared = register([], { registerPlugin });
  prepared.retire();
  const context = {
    provider: "anthropic",
    modelId: "claude-opus-5-2",
    api: "anthropic-messages",
    authMode: "api_key",
    requestCapabilities: { endpointClass: "anthropic-public", allowsAnthropicServiceTier: true },
  } as const;

  const supported = { ...context, modelId: "claude-opus-5-5" };

  expect(live.provider.resolveFastModeSupport!(context)).toBeUndefined();
  expect(live.provider.resolveFastModeSupport!(supported)).toBeUndefined();
  await vi.waitFor(() => expect(live.provider.resolveFastModeSupport!(context)).toBe(false));
  expect(live.provider.resolveFastModeSupport!(supported)).toBe(true);
  const later = register(["claude-opus-5-2"], { registerPlugin });
  expect(later.provider.resolveFastModeSupport!(context)).toBe(false);
  expect(later.provider.resolveFastModeSupport!(supported)).toBe(true);
  expect([live.warn.mock.calls, prepared.warn.mock.calls]).toEqual([[], []]);
});

it("knows the stored answers at the first model list once the plugin services started", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const { provider, startServices } = register(["claude-opus-5-2"], { registerPlugin });
  await startServices();
  const support = (modelId: string) =>
    provider.resolveFastModeSupport!({
      provider: "anthropic",
      modelId,
      api: "anthropic-messages",
      authMode: "api_key",
      requestCapabilities: { endpointClass: "anthropic-public", allowsAnthropicServiceTier: true },
    });

  expect([support("claude-opus-5-2"), support("claude-opus-5-5")]).toEqual([false, true]);
});
