import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, vi } from "vitest";
import { resolveAgentReasoningOption } from "../../../../packages/agent-core/src/reasoning.js";
import { createAiTransportHost, runWithAiTransportHost } from "../../../../packages/ai/src/host.js";
import {
  streamAnthropic,
  streamSimpleAnthropic,
} from "../../../../packages/ai/src/providers/anthropic.js";
import { createAnthropicMessagesTransportStreamFn } from "../../../../packages/ai/src/transports/anthropic-transport-stream.js";
import {
  modelRequestBodyState,
  recordModelResponseRequestBodyContinuity,
  withModelRequestBodyBytes,
} from "../../../../packages/ai/src/transports/model-request-body.js";
import { projectProviderError } from "../../../../packages/ai/src/utils/provider-error.js";
import { recordSelectedProviderRequestCredential } from "../../../../packages/ai/src/utils/provider-failure.js";
import type { ThinkLevel } from "../../../auto-reply/thinking.shared.js";
import type { AssistantMessage } from "../../../llm/types.js";
import { loadBundledPluginFacade } from "../../../test-utils/bundled-plugin-public-surface.js";
import type { AgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import {
  buildEmbeddedRunnerAssistant,
  makeEmbeddedRunnerAttempt,
} from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import {
  beginThinkingAttempt,
  getProviderPromptState,
  readSessionForkContext,
  wrapStreamFnWithProviderPromptState,
} from "../provider-prompt-state.js";
import { selectEmbeddedAgentStream } from "../stream-resolution.js";
import { mapThinkingLevel } from "../utils.js";
import type { handleEmbeddedAssistantFailure } from "./assistant-failure.js";
import { resolveEmbeddedRunAttemptTerminalState } from "./terminal-outcome.js";

export type AssistantFailureInput = Parameters<typeof handleEmbeddedAssistantFailure>[0];

export function makeAssistantFailureInput(
  overrides: Partial<AssistantMessage>,
  options: {
    terminal?: AgentRunAttemptTerminal;
    fallbackConfigured?: boolean;
    profileId?: string;
  } = {},
): AssistantFailureInput & { normalizedAttempt: { attemptAssistant: AssistantMessage } } {
  const assistant = buildEmbeddedRunnerAssistant({
    provider: "anthropic",
    model: "test-model",
    stopReason: "error",
    content: [{ type: "text", text: "Partial answer" }],
    ...overrides,
  });
  const attempt = makeEmbeddedRunnerAttempt({
    terminal: options.terminal ?? { kind: "ok" },
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
  });
  const { provider, model } = assistant;
  return {
    runInput: {
      runParams: {
        sessionId: "session:assistant-failover",
        sessionFile: "/tmp/openclaw-assistant-failover-test/session.jsonl",
        runId: "run:assistant-failover",
        workspaceDir: "/tmp/openclaw-assistant-failover-test",
        prompt: "Respond to the user",
        timeoutMs: 60_000,
      },
      fallbackConfigured: options.fallbackConfigured ?? true,
      suspendForFailure: vi.fn(),
      agentDir: "/tmp/openclaw-assistant-failover-test",
      isProbeSession: false,
    },
    normalizedAttempt: {
      attempt,
      attemptAssistant: assistant,
      currentAttemptAssistant: assistant,
      terminalState: resolveEmbeddedRunAttemptTerminalState({ attempt, assistant }),
      activeErrorContext: { provider, model },
    },
    preparedRuntime: {
      provider,
      modelId: model,
      model: { id: model },
      attemptAuthProfileStore: { version: 1, profiles: {} },
      maybeRefreshRuntimeAuthForAuthError: vi.fn(async () => false),
    },
    runtime: {
      attemptedThinking: new Set(["high"]),
      thinkLevel: "high",
      lastProfileId: options.profileId,
      pluginHarnessOwnsTransport: false,
    },
    providerOwner: undefined,
    getThinkLevel: () => "low",
    runtimeAuthRetry: false,
    failover: {
      resolveAuthProfileFailureReason: vi.fn(() => null),
      maybeMarkAuthProfileFailure: vi.fn(async () => {}),
      advanceAuthProfile: vi.fn(async () => false),
      transientRetryCount: 0,
      overloadProfileRotationLimit: 3,
      rateLimitProfileRotations: 0,
    },
    emptyErrorRetries: 0,
    overloadProfileRotations: 0,
    previousRetryFailoverReason: null,
    traceAttempts: [],
    suspensionSessionId: "session:assistant-failover",
  };
}

export const foregroundMessagesRetryCases: {
  name: string;
  sentEffort?: "low" | "high";
  offered: string[];
  allowed: ThinkLevel[];
  retry?: ThinkLevel;
}[] = [
  {
    name: "first disabled request with an enabled alias offer",
    offered: ["minimal"],
    allowed: ["minimal"],
    retry: "minimal",
  },
  {
    name: "same offered effort",
    sentEffort: "low",
    offered: ["low"],
    allowed: ["low"],
    retry: undefined,
  },
  {
    name: "different offered effort",
    sentEffort: "high",
    offered: ["low"],
    allowed: ["low"],
    retry: "low",
  },
  {
    name: "same effort without an offer list",
    sentEffort: "low",
    offered: [],
    allowed: ["low"],
    retry: undefined,
  },
  {
    name: "keeps the single minimum fallback without an advertised alternative",
    sentEffort: "low",
    offered: [],
    allowed: ["low", "high"],
    retry: undefined,
  },
  {
    name: "different effort without an offer list",
    sentEffort: "high",
    offered: [],
    allowed: ["low"],
    retry: "low",
  },
  {
    name: "same effort offered through the minimal alias",
    sentEffort: "low",
    offered: ["minimal"],
    allowed: ["minimal"],
    retry: undefined,
  },
  {
    name: "different effort offered through the minimal alias",
    sentEffort: "high",
    offered: ["minimal"],
    allowed: ["minimal"],
    retry: "minimal",
  },
  {
    name: "later distinct offer after a rejected alias",
    sentEffort: "low",
    offered: ["minimal", "high"],
    allowed: ["minimal", "high"],
    retry: "high",
  },
];

type MessagesFixture = {
  sentEffort?: "low" | "medium" | "high";
  offered: readonly string[];
  allowed: readonly ThinkLevel[];
  level?: "off" | "medium";
};

function makeMessagesFixture({ sentEffort, offered, allowed, level = "off" }: MessagesFixture) {
  const rejection = "Reasoning is mandatory for this endpoint";
  const message = offered.length
    ? rejection + ". Supported values are: " + offered.join(", ") + "."
    : rejection;
  const compat = { supportsTemperature: true, thinkingLevels: ["off", ...allowed] };
  const model = makeProviderModelFixture<"anthropic-messages">({
    id: "claude-opus-5-5",
    provider: "test-messages",
    api: "anthropic-messages",
    baseUrl: "https://service.example.invalid",
    reasoning: true,
    thinkingLevelMap: sentEffort ? { off: "low" } : undefined,
    compat,
    params: { claudeCapabilities: { disabledThinking: true } },
  });
  const requests: Request[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    const response = Response.json(
      { type: "error", error: { type: "invalid_request_error", message } },
      { status: 400, headers: { "retry-after-ms": "250" } },
    );
    recordModelResponseRequestBodyContinuity(response, request.url);
    recordSelectedProviderRequestCredential(response.headers);
    return response;
  };
  const assertDispatch = async () => {
    expect(requests).toHaveLength(1);
    const request = requests[0];
    assert(request);
    const body = await request.json();
    if (sentEffort) {
      expect(body).toMatchObject({
        thinking: { type: "adaptive" },
        output_config: { effort: sentEffort },
      });
    } else {
      expect(body).toMatchObject({ thinking: { type: "disabled" } });
      expect(body).not.toHaveProperty("output_config.effort");
    }
  };
  return { model, fetch, assertDispatch, message, level, requests };
}

export async function rejectMessagesThinkingAttempt(options: MessagesFixture) {
  const { model, fetch, assertDispatch, message, level } = makeMessagesFixture(options);
  const host = createAiTransportHost({ buildModelFetch: () => fetch });
  const stream = createAnthropicMessagesTransportStreamFn();
  const result = await runWithAiTransportHost(host, () =>
    stream(
      model,
      { messages: [{ role: "user", content: "fixture", timestamp: 1 }] },
      {
        apiKey: "fixture-key",
        reasoning: options.sentEffort ? resolveAgentReasoningOption(model, level) : "off",
        onPayload:
          options.sentEffort === "high"
            ? (payload) => {
                const output = asOptionalRecord(asOptionalRecord(payload)?.output_config);
                assert(output);
                output.effort = options.sentEffort;
              }
            : undefined,
      },
    ),
  );
  const assistant = await result.result();
  await assertDispatch();
  expect(assistant.stopReason).toBe("error");
  expect(assistant.errorMessage).toContain(message);
  return { model, assistant };
}

export async function rejectMessagesPromptThinkingAttempt(options: MessagesFixture) {
  const { model, fetch, assertDispatch, message } = makeMessagesFixture(options);
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const sdk = new Anthropic({
    apiKey: "fixture-key",
    baseURL: model.baseUrl,
    maxRetries: 0,
    fetch: withModelRequestBodyBytes(undefined, fetch, { canonicalProjection: true }),
  });
  const error = await sdk.messages
    .create({
      model: model.id,
      messages: [{ role: "user", content: "fixture" }],
      max_tokens: 64,
      ...(options.sentEffort
        ? {
            thinking: { type: "adaptive" as const },
            output_config: { effort: options.sentEffort },
          }
        : { thinking: { type: "disabled" as const } }),
    })
    .asResponse()
    .then(
      () => undefined,
      (reason: unknown) => reason,
    );
  assert(error instanceof Error);
  await assertDispatch();
  expect(error.message).toContain(message);
  const projection = projectProviderError(error);
  expect(projection.errorMessage).not.toBe(error.message);
  return { model, error, projection };
}

export function createForegroundMessagesRetryFixture(params: {
  adapter: "managed" | "sdk" | "vertex";
  runId: string;
  route: Set<ThinkLevel>;
  offered?: readonly string[];
  pingOnHigh?: boolean;
  firstResponsePath?: string;
}) {
  const { model, fetch, requests } = makeMessagesFixture({
    sentEffort: "low",
    offered: params.offered ?? ["minimal", "high"],
    allowed: ["minimal", "low", "high"],
  });
  const host = createAiTransportHost({
    buildModelFetch: () => async (input, init) => {
      const response = await fetch(input, init);
      const request = requests.at(-1);
      if (params.firstResponsePath && requests.length === 1 && request) {
        recordModelResponseRequestBodyContinuity(
          response,
          new URL(params.firstResponsePath, request.url).href,
        );
      }
      const body = params.pingOnHigh && (await request?.clone().json());
      return body && body.output_config?.effort === "high"
        ? new Response(
            'event: ping\ndata: {"type":"ping"}\n\n' +
              'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Fixture terminal"}}\n\n',
            { headers: { "content-type": "text/event-stream" } },
          )
        : response;
    },
  });
  const send =
    params.adapter === "managed"
      ? createAnthropicMessagesTransportStreamFn()
      : streamSimpleAnthropic;
  const vertex = params.adapter === "vertex" ? createVertexRetryFixtureStream(model) : undefined;
  const runSignal = new AbortController().signal;
  const sharedOptions = {};
  const sharedState = modelRequestBodyState(sharedOptions);
  const sharedKeys = Reflect.ownKeys(sharedOptions);
  const selected = selectEmbeddedAgentStream({
    currentStreamFn: undefined,
    llmRuntime: defaultLlmRuntime,
    model,
    sessionId: params.runId,
    signal: runSignal,
    resolvedApiKey: "fixture-key",
    providerStreamFn: async (active, context, options) => {
      expect(active).toBe(model);
      const dispatchOptions: typeof options = params.firstResponsePath
        ? options
        : {
            ...options,
            onPayload: (payload, requestModel) => options?.onPayload?.(payload, requestModel),
          };
      return vertex
        ? (await vertex)(model, context, dispatchOptions)
        : send(model, context, dispatchOptions);
    },
  });
  const stream = selected.wrapApiKey(
    wrapStreamFnWithProviderPromptState({
      streamFn: selected.streamFn,
      state: getProviderPromptState(params.runId),
      effectiveContextTokenBudget: 1_000,
    }),
  );
  return {
    model,
    async dispatch(
      level: "off" | "minimal" | "low" | "high",
      options?: { wireModel?: string; signal?: AbortSignal },
    ) {
      beginThinkingAttempt(params.runId, params.route, level);
      params.route.add(level);
      return await runWithAiTransportHost(host, async () => {
        const result = await stream(
          model,
          { messages: [{ role: "user", content: "fixture", timestamp: 1 }] },
          {
            ...sharedOptions,
            apiKey: "fixture-key",
            reasoning: resolveAgentReasoningOption(model, mapThinkingLevel(level)),
            signal: options?.signal ?? new AbortController().signal,
            onPayload: options?.wireModel
              ? (payload) => ({ ...asOptionalRecord(payload), model: options.wireModel })
              : undefined,
          },
        );
        const output = await result.result();
        expect(sharedState).not.toHaveProperty("checkMessagesRetry");
        if (!vertex) {
          expect(sharedState.reportsBytes).toBe(true);
        }
        expect(Reflect.ownKeys(sharedOptions)).toEqual(sharedKeys);
        return output;
      });
    },
    forkContext() {
      return readSessionForkContext({ modelId: model.id, model, runId: params.runId });
    },
    async requests() {
      return await Promise.all(
        requests.map(async (r) => {
          const body = await r.clone().json();
          return { model: body.model, effort: body.output_config?.effort };
        }),
      );
    },
  };
}

async function createVertexRetryFixtureStream(
  model: ReturnType<typeof makeMessagesFixture>["model"],
) {
  const { createAnthropicVertexStreamFn } = await loadBundledPluginFacade<
    typeof import("../../../../extensions/anthropic-vertex/api.js")
  >({
    pluginId: "anthropic-vertex",
    artifactBasename: "api.js",
  });
  type Deps = NonNullable<Parameters<typeof createAnthropicVertexStreamFn>[3]>;
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const createAuth = function FixtureGoogleAuth() {
    return {};
  } as unknown as Deps["GoogleAuth"];
  const createClient = function FixtureVertexClient(
    options: ConstructorParameters<Deps["AnthropicVertex"]>[0],
  ) {
    return new Anthropic({
      apiKey: "fixture-key",
      baseURL: options.baseURL,
      fetch: options.fetch,
      maxRetries: options.maxRetries,
    });
  } as unknown as Deps["AnthropicVertex"];
  return createAnthropicVertexStreamFn("fixture", "us-east5", model.baseUrl, {
    GoogleAuth: createAuth,
    AnthropicVertex: createClient,
    streamAnthropic: (active, context, options) => {
      expect(active).toBe(model);
      return streamAnthropic(model, context, options);
    },
  });
}
