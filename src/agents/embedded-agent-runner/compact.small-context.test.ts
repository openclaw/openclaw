import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { createOpenAIResponsesTransportStreamFn } from "@openclaw/ai/transports";
import type { StreamFn } from "@openclaw/llm-core";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  requestBody,
  sseResponse,
} from "../../../packages/ai/src/transports/openai-responses-prompt-observer.test-support.js";
import { exactToolGrant } from "../../shared/tool-grant.js";
import { providerResponse } from "../embedded-agent-runner.wire.test-support.js";
import { CONFIG_DIR_NAME } from "../package-metadata.js";
import {
  createAssistant,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../sessions/agent-session-loop-correctness.test-support.js";
import * as checkpointRuntime from "../sessions/compaction/checkpoint.js";
import { checkpointText } from "../sessions/compaction/checkpoint.test-support.js";
import { SessionManager } from "../sessions/session-manager.js";
import { SettingsManager } from "../sessions/settings-manager.js";
import { transformTransportMessages } from "../transport-message-transform.js";
import { useCompactHooksSessionFixture } from "./compact.hooks.fixture.test-support.js";
import {
  buildConfiguredAgentSystemPromptMock,
  createOpenClawCodingToolsMock,
  getApiKeyForModelMock,
  limitHistoryTurnsMock,
  loadCompactHooksHarness,
  resolveBootstrapContextForRunMock,
  resolveContextWindowInfoMock,
  resolveModelMock,
} from "./compact.hooks.harness.js";
import { createCompactHooksResolvedModel } from "./compact.hooks.metadata.test-support.js";

const sessionKey = "agent:main:small-window";
const pendingRequest = "What was the code word?";
const fixture = useCompactHooksSessionFixture(sessionKey);
let compact: Awaited<
  ReturnType<typeof loadCompactHooksHarness>
>["compactEmbeddedAgentSessionDirect"];
let storePath: string;
let prepared: Awaited<ReturnType<typeof fixture.prepareSession>>;
registerAgentSessionLoopTestLifecycle();

beforeAll(async () => {
  // mock-isolation: Keep the real session and runner on the same CheckpointSummaryError class across the harness reset.
  vi.doMock("../sessions/compaction/checkpoint.js", () => checkpointRuntime);
  compact = (await loadCompactHooksHarness()).compactEmbeddedAgentSessionDirect;
  storePath = await fixture.prepare();
});
beforeEach(async () => {
  prepared = await fixture.prepareSession();
});

type CheckpointFailure = {
  message?: string;
  trace?: string;
  param?: string;
  code?: string | number;
  attempts?: {
    status?: number;
    details?: string | (CheckpointFailure & { error?: CheckpointFailure });
  }[];
  type?: string;
  status?: number;
  response?: { status: number };
  streamCode?: string;
};
type RetryCase = {
  first?: CheckpointFailure;
  second: CheckpointFailure;
  sameBody?: boolean;
  outcome: "blocked" | "recovered" | "no retry" | "next offer";
};
const effortFailure = { message: "Unsupported reasoning_effort. Supported values are: low." };
const summaryFailure = { message: "Reasoning is required.", param: "reasoning.summary" };

async function compactWithSentTools(
  trigger: "manual" | "overflow",
  {
    disableTools = false,
    disableAutomatic = false,
    supportsTools,
    bootstrapWorkspaceDir,
    failOver = false,
    rejection,
    checkpoint = "current",
    grantedOver,
  }: {
    grantedOver?: string;
    checkpoint?: "current" | "primary" | "routed" | "absent";
    failOver?: boolean;
    rejection?: RetryCase;
    disableTools?: boolean;
    disableAutomatic?: boolean;
    supportsTools?: boolean;
    bootstrapWorkspaceDir?: string;
  } = {},
) {
  const { guardSessionManager } = await import("../session-tool-result-guard-wrapper.js");
  const { createAgentSession } = await import("../sessions/sdk.js");
  const { resolveEmbeddedAgentStream } = await import("./stream-resolution.js");
  const nextOffer = rejection?.outcome === "next offer";
  const levels = nextOffer ? ["low", "medium", "high"] : ["low", "high"];
  const model = {
    ...testModel,
    provider: "openai",
    id: "gpt-5.4",
    baseUrl: "https://api.openai.com/v1",
    contextWindow: failOver ? 8_000 : 32_768,
    maxTokens: 1_024,
    ...(rejection
      ? {
          reasoning: true,
          compactionThinkingDefault: "high" as const,
          compat: { thinkingLevels: levels, supportedReasoningEfforts: levels },
        }
      : {}),
  };
  const manager = SessionManager.inMemory(prepared.workspaceDir);
  const sent = { name: "tool_search", description: "Search deferred tools.", parameters: {} };
  if (checkpoint === "current") {
    await manager.appendCustomEntryAsync("openclaw.system-prompt", { tools: [sent] });
  }
  const deferred = { ...sent, description: "d".repeat(3_000), label: "", execute: vi.fn() };
  const registry = Array.from({ length: 40 }, (_, index) => ({ ...deferred, name: `d${index}` }));
  if (supportsTools !== false && !disableTools) {
    createOpenClawCodingToolsMock.mockReturnValueOnce([sent, ...registry] as never);
  }
  for (let turn = 0; turn < 8; turn++) {
    await manager.appendMessageAsync({
      role: "user",
      content: `Remember code word copper. Document ${turn}. ${"older context ".repeat(failOver ? 800 : 200)}`,
      timestamp: turn * 2 + 1,
    });
    await manager.appendMessageAsync(createAssistant(model, [{ type: "text", text: "ACK" }]));
  }
  if (trigger === "overflow") {
    await manager.appendMessageAsync({
      role: "user",
      content: pendingRequest,
      timestamp: Date.now(),
    });
  }
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 300, reserveTokens: 1_024 },
    retry: { enabled: false },
  });
  resolveContextWindowInfoMock.mockReturnValue({ tokens: model.contextWindow });
  resolveModelMock.mockImplementation(() => ({
    ...createCompactHooksResolvedModel(model.provider, model.id),
    // Only the newly selected model lacks tools. The saved turns predate this fallback.
    model: supportsTools === false ? { ...model, compat: { supportsTools } } : model,
  }));
  limitHistoryTurnsMock.mockImplementation((messages) => messages);
  vi.mocked(guardSessionManager).mockReturnValue(manager);
  vi.mocked(createAgentSession).mockImplementation(
    ({
      model: activeModel,
      customTools,
      callableToolNames,
      thinkingLevel,
      rejectedCompactionRequests,
    }) => {
      if (rejection) {
        settingsManager.setDefaultThinkingLevel(thinkingLevel);
      }
      return createTestSession({
        model: activeModel,
        customTools,
        callableToolNames,
        sessionManager: manager,
        settingsManager,
        rejectedCompactionRequests,
      });
    },
  );
  const summary = "The code word is copper. Eight source documents were acknowledged.";
  const { getModelTransportContext } = await import("../../llm/model-transport-context.js");
  let headersTimeoutMs: number | undefined;
  const requests: Request[] = [];
  const captureFetch: typeof fetch = async (input, init) => {
    headersTimeoutMs = getModelTransportContext()?.headersTimeoutMs;
    requests.push(new Request(input, init));
    if (rejection && requests.length <= 2) {
      const {
        status = 400,
        streamCode,
        ...error
      }: CheckpointFailure = requests.length === 1
        ? (rejection.first ?? effortFailure)
        : rejection.second;
      if (streamCode) {
        return sseResponse([
          {
            type: "response.failed",
            response: { error: { code: streamCode, ...error }, output: [] },
          },
        ]);
      }
      const type = status === 429 ? "rate_limit_error" : "invalid_request_error";
      return Response.json({ error: { type, ...error } }, { status });
    }
    return providerResponse({
      api: "openai-responses",
      model: model.id,
      id: "resp_fixture",
      messageId: "msg_fixture",
      text: checkpointText({ Goal: summary }),
      calls: [],
    }).response;
  };
  const host = createAiTransportHost({
    transformTransportMessages,
    buildModelFetch: () => captureFetch,
  });
  const transport = createOpenAIResponsesTransportStreamFn();
  const alternateBodies = rejection && !rejection.sameBody;
  let coldIndex = 0;
  const summaryStream = vi.fn<StreamFn>((activeModel, context, options) =>
    runWithAiTransportHost(host, () =>
      transport(
        activeModel,
        alternateBodies ? { ...context, systemPrompt: coldIndex++ % 2 ? "B" : "A" } : context,
        {
          ...options,
          // A payload override collapses medium onto high, but may leave low usable.
          ...(rejection && !(nextOffer && options?.reasoning === "low")
            ? { reasoning: "high" }
            : {}),
          apiKey: "synthetic",
        },
      ),
    ),
  );
  vi.mocked(resolveEmbeddedAgentStream).mockReturnValue({
    streamFn: summaryStream,
    strategy: "session-custom",
  });

  const lastMessage = manager.buildSessionContext().messages.at(-1);
  const runtime = {};
  const primary = "gpt-5.4-pro";
  if (checkpoint === "primary" || checkpoint === "routed") {
    const prompt = await import("./session-prompt-state.js");
    const { createStubTool } = await import("../test-helpers/agent-tool-stubs.js");
    using lease = prompt.retainEmbeddedSessionPromptState(prepared.sessionId);
    const routeKey = prompt.buildSystemPromptRouteKey({
      provider: model.provider,
      model: checkpoint === "primary" ? primary : model.id,
      api: model.api,
      baseUrl: model.baseUrl,
      surface: grantedOver,
    });
    const scope = {
      state: lease.state,
      routeKey,
      entries: manager.getBranch(),
      toolPolicy: "fixture",
    };
    prompt.prepareSessionToolSurface({
      ...scope,
      tools: [createStubTool(checkpoint === "primary" ? "primary_only" : sent.name)],
    });
    prompt.prepareSessionSystemPrompt({ ...scope, systemPrompt: "Pinned" }).commit();
    await prompt.persistSessionSystemPrompt(lease.state, (type, data) =>
      manager.appendCustomEntryAsync(type, data),
    );
  }
  if (failOver) {
    // A failed primary leaves its foreground budget on the shared recovery context.
    const { attachCompactionAccountingRecorder } =
      await import("./run/compaction-accounting-bridge.js");
    const { createCompactionRequestBudget } =
      await import("../sessions/compaction/request-budget.js");
    const primaryModel = { ...model, id: primary, contextWindow: 128_000 };
    resolveModelMock.mockReturnValueOnce({
      ...createCompactHooksResolvedModel(model.provider, primary),
      model: primaryModel,
    });
    getApiKeyForModelMock.mockRejectedValueOnce(
      Object.assign(new Error("Too many requests"), { status: 429 }),
    );
    attachCompactionAccountingRecorder(runtime, {
      requestBudget: createCompactionRequestBudget({
        contextWindow: primaryModel.contextWindow,
        reserveTokens: 1_024,
        tools: [sent],
      }),
    });
  }
  const history = structuredClone(manager.getEntries());
  const result = await compact({
    agentId: "main",
    sessionId: prepared.sessionId,
    sessionKey,
    sessionFile: sessionKey,
    sessionTarget: { agentId: "main", sessionId: prepared.sessionId, sessionKey, storePath },
    workspaceDir: prepared.workspaceDir,
    bootstrapWorkspaceDir: trigger === "overflow" ? bootstrapWorkspaceDir : undefined,
    config: disableAutomatic
      ? { agents: { defaults: { compaction: { enabled: false } } } }
      : bootstrapWorkspaceDir && trigger === "manual"
        ? { agents: { entries: { main: { workspace: bootstrapWorkspaceDir } } } }
        : {},
    provider: model.provider,
    model: failOver ? primary : model.id,
    ...(failOver
      ? {
          modelFallbacksOverride: [`${model.provider}/${model.id}`],
          contextEngineRuntimeContext: runtime,
        }
      : {}),
    trigger,
    disableTools,
    toolsAllow: grantedOver ? exactToolGrant([sent.name]) : undefined,
    force: trigger === "manual",
    tokenBudget: 512,
  });

  if (rejection) {
    const recovered = rejection.outcome === "recovered" || nextOffer;
    expect(
      summaryStream.mock.calls.map((call) => call[2]?.reasoning),
      result.reason,
    ).toEqual(
      nextOffer
        ? ["high", "high", "medium", "medium", "low"]
        : rejection.outcome === "no retry"
          ? ["high", "high"]
          : ["high", "high", "low", "low"],
    );
    if (rejection.first === summaryFailure && rejection.second === effortFailure) {
      expect(result.reason).toContain("Unsupported reasoning_effort");
      expect(result.reason).not.toContain("Reasoning is required.");
    }
    expect(requests).toHaveLength(recovered ? 3 : 2);
    expect(result, result.reason).toMatchObject({ ok: recovered, compacted: recovered });
    const [body, second, third] = await Promise.all(
      requests.map(async (request) =>
        requestBody({ headers: request.headers, body: await request.arrayBuffer() }),
      ),
    );
    expect(body).toMatchObject({ reasoning: { effort: "high" } });
    if (alternateBodies) {
      expect(second).toMatchObject({ reasoning: { effort: "high" } });
      expect(second).not.toEqual(body);
      if (recovered) {
        expect(third).toEqual(second);
      }
    } else {
      expect(second).toEqual(body);
      if (nextOffer) {
        expect(third).toMatchObject({ reasoning: { effort: "low" } });
      }
    }
    expect(manager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(
      recovered ? 1 : 0,
    );
    if (recovered) {
      expect(manager.buildSessionContext().messages[0]).toMatchObject({
        role: "compactionSummary",
        summary: expect.stringContaining(summary),
      });
    }
    return {
      details: result.result?.details,
      messages: manager.buildSessionContext().messages,
      body,
    };
  }
  expect(result, result.reason).toMatchObject({ ok: true, compacted: true });
  expect(summaryStream).toHaveBeenCalledOnce();
  expect(requests).toHaveLength(1);
  const request = expectDefined(requests[0], "checkpoint request");
  expect(request.method).toBe("POST");
  expect(request.url).toBe("https://api.openai.com/v1/responses");
  const body = await requestBody({ headers: request.headers, body: await request.arrayBuffer() });
  if (failOver) {
    expect(resolveModelMock.mock.calls.map(([, id]) => id)).toEqual([primary, model.id]);
    const input = JSON.stringify(body.input);
    expect(input).toContain("older context");
    expect(input.length / 4).toBeLessThan(model.contextWindow);
  }
  expect(body).toMatchObject({ model: model.id, stream: true, tool_choice: "none" });
  const deferredChat = grantedOver === "code-mode" || grantedOver === "tools";
  expect(body.tools).toEqual(
    supportsTools === false || checkpoint === "primary" || checkpoint === "absent" || deferredChat
      ? []
      : [expect.objectContaining({ name: sent.name })],
  );
  expect(body).not.toHaveProperty("context_management");
  expect(body.input).not.toContainEqual(expect.objectContaining({ type: "compaction" }));
  const instruction: unknown = Array.isArray(body.input) ? body.input.at(-1) : undefined;
  expect(instruction).toMatchObject({
    role: "user",
    content: [
      {
        type: "input_text",
        text: expect.stringContaining(checkpointRuntime.CHECKPOINT_INSTRUCTION_MARKER),
      },
    ],
  });
  expect(manager.getEntries().slice(0, history.length)).toEqual(history);
  expect(manager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
  const { messages } = manager.buildSessionContext();
  expect(messages[0]).toMatchObject({
    role: "compactionSummary",
    summary: expect.stringContaining(summary),
  });
  expect(messages.at(-1)).toEqual(lastMessage);
  return { details: result.result?.details, messages, body, headersTimeoutMs };
}

const structuredEffort = {
  message: "Unsupported value. Supported values are: low.",
  param: "reasoning.effort",
};
// The provider projection keeps a longer message than its 500-character body.
const longEffortFailure = { message: effortFailure.message + " " + "x".repeat(510) };
const multipleOffers = {
  ...structuredEffort,
  message: "Unsupported value. Supported values are: medium, low.",
};
it.each([
  [
    "next offer",
    { first: multipleOffers, second: multipleOffers, sameBody: true, outcome: "next offer" },
  ],
  [
    "separate offers for the same body",
    {
      first: { ...structuredEffort, message: "Unsupported value. Supported values are: medium." },
      second: structuredEffort,
      sameBody: true,
      outcome: "next offer",
    },
  ],
  ["same body", { sameBody: true, second: effortFailure, outcome: "blocked" }],
  ["distinct bodies", { second: effortFailure, outcome: "blocked" }],
  [
    "unavailable offer",
    {
      second: { message: "Unsupported reasoning_effort. Supported values are: max." },
      outcome: "blocked",
    },
  ],
  ["no offer", { second: { message: "Unsupported reasoning effort." }, outcome: "blocked" }],
  [
    "unsupported parameter",
    { second: { message: "Unsupported parameter: 'reasoning_effort'." }, outcome: "blocked" },
  ],
  ["structured offer", { first: structuredEffort, second: structuredEffort, outcome: "blocked" }],
  [
    "structured invalid effort",
    { second: { message: "Invalid value", param: "reasoning_effort" }, outcome: "blocked" },
  ],
  [
    "a typed effort rejection without an offer",
    {
      second: {
        status: 422,
        param: "reasoning.effort",
        code: "invalid_value",
        message: "The request could not be processed.",
      },
      outcome: "blocked",
    },
  ],
  [
    "a proxy effort rejection with only the field and code",
    {
      second: {
        message: "No successful routes.",
        attempts: [
          { status: 422, details: { error: { param: "reasoning.effort", code: "invalid_value" } } },
        ],
      },
      outcome: "blocked",
    },
  ],
  [
    "wrong field",
    { second: { message: "Invalid value", param: "service_tier" }, outcome: "recovered" },
  ],
  [
    "rate limit",
    {
      second: { status: 429, message: "Rate limit exceeded for high reasoning effort" },
      outcome: "recovered",
    },
  ],
  [
    "rate limit with a field and offer",
    { second: { status: 429, ...structuredEffort }, outcome: "recovered" },
  ],
  [
    "structured server failure",
    { second: { ...structuredEffort, code: "server_error" }, outcome: "recovered" },
  ],
  [
    "structured overload",
    { second: { ...structuredEffort, type: "overloaded_error" }, outcome: "recovered" },
  ],
  [
    "server code with truncated body",
    { second: { ...longEffortFailure, code: "server_error" }, outcome: "recovered" },
  ],
  [
    "numeric upstream failure with truncated body",
    { second: { ...longEffortFailure, code: 503 }, outcome: "recovered" },
  ],
  [
    "numeric code in the final proxy attempt",
    {
      second: {
        ...effortFailure,
        attempts: [{ details: { error: { ...structuredEffort, code: 503 } } }],
      },
      outcome: "recovered",
    },
  ],
  [
    "authentication failure in the final proxy attempt",
    {
      second: {
        message: "All target providers failed.",
        attempts: [
          {
            status: 401,
            details: { error: { message: "Invalid API key. Requested reasoning_effort: high." } },
          },
        ],
      },
      outcome: "recovered",
    },
  ],
  [
    "status in the final proxy attempt",
    {
      second: {
        ...effortFailure,
        attempts: [{ status: 503, details: { error: structuredEffort } }],
      },
      outcome: "recovered",
    },
  ],
  [
    "nested 503 behind a verbose proxy trace",
    {
      second: {
        ...effortFailure,
        attempts: [
          {
            status: 400,
            details: {
              error: {
                message: "Invalid reasoning_effort",
                trace: "x".repeat(600),
                attempts: [
                  { status: 503, details: { error: { message: "Invalid reasoning_effort" } } },
                ],
              },
            },
          },
        ],
      },
      outcome: "recovered",
    },
  ],
  [
    "long proxy history ending in a transient failure",
    {
      second: {
        ...effortFailure,
        attempts: [
          { status: 400, details: { error: { message: "x".repeat(600) } } },
          { status: 503, details: { error: structuredEffort } },
        ],
      },
      outcome: "recovered",
    },
  ],
  [
    "upstream code inside a verbose final failure without a status",
    {
      second: {
        ...effortFailure,
        attempts: [{ details: { error: { message: "x".repeat(600), code: 503 } } }],
      },
      outcome: "recovered",
    },
  ],
  [
    "upstream failure larger than the preview",
    {
      second: {
        ...effortFailure,
        attempts: [{ status: 503, details: { error: { message: "x".repeat(600) } } }],
      },
      outcome: "recovered",
    },
  ],
  [
    "a matching failure reports a 503 outside the rendered JSON",
    {
      second: {
        message: JSON.stringify({
          attempts: [{ status: 400, details: "Invalid reasoning_effort" }],
        }),
        response: { status: 503 },
      },
      outcome: "recovered",
    },
  ],
  [
    "a matching final attempt supplies the missing 503 code",
    {
      second: {
        message: JSON.stringify({
          attempts: [{ status: 422, details: { error: structuredEffort } }],
        }),
        attempts: [{ status: 422, details: { error: { ...structuredEffort, code: 503 } } }],
      },
      outcome: "recovered",
    },
  ],
  [
    "a 503 beside the nested validation code on the last attempt",
    {
      second: {
        message: "All target providers failed.",
        attempts: [
          {
            details: {
              code: 503,
              error: { message: "Invalid value", param: "reasoning.effort", code: "invalid_value" },
            },
          },
        ],
      },
      outcome: "recovered",
    },
  ],
  [
    "a matching 503 conflicts with the displayed validation code",
    {
      second: {
        message: JSON.stringify({
          attempts: [
            { status: 422, details: { error: { ...structuredEffort, code: "invalid_value" } } },
          ],
        }),
        attempts: [{ status: 422, details: { error: { ...structuredEffort, code: 503 } } }],
      },
      outcome: "recovered",
    },
  ],
  [
    "a rejected service tier only mentions effort",
    {
      second: {
        message: "Invalid service tier with reasoning effort high. Summaries are optional.",
      },
      outcome: "recovered",
    },
  ],
  [
    "the selected account error only describes the requested effort",
    {
      second: {
        message: "Proxy failed",
        attempts: [
          {
            details: {
              code: "invalid_api_key",
              message: "Invalid API key. Requested reasoning_effort: high.",
            },
          },
        ],
      },
      outcome: "recovered",
    },
  ],
  [
    "an earlier account error does not mask the final effort rejection",
    {
      second: {
        message: "Proxy failed",
        attempts: [
          { details: { code: "invalid_api_key", message: "Invalid API key." } },
          { status: 400, details: "Invalid reasoning_effort" },
        ],
      },
      outcome: "blocked",
    },
  ],
  [
    "SDK displays the full proxy body after a transient failure",
    {
      second: { attempts: [{ status: 503, details: "Invalid reasoning_effort" }] },
      outcome: "recovered",
    },
  ],
  [
    "SDK displays the full proxy body after a validation failure",
    {
      second: { attempts: [{ status: 400, details: "Invalid reasoning_effort" }] },
      outcome: "blocked",
    },
  ],
  [
    "verbose proxy wrapper with a transient final status",
    {
      second: {
        ...effortFailure,
        trace: "x".repeat(600),
        attempts: [{ status: 503, details: "Invalid reasoning_effort" }],
      },
      outcome: "recovered",
    },
  ],
  [
    "status prefix on a final text detail",
    {
      second: {
        message: "All target providers failed.",
        attempts: [{ details: "503 Invalid reasoning_effort" }],
      },
      outcome: "recovered",
    },
  ],
  [
    "final proxy status with plain text",
    {
      second: {
        message: "Invalid reasoning_effort",
        attempts: [{ status: 503, details: "Service unavailable" }],
      },
      outcome: "recovered",
    },
  ],
  [
    "final proxy status with only a provider code",
    {
      second: {
        ...effortFailure,
        attempts: [{ status: 429, details: { error: { code: "rate_limit_exceeded" } } }],
      },
      outcome: "recovered",
    },
  ],
  [
    "long proxy history ending in a status alone",
    {
      second: {
        ...effortFailure,
        attempts: [
          { status: 400, details: { error: { message: "x".repeat(600) } } },
          { status: 429 },
        ],
      },
      outcome: "recovered",
    },
  ],
  [
    "long proxy history ending in a flat summary rejection",
    {
      second: {
        ...effortFailure,
        attempts: [
          { status: 400, details: { error: { message: "x".repeat(600) } } },
          { status: 400, details: summaryFailure },
        ],
      },
      outcome: "recovered",
    },
  ],
  [
    "long proxy history ending in an effort rejection",
    {
      second: {
        message: "All target providers failed.",
        attempts: [
          { status: 503, details: { error: { message: "x".repeat(600) } } },
          { status: 400, details: { error: structuredEffort } },
        ],
      },
      outcome: "blocked",
    },
  ],
  [
    "proxy validation masking an upstream response failure",
    {
      second: {
        ...effortFailure,
        attempts: [
          {
            details: {
              status: 400,
              response: { status: 503 },
              message: "Invalid reasoning_effort",
            },
          },
        ],
      },
      outcome: "recovered",
    },
  ],
  [
    "proxy status with a numeric upstream error",
    {
      second: {
        ...effortFailure,
        attempts: [{ status: 400, details: { error: { ...structuredEffort, code: 503 } } }],
      },
      outcome: "recovered",
    },
  ],
  [
    "proxy label with an upstream effort rejection",
    {
      second: {
        message: "All target providers failed.",
        code: "server_error",
        attempts: [{ status: 400, details: { error: structuredEffort } }],
      },
      outcome: "blocked",
    },
  ],
  [
    "earlier transient proxy attempt",
    {
      second: {
        ...effortFailure,
        attempts: [
          { status: 503, details: { error: { message: "busy" } } },
          { status: 400, details: { error: structuredEffort } },
        ],
      },
      outcome: "blocked",
    },
  ],
  [
    "overload type with truncated body",
    { second: { ...longEffortFailure, type: "overloaded_error" }, outcome: "recovered" },
  ],
  [
    "server failure after HTTP success",
    {
      second: {
        streamCode: "server_error",
        message: "503 Unsupported reasoning_effort. Supported values are: low.",
      },
      outcome: "recovered",
    },
  ],
  ["busy", { second: { message: "busy" }, outcome: "recovered" }],
  [
    "summary only",
    { first: summaryFailure, second: summaryFailure, sameBody: true, outcome: "no retry" },
  ],
  [
    "summary then effort",
    { first: summaryFailure, second: effortFailure, sameBody: true, outcome: "blocked" },
  ],
] satisfies [string, RetryCase][])(
  "retries only cold bodies without an effort rejection (%s)",
  async (_, rejection) => {
    await compactWithSentTools("manual", { rejection });
  },
);

it.each(["manual", "overflow"] as const)(
  "uses the agent's context and only project instructions on %s",
  async (trigger) => {
    const agent = fixture.makeTempDir("compact-agent-");
    const project = prepared.workspaceDir;
    await Promise.all([
      writeFile(join(agent, "AGENTS.md"), "Canonical instructions"),
      writeFile(join(agent, "SOUL.md"), "Canonical agent voice"),
      writeFile(join(project, "AGENTS.md"), "Execution instructions"),
      writeFile(join(project, "SOUL.md"), "Unrelated project voice"),
    ]);
    const files =
      await vi.importActual<typeof import("../bootstrap-files.js")>("../bootstrap-files.js");
    const prompt = await vi.importActual<typeof import("../system-prompt-config.js")>(
      "../system-prompt-config.js",
    );
    resolveBootstrapContextForRunMock.mockImplementation(files.resolveBootstrapContextForRun);
    buildConfiguredAgentSystemPromptMock.mockImplementation(
      prompt.buildConfiguredAgentSystemPrompt,
    );
    const { body } = await compactWithSentTools(trigger, { bootstrapWorkspaceDir: agent });
    const wire = JSON.stringify(body);
    expect(wire).toContain("Canonical instructions");
    expect(wire).toContain("Canonical agent voice");
    expect(wire).toContain("Execution instructions");
    expect(wire).not.toContain("Unrelated project voice");
  },
);

it("uses the project response header timeout for a manual checkpoint", async () => {
  const dir = join(prepared.workspaceDir, CONFIG_DIR_NAME);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "settings.json"),
    JSON.stringify({ retry: { provider: { timeoutMs: 12_345 } } }),
  );
  const settings = await import("../agent-project-settings.js");
  const actual = await vi.importActual<typeof settings>("../agent-project-settings.js");
  vi.mocked(settings.createPreparedEmbeddedAgentSettingsManager).mockImplementationOnce(
    actual.createPreparedEmbeddedAgentSettingsManager,
  );
  const result = await compactWithSentTools("manual");
  expect(result.headersTimeoutMs).toBe(12_345);
});

it("compacts with the model window beside the sent tools, not the deferred registry", async () => {
  await compactWithSentTools("manual");
});

it.each(["manual", "overflow"] as const)(
  "fits the %s checkpoint to a smaller fallback after the primary fails",
  async (trigger) => {
    await compactWithSentTools(trigger, { failOver: true });
  },
);

it("keeps the matching route's pinned schemas during recovery", async () => {
  await compactWithSentTools("overflow", { failOver: true, checkpoint: "routed" });
});

it.each(["code-mode", "tools", "direct", "exact-grant"])(
  "omits the chat's deferred tools from an exact grant's recovery (%s)",
  async (grantedOver) => {
    await compactWithSentTools("overflow", { checkpoint: "routed", grantedOver });
  },
);

it("skips the primary's schemas and the deferred registry after a preparation failure", async () => {
  await compactWithSentTools("overflow", { failOver: true, checkpoint: "primary" });
});

it.each(["manual", "overflow"] as const)("omits unpinned schemas on %s", async (trigger) => {
  await compactWithSentTools(trigger, { checkpoint: "absent" });
});

it("retains only the pinned prefix with tool choice disabled on a tool-free recovery", async () => {
  await compactWithSentTools("overflow", { disableTools: true, checkpoint: "routed" });
  expect(createOpenClawCodingToolsMock).not.toHaveBeenCalled();
  const { createAgentSession } = await import("../sessions/sdk.js");
  expect(vi.mocked(createAgentSession).mock.calls[0]?.[0]?.callableToolNames).toEqual(new Set());
});

it("omits pinned schemas when the current model cannot use tools", async () => {
  await compactWithSentTools("manual", { supportsTools: false });
  expect(createOpenClawCodingToolsMock).not.toHaveBeenCalled();
});

it("allows a manual checkpoint with automatic compaction off", async () => {
  await compactWithSentTools("manual", { disableAutomatic: true });
});

it("keeps the pending request once on overflow with automatic compaction off", async () => {
  const { details, messages } = await compactWithSentTools("overflow", { disableAutomatic: true });
  expect(details).toMatchObject({ latestUnresolvedUserRequest: pendingRequest });
  expect(
    messages.filter((message) => message.role === "user" && message.content === pendingRequest),
  ).toHaveLength(1);
});
