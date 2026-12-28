import type { Model } from "openclaw/plugin-sdk/llm";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { WorkerTaskError, WorkerTaskPool } from "../../infra/worker-task-pool.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { buildAgentRuntimePlan } from "../runtime-plan/build.js";
import type { StreamFn } from "../runtime/index.js";
import { AuthStorage } from "../sessions/auth-storage.core.js";
import { ModelRegistry } from "../sessions/model-registry.core.js";
import { SettingsManager } from "../sessions/settings-manager.js";
import type { PromptPreparationResult, PromptPreparationTask } from "./provider-prompt-state.js";

const sent: unknown[] = [];
const transport: StreamFn = async (model, _context, options) => {
  sent.push(await options?.onPayload?.({ input: "API_TOKEN=fixture-value" }, model));
  return undefined as never;
};

vi.mock("./stream-resolution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./stream-resolution.js")>()),
  resolveEmbeddedAgentApiKey: async () => undefined,
  resolveEmbeddedAgentBaseStreamFn: () => transport,
  resolveEmbeddedAgentStream: () => ({ streamFn: transport }),
}));
vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  resolveProviderTextTransforms: () => undefined,
}));
vi.mock("../../plugins/provider-hook-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-hook-runtime.js")>()),
  getModelProviderRuntimePluginHandle: () => undefined,
}));
vi.mock("./extra-params.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./extra-params.js")>()),
  applyExtraParamsToAgent: (agent: { streamFn: StreamFn }) => {
    const inner = agent.streamFn;
    agent.streamFn = (model, context, options) =>
      inner(model, context, {
        ...options,
        onPayload: async (payload, payloadModel) => ({
          ...(payload as object),
          shaped: true,
          ...((await options?.onPayload?.(payload, payloadModel)) as object | undefined),
        }),
      });
    return {};
  },
}));

const { prepareCompactionSessionStream } = await import("./compaction-session-agent.js");

afterEach(() => {
  resetGlobalHookRunner();
  sent.length = 0;
});

const model = {
  id: "fixture",
  provider: "fixture",
  api: "openai-responses",
  baseUrl: "https://fixture.invalid",
} as Model;

async function prepare() {
  const session = { agent: {} as { streamFn?: StreamFn } };
  const authStorage = AuthStorage.inMemory();
  await prepareCompactionSessionStream(
    {
      effectiveModel: model,
      authStorage,
      provider: "fixture",
      modelId: "fixture",
      sessionAgentId: "main",
      effectiveWorkspace: "/fixture",
      agentDir: "/fixture/agent",
      contextTokenBudget: 32_768,
      runtimePlan: buildAgentRuntimePlan({
        provider: "fixture",
        modelId: "fixture",
        model,
        workspaceDir: "/fixture",
      }),
      resolvedMessageProvider: undefined,
      modelRegistry: ModelRegistry.inMemory(authStorage),
      hasRuntimeAuthExchange: false,
      apiKeyInfo: { source: "fixture", mode: "api-key" },
      params: { sessionId: "fixture-session-id", sessionKey: "fixture-session" },
      trigger: "manual",
    },
    SettingsManager.inMemory(),
    () => {},
    "off",
    undefined,
    session,
  );
  return session.agent.streamFn!;
}

it("gates compaction summary requests with the final shaped payload", async () => {
  const seen: unknown[] = [];
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      {
        hookName: "before_model_request",
        handler: async (raw, ctx) => {
          const event = raw as { requestKind: string; payload: { input: string } };
          seen.push({ kind: event.requestKind, payload: event.payload, ctx });
          return { payload: { ...event.payload, input: "API_TOKEN=[REDACTED]" } };
        },
      },
    ]),
  );
  const streamFn = await prepare();
  await streamFn(model, { messages: [] }, {});
  expect(seen).toEqual([
    {
      kind: "compaction",
      payload: { input: "API_TOKEN=fixture-value", shaped: true },
      ctx: expect.objectContaining({ sessionKey: "fixture-session", trigger: "manual" }),
    },
  ]);
  expect(sent).toEqual([{ input: "API_TOKEN=[REDACTED]", shaped: true }]);
});

it("sends compaction requests unchanged without a plugin", async () => {
  const streamFn = await prepare();
  await streamFn(model, { messages: [] }, {});
  expect(sent).toEqual([{ input: "API_TOKEN=fixture-value", shaped: true }]);
});

it("keeps cold compaction within its own timeout during worker saturation", async () => {
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      {
        hookName: "before_model_request",
        handler: async (raw) => {
          const event = raw as { payload: { input: string } };
          return { payload: { ...event.payload, input: "API_TOKEN=[REDACTED]" } };
        },
      },
    ]),
  );
  const streamFn = await prepare();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const capacity = createDeferred();
  const pool = resolveGlobalSingleton<
    WorkerTaskPool<PromptPreparationTask, PromptPreparationResult>
  >(Symbol.for("openclaw.providerPromptHashPool"), () => {
    throw new Error("Expected provider prompt hash pool");
  });
  const worker = vi.spyOn(pool, "run").mockRejectedValue(
    new WorkerTaskError("worker task capacity reached", "overloaded", {
      capacityAvailable: capacity.promise,
    }),
  );
  const controller = new AbortController();
  const watchdog = setTimeout(() => controller.abort(new Error("compaction timed out")), 1_000);
  try {
    const startedAt = performance.now();
    let done = false;
    const pending = Promise.resolve(
      streamFn(model, { messages: [] }, { signal: controller.signal }),
    ).then(() => {
      done = true;
    });
    const settled = Promise.allSettled([pending]);
    await vi.advanceTimersByTimeAsync(0);

    expect(done).toBe(true);
    expect(performance.now() - startedAt).toBe(0);
    expect(controller.signal.aborted).toBe(false);
    expect(worker).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([{ input: "API_TOKEN=[REDACTED]", shaped: true }]);
    clearTimeout(watchdog);
    await settled;
  } finally {
    clearTimeout(watchdog);
    await vi.advanceTimersByTimeAsync(2_000);
    capacity.resolve();
    worker.mockRestore();
    vi.useRealTimers();
  }
});
