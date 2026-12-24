// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import { createApiRegistry, createNodeLlmRuntime } from "@openclaw/ai";
import { registerBuiltInApiProviders } from "@openclaw/ai/providers";
import { Type } from "typebox";
import { beforeEach, expect, it, vi } from "vitest";
import { sseResponse } from "../../packages/ai/src/providers/provider-stream.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createDeferredCore } from "../shared/deferred.js";
import { installScriptedRunnerMocks } from "./embedded-agent-runner.mock-test-support.js";
import type {
  EmbeddedRunAttemptParams,
  EmbeddedRunAttemptResult,
} from "./embedded-agent-runner/run/types.js";
import { CUSTOM_LOCAL_AUTH_MARKER } from "./model-auth-markers.js";
import { model as modelDefinition } from "./model-catalog-fixtures.test-support.js";
import { buildOpenAICompletionsParams } from "./openai-transport-stream.js";
import {
  buildEmbeddedRunnerAssistant,
  immediateEnqueue,
  makeEmbeddedRunnerAttempt,
} from "./test-helpers/embedded-agent-runner-e2e-fixtures.js";

const fixture = usePreparedModelRuntimeHarness({ label: "transport-refresh" });
const oldUrl = "http://127.0.0.1:21431/v1";
const currentUrl = "http://127.0.0.1:21432/v1";
const remoteUrl = "https://model.example/v1";
const attempt = vi.fn<(params: EmbeddedRunAttemptParams) => Promise<EmbeddedRunAttemptResult>>();

installScriptedRunnerMocks({
  runEmbeddedAttempt: (params) => attempt(params),
  resolveModel: false,
  backoff: { computeBackoff: () => 0, sleepWithAbort: async () => {} },
});
vi.doUnmock("./prepared-model-runtime.js");
vi.doUnmock("./runtime-plan/prepare-auth.js");
vi.doUnmock("./runtime-plan/materialize-model.js");
// mock-isolation: Publication uses the fixture registry without loading installed plugins.
vi.doMock("./runtime-plugins.js", () => ({
  acquireAgentRuntimePluginRegistry: async () => {
    const registry = fixture.mocks.loadAgentRuntimePluginRegistryHandle();
    return { registry, primaryRegistry: registry };
  },
  loadAgentRuntimePluginRegistryHandle: () => fixture.mocks.loadAgentRuntimePluginRegistryHandle(),
}));
const { ModelRegistry } = await import("./sessions/model-registry.js");
const { runEmbeddedAgent } = await import("./embedded-agent-runner/run.js");
const compaction = await import("./embedded-agent-runner/compaction-safety-timeout.js");
const { applyOutputQuotaRetry } =
  await import("./embedded-agent-runner/run/request-boundary-compaction.js");
const { readRecordedModelServingContextLimit, recordModelServingContextLimit } =
  await import("./model-serving-context.js");
const preparedModelRuntime = await import("./prepared-model-runtime.js");
const { refreshPreparedModelRuntimeSnapshots } = preparedModelRuntime;
const { log } = await import("./embedded-agent-runner/logger.js");
const { prepareSystemAgentRunAdmission } = await import("./admitted-run-context.js");
const { setRuntimeConfigSnapshot } = await import("../config/runtime-snapshot.js");
const { replaceSessionEntry } = await import("../config/sessions/session-accessor.js");
beforeEach(() => {
  attempt.mockReset();
  fixture.mocks.configuredAgentIds = ["test"];
  fixture.mocks.configuredWorkspaces.set("test", fixture.state.workspaceDir);
  fixture.mocks.authStorage.getAll.mockReturnValue({});
  fixture.mocks.modelRegistry.fork.mockImplementation((authStorage) =>
    ModelRegistry.inMemory(authStorage),
  );
});

function config(
  current = false,
  options: {
    api?: "google-interactions" | "openai-responses";
    baseUrl?: string;
    noAuth?: boolean;
    limits?: { contextWindow: number; maxTokens: number; contextTokens?: number };
  } = {},
) {
  const epoch = current ? "current" : "old";
  return {
    agents: {
      defaults: { workspace: fixture.state.workspaceDir, model: "local-fixture/chat" },
      entries: { test: { workspace: fixture.state.workspaceDir } },
    },
    models: {
      providers: {
        "local-fixture": {
          api: options.api ?? "openai-completions",
          baseUrl: options.baseUrl ?? (current ? currentUrl : oldUrl),
          ...(!options.noAuth ? { apiKey: `synthetic-${epoch}-key` } : {}),
          headers: { "X-Local-Route": `${epoch}-route` },
          models: [
            modelDefinition(
              "chat",
              "Fixture chat",
              options.limits ?? {
                contextWindow: 16_000,
                maxTokens: 2048,
              },
            ),
          ],
        },
      },
    },
    skills: { load: { watch: false } },
  } satisfies OpenClawConfig;
}

async function publish(cfg: OpenClawConfig) {
  setRuntimeConfigSnapshot(cfg);
  await refreshPreparedModelRuntimeSnapshots(cfg, {
    gatewayLifecycle: true,
    catalogMode: "static",
  });
}

function success(sessionId: string) {
  return makeEmbeddedRunnerAttempt({
    sessionIdUsed: sessionId,
    assistantTexts: ["recovered"],
    lastAssistant: buildEmbeddedRunnerAssistant({
      provider: "local-fixture",
      model: "chat",
      content: [{ type: "text", text: "recovered" }],
    }),
  });
}

function failure(sessionId: string, serverError = false) {
  return makeEmbeddedRunnerAttempt({
    sessionIdUsed: sessionId,
    terminal: {
      kind: "failed",
      source: "prompt",
      error: serverError
        ? Object.assign(new Error("500 Internal Server Error"), { status: 500 })
        : Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    },
  });
}

const modelLimits = { contextWindow: 128_000, maxTokens: 32_768 };
const servingWindow = 40_960;
const inputTokens = 11_000;
const estimatedQuota = 29_959;

function createCompletionsServer(
  baseUrl: string,
  options: { wording?: "sglang" | "vllm"; serverInputTokens?: number; rejectAll?: boolean } = {},
) {
  const { wording = "sglang", serverInputTokens = inputTokens, rejectAll = false } = options;
  const requests: { baseUrl: string; maxTokens: number; status: number }[] = [];
  const runAttempt = async ({ model, runId, sessionId }: EmbeddedRunAttemptParams) => {
    const context = {
      messages: [{ role: "user" as const, content: "word ".repeat(7_040), timestamp: 1 }],
    };
    applyOutputQuotaRetry(runId, context);
    const payload = buildOpenAICompletionsParams(
      { ...model, api: "openai-completions" },
      context,
      undefined,
    );
    const maxTokens = Number(payload.max_tokens ?? payload.max_completion_tokens);
    const requested = serverInputTokens + maxTokens;
    const rejected = model.baseUrl === baseUrl && (rejectAll || requested > servingWindow);
    requests.push({ baseUrl: model.baseUrl, maxTokens, status: rejected ? 400 : 200 });
    if (!rejected) {
      return success(sessionId);
    }
    const errorMessage =
      serverInputTokens >= servingWindow
        ? `400 The input (${serverInputTokens} tokens) is longer than ` +
          `the model's context length (${servingWindow} tokens).`
        : wording === "sglang"
          ? `400 Requested token count exceeds the model's maximum context length of ` +
            `${servingWindow} tokens. You requested a total of ${requested} tokens: ` +
            `${serverInputTokens} tokens from the input messages and ${maxTokens} ` +
            `tokens for the completion.`
          : `400 This model's maximum context length is ${servingWindow} tokens. However, ` +
            `you requested ${maxTokens} output tokens and your prompt contains at least ` +
            `${servingWindow - maxTokens + 1} input tokens.`;
    return makeEmbeddedRunnerAttempt({
      sessionIdUsed: sessionId,
      lastAssistant: buildEmbeddedRunnerAssistant({
        provider: "local-fixture",
        model: "chat",
        stopReason: "error",
        errorMessage,
      }),
    });
  };
  return { requests, runAttempt };
}

type TransportCase = {
  label: string;
  credentialWithdrawn?: boolean;
  assistantFailure?: boolean;
  localNoAuth?: boolean;
  initialNoAuth?: boolean;
  remote?: boolean;
  serverError?: boolean;
};

async function run(
  cfg: OpenClawConfig,
  runId: string,
  disableTools = true,
  thinkLevel?: "high" | "ultra" | "persistent",
) {
  const admission = prepareSystemAgentRunAdmission(cfg, runId, "test", "transport-refresh-fixture");
  try {
    return await runEmbeddedAgent({
      preparedRunAdmission: admission,
      agentId: "test",
      runId,
      sessionId: runId,
      sessionKey: `agent:test:${runId}`,
      sessionTarget: {
        agentId: "test",
        sessionId: runId,
        sessionKey: `agent:test:${runId}`,
        storePath: fixture.state.statePath("agents", "test", "agent", "openclaw-agent.sqlite"),
      },
      workspaceDir: fixture.state.workspaceDir,
      agentDir: fixture.state.agentDir("test"),
      config: cfg,
      provider: "local-fixture",
      model: "chat",
      prompt: "Preserve this admitted request exactly.",
      disableTools,
      thinkLevel,
      timeoutMs: 5000,
      enqueue: immediateEnqueue,
    });
  } finally {
    admission.close();
  }
}

async function runStoredSession(cfg: OpenClawConfig, runId: string) {
  await replaceSessionEntry(
    {
      agentId: "test",
      sessionKey: `agent:test:${runId}`,
      storePath: fixture.state.statePath("agents", "test", "agent", "openclaw-agent.sqlite"),
    },
    { sessionId: runId, updatedAt: Date.now() },
  );
  return await run(cfg, runId);
}

it.each([
  ["sglang", 128_000, 128_000, inputTokens, 29_959],
  ["sglang", 128_000, 128_000, 20_000, 20_959],
  ["vllm", 40_960, 65_536, inputTokens, estimatedQuota],
  ["vllm", 36_000, 65_536, inputTokens, estimatedQuota],
] as const)(
  "recovers the first turn by sending a smaller completion quota (%s, %i/%i, %i input tokens)",
  async (wording, contextWindow, contextTokens, serverInputTokens, quota) => {
    const session = `overflow-${wording}-${contextWindow}-${serverInputTokens}`;
    const baseUrl = `${oldUrl}/${session}`;
    const limits = { ...modelLimits, contextWindow, contextTokens };
    const initial = config(false, { baseUrl, limits });
    const server = createCompletionsServer(baseUrl, { wording, serverInputTokens });
    await publish(initial);
    attempt.mockImplementation(server.runAttempt);

    const result = await runStoredSession(initial, session);

    expect(result.payloads?.[0]?.text).toBe("recovered");
    const retryBudget = Math.min(contextWindow, servingWindow);
    expect(
      attempt.mock.calls.map(([p]) => [
        p.model.contextWindow,
        p.model.contextTokens,
        p.contextTokenBudget,
      ]),
    ).toEqual([
      [contextWindow, contextTokens, contextWindow],
      [retryBudget, servingWindow, retryBudget],
    ]);
    const recovered = [
      { baseUrl, status: 400, maxTokens: 32_768 },
      { baseUrl, status: 200, maxTokens: quota },
    ];
    expect(server.requests).toEqual(recovered);

    const next = await runStoredSession(initial, `${session}-follow-up`);
    expect(next.payloads?.[0]?.text).toBe("recovered");
    if (serverInputTokens > inputTokens) {
      recovered.push({ baseUrl, status: 400, maxTokens: estimatedQuota });
    }
    expect(server.requests).toEqual([...recovered, { baseUrl, status: 200, maxTokens: quota }]);
  },
);

it.each([
  { serverInputTokens: 45_000, quota: estimatedQuota },
  { serverInputTokens: 20_000, quota: 20_959, rejectAll: true },
])("compacts after one smaller quota with $serverInputTokens input tokens", async (testCase) => {
  const { quota, ...options } = testCase;
  const baseUrl = `${oldUrl}/overflow-${options.serverInputTokens}`;
  const initial = config(false, { baseUrl, limits: modelLimits });
  const server = createCompletionsServer(baseUrl, options);
  await publish(initial);
  attempt.mockImplementation(server.runAttempt);
  using warn = vi.spyOn(log, "warn").mockImplementation(() => {});
  using compact = vi.spyOn(compaction, "compactContextEngineWithSafetyTimeout");
  await runStoredSession(initial, `overflow-${options.serverInputTokens}`);

  expect(server.requests.slice(0, 2)).toEqual([
    { baseUrl, status: 400, maxTokens: 32_768 },
    { baseUrl, status: 400, maxTokens: quota },
  ]);
  const retryLogs = warn.mock.calls.filter(([m]) => m.includes("within the server's"));
  expect(retryLogs).toHaveLength(1);
  expect(compact).toHaveBeenCalledOnce();
});

async function refreshRoutes(route: string, changed = true, contextTokens?: number) {
  const before = `${oldUrl}/${route}`;
  const after = changed ? `${currentUrl}/${route}` : before;
  const limits = { ...modelLimits, ...(contextTokens === undefined ? {} : { contextTokens }) };
  const initial = config(false, { baseUrl: before, limits });
  await publish(initial);
  const refresh = async ({ sessionId }: EmbeddedRunAttemptParams) => {
    await publish(config(true, { baseUrl: after, limits }));
    return failure(sessionId);
  };
  return { before, after, initial, refresh };
}

it.each([
  { label: "same endpoint", changed: false, route: "overflow-same" },
  { label: "new endpoint", changed: true, route: "overflow-new" },
])("sends the right quota after transport refresh ($label)", async ({ changed, route }) => {
  const { before, after, initial, refresh } = await refreshRoutes(route, changed);
  const server = createCompletionsServer(before);
  attempt
    .mockImplementationOnce(server.runAttempt)
    .mockImplementationOnce(refresh)
    .mockImplementationOnce(server.runAttempt);

  const result = await runStoredSession(initial, route);

  expect(result.payloads?.[0]?.text).toBe("recovered");
  const expectedWindow = changed ? modelLimits.contextWindow : servingWindow;
  expect(
    attempt.mock.calls.map(([p]) => [p.model.baseUrl, p.model.contextWindow, p.contextTokenBudget]),
  ).toEqual([
    [before, modelLimits.contextWindow, modelLimits.contextWindow],
    [before, servingWindow, servingWindow],
    [after, expectedWindow, expectedWindow],
  ]);
  expect(server.requests).toEqual([
    { baseUrl: before, maxTokens: modelLimits.maxTokens, status: 400 },
    { baseUrl: after, maxTokens: changed ? modelLimits.maxTokens : estimatedQuota, status: 200 },
  ]);
});

it("uses the configured quota after leaving an endpoint with a cached window", async () => {
  const route = "overflow-cached-refresh";
  const { before, after, initial, refresh } = await refreshRoutes(route, true, 128_000);
  const server = createCompletionsServer(before);
  recordModelServingContextLimit(
    { id: "chat", api: "openai-completions", baseUrl: before, tokens: servingWindow },
    "local-fixture",
  );
  attempt
    .mockImplementationOnce(async (params) => {
      await server.runAttempt(params);
      return await refresh(params);
    })
    .mockImplementation(server.runAttempt);

  const result = await runStoredSession(initial, route);

  expect(result.payloads?.[0]?.text).toBe("recovered");
  expect(server.requests).toEqual([
    { baseUrl: before, maxTokens: estimatedQuota, status: 200 },
    { baseUrl: after, maxTokens: modelLimits.maxTokens, status: 200 },
  ]);
});

it("records an overflow only on the endpoint that rejects the request after refresh", async () => {
  const { before, after, initial, refresh } = await refreshRoutes("overflow-record");
  const server = createCompletionsServer(after);
  attempt.mockImplementationOnce(refresh).mockImplementation(server.runAttempt);

  const result = await runStoredSession(initial, "overflow-record");

  const route = { id: "chat", provider: "local-fixture", api: "openai-completions" } as const;
  expect(readRecordedModelServingContextLimit({ ...route, baseUrl: before })).toBeUndefined();
  const recorded = readRecordedModelServingContextLimit({ ...route, baseUrl: after });
  expect(recorded?.tokens).toBe(servingWindow);
  expect(result.payloads?.[0]?.text).toBe("recovered");
  expect(server.requests).toEqual([
    { baseUrl: after, status: 400, maxTokens: 32_768 },
    { baseUrl: after, status: 200, maxTokens: 29_959 },
  ]);
});

it("sends typed Interactions records again after a strict proxy retry with a warm schema cache", async () => {
  const { finalizeAgentTools } = await import("./agent-tools.finalize.js");
  const { extractModelCompat } = await import("../plugins/provider-model-compat.js");
  const { normalizeAgentRuntimeTools } = await import("./runtime-plan/tools.js");
  const { fakeTool } = await import("./test-helpers/fake-tool.js");
  const baseUrl = "https://generativelanguage.googleapis.com/v1beta";
  const native = config(false, { baseUrl, api: "google-interactions" });
  const proxy = config(true, { baseUrl: remoteUrl, api: "google-interactions" });
  const reset = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  const send = vi
    .fn<typeof fetch>(async () =>
      sseResponse([
        { event_type: "step.delta", delta: { type: "text", text: "recovered" } },
        { event_type: "interaction.completed", interaction: { status: "completed" } },
      ]),
    )
    .mockRejectedValueOnce(reset)
    .mockRejectedValueOnce(reset);
  const runtime = createNodeLlmRuntime(createApiRegistry(), { buildModelFetch: () => send });
  registerBuiltInApiProviders(runtime.registry);
  const parameters = Type.Object({
    env: Type.Record(Type.String(), Type.String(), { additionalProperties: false }),
  });
  const tool = { ...fakeTool("set_env", "Set environment values"), parameters };
  const schemas: unknown[] = [];
  await publish(native);
  attempt.mockImplementation(async (params) => {
    const { model, provider } = params;
    const prepared = finalizeAgentTools({
      tools: [tool],
      modelProvider: provider,
      modelId: model.id,
      modelApi: model.api,
      modelCompat: extractModelCompat(model),
      preparedModelRuntime: params.preparedModelRuntime,
      hookContext: {},
      wrapBeforeToolCallHook: false,
    });
    schemas.push(prepared[0]?.parameters);
    const tools = normalizeAgentRuntimeTools({ ...params, tools: prepared, modelApi: model.api });
    const lastAssistant = await runtime.completeSimple(
      model,
      { messages: [], tools },
      { apiKey: params.resolvedApiKey },
    );
    if (lastAssistant.stopReason === "error" && schemas.length <= 2) {
      await publish(schemas.length === 1 ? proxy : native);
    }
    return makeEmbeddedRunnerAttempt({
      sessionIdUsed: params.sessionId,
      lastAssistant,
      assistantTexts: lastAssistant.content.flatMap((block) =>
        block.type === "text" ? [block.text] : [],
      ),
    });
  });
  await run(native, "gemini-record-retry", false);
  const requests = send.mock.calls.map(([input, init]) => new Request(input, init));
  expect(requests.map((request) => request.url)).toEqual(
    [baseUrl, remoteUrl, baseUrl].map((root) => root + "/interactions?alt=sse"),
  );
  for (const [index, request] of requests.entries()) {
    const body: unknown = await request.json();
    expect
      .soft(body)
      .toHaveProperty(
        "tools.0.parameters.properties.env",
        index === 1
          ? { type: "object" }
          : { type: "object", additionalProperties: { type: "string" } },
      );
  }
  expect(schemas[2]).toBe(schemas[0]);
});

it.each(["rejecting release", "hung release", "rejecting discard"] as const)(
  "preserves the successful turn after %s",
  async (scenario) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubEnv("OPENCLAW_AGENT_CLEANUP_TIMEOUT_MS", "100");
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const disposalStarted = createDeferredCore();
    const disposalFinished = createDeferredCore();
    const acquire = preparedModelRuntime.acquirePreparedModelRuntimeSnapshot;
    const acquireSpy = vi
      .spyOn(preparedModelRuntime, "acquirePreparedModelRuntimeSnapshot")
      .mockImplementation(async (...args) => {
        const lease = await acquire(...args);
        return {
          ...lease,
          [Symbol.asyncDispose]: async () => {
            await lease[Symbol.asyncDispose]();
            disposalStarted.resolve();
            if (scenario === "hung release") {
              await disposalFinished.promise;
            } else {
              throw new Error("fixture lease disposal failed");
            }
          },
        };
      });
    try {
      const initial = config();
      const discard = scenario === "rejecting discard";
      const current = config(true, {
        baseUrl: discard ? remoteUrl : currentUrl,
        noAuth: discard,
      });
      await publish(initial);
      attempt.mockImplementationOnce(async (params) => {
        await publish(current);
        return failure(params.sessionId);
      });
      attempt.mockImplementationOnce(async (params) => {
        expect(params).toMatchObject({
          model: { baseUrl: discard ? oldUrl : currentUrl },
          resolvedApiKey: discard ? "synthetic-old-key" : "synthetic-current-key",
        });
        return success(params.sessionId);
      });
      const result = run(initial, `cleanup-${scenario.replaceAll(" ", "-")}`);
      const settled = vi.fn();
      void result.then(settled, settled);
      const assertion = expect(result).resolves.toMatchObject({
        payloads: [{ text: "recovered" }],
      });
      await disposalStarted.promise;
      if (scenario === "hung release") {
        await vi.advanceTimersByTimeAsync(99);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      await assertion;
      expect((await result).meta.error).toBeUndefined();
      expect(attempt).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          scenario === "hung release" ? "agent cleanup timed out" : "fixture lease disposal failed",
        ),
      );
    } finally {
      disposalFinished.resolve();
      acquireSpy.mockRestore();
      warn.mockRestore();
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  },
);

it("retries a rejected Persistent request at the offered off level", async () => {
  const initial = config(false, { api: "openai-responses" });
  Object.assign(initial.models.providers["local-fixture"].models[0]!, {
    reasoning: true,
    params: { persistentReasoning: { api: "openai-responses", baseUrl: oldUrl, deadline: "24h" } },
    compat: {
      thinkingLevels: ["off", "high", "persistent"],
      supportedReasoningEfforts: ["none", "high"],
    },
  });
  await publish(initial);
  attempt.mockImplementationOnce(async ({ sessionId }) =>
    makeEmbeddedRunnerAttempt({
      sessionIdUsed: sessionId,
      terminal: {
        kind: "failed",
        source: "prompt",
        error: new Error("Unsupported reasoning_effort. Supported values are: off."),
      },
    }),
  );
  attempt.mockImplementationOnce(async ({ sessionId }) => success(sessionId));
  const result = await run(initial, "persistent-retry", true, "persistent");
  expect(attempt.mock.calls.map(([p]) => p.thinkLevel)).toEqual(["persistent", "off"]);
  expect(result.payloads?.[0]?.text).toBe("recovered");
});

it.each([
  ["high", oldUrl, "low"],
  ["high", currentUrl, "high"],
  ["ultra", currentUrl, "ultra"],
] as const)("retries %s at the offered level and recovers on %s", async (choice, url, expected) => {
  const initial = config();
  const current = config(true, { baseUrl: url });
  for (const cfg of [initial, current]) {
    Object.assign(cfg.models.providers["local-fixture"].models[0]!, {
      reasoning: true,
      compat: {
        thinkingLevels: ["off", "low", "high"],
        supportedReasoningEfforts: ["low", "high"],
      },
    });
  }
  await publish(initial);
  attempt.mockImplementationOnce(async ({ sessionId }) =>
    makeEmbeddedRunnerAttempt({
      sessionIdUsed: sessionId,
      terminal: {
        kind: "failed",
        source: "prompt",
        error: new Error("Reasoning is mandatory for this endpoint. Supported values are: low."),
      },
    }),
  );
  attempt.mockImplementationOnce(async ({ sessionId }) => {
    await publish(current);
    return failure(sessionId);
  });
  attempt.mockImplementationOnce(async ({ sessionId }) => success(sessionId));
  const result = await run(initial, `effort-${choice}-${expected}`, true, choice);
  expect(attempt.mock.calls.map(([p]) => [p.model.baseUrl, p.thinkLevel])).toEqual([
    [oldUrl, choice],
    [oldUrl, "low"],
    [url, expected],
  ]);
  expect(result.payloads?.[0]?.text).toBe("recovered");
});

it.each<TransportCase>([
  { label: "changed origin" },
  { label: "unchanged origin", assistantFailure: true },
  { label: "local no-auth transport", credentialWithdrawn: true, localNoAuth: true },
  {
    label: "initial local no-auth transport",
    credentialWithdrawn: true,
    localNoAuth: true,
    initialNoAuth: true,
  },
  { label: "unavailable remote credential", credentialWithdrawn: true, remote: true },
  { label: "server-error", serverError: true },
])(
  "keeps credentials and endpoint coherent after a $label publication",
  async ({
    label,
    credentialWithdrawn = false,
    assistantFailure = false,
    localNoAuth = false,
    initialNoAuth = false,
    remote = false,
    serverError = false,
  }) => {
    const before = oldUrl;
    const after = remote ? remoteUrl : assistantFailure ? before : currentUrl;
    const initial = config(false, { noAuth: initialNoAuth });
    const current = config(true, {
      baseUrl: after,
      noAuth: credentialWithdrawn,
      ...(serverError ? {} : { limits: { contextWindow: 32_000, maxTokens: 4096 } }),
    });
    if (!serverError) {
      current.agents.defaults.model = "local-fixture/unrelated-model";
    }
    await publish(initial);
    const history = [
      { role: "user" as const, content: "Original recorded request.", timestamp: 1 },
    ];
    const observations: EmbeddedRunAttemptParams[] = [];
    attempt.mockImplementation(async (params) => {
      observations.push({ ...params });
      if (observations.length === 1) {
        if (!serverError) {
          expect(params).toMatchObject({
            model: { baseUrl: before, headers: { "X-Local-Route": "old-route" } },
            resolvedApiKey: initialNoAuth ? CUSTOM_LOCAL_AUTH_MARKER : "synthetic-old-key",
            prompt: "Preserve this admitted request exactly.",
          });
        }
        await publish(current);
        return makeEmbeddedRunnerAttempt({
          sessionIdUsed: params.sessionId,
          messagesSnapshot: serverError ? [] : history,
          terminal: assistantFailure
            ? { kind: "ok" }
            : failure(params.sessionId, serverError).terminal,
          lastAssistant: assistantFailure
            ? buildEmbeddedRunnerAssistant({
                api: "openai-completions",
                provider: "local-fixture",
                model: "chat",
                stopReason: "error",
                errorMessage: "Connection error.",
                diagnostics: [
                  {
                    type: "provider_transport_failure",
                    timestamp: 1,
                    error: { message: "Connection error." },
                    details: { eventsEmitted: false, phase: "before_message_stream_start" },
                  },
                ],
              })
            : undefined,
        });
      }
      return success(params.sessionId);
    });

    const runId = serverError ? "server-error" : `connection-${label.replaceAll(" ", "-")}`;
    const result = await run(initial, runId);

    expect(result.payloads?.[0]?.text).toBe("recovered");
    expect(observations).toHaveLength(2);
    const first = observations[0]!;
    const retry = observations[1]!;
    if (serverError) {
      expect(retry).toMatchObject({
        model: { baseUrl: oldUrl, headers: { "X-Local-Route": "old-route" } },
        resolvedApiKey: "synthetic-old-key",
      });
      expect(retry.config).toBe(initial);
      return;
    }
    expect(retry).toMatchObject({
      provider: "local-fixture",
      modelId: "chat",
      resolvedApiKey: localNoAuth
        ? CUSTOM_LOCAL_AUTH_MARKER
        : credentialWithdrawn
          ? "synthetic-old-key"
          : "synthetic-current-key",
      model: {
        baseUrl: credentialWithdrawn && !localNoAuth ? before : after,
        contextWindow: 16_000,
        maxTokens: 2048,
        headers: {
          "X-Local-Route": credentialWithdrawn && !localNoAuth ? "old-route" : "current-route",
          ...(localNoAuth ? { Authorization: null } : {}),
        },
      },
      continuation: undefined,
      prompt: expect.stringContaining("Continue the current task from the existing transcript"),
      skipPreparedUserTurnMessage: true,
      suppressNextUserMessagePersistence: true,
    });
    expect(first.admittedRunContext).toBeDefined();
    expect(retry.admittedRunContext).toBe(first.admittedRunContext);
    expect(retry.config).toBe(initial);
    expect(retry.sessionTarget).toMatchObject({
      agentId: "test",
      sessionId: runId,
      sessionKey: `agent:test:${runId}`,
    });
  },
);
