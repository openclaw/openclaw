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
const preparedModelRuntime = await import("./prepared-model-runtime.js");
const { refreshPreparedModelRuntimeSnapshots } = preparedModelRuntime;
const { log } = await import("./embedded-agent-runner/logger.js");
const { prepareSystemAgentRunAdmission } = await import("./admitted-run-context.js");
const { setRuntimeConfigSnapshot } = await import("../config/runtime-snapshot.js");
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
    limits?: { contextWindow: number; maxTokens: number };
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

it.each([
  "clamped",
  "changed",
  "cycle",
  "summary",
  "proxy-offer",
  "proxy-summary",
  "proxy-transient",
  "proxy-unrelated-status",
  "proxy-note",
  "structured",
] as const)("only resends a changed request after an effort rejection (%s)", async (scenario) => {
  const cycle = scenario === "cycle";
  const note = scenario === "proxy-note";
  const clamped = scenario === "clamped" || note;
  const summary = scenario === "summary" || scenario === "proxy-summary";
  const noRetry = summary || scenario === "proxy-transient" || note;
  const levels = cycle ? ["low", "medium", "high"] : ["low", "high"];
  const { getProviderPromptState, wrapStreamFnWithProviderPromptState } =
    await import("./embedded-agent-runner/provider-prompt-state.js");
  const initial = config();
  Object.assign(initial.models.providers["local-fixture"].models[0]!, {
    reasoning: true,
    compat: {
      supportsReasoningEffort: true,
      thinkingLevels: levels,
      supportedReasoningEfforts: levels,
    },
  });
  const lowOffer = "Unsupported reasoning_effort. Supported values are: low.";
  const valueOffer = "Unsupported value. Supported values are: low.";
  const proxyOffer = {
    message: valueOffer,
    param: "reasoning.effort",
    description: "x".repeat(570),
  };
  const rejectedSummary = { message: "Reasoning is required.", param: "reasoning.summary" };
  const message = {
    clamped: lowOffer,
    changed: lowOffer,
    cycle: "Unsupported reasoning_effort. Supported values are: medium, low.",
    summary: rejectedSummary.message,
    "proxy-offer": "Proxy rejected request.",
    "proxy-summary": lowOffer,
    "proxy-transient": lowOffer,
    "proxy-unrelated-status": JSON.stringify({
      attempts: [{ status: 422, details: { error: proxyOffer } }],
    }),
    "proxy-note": lowOffer,
    structured: valueOffer,
  }[scenario];
  const error = {
    message,
    type: "invalid_request_error",
    param: scenario === "summary" ? rejectedSummary.param : "reasoning_effort",
    ...(scenario === "proxy-offer"
      ? { attempts: [{ status: 400, details: { error: proxyOffer } }] }
      : {}),
    ...(scenario === "proxy-summary"
      ? { attempts: [{ details: { error: rejectedSummary } }] }
      : {}),
    ...(scenario === "proxy-unrelated-status"
      ? {
          attempts: [{ status: 503, details: { error: { ...proxyOffer, param: "service_tier" } } }],
        }
      : {}),
    ...(note ? { metadata: { raw: "Routing note" } } : {}),
    ...(scenario === "proxy-transient" || note
      ? { attempts: [{ status: 503, details: { error: { message: "Invalid reasoning_effort" } } }] }
      : {}),
  };
  const failures: { errorBody?: string; errorCode?: string; errorType?: string }[] = [];
  const send = vi
    .fn<typeof fetch>(async () =>
      sseResponse([
        {
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "recovered" },
              finish_reason: "stop",
            },
          ],
        },
      ]),
    )
    .mockResolvedValueOnce(Response.json({ error }, { status: 400 }));
  if (cycle) {
    send.mockResolvedValueOnce(
      Response.json(
        {
          error: { message: lowOffer, type: "invalid_request_error", param: "reasoning_effort" },
        },
        { status: 400 },
      ),
    );
  }
  const runtime = createNodeLlmRuntime(createApiRegistry(), { buildModelFetch: () => send });
  registerBuiltInApiProviders(runtime.registry);
  await publish(initial);
  attempt.mockImplementation(async (params) => {
    const { model, runId, sessionId, thinkLevel } = params;
    if (thinkLevel !== "high" && thinkLevel !== "low" && thinkLevel !== "medium") {
      throw new Error("Unexpected attempt level");
    }
    const stream = await wrapStreamFnWithProviderPromptState({
      state: getProviderPromptState(runId),
      effectiveContextTokenBudget: 16_000,
      streamFn: (...args) => runtime.streamSimple(...args),
      transformPayload: async (body) =>
        (clamped || cycle) && thinkLevel === "low"
          ? Object.assign({}, body, { reasoning_effort: "high" })
          : body,
    })(
      model,
      { messages: [{ role: "user", content: params.prompt, timestamp: 1 }] },
      {
        apiKey: params.resolvedApiKey,
        reasoning: thinkLevel,
      },
    );
    const lastAssistant = await stream.result();
    if (lastAssistant.stopReason === "error") {
      const { errorBody, errorCode, errorType } = lastAssistant;
      failures.push({ errorBody, errorCode, errorType });
    }
    return makeEmbeddedRunnerAttempt({
      sessionIdUsed: sessionId,
      lastAssistant,
      assistantTexts: lastAssistant.content.flatMap((block) =>
        block.type === "text" ? [block.text] : [],
      ),
    });
  });
  const result = run(initial, "effort-guard-" + scenario, true, "high");
  if (clamped || cycle || noRetry) {
    await expect(result).rejects.toMatchObject({
      name: "FailoverError",
      reason: "format",
      status: 400,
      code: "400",
      rawError: "400 " + message + (note ? "\nRouting note" : ""),
    });
    expect(failures).toHaveLength(noRetry ? 1 : cycle ? 3 : 2);
    expect(failures[0]?.errorBody).toContain(
      JSON.stringify(summary ? rejectedSummary.param : error.param),
    );
    if (!noRetry) {
      expect(failures.at(-1)).toEqual(failures[0]);
    }
    if (cycle) {
      expect(failures[1]?.errorBody).toContain(lowOffer);
    }
  } else {
    expect((await result).payloads?.[0]?.text).toBe("recovered");
  }
  expect(attempt.mock.calls.map(([p]) => p.thinkLevel)).toEqual(
    noRetry ? ["high"] : cycle ? ["high", "medium", "low"] : ["high", "low"],
  );
  const sent = await Promise.all(
    send.mock.calls.map(([input, init]) => new Request(input, init).json()),
  );
  expect(sent).toMatchObject(
    clamped || noRetry
      ? [{ reasoning_effort: "high" }]
      : [{ reasoning_effort: "high" }, { reasoning_effort: cycle ? "medium" : "low" }],
  );
});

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
