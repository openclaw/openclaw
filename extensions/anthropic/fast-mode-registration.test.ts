import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream } from "openclaw/plugin-sdk/llm";
import type { OpenClawPluginApi, ProviderPlugin } from "openclaw/plugin-sdk/plugin-entry";
import {
  createTestPluginApi,
  createTestPluginServiceScheduler,
  createTestGatewayScheduler,
} from "openclaw/plugin-sdk/plugin-test-api";
import { resolveProviderEndpoint } from "openclaw/plugin-sdk/provider-model-shared";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { makeModel } from "./model-contract-cases.test-support.js";

let registerAnthropicPlugin: typeof import("./register.runtime.js").registerAnthropicPlugin;
beforeEach(async () => {
  vi.resetModules();
  ({ registerAnthropicPlugin } = await import("./register.runtime.js"));
});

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
    failReads?: boolean;
    retireOnRead?: boolean;
    holdRead?: Promise<void>;
    writeStore?: (key: string) => void;
    registerPlugin?: typeof registerAnthropicPlugin;
  } = {},
) {
  let retired = false;
  let failWrites = options.failWrites ?? false;
  const warn = vi.fn();
  let provider: ProviderPlugin | undefined;
  const registerService = vi.fn<OpenClawPluginApi["registerService"]>();
  const readStore = vi.fn();
  const openKeyedStoreV2 = vi.fn(() => {
    if (retired) {
      throw new Error('Plugin "anthropic" runtime is no longer active.');
    }
    return {
      entries: async () => {
        readStore();
        await options.holdRead;
        if (options.failReads) {
          throw new Error("state read failed");
        }
        retired ||= options.retireOnRead ?? false;
        if (retired) {
          throw new Error('Plugin "anthropic" runtime is no longer active.');
        }
        return storedUnsupported.map((key) => ({ key }));
      },
      register: async (key: string) => {
        options.writeStore?.(key);
        if (retired) {
          throw new Error('Plugin "anthropic" runtime is no longer active.');
        }
        if (failWrites) {
          throw new Error("state write failed");
        }
        storedUnsupported.push(key);
      },
    };
  });
  const clock = createTestGatewayScheduler("fake-timers");
  const scheduler = createTestPluginServiceScheduler(clock);
  const runServices = async (step: "start" | "stop", jobSettled?: () => void) => {
    if (step === "stop") {
      await scheduler.stop();
    } else {
      onTestFinished(() => (scheduler.signal.aborted ? undefined : runServices("stop")));
    }
    const schedule: typeof scheduler.schedule = (job) =>
      scheduler.schedule({
        ...job,
        run: () => Promise.resolve(job.run()).finally(jobSettled),
      });
    for (const [service] of registerService.mock.calls) {
      await service[step]?.({ scheduler: { ...scheduler, schedule } } as never);
    }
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
    startServices: (jobSettled?: () => void) => runServices("start", jobSettled),
    stopServices: () => runServices("stop"),
    openStore: openKeyedStoreV2,
    readStore,
    nextWakeAtMs: () => clock.nextWakeAtMs,
    warn,
    retire: () => {
      retired = true;
    },
    recoverWrites: () => {
      failWrites = false;
    },
  };
}

async function send(
  provider: ProviderPlugin,
  modelId: string,
  rejectSpeed = false,
  fastMode = true,
  signal?: AbortSignal,
) {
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
    extraParams: { fastMode },
  } as never)!;
  await stream(makeModel(modelId), {} as never, {
    apiKey: "sk-ant-api03-test-key",
    signal,
  });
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

it.each(["before", "after"])(
  "saves a refusal through the started registration when another retired %s the start",
  async (when) => {
    const stored = ["claude-fable-5-7"];
    const refused = `claude-fable-5-${when === "before" ? 8 : 9}`;
    const live = register(stored);
    if (when === "after") {
      await live.startServices();
    }
    const prepared = register([]);
    if (when === "after") {
      await send(prepared.provider, "claude-fable-5-7");
    }
    prepared.retire();
    if (when === "before") {
      await live.startServices();
    }

    expect(await send(prepared.provider, "claude-fable-5-7")).not.toHaveProperty("speed");
    expect(await send(prepared.provider, refused, true)).toHaveProperty("speed", "fast");
    await vi.waitFor(() => expect(stored).toEqual(["claude-fable-5-7", refused]));
    expect([live.warn.mock.calls, prepared.warn.mock.calls]).toEqual([[], []]);
  },
);

const modelList = (provider: ProviderPlugin, modelIds: string[]) =>
  modelIds.map((modelId) =>
    provider.resolveFastModeSupport!({
      provider: "anthropic",
      modelId,
      api: "anthropic-messages",
      authMode: "api_key",
      requestCapabilities: { endpointClass: "anthropic-public", allowsAnthropicServiceTier: true },
    }),
  );

it("lists a stored and a newly learned refusal once the service has read the store", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const live = register(["claude-opus-5-2"], { registerPlugin });
  const models = ["claude-opus-5-2", "claude-opus-5-5"];
  const notify = vi.fn();

  await live.startServices(notify);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
  const later = register([], { registerPlugin });
  expect(modelList(later.provider, models)).toEqual([false, true]);

  await send(live.provider, "claude-opus-5-5", true);
  expect(modelList(later.provider, models)).toEqual([false, false]);
  expect([live.warn.mock.calls, later.warn.mock.calls]).toEqual([[], []]);
});

it("ends a service job after the start when the answers settled before it", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const { provider, startServices } = register(["claude-opus-5-2"], { registerPlugin });
  await send(provider, "claude-opus-5-5", true);
  const notify = vi.fn();

  await startServices(notify);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
  expect(modelList(provider, ["claude-opus-5-2", "claude-opus-5-5"])).toEqual([false, false]);
});

it("answers a model list from memory without opening the store", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const { provider, startServices, openStore } = register(["claude-opus-5-2"], { registerPlugin });
  modelList(provider, ["claude-opus-5-2"]);
  expect(openStore).not.toHaveBeenCalled();
  const settled = vi.fn();
  await startServices(settled);
  await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
  openStore.mockClear();

  expect(modelList(provider, ["claude-opus-5-2", "claude-opus-5-5"])).toEqual([false, true]);
  expect(openStore).not.toHaveBeenCalled();
});

it("settles through the live store after a registration retired during its read", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const stored = ["claude-opus-5-2"];
  const retiring = register(stored, { registerPlugin, retireOnRead: true });
  const live = register(stored, { registerPlugin });
  await retiring.startServices();
  await vi.waitFor(() => expect(retiring.warn).toHaveBeenCalledOnce());
  expect(modelList(live.provider, ["claude-opus-5-5"])).toEqual([true]);

  const notify = vi.fn();
  await live.startServices(notify);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
  expect(modelList(live.provider, ["claude-opus-5-2", "claude-opus-5-5"])).toEqual([false, true]);
});

it("starts the service while the store read is pending and ends its job once it settles", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const { promise: holdRead, resolve: release } = Promise.withResolvers<void>();
  const { provider, startServices } = register(["claude-opus-5-2"], { registerPlugin, holdRead });
  const models = ["claude-opus-5-2", "claude-opus-5-5"];
  const notify = vi.fn();

  await startServices(notify);
  expect(modelList(provider, models)).toEqual([true, true]);
  expect(notify).not.toHaveBeenCalled();

  release();
  await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
  expect(modelList(provider, models)).toEqual([false, true]);
});

it("keeps the running service's store when a replacement stops again", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const stored: string[] = [];
  const live = register(stored, { registerPlugin });
  const candidate = register([], { registerPlugin });
  const notifyLive = vi.fn();
  await live.startServices(notifyLive);
  await candidate.startServices();
  await vi.waitFor(() => expect(notifyLive).toHaveBeenCalledOnce());
  await candidate.stopServices();
  candidate.retire();
  const prepared = register([], { registerPlugin });
  prepared.retire();
  await send(live.provider, "claude-opus-5-5");

  await send(prepared.provider, "claude-opus-5-5", true);
  await vi.waitFor(() => expect(stored).toEqual(["claude-opus-5-5"]));
});

it("serves a request through another live registration from the running service alone", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const live = register(["claude-opus-5-5"], { registerPlugin });
  await live.startServices();
  await send(live.provider, "claude-opus-5-5");
  live.openStore.mockClear();
  const prepared = register([], { registerPlugin, holdRead: new Promise(() => {}) });

  expect(await send(prepared.provider, "claude-opus-5-5")).not.toHaveProperty("speed");
  expect(prepared.openStore).not.toHaveBeenCalled();
  expect(live.openStore).not.toHaveBeenCalled();
});

it("reads the store once for each request and stays quiet after retiring without a service", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const failing = register([], { registerPlugin, failReads: true });
  await send(failing.provider, "claude-opus-5-5");
  await send(failing.provider, "claude-opus-5-5");
  expect(failing.readStore).toHaveBeenCalledTimes(2);
  expect(failing.warn).toHaveBeenCalledOnce();

  const retired = register([], { registerPlugin });
  retired.retire();
  await send(retired.provider, "claude-opus-5-5");
  expect(retired.warn).not.toHaveBeenCalled();
});

it("reads the installed store without a service when the serving one cannot be read", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const serving = register([], { registerPlugin, failReads: true });
  const installed = register(["claude-opus-5-5"], { registerPlugin });

  expect(await send(serving.provider, "claude-opus-5-5")).not.toHaveProperty("speed");
  expect(serving.readStore).toHaveBeenCalledOnce();
  expect(installed.readStore).toHaveBeenCalledOnce();
});

it.each(["a request", "the service"])(
  "offers Fast after a failed read until %s reads the store again",
  async (reader) => {
    vi.resetModules();
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
    const options = { registerPlugin, failReads: true };
    const live = register(["claude-opus-5-5"], options);
    const models = ["claude-opus-5-5", "claude-opus-5"];
    let atLastJob: unknown;
    await live.startServices(() => {
      atLastJob = modelList(live.provider, models);
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(live.warn).toHaveBeenCalledOnce();
    expect(atLastJob).toEqual([true, true]);

    options.failReads = false;
    if (reader === "a request") {
      expect(await send(live.provider, "claude-opus-5-5")).not.toHaveProperty("speed");
      expect(modelList(live.provider, models)).toEqual([false, true]);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(atLastJob).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(live.nextWakeAtMs()).toBeNull();
    await live.stopServices();
  },
);

it("ends the retry of a failed read before the service stops", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const live = register([], { registerPlugin, failReads: true });
  await live.startServices();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(live.readStore).toHaveBeenCalledTimes(2);

  await live.stopServices();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(live.readStore).toHaveBeenCalledTimes(2);
});

it("stops without waiting for a pending store read or warning about it", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const { promise: holdRead, reject: abortRead } = Promise.withResolvers<void>();
  const live = register([], { registerPlugin, holdRead });
  await live.startServices();
  await vi.waitFor(() => expect(live.readStore).toHaveBeenCalledOnce());

  await live.stopServices();
  abortRead(new Error("aborted"));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  expect(live.warn).not.toHaveBeenCalled();
});

it("reads the replacement's store when the running service stops during a request's read", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const { promise: holdRead, reject: abortRead } = Promise.withResolvers<void>();
  const retiring = register([], { registerPlugin, holdRead });
  const replacement = register(["claude-opus-5-5"], { registerPlugin });
  await retiring.startServices();
  const request = send(retiring.provider, "claude-opus-5-5");
  await vi.waitFor(() => expect(retiring.readStore).toHaveBeenCalledOnce());

  await retiring.stopServices();
  await replacement.startServices();
  abortRead(new Error("aborted"));
  expect(await request).not.toHaveProperty("speed");
  expect(retiring.warn).not.toHaveBeenCalled();
});

it("uses Standard speed and pricing when automatic Fast expires during the store read", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const { promise: holdRead, resolve: release } = Promise.withResolvers<void>();
  const live = register([], { registerPlugin, holdRead });
  const started = Promise.withResolvers<void>();
  live.readStore.mockImplementationOnce(started.resolve);
  const standardCost = { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 };
  const model = makeModel("claude-opus-5-5", { cost: { ...standardCost } });
  const payload = {};
  const base = vi.fn<StreamFn>((target, _context, options) => {
    options?.onPayload?.(payload, target);
    return createAssistantMessageEventStream();
  });
  let elapsedMs = 60_000;
  const stream = live.provider.wrapStreamFn!({
    provider: model.provider,
    modelId: model.id,
    streamFn: base,
    extraParams: { fastMode: () => elapsedMs <= 60_000 },
  })!;

  const request = stream(model, { messages: [] }, { apiKey: "sk-ant-api03-test-key" });
  await started.promise;
  expect(base).not.toHaveBeenCalled();
  elapsedMs++;
  release();
  await request;

  expect(payload).not.toHaveProperty("speed");
  expect(base.mock.calls[0]?.[0].cost).toEqual(standardCost);
});

it("sends a Standard request while a retried store read is pending", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const options: Parameters<typeof register>[1] = { registerPlugin, failReads: true };
  const live = register(["claude-opus-5-5", "claude-opus-4-8"], options);
  await live.startServices();
  await vi.waitFor(() => expect(live.warn).toHaveBeenCalledOnce());
  const { promise, resolve: release } = Promise.withResolvers<void>();
  Object.assign(options, { failReads: false, holdRead: promise });
  const fast = send(live.provider, "claude-opus-5-5");
  await vi.waitFor(() => expect(live.readStore).toHaveBeenCalledTimes(2));

  expect(await send(live.provider, "claude-opus-5-5", false, false)).toEqual({});
  const { signal } = new AbortController();
  const waiting = vi.spyOn(signal, "addEventListener");
  const sent = vi.fn();
  const tiered = send(live.provider, "claude-opus-4-8", false, false, signal).finally(sent);
  await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
  expect(sent).not.toHaveBeenCalled();
  release();
  expect(await fast).not.toHaveProperty("speed");
  expect(await tiered).toHaveProperty("service_tier", "standard_only");
});

it("leaves unsaved refusals to the active service when its predecessor stops during a read", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const { promise: holdRead, reject: abortRead } = Promise.withResolvers<void>();
  const failing = register([], { registerPlugin, failWrites: true });
  await send(failing.provider, "claude-opus-5-5", true);
  const writeStore = vi.fn();
  const stopping = register([], { registerPlugin, holdRead, writeStore });
  await stopping.startServices();
  await vi.waitFor(() => expect(stopping.readStore).toHaveBeenCalledOnce());
  await stopping.stopServices();
  abortRead(new Error("aborted"));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  await send(stopping.provider, "claude-opus-5-5");
  expect(writeStore).not.toHaveBeenCalled();

  const stored: string[] = [];
  const active = register(stored, { registerPlugin });
  await active.startServices();
  await send(stopping.provider, "claude-opus-5-5");
  await vi.waitFor(() => expect(stored).toEqual(["claude-opus-5-5"]));
  expect(writeStore).not.toHaveBeenCalled();
});

it("releases a cancelled request that waits for the store", async () => {
  vi.resetModules();
  const { registerAnthropicPlugin: registerPlugin } = await import("./register.runtime.js");
  const live = register([], { registerPlugin, holdRead: new Promise(() => {}) });
  const controller = new AbortController();
  const request = send(live.provider, "claude-opus-5-5", false, true, controller.signal);
  await vi.waitFor(() => expect(live.readStore).toHaveBeenCalledOnce());

  controller.abort();
  await expect(request).resolves.toBeDefined();
});
