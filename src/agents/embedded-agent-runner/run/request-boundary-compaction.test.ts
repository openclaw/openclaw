import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";
import {
  createBoundaryAwareStreamFnForModel,
  resolveWrappedOutputReservation,
} from "@openclaw/ai/transports";
import type { Context, Model, ProviderReplayState, StreamFn } from "@openclaw/llm-core";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { Type } from "typebox";
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { isPendingBackgroundResultMessage } from "../../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { IMAGE_OMISSION_CUSTOM_TYPE } from "../../../../packages/agent-core/src/harness/session/image-omission.js";
import { configureAiTransportHost, getAiTransportHost } from "../../../../packages/ai/src/host.js";
import { streamSimpleAnthropic } from "../../../../packages/ai/src/providers/anthropic.js";
import { makeCompletionsChunk } from "../../../../packages/ai/src/transports/openai-completions.test-support.js";
import { createOpenAIResponsesTransportStreamFn } from "../../../../packages/ai/src/transports/openai-responses-client.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { toDatabaseOptions } from "../../../config/sessions/session-accessor.sqlite-scope-helpers.js";
import { resolveSqliteTranscriptScope } from "../../../config/sessions/session-accessor.sqlite-scope.js";
import {
  capturePreparedTranscriptModelPromptProjection,
  rewritePreparedTranscriptMessageAtAnchor,
} from "../../../config/sessions/session-message-rewrite.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../../config/sessions/session-transcript-anchor-read.js";
import * as transcriptAnchors from "../../../config/sessions/session-transcript-anchor-read.js";
import { runWithSessionTranscriptReadFence } from "../../../config/sessions/session-transcript-read-fence.js";
import { waitForSessionTranscriptProjection } from "../../../config/sessions/session-transcript-reconcile.js";
import type { OpenClawConfig } from "../../../config/types.js";
import { encodePngRgb } from "../../../media/png-encode.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../../plugins/hooks.test-helpers.js";
import { commitBackgroundResultToSession } from "../../../sessions/background-session-result.js";
import { withSessionTurn } from "../../../sessions/session-controller.admission.js";
import { sessionChanges, type SessionRowChange } from "../../../sessions/session-row-changes.js";
import {
  createUserTurnTranscriptRecorder,
  type UserTurnTranscriptRecorder,
} from "../../../sessions/user-turn-transcript.js";
import { readModelPromptProjection } from "../../../sessions/user-turn-transcript.message.js";
import { CONTEXT_OVERFLOW_ERROR_MESSAGE } from "../../../shared/assistant-error-format.js";
import { runOpenClawAgentWriteAdmission } from "../../../state/openclaw-agent-write-admission.js";
import { loadBundledPluginFacade } from "../../../test-utils/bundled-plugin-public-surface.js";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "../../../test-utils/plugin-registration.js";
import { useSessionStoreTempDirs } from "../../../test-utils/session-state-cleanup.js";
import { applyAgentCompactionSettingsFromConfig } from "../../agent-settings.js";
import {
  clearBoundaryMaintenance,
  clearHistoryGuardSummaryTimeouts,
  declineEngineCompaction,
  waitForHeldSummary,
} from "../../context-pressure.js";
import {
  extractObservedOverflowContextWindow,
  extractObservedOverflowTokenCount,
  isCompactionFailureError,
} from "../../embedded-agent-helpers/context-overflow-observation.js";
import { classifyFailoverReason } from "../../failover/classify.js";
import { isLikelyContextOverflowError } from "../../failover/context-overflow.js";
import { FailoverError } from "../../failover/error.js";
import { createOpenAICompletionsPayloadPolicyWrapper } from "../../openai-completions-payload-policy.js";
import { persistIdleSummary } from "../../prompt-cache-idle-summary-store.js";
import {
  clearPromptCacheKeepWarmState,
  notePromptCacheKeepWarmChange,
  promptCacheKeepWarmCandidateKey,
  promptCacheKeepWarmState,
} from "../../prompt-cache-keep-warm-candidates.js";
import type { AgentMessage } from "../../runtime/index.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import {
  appendHistory,
  createAssistant,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import {
  agentSessionRunWarmCompaction,
  type AgentSessionEvent,
} from "../../sessions/agent-session-types.js";
import type { AgentSession } from "../../sessions/agent-session.js";
import { CHECKPOINT_INSTRUCTION_MARKER } from "../../sessions/compaction/checkpoint.js";
import { checkpointText } from "../../sessions/compaction/checkpoint.test-support.js";
import { prepareAgentCompactionWork } from "../../sessions/compaction/preparation.js";
import {
  createFreshLlmBoundaryTokenEstimator,
  estimateJsonPayloadTokenPressure,
  SAFETY_MARGIN,
} from "../../sessions/context-token-pressure.js";
import { countImageBytes } from "../../sessions/image-omission.js";
import { sessionManagerReleaseTranscript } from "../../sessions/session-manager-core.js";
import { sessionManagerReadTranscriptBranch } from "../../sessions/session-manager-view-types.js";
import { withSessionManagerWrite } from "../../sessions/session-manager-write-admission.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import { TOOL_FAILURE_INSTRUCTION } from "../../tool-outcome-instructions.js";
import { wrapStreamFnWithModelRequestGate } from "../model-request-hook.js";
import { createPromptCacheRequestObserver } from "../prompt-cache-request-observer.js";
import { clearProviderPromptState, getProviderPromptState } from "../provider-prompt-state.js";
import {
  createToolResultPromptProjectionState,
  persistSessionSystemPrompt,
  prepareSessionSystemPrompt,
  retainEmbeddedSessionPromptState,
} from "../session-prompt-state.js";
import { normalizeMessagesForLlmBoundary } from "./attempt-llm-boundary.js";
import { submitEmbeddedAttemptPrompt } from "./attempt-prompt-submit.js";
import { removeTrailingRequestBoundaryCompactedMessage } from "./attempt-transcript-helpers.js";
import { buildPromptImageFailureNotice, hydratePromptMediaMessages } from "./images.js";
import { resolvePersistedRequestAnchor } from "./preemptive-compaction.js";
import {
  createEngineRequestedCompactionBoundary,
  createRequestBoundaryCompaction,
} from "./request-boundary-compaction.js";
import {
  isRequestBoundaryCompactedMessage,
  RequestBoundaryCompactedSignal,
} from "./request-boundary-signal.js";
import { buildRuntimeContextCustomMessage } from "./runtime-context-prompt.js";
import { resolveEmbeddedSessionContextLimits } from "./session-context-limits.js";

// mock-isolation: records the boundary's lifecycle calls; the real hooks need a Gateway.
const hookCalls = vi.hoisted(() => [] as string[]);
vi.mock("../compaction-hooks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../compaction-hooks.js")>()),
  runCompactionHooks: async (params: { phase: string }) => {
    hookCalls.push(`hooks:${params.phase}`);
  },
  runPostCompactionSideEffects: async () => {
    hookCalls.push("post-compaction");
  },
}));
registerAgentSessionLoopTestLifecycle();
const initialHost = getAiTransportHost();
const model = {
  id: "claude-sonnet-4-6",
  name: "Claude Sonnet 4.6",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32_000,
  maxTokens: 512,
} satisfies Model<"anthropic-messages">;

type Payload = {
  system?: unknown;
  tools?: unknown;
  messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }>;
  input?: unknown[];
  [key: string]: unknown;
};
type Reply =
  | "summary"
  | "tool"
  | "length"
  | "done"
  | "summary+tool"
  | "tool-unless-none"
  | "hang"
  | "slow-summary"
  | "slow-done"
  | "billing-error"
  | "overloaded"
  | "too-long"
  | "fetch-failed"
  | "socket-hang-up";
let requests: Payload[];
let requestUrls: string[];
let replies: Reply[];
let slowGapMs: number;
let slowDeltas: number;
let beforeSummaryReply: (() => Promise<void>) | undefined;

const anthropicEvents = (
  reply: Exclude<
    Reply,
    | "tool-unless-none"
    | "hang"
    | "slow-summary"
    | "slow-done"
    | "billing-error"
    | "overloaded"
    | "too-long"
    | "fetch-failed"
    | "socket-hang-up"
  >,
) => {
  const toolBlock = { type: "tool_use", id: "toolu_fixture", name: "lookup", input: {} };
  const text =
    reply === "summary" || reply === "summary+tool"
      ? checkpointText({ Goal: "Keep the codeword copper." })
      : "done";
  const textBlocks = [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
  ];
  const toolBlocks = (index: number) => [
    { type: "content_block_start", index, content_block: toolBlock },
    { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_stop", index },
  ];
  const calls = reply === "tool" || reply === "summary+tool";
  return [
    {
      type: "message_start",
      message: {
        id: "msg_fixture",
        model: model.id,
        usage: { input_tokens: 30, output_tokens: 0 },
      },
    },
    ...(reply === "tool" ? toolBlocks(0) : textBlocks),
    ...(reply === "summary+tool" ? toolBlocks(1) : []),
    {
      type: "message_delta",
      delta: {
        stop_reason: calls ? "tool_use" : reply === "length" ? "max_tokens" : "end_turn",
      },
      usage: { input_tokens: 30, output_tokens: 5 },
    },
    { type: "message_stop" },
  ];
};

const responsesEvents = (reply: "summary" | "done") => {
  const text = reply === "summary" ? checkpointText({ Goal: "Keep the codeword copper." }) : "done";
  const item = {
    type: "message",
    id: "msg_fixture",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  return [
    { type: "response.created", response: { id: "resp_fixture", status: "in_progress" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress", content: [] },
    },
    {
      type: "response.content_part.added",
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    {
      type: "response.output_text.delta",
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      delta: text,
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_fixture",
        status: "completed",
        output: [item],
        usage: { input_tokens: 30, output_tokens: 5, total_tokens: 35 },
      },
    },
  ];
};

beforeEach(() => {
  hookCalls.length = 0;
  requests = [];
  requestUrls = [];
  replies = [];
  slowGapMs = 300;
  slowDeltas = 6;
  beforeSummaryReply = undefined;
  const captureFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    requestUrls.push(request.url);
    const raw = Buffer.from(await request.arrayBuffer());
    const payload = JSON.parse(
      (request.headers.get("content-encoding") === "zstd"
        ? zstdDecompressSync(raw)
        : raw
      ).toString(),
    ) as Payload;
    requests.push(payload);
    if (isSummaryRequest(payload)) {
      await beforeSummaryReply?.();
    }
    const next = replies.shift() ?? "done";
    if (next === "too-long") {
      const message = "Your input exceeds the context window of this model.";
      return Response.json({ error: { type: "invalid_request_error", message } }, { status: 400 });
    }
    if (next === "overloaded") {
      const error = { type: "overloaded_error", message: "Overloaded" };
      return Response.json({ type: "error", error }, { status: 529 });
    }
    if (next === "billing-error") {
      return new Response(
        JSON.stringify({
          error: { type: "insufficient_balance_error", message: "Insufficient Balance" },
        }),
        { status: 402, headers: { "content-type": "application/json" } },
      );
    }
    if (next === "hang") {
      return await new Promise<Response>(() => {});
    }
    if (next === "fetch-failed") {
      throw new TypeError("fetch failed");
    }
    if (next === "socket-hang-up") {
      throw new Error("socket hang up");
    }
    if (next === "slow-summary" || next === "slow-done") {
      const summary = next === "slow-summary";
      const text = summary
        ? checkpointText({ Goal: "Keep the codeword copper." })
        : "No checkpoint sections here. ".repeat(10);
      const step = Math.ceil(text.length / slowDeltas);
      const events: Array<{ type: string }> = anthropicEvents(summary ? "summary" : "done");
      events.splice(
        2,
        1,
        ...Array.from({ length: slowDeltas }, (_, index) => ({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: text.slice(index * step, (index + 1) * step) },
        })),
      );
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const event of events) {
            controller.enqueue(
              encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
            );
            await new Promise((resolve) => {
              setTimeout(resolve, slowGapMs);
            });
          }
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    if (new URL(request.url).pathname.endsWith("/chat/completions")) {
      const content =
        next === "summary" ? checkpointText({ Goal: "Keep the codeword copper." }) : "done";
      return new Response(
        `data: ${JSON.stringify(makeCompletionsChunk({ content }, "stop"))}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    if (payload.input) {
      const body = responsesEvents(next === "summary" ? "summary" : "done")
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join("");
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    const reply =
      next === "tool-unless-none"
        ? (payload.tool_choice as { type?: string } | undefined)?.type === "none"
          ? "summary"
          : "tool"
        : next;
    const body = anthropicEvents(reply)
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join("");
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
  configureAiTransportHost({ ...initialHost, buildModelFetch: () => captureFetch });
});
afterEach(() => {
  configureAiTransportHost(initialHost);
  for (const runId of ["warm-run", "pr205959-check-false", "pr205959-check-true", "engine-run"]) {
    clearBoundaryMaintenance(runId);
  }
  clearHistoryGuardSummaryTimeouts();
});

const isSummaryRequest = (payload: Payload) =>
  JSON.stringify((payload.messages ?? payload.input)?.at(-1) ?? "").includes(
    CHECKPOINT_INSTRUCTION_MARKER,
  );

async function outputResolver(selected: Model, provider?: string | null) {
  if (!provider) {
    return provider === null
      ? undefined
      : createBoundaryAwareStreamFnForModel(selected)?.resolveOutputTokens;
  }
  const entry = await loadBundledPluginFacade<{
    default: Parameters<typeof registerProviderPlugin>[0]["plugin"];
  }>({ pluginId: provider, artifactBasename: "index.js" });
  const { providers } = await registerProviderPlugin({
    plugin: entry.default,
    id: provider,
    name: provider,
  });
  const owner = requireRegisteredProvider(providers, provider);
  return owner.wrapStreamFn
    ? resolveWrappedOutputReservation(
        createBoundaryAwareStreamFnForModel(selected)?.resolveOutputTokens,
        owner.resolveRequestOutputTokens,
      )
    : owner.resolveRequestOutputTokens;
}

async function fixture(
  options: {
    boundary?: boolean;
    initialHistoryGuard?: boolean;
    sessionKey?: string;
    rejectedPrompt?: Parameters<typeof createRequestBoundaryCompaction>[0]["rejectedPrompt"];
    toolSafe?: boolean;
    isToolBoundarySafe?: () => boolean;
    engineRequest?: Parameters<typeof createRequestBoundaryCompaction>[0]["engineRequest"];
    compactBeforeRequest?: (
      session: AgentSession,
    ) => Parameters<typeof submitEmbeddedAttemptPrompt>[0]["compactBeforeRequest"];
    history?: SessionManager;
    callableToolNames?: ReadonlySet<string>;
    settingsManager?: SettingsManager;
    contextTokenBudget?: number;
    extension?: NonNullable<Parameters<typeof createTestSession>[0]>["extension"];
    model?: Model;
    maxOutputTokens?: number;
    outputProvider?: string | null;
    createLateSummaryWriter?: Parameters<
      typeof createRequestBoundaryCompaction
    >[0]["createLateSummaryWriter"];
    resolveOutputTokens?: Parameters<
      typeof createRequestBoundaryCompaction
    >[0]["resolveOutputTokens"];
    systemPrompt?: string;
    runtimeContext?: string;
    timeoutMs?: number;
    config?: OpenClawConfig;
    recorder?: UserTurnTranscriptRecorder;
    persistToolResultProjections?: () => Promise<void>;
    replayCurrentTranscript?: true | "with_tool_failure_instruction";
    beforeBoundaryCompaction?: Parameters<
      typeof createRequestBoundaryCompaction
    >[0]["beforeBoundaryCompaction"];
    holdCompactionReadiness?: Parameters<
      typeof createRequestBoundaryCompaction
    >[0]["holdCompactionReadiness"];
    modelSwitch?: Parameters<typeof createRequestBoundaryCompaction>[0]["modelSwitch"];
    projectedHistory?: true;
    shortenedHistory?: true;
    attachedMedia?: { imageSessionKey: string; workspaceDir: string };
    onFallbackRequested?: Parameters<
      typeof createRequestBoundaryCompaction
    >[0]["onFallbackRequested"];
    summaryHandOff?: Parameters<typeof createRequestBoundaryCompaction>[0]["summaryHandOff"];
  } = {},
) {
  const systemPrompt = options.systemPrompt ?? "stable system";
  const activeModel = options.model ?? model;
  const contextTokenBudget = options.contextTokenBudget ?? 8_000;
  const sessionManager = options.history ?? SessionManager.inMemory();
  if (!options.history) {
    sessionManager.appendMessage({ role: "user", content: "remember copper", timestamp: 1 });
    sessionManager.appendMessage(
      createAssistant(model, [{ type: "text", text: "Old detail. ".repeat(3_500) }], "stop", 7_000),
    );
  }
  const { session, modelRegistry, settingsManager } = await createTestSession({
    model: activeModel,
    initialHistoryGuard: options.initialHistoryGuard,
    callableToolNames: options.callableToolNames,
    extension: options.extension,
    sessionManager,
    systemPrompt,
    settingsManager:
      options.settingsManager ??
      SettingsManager.inMemory({
        compaction: { enabled: true, reserveTokens: contextTokenBudget / 4, keepRecentTokens: 500 },
        retry: { enabled: false },
      }),
    customTools: [
      {
        name: "lookup",
        label: "lookup",
        description: "read a record",
        parameters: Type.Object({}),
        execute: async () => ({
          content: [{ type: "text" as const, text: "record" }],
          details: {},
        }),
      },
    ],
  });
  const convertToLlm = session.agent.convertToLlm.bind(session.agent);
  session.agent.convertToLlm = async (messages) => {
    return convertToLlm(normalizeMessagesForLlmBoundary(messages));
  };
  const openAIStream =
    activeModel.api === "openai-completions"
      ? expectDefined(createBoundaryAwareStreamFnForModel(activeModel), "completions stream")
      : createOpenAIResponsesTransportStreamFn();
  const providerStream: StreamFn = (requestModel, context, streamOptions) =>
    requestModel.api === "anthropic-messages"
      ? streamSimpleAnthropic(requestModel as Model<"anthropic-messages">, context, {
          ...streamOptions,
          apiKey: "sk-test",
          cacheRetention: "short",
        })
      : openAIStream(requestModel, context, { ...streamOptions, apiKey: "sk-test" });
  session.agent.streamFn = providerStream;
  const events: AgentSessionEvent[] = [];
  session.subscribe((event) => {
    events.push(event);
  });
  const onModelRequest =
    vi.fn<NonNullable<Parameters<typeof submitEmbeddedAttemptPrompt>[0]["onModelRequest"]>>();
  const withTranscriptWrite = <T>(write: () => Promise<T>) =>
    withSessionManagerWrite(sessionManager, write);
  const onCompacted = vi.fn();
  const onHistoryOmitted = vi.fn(async () => {});
  const boundary = options.compactBeforeRequest
    ? options.compactBeforeRequest(session)
    : options.boundary === false
      ? undefined
      : createRequestBoundaryCompaction({
          session,
          engineRequest: options.engineRequest,
          rejectedPrompt: options.rejectedPrompt,
          maxOutputTokens: options.maxOutputTokens,
          resolveOutputTokens:
            options.resolveOutputTokens ??
            (await outputResolver(activeModel, options.outputProvider)),
          contextTokenBudget,
          reserveTokens: settingsManager.getCompactionReserveTokens(),
          isToolBoundarySafe: options.isToolBoundarySafe ?? (() => options.toolSafe ?? true),
          projectedHistory: options.projectedHistory,
          modelSwitch: options.modelSwitch,
          shortenedHistory: options.shortenedHistory,
          runId: "warm-run",
          imageSessionKey: options.attachedMedia?.imageSessionKey,
          timeoutMs: options.timeoutMs ?? 30_000,
          createLateSummaryWriter: options.createLateSummaryWriter,
          assertActive: () => {},
          withTranscriptWrite,
          onCompacted,
          onHistoryOmitted,
          onFallbackRequested: options.onFallbackRequested,
          summaryHandOff: options.summaryHandOff,
          holdCompactionReadiness: options.holdCompactionReadiness,
          ...(options.beforeBoundaryCompaction
            ? { beforeBoundaryCompaction: options.beforeBoundaryCompaction }
            : {}),
          hookContext: {
            sessionId: session.sessionId,
            sessionKey: options.sessionKey ?? "agent:main:main",
            sessionAgentId: "main",
            workspaceDir: "/tmp/warm-workspace",
          },
          postCompaction: {
            sessionKey: options.sessionKey ?? "agent:main:main",
            agentId: "main",
            sessionFile: "warm.sqlite",
            ...(options.config ? { config: options.config } : {}),
          },
        });
  const submit = (prompt = "current request") =>
    submitEmbeddedAttemptPrompt({
      attempt: {
        sessionId: session.sessionId,
        sessionKey: options.sessionKey,
        userTurnTranscriptRecorder: options.recorder,
        replayCurrentTranscript: options.replayCurrentTranscript,
      },
      activeSession: session,
      contextTokenBudget,
      ...(boundary ? { compactBeforeRequest: boundary } : {}),
      images: [],
      modelPrompt: prompt,
      transcriptPrompt: prompt,
      onFinalPromptText: () => {},
      onModelRequest,
      persistToolResultProjections: options.persistToolResultProjections ?? (async () => {}),
      withTranscriptWrite,
      runtimeOnly: false,
      runtimeContextMessage: buildRuntimeContextCustomMessage(options.runtimeContext),
      systemPrompt,
      toolResultAggregateMaxChars: 80_000,
      toolResultMaxChars: 80_000,
      toolResultPromptProjectionState: createToolResultPromptProjectionState(),
      trajectoryRecorder: null,
      promptActiveSession: (text, promptOptions) => {
        const promptSession = () => session.prompt(text, promptOptions);
        return options.recorder?.withPendingInput
          ? options.recorder.withPendingInput(promptSession)
          : promptSession();
      },
    });
  let lastRequest: Context | undefined;
  const prepareRequest = async (
    contextTokens?: number,
    streamOptions: Parameters<StreamFn>[2] = {},
    estimatedPromptTokens?: number,
  ) => {
    if (!boundary) {
      throw new Error("Expected a request boundary");
    }
    const messages = await session.agent.convertToLlm(
      options.attachedMedia
        ? await hydratePromptMediaMessages(session.messages, {
            ...options.attachedMedia,
            model: activeModel,
            workspaceOnly: true,
            onCurrentTurnImageFailure: () => {},
          })
        : session.messages,
    );
    const context = { systemPrompt, messages, tools: session.agent.state.tools };
    lastRequest = context;
    return boundary(
      providerStream,
      activeModel,
      context,
      streamOptions,
      contextTokens === undefined
        ? undefined
        : { requestIndex: 1, messageCount: messages.length, contextTokens },
      undefined,
      estimatedPromptTokens === undefined
        ? undefined
        : { estimatedPromptTokens, source: "transcript_estimate" },
    );
  };
  return {
    session,
    modelRegistry,
    sessionManager,
    events,
    onModelRequest,
    onCompacted,
    onHistoryOmitted,
    submit,
    prepareRequest,
    lastRequest: () => lastRequest,
  };
}

const completedCompactions = (events: AgentSessionEvent[]) =>
  events.filter((event) => event.type === "compaction_end" && event.outcome.status === "completed");

describe("history guard compaction at the request boundary", () => {
  const dirs = useSessionStoreTempDirs(afterAll, "openclaw-history-guard-");
  const guardModel = { ...model, contextWindow: 128_000 };
  const settings = () =>
    SettingsManager.inMemory({
      compaction: { enabled: true, reserveTokens: 1_024, keepRecentTokens: 1 },
      retry: { enabled: false },
    });
  async function stored(sessionKey = "agent:main:main") {
    const scope = {
      agentId: "main",
      sessionKey,
      sessionId: "guard",
      storePath: path.join(dirs.make(), "sessions.json"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    return { scope, writer: await SessionManager.openAsync(scope) };
  }
  async function appendTurn(manager: SessionManager, index: number) {
    await manager.appendMessageAsync({
      role: "user",
      content: `rolling history marker ${index}`,
      timestamp: index,
    });
    await manager.appendMessageAsync(createAssistant(guardModel, "acknowledged", "stop", 100));
  }
  const open = (
    scope: Awaited<ReturnType<typeof stored>>["scope"],
    limits = { maxBytes: 65_536, maxEvents: 40 },
  ) => SessionManager.openBoundedAsync(scope, limits);
  const run = (history: SessionManager, sessionKey?: string, isToolBoundarySafe?: () => boolean) =>
    fixture({
      history,
      sessionKey,
      isToolBoundarySafe,
      initialHistoryGuard: true,
      model: guardModel,
      contextTokenBudget: 128_000,
      settingsManager: settings(),
    });

  it("resumes guarded history when the proxy can shrink the reply to fit", async () => {
    const { scope, writer } = await stored();
    for (let i = 0; i < 16; i++) {
      await appendTurn(writer, i);
    }
    const history = await open(scope);
    const f = await fixture({
      history,
      initialHistoryGuard: true,
      model: {
        ...model,
        api: "openai-completions",
        id: "local",
        provider: "vllm",
        baseUrl: "http://localhost:8000/v1",
        contextWindow: 10_000,
        maxTokens: 10_000,
      },
      outputProvider: "vllm",
      contextTokenBudget: 10_000,
      settingsManager: settings(),
    });
    replies = ["summary", "done"];
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(completedCompactions(f.events)).toMatchObject([{ reason: "history_guard" }]);
    await f.submit("continue");
    expect(requests.map(isSummaryRequest)).toEqual([true, false]);
    const sent = expectDefined(requests[1], "foreground");
    const reply = sent.max_completion_tokens ?? sent.max_tokens;
    expect(reply).toBeGreaterThanOrEqual(1_250);
    expect(reply).toBeLessThan(10_000);
    expect(JSON.stringify(sent.messages)).toContain("continue");
    expect(f.session.getLastAssistantText()).toBe("done");
  });

  it("keeps a background result that lands while the summary is being written", async () => {
    const { scope, writer } = await stored();
    await writer.appendMessageAsync({ role: "user", content: "remember copper", timestamp: 1 });
    await writer.appendMessageAsync(
      createAssistant(model, [{ type: "text", text: "Old detail. ".repeat(3_500) }], "stop", 7_000),
    );
    const text = "Sub-agent finding: the lid is brass.";
    const outsideCompaction = AsyncLocalStorage.snapshot();
    beforeSummaryReply = () =>
      outsideCompaction(async () => {
        expect(
          await commitBackgroundResultToSession({
            agentId: scope.agentId,
            sessionKey: scope.sessionKey,
            text,
            idempotencyKey: "late-sub-agent-result",
            provenance: { kind: "subagent-completion" },
            config: { session: { store: scope.storePath } },
          }),
        ).toEqual({ ok: true });
      });
    const f = await fixture({ history: await SessionManager.openAsync(scope) });
    replies = ["summary"];
    await withSessionTurn(scope, () => f.submit());
    expect(completedCompactions(f.events)).toHaveLength(1);

    const reopened = await SessionManager.openAsync(scope);
    const branch = reopened.getBranch();
    const resultAt = branch.findIndex(
      (entry) => entry.type === "message" && isPendingBackgroundResultMessage(entry.message),
    );
    expect(resultAt).toBeGreaterThan(-1);
    expect(branch.findIndex((entry) => entry.type === "compaction")).toBeGreaterThan(resultAt);
    requests.length = 0;
    const next = await fixture({ history: reopened });
    await next.submit("What happened?");
    const sent = JSON.stringify(requests.at(-1)?.messages);
    expect(sent).toContain("What happened?");
    expect(sent.split(text)).toHaveLength(2);
  });

  it.each(["agent:main:main", "agent:main:telegram:group:-100123:topic:7"])(
    "compacts before the same event guard in %s",
    async (sessionKey) => {
      const { scope, writer } = await stored(sessionKey);
      for (let i = 0; i < 15; i++) {
        await appendTurn(writer, i);
      }
      const manager = await open(scope);
      const f = await run(manager, sessionKey);
      await expect(f.prepareRequest(100)).resolves.toBeUndefined();
      expect(requests).toHaveLength(0);
      await appendTurn(manager, 15);
      replies = ["summary"];
      await expect(f.prepareRequest(100)).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
      expect(completedCompactions(f.events)).toMatchObject([
        { reason: "history_guard", outcome: { status: "completed" } },
      ]);
      expect(completedCompactions(f.events)[0]).not.toHaveProperty("outcome.qualityDegraded");
      expect(JSON.stringify(requests)).toContain("rolling history marker 0");
      const reopened = await open(scope);
      expect(reopened.startsAfterOmittedHistory()).toBe(false);
      expect(reopened.buildSessionContext().messages[0]?.role).toBe("compactionSummary");
      expect(
        reopened.getEntries().findLast((entry) => entry.type === "compaction")?.details,
      ).not.toHaveProperty("qualityDegraded");
    },
  );

  it("retains adjacent model and thinking state after a guarded checkpoint and reopen", async () => {
    const { scope, writer } = await stored();
    await appendTurn(writer, 0);
    await writer.appendCustomEntryAsync("archived-metadata", { text: "x".repeat(70_000) });
    const modelId = await writer.appendModelChange(guardModel.provider, "retained-model");
    const thinkingId = await writer.appendThinkingLevelChange("high");
    await writer.appendMessageAsync({ role: "user", content: "Continue here", timestamp: 20 });
    const manager = await open(scope);
    await manager.loadCompactionHistory();
    const work = prepareAgentCompactionWork(manager.getBranch(), {
      itemId: "guarded-checkpoint",
      mode: "auto",
      settings: { enabled: true, reserveTokens: 1_024, keepRecentTokens: 1 },
      historyGuard: { maxBytes: 65_536, maxEvents: 40, checkpointBytes: 4_096 },
    });
    if (work.status !== "prepared") {
      throw new Error("Expected guarded checkpoint preparation");
    }
    expect(work.preparation.firstKeptEntryId).toBe(modelId);
    await manager.appendCompactionAsync(
      checkpointText({ Goal: "Preserve earlier history." }),
      work.preparation.firstKeptEntryId,
      work.preparation.tokensBefore,
    );
    const reopened = await open(scope);
    expect(reopened.getBranch().map((entry) => entry.id)).toEqual(
      expect.arrayContaining([modelId, thinkingId]),
    );
    expect(reopened.buildSessionContext()).toMatchObject({
      thinkingLevel: "high",
      model: { provider: guardModel.provider, modelId: "retained-model" },
    });
    expect(reopened.getHistoryGuardPressure({ maxBytes: 65_536, maxEvents: 40 })).toEqual({
      shouldCompact: false,
      historyDropped: false,
    });
  });

  it("does not summarize again when the kept history starts with an older system prompt", async () => {
    const { scope, writer } = await stored();
    const answerWithPrompt = async (index: number) => {
      await writer.appendMessageAsync({
        role: "user",
        content: `rolling history marker ${index}`,
        timestamp: index,
      });
      await writer.appendCustomMessageEntryAsync(
        "openclaw.runtime-context",
        "Current time.",
        false,
      );
      const promptId = await writer.appendCustomEntryAsync("openclaw.system-prompt", {
        prefix: `prompt ${index}`,
        restart: false,
      });
      await writer.appendMessageAsync(createAssistant(guardModel, "acknowledged", "stop", 100));
      return promptId;
    };
    for (let i = 0; i < 4; i++) {
      await appendTurn(writer, i);
    }
    const keptPromptId = await answerWithPrompt(4);
    const work = prepareAgentCompactionWork(writer.getBranch(), {
      itemId: "manual-checkpoint",
      mode: "manual",
      settings: { enabled: true, reserveTokens: 1_024, keepRecentTokens: 20_000 },
    });
    if (work.status !== "prepared") {
      throw new Error("Expected manual checkpoint preparation");
    }
    expect(work.preparation.firstKeptEntryId).toBe(keptPromptId);
    await writer.appendCompactionAsync(
      checkpointText({ Goal: "Preserve earlier history." }),
      work.preparation.firstKeptEntryId,
      work.preparation.tokensBefore,
    );
    await answerWithPrompt(5);

    const f = await run(await open(scope, { maxBytes: 65_536, maxEvents: 10 }));
    await expect(f.prepareRequest(100)).resolves.toBeUndefined();
    expect(requests).toHaveLength(0);

    const cutLimits = { maxBytes: 65_536, maxEvents: 4 };
    expect((await open(scope, cutLimits)).getHistoryGuardPressure(cutLimits)).toEqual({
      shouldCompact: true,
      historyDropped: true,
    });
  });

  it("rolls through repeated growth and reloads without losing an unsummarized slice", async () => {
    const { scope } = await stored();
    let history = await open(scope);
    replies = ["summary", "summary", "summary"];
    let index = 0;
    for (let slice = 0; slice < 3; slice++) {
      const firstMarker = index;
      const f = await run(history);
      for (let turn = 0; turn < 20; turn++) {
        await appendTurn(history, index++);
        f.session.agent.state.messages = history.buildSessionContext().messages;
        try {
          await f.prepareRequest(100);
        } catch (error) {
          expect(error).toMatchObject({ name: "RequestBoundaryCompactedSignal" });
          break;
        }
      }
      expect(completedCompactions(f.events)).toHaveLength(1);
      expect(completedCompactions(f.events)[0]).not.toHaveProperty("outcome.qualityDegraded");
      expect(requests).toHaveLength(slice + 1);
      for (let marker = firstMarker; marker < index; marker++) {
        expect(JSON.stringify(requests[slice]!.messages.slice(0, -1))).toContain(
          `"rolling history marker ${marker}"`,
        );
      }
      history = await open(scope);
      expect(
        history.getEntries().findLast((entry) => entry.type === "compaction")?.details,
      ).not.toHaveProperty("historyDropped");
      f.session.dispose();
    }
    expect(requests).toHaveLength(3);
    expect(requests.every(isSummaryRequest)).toBe(true);
  });

  it("shows every image of a large step before a compaction can replace it", async () => {
    const limits = { maxBytes: 262_144, maxEvents: 1_000 };
    const imageModel = { ...guardModel, input: ["text" as const, "image" as const] };
    const { scope, writer } = await stored();
    await writer.appendMessageAsync({ role: "user", content: "Read every page", timestamp: 1 });
    const outcomes: string[][] = [];
    for (let step = 0; step < 3; step++) {
      const history = await open(scope, limits);
      const id = `call-${step}`;
      await history.appendMessageAsync({
        ...createAssistant(imageModel, "looking", "toolUse", 100),
        content: [{ type: "toolCall", id, name: "read", arguments: {} }],
      });
      const images = Array.from({ length: 50 }, (_, index) => `S${step}P${index}E`);
      await history.appendMessageAsync({
        role: "toolResult",
        toolCallId: id,
        toolName: "read",
        isError: false,
        timestamp: 10 + step,
        content: images.map((name) => ({
          type: "image" as const,
          data: `${name}${"A".repeat(4_680)}`,
          mimeType: "image/jpeg",
        })),
      });
      const attempts: string[] = [];
      for (let attempt = 0; attempt < 3 && attempts.at(-1) !== "sent"; attempt++) {
        const reopened = await open(scope, limits);
        const f = await fixture({
          history: reopened,
          initialHistoryGuard: true,
          model: imageModel,
          contextTokenBudget: 128_000,
          settingsManager: settings(),
        });
        f.session.agent.state.messages = reopened.buildSessionContext().messages;
        replies = ["summary"];
        attempts.push(
          await f.prepareRequest(100).then(
            () => "sent",
            (error: unknown) => (error instanceof Error ? error.name : String(error)),
          ),
        );
        const view = JSON.stringify(f.session.agent.state.messages);
        expect(images.filter((name) => !view.includes(name))).toEqual([]);
        f.session.dispose();
      }
      outcomes.push(attempts);
    }
    expect(outcomes).toEqual([
      ["sent"],
      ["RequestBoundaryCompactedSignal", "sent"],
      ["RequestBoundaryCompactedSignal", "sent"],
    ]);
  });

  it("saves no image omissions while it shortens a rejected request", async () => {
    const limits = { maxBytes: 524_288, maxEvents: 1_000 };
    const imageModel = { ...guardModel, input: ["text" as const, "image" as const] };
    const { scope, writer } = await stored();
    for (let turn = 0; turn < 20; turn++) {
      await writer.appendMessageAsync({
        role: "user",
        content: [{ type: "image", data: "A".repeat(40_000), mimeType: "image/jpeg" }],
        timestamp: turn * 2,
      });
      await writer.appendMessageAsync(createAssistant(imageModel, "seen", "stop", 100));
    }
    await writer.appendMessageAsync({ role: "user", content: "Go on", timestamp: 1_000 });
    const savedOmissions = async (rejectedPrompt?: { tokens: number; contextWindow: number }) => {
      const history = await open(scope, limits);
      const f = await fixture({
        history,
        initialHistoryGuard: true,
        model: imageModel,
        contextTokenBudget: 128_000,
        settingsManager: settings(),
        rejectedPrompt,
      });
      f.session.agent.state.messages = history.buildSessionContext().messages;
      if (rejectedPrompt) {
        expect(JSON.stringify(await f.prepareRequest(100))).toContain("Go on");
      } else {
        await expect(f.prepareRequest(100)).rejects.toMatchObject({
          name: "RequestBoundaryCompactedSignal",
        });
      }
      f.session.dispose();
      const entries = (await open(scope, limits)).getEntries();
      return entries.filter(
        (entry) => entry.type === "custom" && entry.customType === IMAGE_OMISSION_CUSTOM_TYPE,
      ).length;
    };
    expect(await savedOmissions({ tokens: 256_000, contextWindow: 128_000 })).toBe(0);
    expect(await savedOmissions()).toBe(1);
  });

  it("leaves room for more results after a compaction for stored size", async () => {
    const limits = { maxBytes: 524_288, maxEvents: 1_000 };
    const imageModel = { ...guardModel, input: ["text" as const, "image" as const] };
    const { scope, writer } = await stored();
    await writer.appendMessageAsync({ role: "user", content: "Check each screen", timestamp: 1 });
    const compactedAt: number[] = [];
    for (let step = 0; step < 30; step++) {
      const history = await open(scope, limits);
      const id = `call-${step}`;
      await history.appendMessageAsync({
        ...createAssistant(imageModel, "looking", "toolUse", 100),
        content: [{ type: "toolCall", id, name: "read", arguments: {} }],
      });
      await history.appendMessageAsync({
        role: "toolResult",
        toolCallId: id,
        toolName: "read",
        isError: false,
        timestamp: 10 + step,
        content: [{ type: "text", text: "Seen." }],
        details: { capture: "A".repeat(40_000) },
      });
      const f = await fixture({
        history,
        initialHistoryGuard: true,
        model: imageModel,
        contextTokenBudget: 128_000,
        settingsManager: SettingsManager.inMemory({
          compaction: { enabled: true, reserveTokens: 1_024, keepRecentTokens: 20_000 },
          retry: { enabled: false },
        }),
      });
      f.session.agent.state.messages = history.buildSessionContext().messages;
      replies = ["summary"];
      await f.prepareRequest(100).catch((error: unknown) => {
        expect(error).toMatchObject({ name: "RequestBoundaryCompactedSignal" });
        expect(completedCompactions(f.events)).toHaveLength(1);
        compactedAt.push(step);
      });
      f.session.dispose();
    }
    expect(compactedAt.length).toBeGreaterThan(1);
    const stepsBetween = compactedAt.slice(1).map((step, index) => step - compactedAt[index]!);
    expect(Math.min(...stepsBetween)).toBeGreaterThanOrEqual(6);
  });

  it("leaves earlier attached photos out before the request gets too large", async () => {
    const limits = { maxBytes: 65_536, maxEvents: 1_000 };
    const imageModel = { ...guardModel, input: ["text" as const, "image" as const] };
    const { scope } = await stored();
    const workspaceDir = dirs.make();
    const attachedMedia = { imageSessionKey: scope.storePath, workspaceDir };
    const prepare = async () => {
      const history = await open(scope, limits);
      const f = await fixture({
        history,
        initialHistoryGuard: true,
        model: imageModel,
        contextTokenBudget: 128_000,
        settingsManager: settings(),
        attachedMedia,
      });
      f.session.agent.state.messages = history.buildSessionContext().messages;
      let sent: AgentMessage[] = [];
      const outcome = await f.prepareRequest(100).then(
        (request) => {
          sent = (request ?? f.lastRequest())?.messages as AgentMessage[];
          return "sent";
        },
        (error: unknown) => (error instanceof Error ? error.name : String(error)),
      );
      expect(completedCompactions(f.events)).toEqual([]);
      f.session.dispose();
      return { outcome, sent };
    };
    const cutAt: number[] = [];
    let earlier: string[] = [];
    for (let turn = 0; turn < 14; turn++) {
      const file = path.join(workspaceDir, `photo-${turn}.png`);
      await fs.writeFile(file, encodePngRgb(randomBytes(100 * 100 * 3), 100, 100));
      await (
        await open(scope, limits)
      ).appendMessageAsync(
        Object.assign(
          { role: "user" as const, content: `Photo number ${turn}`, timestamp: 10 + turn },
          { __openclaw: { media: [{ path: file, contentType: "image/png" }] } },
        ),
      );
      let prepared = await prepare();
      const cut = prepared.outcome === "RequestBoundaryCompactedSignal";
      if (cut) {
        cutAt.push(turn);
        prepared = await prepare();
      }
      expect(prepared.outcome).toBe("sent");
      const sent = prepared.sent.map((message) => JSON.stringify(message));
      const photos = prepared.sent.reduce((bytes, message) => bytes + countImageBytes(message), 0);
      expect({
        fits: photos < limits.maxBytes * 4 * 0.8,
        newestPhoto: countImageBytes(prepared.sent.at(-1)!) > 0,
        oldestText: sent[0]!.includes("Photo number 0"),
        samePrefix: cut || earlier.every((message, index) => message === sent[index]),
        reportsFailure: sent.join("\n").includes(buildPromptImageFailureNotice(1)),
      }).toEqual({
        fits: true,
        newestPhoto: true,
        oldestText: true,
        samePrefix: true,
        reportsFailure: false,
      });
      earlier = sent;
      await (
        await open(scope, limits)
      ).appendMessageAsync(createAssistant(imageModel, "seen", "stop", 100));
    }
    expect(requests).toEqual([]);
    expect(cutAt.length).toBeGreaterThan(1);
    expect(earlier[0]).toContain("[image omitted");
  });

  it("leaves earlier photos out instead of summarizing a chat that still fits", async () => {
    const limits = { maxBytes: 524_288, maxEvents: 1_000 };
    const imageModel = { ...guardModel, input: ["text" as const, "image" as const] };
    const { scope } = await stored();
    const photo = (turn: number) => `T${turn}E${"A".repeat(39_996)}`;
    const recordCompaction = vi.fn();
    Object.assign(getProviderPromptState("warm-run"), {
      persistentReasoning: { recordCompaction },
    });
    onTestFinished(() => clearProviderPromptState("warm-run"));
    const cutAt: number[] = [];
    let earlier: string[] = [];
    for (let turn = 0; turn < 24; turn++) {
      const history = await open(scope, limits);
      await history.appendMessageAsync({
        role: "user",
        content: [
          { type: "text", text: `Photo number ${turn}` },
          { type: "image", data: photo(turn), mimeType: "image/jpeg" },
        ],
        timestamp: 10 + turn,
      });
      const prepare = async () => {
        const reopened = await open(scope, limits);
        const f = await fixture({
          history: reopened,
          initialHistoryGuard: true,
          model: imageModel,
          contextTokenBudget: 128_000,
          settingsManager: settings(),
        });
        f.session.agent.state.messages = reopened.buildSessionContext().messages;
        const outcome = await f.prepareRequest(100).then(
          () => "sent",
          (error: unknown) => (error instanceof Error ? error.name : String(error)),
        );
        const messages = f.session.agent.state.messages.map((message) => JSON.stringify(message));
        expect(completedCompactions(f.events)).toEqual([]);
        f.session.dispose();
        return { outcome, messages };
      };
      let prepared = await prepare();
      const cut = prepared.outcome === "RequestBoundaryCompactedSignal";
      if (cut) {
        cutAt.push(turn);
        prepared = await prepare();
      }
      expect(prepared.outcome).toBe("sent");
      const sent = prepared.messages.join("\n");
      expect({
        newestPhoto: sent.includes(`T${turn}E`),
        oldestText: sent.includes("Photo number 0"),
        samePrefix: cut || earlier.every((message, index) => message === prepared.messages[index]),
      }).toEqual({ newestPhoto: true, oldestText: true, samePrefix: true });
      earlier = prepared.messages;
      await (
        await open(scope, limits)
      ).appendMessageAsync(createAssistant(imageModel, "seen", "stop", 100));
    }
    expect(requests).toEqual([]);
    expect(cutAt.length).toBeGreaterThan(1);
    expect(recordCompaction).toHaveBeenCalledTimes(cutAt.length);
    const turnsBetween = cutAt.slice(1).map((turn, index) => turn - cutAt[index]!);
    expect(Math.min(...turnsBetween)).toBeGreaterThanOrEqual(4);
    expect(earlier.join("\n").includes("T0E")).toBe(false);
    const kept = new Set(
      (await SessionManager.openAsync(scope))
        .getEntries()
        .flatMap((entry) =>
          entry.type === "message" &&
          entry.message.role === "user" &&
          typeof entry.message.content !== "string"
            ? entry.message.content.flatMap((block) => (block.type === "image" ? [block.data] : []))
            : [],
        ),
    );
    expect(Array.from({ length: 24 }, (_, turn) => kept.has(photo(turn)))).not.toContain(false);
  });

  it("bounds the omitted photos that a reopened chat loads", async () => {
    const limits = { maxBytes: 524_288, maxEvents: 1_000 };
    const { scope, writer } = await stored();
    const omissions: Array<{ id: string; savedBytes: number }> = [];
    for (let turn = 0; turn < 70; turn++) {
      const id = await writer.appendMessageAsync({
        role: "user",
        content: [{ type: "image", data: "A".repeat(40_000), mimeType: "image/jpeg" }],
        timestamp: turn,
      });
      omissions.push({ id: id!, savedBytes: 40_000 });
    }
    await writer.appendCustomEntryAsync(IMAGE_OMISSION_CUSTOM_TYPE, { omissions });
    const loaded = (await open(scope, limits)).getEntries();
    expect(loaded.length).toBeGreaterThan(40);
    expect(Buffer.byteLength(JSON.stringify(loaded))).toBeLessThanOrEqual(limits.maxBytes * 4);
  });

  it.each([
    ["leaves more photos out while the loaded history stays small", 20, 11, false],
    ["summarizes when the omitted photos make the loaded history too large", 60, 11, true],
    ["summarizes when the photos left out earlier alone fill the loaded history", 60, 0, true],
  ] as const)("%s", async (_name, omittedPhotos, otherPhotos, summarizes) => {
    const limits = { maxBytes: 524_288, maxEvents: 1_000 };
    const imageModel = { ...guardModel, input: ["text" as const, "image" as const] };
    const { scope, writer } = await stored();
    const omissions: Array<{ id: string; savedBytes: number }> = [];
    for (let turn = 0; turn < omittedPhotos + otherPhotos; turn++) {
      const id = await writer.appendMessageAsync({
        role: "user",
        content: [{ type: "image", data: "A".repeat(40_000), mimeType: "image/jpeg" }],
        timestamp: turn * 2,
      });
      await writer.appendMessageAsync(createAssistant(imageModel, "seen", "stop", 100));
      if (turn < omittedPhotos) {
        omissions.push({ id: id!, savedBytes: 40_000 });
      }
    }
    await writer.appendCustomEntryAsync(IMAGE_OMISSION_CUSTOM_TYPE, { omissions });
    await writer.appendMessageAsync({ role: "user", content: "Go on", timestamp: 1_000 });
    const history = await open(scope, limits);
    const f = await fixture({
      history,
      initialHistoryGuard: true,
      model: imageModel,
      contextTokenBudget: 128_000,
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: true, reserveTokens: 1_024, keepRecentTokens: 20_000 },
        retry: { enabled: false },
      }),
    });
    f.session.agent.state.messages = history.buildSessionContext().messages;
    replies = ["summary"];
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(completedCompactions(f.events)).toHaveLength(summarizes ? 1 : 0);
    f.session.dispose();
  });

  it.each([
    ["remaining text is over half the limit", 5, 300_000, false, false],
    ["photos left out fill most of the loaded limit", 38, 0, false, true],
    ["photos left out and text are small", 5, 1_000, true, false],
  ] as const)(
    "measures the kept history the same in the stored and the model view: %s",
    async (_name, photos, textChars, fits, near) => {
      const limits = { maxBytes: 524_288, maxEvents: 1_000 };
      const { scope, writer } = await stored();
      const omissions: Array<{ id: string; savedBytes: number }> = [];
      for (let turn = 0; turn < photos; turn++) {
        const id = await writer.appendMessageAsync({
          role: "user",
          content: [{ type: "image", data: "A".repeat(40_000), mimeType: "image/jpeg" }],
          timestamp: turn,
        });
        await writer.appendMessageAsync(createAssistant(guardModel, "seen", "stop", 100));
        omissions.push({ id: id!, savedBytes: 40_000 });
      }
      await writer.appendCustomEntryAsync(IMAGE_OMISSION_CUSTOM_TYPE, { omissions });
      await writer.appendMessageAsync({
        role: "user",
        content: "x".repeat(textChars),
        timestamp: 1_000,
      });
      const views = [
        await SessionManager.openAsync(scope),
        await SessionManager.openModelContextAsync(scope, { forkRead: "history" }),
      ];
      expect(
        views.map((view) => ({
          fits: view.fitsHistoryGuardFrom(omissions[0]!.id, limits),
          near: view.isNearHistoryGuard(limits),
        })),
      ).toEqual([
        { fits, near },
        { fits, near },
      ]);
    },
  );

  it("sends unseen images with a later message that has images of its own", async () => {
    const limits = { maxBytes: 262_144, maxEvents: 1_000 };
    const imageModel = { ...guardModel, input: ["text" as const, "image" as const] };
    const { scope, writer } = await stored();
    const images = (name: string) =>
      Array.from({ length: 3 }, (_, index) => ({
        type: "image" as const,
        data: `${name}${index}E${"A".repeat(39_997)}`,
        mimeType: "image/jpeg",
      }));
    await writer.appendMessageAsync({ role: "user", content: "Read the pages", timestamp: 1 });
    await writer.appendMessageAsync({
      ...createAssistant(imageModel, "looking", "toolUse", 100),
      content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
    });
    await writer.appendMessageAsync({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      isError: false,
      timestamp: 2,
      content: images("PAGE"),
    });
    await writer.appendMessageAsync({ role: "user", content: images("PHOTO"), timestamp: 3 });
    const history = await open(scope, limits);
    expect(history.getHistoryGuardPressure(limits).shouldCompact).toBe(true);
    const f = await fixture({
      history,
      initialHistoryGuard: true,
      model: imageModel,
      contextTokenBudget: 128_000,
      settingsManager: settings(),
    });
    f.session.agent.state.messages = history.buildSessionContext().messages;
    replies = ["summary"];
    await f.prepareRequest(100);
    expect(completedCompactions(f.events)).toEqual([]);
    const view = JSON.stringify(f.session.agent.state.messages);
    expect(["PAGE0E", "PAGE2E", "PHOTO0E", "PHOTO2E"].filter((id) => !view.includes(id))).toEqual(
      [],
    );
    f.session.dispose();
  });

  it("summarizes the live chat when only its stored size trips the guard", async () => {
    const limits = { maxBytes: 65_536, maxEvents: 1_000 };
    const { scope, writer } = await stored();
    for (let i = 0; i < 4; i++) {
      await appendTurn(writer, i);
    }
    await writer.appendMessageAsync({
      role: "user",
      content: [
        { type: "text", text: "Look at this" },
        { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
      ],
      timestamp: 4,
    });
    await writer.appendMessageAsync(createAssistant(guardModel, "seen", "stop", 100));
    await writer.appendCustomEntryAsync("large-metadata", { text: "x".repeat(56_000) });
    const manager = await open(scope, limits);
    expect(manager.getHistoryGuardPressure(limits)).toEqual({
      shouldCompact: true,
      historyDropped: false,
    });
    const f = await fixture({
      history: manager,
      initialHistoryGuard: true,
      model: { ...guardModel, input: ["text", "image"] },
      contextTokenBudget: 128_000,
      settingsManager: settings(),
    });
    replies = ["summary", "done"];
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(requests).toHaveLength(1);
    const sent = expectDefined(requests[0], "summary request");
    expect(isSummaryRequest(sent)).toBe(true);
    expect(JSON.stringify(sent.messages)).toContain("aW1hZ2U=");
    expect(JSON.stringify(sent.messages)).not.toContain("[image omitted");
    expect(completedCompactions(f.events)).toMatchObject([{ reason: "history_guard" }]);
    expect(completedCompactions(f.events)[0]).not.toHaveProperty("outcome.qualityDegraded");
    expect((await open(scope, limits)).getHistoryGuardPressure(limits).shouldCompact).toBe(false);
    await f.submit("continue");
    expect(f.session.getLastAssistantText()).toBe("done");
  });

  it.each([
    { cause: "a history limit shortened", shortenedHistory: true as const },
    { cause: "a reload shortened" },
  ])("rebuilds a guard summary from saved history when $cause the live chat", async (options) => {
    const { scope, writer } = await stored();
    for (let i = 0; i < 18; i++) {
      await appendTurn(writer, i);
    }
    const history = await open(scope);
    const f = await fixture({
      history,
      initialHistoryGuard: true,
      shortenedHistory: options.shortenedHistory,
      model: guardModel,
      contextTokenBudget: 128_000,
      settingsManager: settings(),
    });
    f.session.agent.state.messages = f.session.messages.slice(-4);
    if (!options.shortenedHistory) {
      vi.spyOn(history, "getHistoryGuardPressure").mockReturnValueOnce({
        shouldCompact: true,
        historyDropped: true,
      });
    }
    replies = ["summary"];
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0])).toContain('"rolling history marker 0"');
  });

  it("counts stored UTF-8 bytes even when metadata is absent from model messages", async () => {
    const { scope, writer } = await stored();
    await appendTurn(writer, 0);
    await appendTurn(writer, 1);
    await writer.appendCustomEntryAsync("large-metadata", { text: "é".repeat(13_000) });
    const manager = await open(scope, { maxBytes: 32_768, maxEvents: 1_000 });
    const f = await run(manager);
    expect(JSON.stringify(f.session.messages)).not.toContain("large-metadata");
    replies = ["summary"];
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(completedCompactions(f.events)).toMatchObject([{ reason: "history_guard" }]);
    expect(completedCompactions(f.events)[0]).not.toHaveProperty("outcome.qualityDegraded");
    const reopened = await open(scope, { maxBytes: 32_768, maxEvents: 1_000 });
    expect(
      reopened.getHistoryGuardPressure({ maxBytes: 32_768, maxEvents: 1_000 }).shouldCompact,
    ).toBe(false);
    const continued = await run(reopened);
    await expect(continued.prepareRequest(100)).resolves.toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it.each([false, true, "summary-only"] as const)(
    "recovers the full active slice before summarizing an oversized tool result (prior checkpoint: %s)",
    async (priorCheckpoint) => {
      const { scope, writer } = await stored();
      const selectedModel = { ...guardModel, id: "retained-reasoning-model", reasoning: true };
      await appendTurn(writer, 0);
      await writer.appendModelChange(selectedModel.provider, selectedModel.id);
      await writer.appendThinkingLevelChange("high");
      if (priorCheckpoint) {
        await writer.appendCompactionAsync(
          checkpointText({ Goal: "Preserve earlier history." }),
          priorCheckpoint === "summary-only"
            ? "summary-only-checkpoint"
            : expectDefined(writer.getLeafId(), "stored session leaf"),
          100,
          undefined,
          undefined,
          undefined,
          undefined,
          priorCheckpoint === "summary-only" ? "summary-only-checkpoint" : undefined,
        );
        if (priorCheckpoint === "summary-only") {
          const summarized = await open(scope, { maxBytes: 32_768, maxEvents: 40 });
          expect(summarized.getHistoryGuardPressure({ maxBytes: 32_768, maxEvents: 40 })).toEqual({
            shouldCompact: false,
            historyDropped: false,
          });
        }
      }
      await writer.appendMessageAsync(
        createAssistant(
          selectedModel,
          [{ type: "toolCall", id: "large", name: "lookup", arguments: {} }],
          "toolUse",
        ),
      );
      await writer.appendMessageAsync({
        role: "toolResult",
        toolCallId: "large",
        toolName: "lookup",
        content: [{ type: "text", text: "large result ".repeat(6_000) }],
        isError: false,
        timestamp: 3,
      });
      const manager = await open(scope, { maxBytes: 32_768, maxEvents: 40 });
      expect(manager.getHistoryGuardPressure({ maxBytes: 32_768, maxEvents: 40 })).toEqual({
        shouldCompact: true,
        historyDropped: true,
      });
      const f = await fixture({
        history: manager,
        initialHistoryGuard: true,
        model: selectedModel,
        contextTokenBudget: 128_000,
        settingsManager: SettingsManager.inMemory({
          defaultThinkingLevel: "high",
          compaction: { enabled: true, reserveTokens: 1_024, keepRecentTokens: 1 },
          retry: { enabled: false },
        }),
      });
      expect(manager.buildSessionContext().thinkingLevel).toBe("high");
      expect(manager.buildSessionContext().model).toEqual({
        provider: selectedModel.provider,
        modelId: selectedModel.id,
      });
      if (priorCheckpoint === "summary-only") {
        await manager.reloadPersistedTranscriptAsync();
      }
      replies = ["summary"];
      await expect(f.prepareRequest(100)).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
      expect(JSON.stringify(requests)).toContain(
        priorCheckpoint ? "Preserve earlier history." : "rolling history marker 0",
      );
      expect(completedCompactions(f.events)).toMatchObject([
        { reason: "history_guard", outcome: { status: "completed" } },
      ]);
      expect(completedCompactions(f.events)[0]).not.toHaveProperty("outcome.historyDropped");
      expect(completedCompactions(f.events)[0]).not.toHaveProperty("outcome.qualityDegraded");
      expect(JSON.stringify(requests)).toContain("large result");
      const savedState = (await SessionManager.openAsync(scope)).buildSessionContext();
      expect(savedState.thinkingLevel).toBe("high");
      expect(savedState.model).toEqual({
        provider: selectedModel.provider,
        modelId: selectedModel.id,
      });
      const reopened = await open(scope, { maxBytes: 32_768, maxEvents: 40 });
      const checkpoint = expectDefined(
        reopened.getEntries().findLast((entry) => entry.type === "compaction"),
        "stored compaction checkpoint",
      );
      expect(checkpoint.firstKeptEntryId).toBe(checkpoint.id);
      expect(checkpoint.details).not.toHaveProperty("historyDropped");
      expect(checkpoint.details).not.toHaveProperty("qualityDegraded");
      expect(reopened.buildSessionContext().thinkingLevel).toBe("high");
      expect(reopened.buildSessionContext().model).toEqual({
        provider: selectedModel.provider,
        modelId: selectedModel.id,
      });
      expect(reopened.getHistoryGuardPressure({ maxBytes: 32_768, maxEvents: 40 })).toEqual({
        shouldCompact: false,
        historyDropped: false,
      });
      const continued = await run(reopened);
      await expect(continued.prepareRequest(100)).resolves.toBeUndefined();
      expect(requests).toHaveLength(1);
    },
  );

  it("guards a later tool round after token compaction and replay of the same user turn", async () => {
    const { scope, writer } = await stored();
    await writer.appendMessageAsync({ role: "user", content: "Earlier archive", timestamp: 1 });
    await writer.appendMessageAsync(
      createAssistant(guardModel, "Old detail. ".repeat(3_500), "stop", 8_100),
    );
    const message = {
      role: "user" as const,
      content: "Continue this request",
      timestamp: 2,
      idempotencyKey: "guard-same-turn:user",
    };
    const recorder = createUserTurnTranscriptRecorder({
      target: { ...scope, sessionEntry: undefined },
      input: {
        text: message.content,
        timestamp: message.timestamp,
        idempotencyKey: message.idempotencyKey,
      },
    });
    await recorder.stageApproved!({ runId: "guard-same-turn", assertCurrent: () => {} });
    const limits = { maxBytes: 65_536, maxEvents: 1_000 };
    const firstManager = await open(scope, limits);
    const first = await fixture({
      history: guardSessionManager(firstManager, {
        runId: "guard-same-turn",
        preparedUserTurnMessage: await recorder.resolveMessage(),
        preparedUserTurnTranscriptRecorder: recorder,
      }),
      model: guardModel,
      settingsManager: settings(),
      recorder,
      replayCurrentTranscript: true,
      initialHistoryGuard: true,
    });
    first.onModelRequest.mockImplementation((active, context) => ({
      previousRequest: resolvePersistedRequestAnchor(context.messages, active),
    }));
    replies = ["summary"];
    await first.submit(message.content);
    expect(first.events.filter((event) => event.type === "compaction_end")).toMatchObject([
      { reason: "threshold", outcome: { status: "completed" } },
    ]);
    await removeTrailingRequestBoundaryCompactedMessage({
      activeSession: first.session,
      sessionManager: firstManager,
    });
    first.session.dispose();
    const secondManager = await open(scope, limits);
    const second = await fixture({
      history: secondManager,
      model: guardModel,
      settingsManager: settings(),
      recorder,
      replayCurrentTranscript: true,
      initialHistoryGuard: true,
    });
    const evidence = "large later tool evidence ".repeat(4_000);
    second.session.agent.state.tools[0]!.execute = async () => ({
      content: [{ type: "text", text: evidence }],
      details: {},
    });
    replies = ["tool", "summary"];
    await second.submit(message.content);
    const last = second.session.messages.at(-1);
    expect(isRequestBoundaryCompactedMessage(last)).toBe(true);
    expect(requests.map(isSummaryRequest)).toEqual([true, false, true]);
    expect(completedCompactions(second.events)).toMatchObject([{ reason: "history_guard" }]);
    expect(JSON.stringify(requests.at(-1))).toContain("large later tool evidence");
    const reopened = await open(scope, limits);
    expect(reopened.getHistoryGuardPressure(limits).shouldCompact).toBe(false);
    const persisted = await SessionManager.openAsync(scope);
    expect(
      persisted
        .getEntries()
        .filter(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "user" &&
            "idempotencyKey" in entry.message &&
            entry.message.idempotencyKey === message.idempotencyKey,
        ),
    ).toHaveLength(1);
  });

  it("checks for a trailing boundary error without copying loaded history", async () => {
    const { scope, writer } = await stored();
    await appendTurn(writer, 1);
    await appendTurn(writer, 2);
    const manager = await open(scope);
    const messages = () =>
      manager[sessionManagerReadTranscriptBranch]().flatMap((entry) =>
        entry.type === "message" ? [entry.message] : [],
      );
    const loaded = messages();
    expect(loaded).toHaveLength(4);
    await removeTrailingRequestBoundaryCompactedMessage({
      activeSession: { agent: { state: { messages: [] } } },
      sessionManager: guardSessionManager(manager),
    });
    const checked = messages();
    expect(checked).toHaveLength(4);
    expect(checked.filter((message, index) => message !== loaded[index])).toEqual([]);
  });

  it("refreshes pressure after a same-leaf rewrite and an intentional reset", async () => {
    const { scope, writer } = await stored();
    const appended = await writer.appendMessageWithTranscriptAnchorAsync({
      role: "user",
      content: "small",
      timestamp: 1,
    });
    expect(appended.anchor).toBeDefined();
    const limits = { maxBytes: 16_384, maxEvents: 1_000 };
    const manager = await open(scope, limits);
    const leaf = manager.getLeafId();
    expect(manager.getHistoryGuardPressure(limits)).toEqual({
      shouldCompact: false,
      historyDropped: false,
    });
    await rewritePreparedTranscriptMessageAtAnchor(
      expectDefined(appended.anchor, "appended message anchor"),
      () => ({
        ...appended.message,
        content: "expanded ".repeat(1_600),
      }),
    );
    await manager.reloadPersistedTranscriptAsync();
    expect(manager.getLeafId()).toBe(leaf);
    expect(manager.getHistoryGuardPressure(limits).shouldCompact).toBe(true);
    await manager.appendResetBoundaryAsync("new");
    expect(manager.getHistoryGuardPressure(limits)).toEqual({
      shouldCompact: false,
      historyDropped: false,
    });
    const reopened = await open(scope, limits);
    expect(reopened.getHistoryGuardPressure(limits)).toEqual({
      shouldCompact: false,
      historyDropped: false,
    });
  });

  it.each([4, 5])(
    "keeps replying with saved history intact when the checkpoint cannot fit %s events",
    async (maxEvents) => {
      const { scope, writer } = await stored();
      await appendTurn(writer, 0);
      await appendTurn(writer, 1);
      const manager = await open(scope, { maxBytes: 32_768, maxEvents });
      const f = await run(manager);
      const before = (await SessionManager.openAsync(scope)).getEntries();
      replies = ["summary"];
      await expect(f.prepareRequest(100)).resolves.toBeUndefined();
      expect(completedCompactions(f.events)).toHaveLength(0);
      const saved = await SessionManager.openAsync(scope);
      expect(saved.getEntries()).toEqual(before);
      expect(requests).toHaveLength(0);
    },
  );

  it.each<{
    name: string;
    safe?: boolean;
    contextTokens?: number;
    next?: Reply[];
    sent: number;
  }>([
    { name: "summarizes at a safe boundary", next: ["summary"], sent: 3 },
    { name: "continues at an unsafe boundary", safe: false, sent: 2 },
    { name: "continues after one refused round", next: ["length", "length"], sent: 4 },
    { name: "continues after an overload", next: ["length", "overloaded"], sent: 4 },
    {
      name: "continues after a billing failure",
      next: ["billing-error", "billing-error"],
      sent: 4,
    },
    {
      name: "continues when the chat no longer fits the window",
      contextTokens: 130_000,
      next: ["length", "length"],
      sent: 4,
    },
    {
      name: "continues at an unsafe boundary over the window",
      safe: false,
      contextTokens: 130_000,
      sent: 2,
    },
  ])(
    "at the history limit after a cut-off summary: $name",
    async ({ safe = true, contextTokens = 100, next = [], sent }) => {
      const { scope, writer } = await stored();
      for (let i = 0; i < 14; i++) {
        await appendTurn(writer, i);
      }
      const manager = await open(scope);
      let boundarySafe = true;
      const f = await run(manager, undefined, () => boundarySafe);
      replies = ["length", "length"];
      await expect(f.prepareRequest(120_000)).resolves.toBeUndefined();
      expect(requests).toHaveLength(2);
      for (let i = 14; i < 18; i++) {
        await appendTurn(manager, i);
      }
      boundarySafe = safe;
      replies = [...next];
      const overWindow = contextTokens > guardModel.contextWindow;
      const outcome: unknown = await f.prepareRequest(contextTokens).catch((e: unknown) => e);
      expect(requests).toHaveLength(sent);
      expect(requests.every(isSummaryRequest)).toBe(true);
      if (next[0] === "summary") {
        expect(outcome).toBeInstanceOf(RequestBoundaryCompactedSignal);
        expect(completedCompactions(f.events)).toMatchObject([{ reason: "history_guard" }]);
      } else {
        expect(outcome).toEqual(
          overWindow ? expect.objectContaining({ messages: expect.any(Array) }) : undefined,
        );
        boundarySafe = true;
        replies = ["length", "length"];
        await f.prepareRequest(contextTokens);
        expect(requests).toHaveLength(safe ? sent : sent + 2);
      }
    },
  );

  it("tries a required summary once more when the chat outgrows the window in the same run", async () => {
    const { scope, writer } = await stored();
    for (let i = 0; i < 18; i++) {
      await appendTurn(writer, i);
    }
    const f = await run(await open(scope));
    replies = ["length", "length"];
    await expect(f.prepareRequest(100)).resolves.toBeUndefined();
    await expect(f.prepareRequest(100)).resolves.toBeUndefined();
    expect(requests).toHaveLength(2);

    replies = ["summary"];
    await expect(f.prepareRequest(130_000)).rejects.toBeInstanceOf(RequestBoundaryCompactedSignal);
    expect(requests).toHaveLength(3);
    expect(completedCompactions(f.events)).toHaveLength(1);
  });

  it("sends a smaller rebuilt summary when the live one has no room and the first rebuild is refused", async () => {
    const { scope, writer } = await stored();
    for (let i = 0; i < 18; i++) {
      await appendTurn(writer, i);
    }
    const f = await run(await open(scope));
    replies = ["too-long", "summary"];
    await expect(f.prepareRequest(guardModel.contextWindow - 100)).rejects.toBeInstanceOf(
      RequestBoundaryCompactedSignal,
    );
    expect(requests.map(isSummaryRequest)).toEqual([true, true]);
    expect(JSON.stringify(requests[1]!.messages).length).toBeLessThan(
      JSON.stringify(requests[0]!.messages).length,
    );
    expect(completedCompactions(f.events)).toMatchObject([{ reason: "history_guard" }]);
  });

  it("says once that older turns are missing when it replies without them", async () => {
    const { scope, writer } = await stored();
    for (let i = 0; i < 18; i++) {
      await appendTurn(writer, i);
    }
    const history = await open(scope);
    const f = await run(history);
    vi.spyOn(history, "getHistoryGuardPressure").mockReturnValueOnce({
      shouldCompact: true,
      historyDropped: true,
    });
    replies = ["length", "length"];
    await expect(f.prepareRequest(100)).resolves.toBeUndefined();
    await expect(f.prepareRequest(100)).resolves.toBeUndefined();
    expect(requests).toHaveLength(2);
    expect(f.onHistoryOmitted).toHaveBeenCalledOnce();
  });

  it("still compacts for the window after a failed summary was handed back while the chat fit", async () => {
    const { scope, writer } = await stored();
    for (let i = 0; i < 18; i++) {
      await appendTurn(writer, i);
    }
    const f = await fixture({
      history: await open(scope),
      initialHistoryGuard: true,
      model: guardModel,
      contextTokenBudget: 128_000,
      settingsManager: settings(),
      summaryHandOff: { failed: new FailoverError("Overloaded", { reason: "overloaded" }) },
    });
    await expect(f.prepareRequest(100)).resolves.toBeUndefined();
    expect(requests).toHaveLength(0);

    replies = ["summary"];
    await expect(f.prepareRequest(130_000)).rejects.toBeInstanceOf(RequestBoundaryCompactedSignal);
    expect(requests).toHaveLength(1);
  });

  it("replies when every guard summary fails and tries again after the chat is reopened", async () => {
    const limits = { maxBytes: 65_536, maxEvents: 60 };
    const { scope, writer } = await stored();
    for (let i = 0; i < 25; i++) {
      await appendTurn(writer, i);
    }
    const f = await run(await open(scope, limits));
    replies = ["length", "length", "done"];
    await f.submit("keep going");
    expect(requests.map(isSummaryRequest)).toEqual([true, true, false]);
    expect(f.session.getLastAssistantText()).toBe("done");
    expect(JSON.stringify(requests[2])).toContain('rolling history marker 0"');
    f.session.dispose();

    const reopened = await open(scope, limits);
    expect(reopened.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
    const second = await run(reopened);
    replies = ["summary", "done"];
    await expect(second.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    await second.submit("and again");
    expect(second.session.getLastAssistantText()).toBe("done");
  });

  it("bounds stalled history-guard summaries and defers the retry while the reply still fits", async () => {
    const limits = { maxBytes: 65_536, maxEvents: 60 };
    const timeoutMs = 400;
    const { scope, writer } = await stored();
    for (let i = 0; i < 25; i++) {
      await appendTurn(writer, i);
    }
    const stallSummaries = () => {
      beforeSummaryReply = () => new Promise(() => {});
    };
    const savedHistory = async () => (await SessionManager.openAsync(scope)).getEntries();
    const firstHistory = await open(scope, limits);
    const first = await fixture({
      history: firstHistory,
      initialHistoryGuard: true,
      model: guardModel,
      contextTokenBudget: 128_000,
      settingsManager: settings(),
      timeoutMs,
    });
    const before = await savedHistory();
    stallSummaries();
    const turn1Started = Date.now();
    await first.submit("keep going");
    const turn1Ms = Date.now() - turn1Started;
    expect(requests.map(isSummaryRequest)).toEqual([true, false]);
    expect(turn1Ms).toBeGreaterThanOrEqual(timeoutMs - 50);
    expect(turn1Ms).toBeLessThan(timeoutMs * 2 - 50);
    expect(first.session.getLastAssistantText()).toBe("done");
    expect(first.sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(
      false,
    );
    const afterTurn1 = await savedHistory();
    expect(afterTurn1.slice(0, before.length)).toEqual(before);
    expect(afterTurn1.some((entry) => entry.type === "compaction")).toBe(false);
    first.session.dispose();

    const reopened = await open(scope, limits);
    expect(reopened.getHistoryGuardPressure(limits)).toEqual({
      shouldCompact: true,
      historyDropped: false,
    });
    const second = await fixture({
      history: reopened,
      initialHistoryGuard: true,
      model: guardModel,
      contextTokenBudget: 128_000,
      settingsManager: settings(),
      timeoutMs,
    });
    requests = [];
    stallSummaries();
    const turn2Started = Date.now();
    await second.submit("and again");
    const turn2Ms = Date.now() - turn2Started;
    expect(requests.map(isSummaryRequest)).toEqual([false]);
    expect(turn2Ms).toBeLessThan(timeoutMs);
    expect(second.session.getLastAssistantText()).toBe("done");
    const afterTurn2 = await savedHistory();
    expect(afterTurn2.slice(0, afterTurn1.length)).toEqual(afterTurn1);
    expect(afterTurn2.some((entry) => entry.type === "compaction")).toBe(false);
    second.session.dispose();

    const recoveredHistory = await open(scope, limits);
    const recovered = await fixture({
      history: recoveredHistory,
      initialHistoryGuard: true,
      model: guardModel,
      contextTokenBudget: 128_000,
      settingsManager: settings(),
      timeoutMs,
    });
    requests = [];
    stallSummaries();
    const recoveredStarted = Date.now();
    const recoveredOutcome = await recovered.prepareRequest(130_000);
    expect(requests.map(isSummaryRequest).some(Boolean)).toBe(true);
    expect(Date.now() - recoveredStarted).toBeLessThan(timeoutMs * 3);
    expect(recoveredOutcome).toEqual(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({ role: "user", content: "and again" }),
        ]),
      }),
    );
    expect(recoveredOutcome?.messages.length).toBeLessThan(recovered.session.messages.length);
    expect((await savedHistory()).slice(0, afterTurn2.length)).toEqual(afterTurn2);
    recovered.session.dispose();

    const blockedHistory = await open(scope, limits);
    await blockedHistory.appendMessageAsync({
      role: "user",
      content: "this latest message cannot fit ".repeat(400),
      timestamp: 99,
    });
    const blocked = await fixture({
      history: blockedHistory,
      initialHistoryGuard: true,
      model: { ...guardModel, contextWindow: 200, maxTokens: 32 },
      contextTokenBudget: 200,
      settingsManager: settings(),
      timeoutMs,
    });
    requests = [];
    stallSummaries();
    await expect(blocked.prepareRequest(250)).rejects.toThrow(
      /couldn't summarize this chat's older messages/,
    );
    expect(blocked.events.findLast((event) => event.type === "compaction_end")).toMatchObject({
      reason: "history_guard",
      outcome: { status: "failed" },
    });
    expect((await savedHistory()).slice(0, afterTurn2.length)).toEqual(afterTurn2);
  });

  it.each(["too large", "mutable", "unverified"] as const)(
    "retries history-guard compaction when the reply reservation is %s",
    async (reservation) => {
      const limits = { maxBytes: 65_536, maxEvents: 60 };
      const timeoutMs = 400;
      const { scope, writer } = await stored();
      for (let i = 0; i < 25; i++) {
        await appendTurn(writer, i);
      }
      const first = await fixture({
        history: await open(scope, limits),
        initialHistoryGuard: true,
        model: guardModel,
        contextTokenBudget: 128_000,
        settingsManager: settings(),
        timeoutMs,
      });
      beforeSummaryReply = () => new Promise(() => {});
      await first.submit("keep going");
      first.session.dispose();

      const second = await fixture({
        history: await open(scope, limits),
        initialHistoryGuard: true,
        model: { ...guardModel, contextWindow: 8_000, maxTokens: 1_200 },
        contextTokenBudget: 8_000,
        maxOutputTokens: reservation === "too large" ? 1200 : 256,
        resolveOutputTokens: reservation === "unverified" ? () => null : undefined,
        settingsManager: settings(),
        timeoutMs,
      });
      requests = [];
      replies = ["summary"];
      beforeSummaryReply = undefined;
      await expect(
        second.prepareRequest(
          7_500,
          reservation === "mutable"
            ? { maxTokens: 256, onPayload: () => ({ max_tokens: 3000 }) }
            : undefined,
        ),
      ).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
      expect(requests.map(isSummaryRequest)).toEqual([true]);
      expect(completedCompactions(second.events)).toMatchObject([{ reason: "history_guard" }]);
    },
  );

  it("retries a required cold summary after the first required attempt times out", async () => {
    const { scope, writer } = await stored();
    await appendTurn(writer, 0);
    await writer.appendMessageAsync(
      createAssistant(
        guardModel,
        [{ type: "toolCall", id: "large", name: "lookup", arguments: {} }],
        "toolUse",
      ),
    );
    await writer.appendMessageAsync({
      role: "toolResult",
      toolCallId: "large",
      toolName: "lookup",
      content: [{ type: "text", text: "large result ".repeat(6_000) }],
      isError: false,
      timestamp: 3,
    });
    const manager = await open(scope, { maxBytes: 32_768, maxEvents: 40 });
    expect(manager.getHistoryGuardPressure({ maxBytes: 32_768, maxEvents: 40 })).toEqual({
      shouldCompact: true,
      historyDropped: true,
    });
    const f = await fixture({
      history: manager,
      initialHistoryGuard: true,
      shortenedHistory: true,
      model: guardModel,
      contextTokenBudget: 128_000,
      settingsManager: settings(),
      timeoutMs: 400,
    });
    let stalled = true;
    beforeSummaryReply = () => {
      if (!stalled) {
        return Promise.resolve();
      }
      stalled = false;
      return new Promise(() => {});
    };
    replies = ["summary"];
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(requests.map(isSummaryRequest)).toEqual([true, true]);
    expect(completedCompactions(f.events)).toMatchObject([{ reason: "history_guard" }]);
  });

  it.each(["fetch-failed", "socket-hang-up"] as const)(
    "does not treat %s as a history-guard watchdog timeout",
    async (failure) => {
      const limits = { maxBytes: 65_536, maxEvents: 60 };
      const { scope, writer } = await stored();
      for (let i = 0; i < 25; i++) {
        await appendTurn(writer, i);
      }
      const first = await fixture({
        history: await open(scope, limits),
        initialHistoryGuard: true,
        model: guardModel,
        contextTokenBudget: 128_000,
        settingsManager: settings(),
        timeoutMs: 400,
      });
      replies = [failure, failure, "done"];
      await first.submit("keep going");
      expect(requests.map(isSummaryRequest)).toEqual([true, true, false]);
      expect(first.session.getLastAssistantText()).toBe("done");
      first.session.dispose();

      const second = await fixture({
        history: await open(scope, limits),
        initialHistoryGuard: true,
        model: guardModel,
        contextTokenBudget: 128_000,
        settingsManager: settings(),
        timeoutMs: 400,
      });
      requests = [];
      replies = ["summary", "done"];
      await expect(second.prepareRequest(100)).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
      expect(requests.map(isSummaryRequest)).toEqual([true]);
    },
  );
});

describe("warm text compaction at the request boundary", () => {
  it.each([
    { retry: "plain", maxTokens: 1_870, compact: false },
    { retry: "guided", maxTokens: 1_820, compact: false },
    { retry: "guided", maxTokens: 1_870, compact: true },
    { retry: "measured", maxTokens: 1_820, compact: true },
    { retry: "zero override", maxTokens: 1_870, compact: true },
  ])(
    "reserves reply space when tools alone reach the threshold ($retry, reply $maxTokens)",
    async ({ retry, maxTokens, compact }) => {
      const recovery = retry !== "plain";
      const history = SessionManager.inMemory();
      await history.appendMessageAsync({ role: "user", content: "Look it up", timestamp: 1 });
      await history.appendMessageAsync(
        createAssistant(model, "Old detail. ".repeat(250), "stop", 6_100),
      );
      const message = {
        role: "user" as const,
        content: "current request",
        timestamp: 3,
        idempotencyKey: "retry:user",
        __openclaw: { modelPromptProjection: { version: 1, text: "current request" } },
      };
      await history.appendMessageAsync(message);
      const recorder = createUserTurnTranscriptRecorder({ message, target: () => undefined });
      recorder.markRuntimePersisted(message);
      const f = await fixture({
        history,
        recorder,
        model: { ...model, maxTokens },
        maxOutputTokens: retry === "zero override" ? 0 : undefined,
        replayCurrentTranscript: recovery ? "with_tool_failure_instruction" : true,
      });
      if (retry === "measured") {
        f.onModelRequest.mockImplementationOnce((active, context) => ({
          previousRequest: resolvePersistedRequestAnchor(context.messages, active),
        }));
      }
      const description = "Read a record. ".repeat(1_400);
      f.session.agent.state.tools[0]!.description = description;
      replies = [compact ? "summary" : "done"];

      await f.submit();

      expect(requests.map(isSummaryRequest)).toEqual([compact]);
      expect(requests[0]?.tools).toMatchObject([{ name: "lookup", description }]);
      expect(JSON.stringify(requests[0]?.messages).includes(TOOL_FAILURE_INSTRUCTION)).toBe(
        recovery,
      );
      expect(f.onCompacted).toHaveBeenCalledTimes(compact ? 1 : 0);
      if (retry === "measured") {
        expect(f.onModelRequest.mock.calls[1]?.[4]?.contextTokens).toBe(6_101);
      }
    },
  );

  const pluginStream = { provider: null };
  const vertexStream = { window: 110_000, provider: "anthropic-vertex" };
  it.each([
    ["anthropic-messages", model.id, 128_000, undefined, undefined, 0, { window: 110_000 }],
    ["anthropic-messages", model.id, 128_000, 50_000, undefined, 1, { window: 110_000 }],
    ["anthropic-messages", model.id, 128_000, undefined, undefined, 1, vertexStream],
    ["anthropic-messages", model.id, 128_000, 32_000, undefined, 0, vertexStream],
    ["openai-chatgpt-responses", "gpt-5.4", 3_000, 256, undefined, 1, pluginStream],
    ["openai-completions", "local", 1_200, 3_000, undefined, 0],
    ["openai-completions", "local", 1_200, undefined, undefined, 0],
    ["openai-completions", "local", 1_200, undefined, undefined, 0, { provider: "lmstudio" }],
    ["openai-completions", "system", 1_024, undefined, undefined, 0, { provider: "apple-fm" }],
    ["openai-completions", "local", 1_200, undefined, undefined, 1, { nativeLimit: 3_000 }],
    ["openai-responses", "local", 3_000, undefined, undefined, 1],
    ["openai-responses", "local", 1_200, undefined, undefined, 0],
    [
      "google-generative-ai",
      "gemini-2.5-pro",
      1_200,
      undefined,
      undefined,
      1,
      { provider: "google" },
    ],
    ["ollama", "local", 1_200, 3_000, 1_024, 1, { provider: "ollama" }],
    ["ollama", "local", 3_000, 1_200, undefined, 1, { provider: "ollama", numCtx: 7_000 }],
    ["ollama", "local", 3_000, 1_200, 1_024, 0, { provider: "ollama", nativeLimit: 3_000 }],
    ["anthropic-messages", model.id, 1_200, 3_000, undefined, 1],
    [
      "bedrock-converse-stream",
      "us.anthropic.claude-opus-4-8",
      1_200,
      3_000,
      undefined,
      1,
      { provider: "amazon-bedrock" },
    ],
    ["anthropic-messages", model.id, 3_000, 1_200, 1_024, 0],
    ["anthropic-messages", model.id, 3_000, 1_200, 1_024, 1, pluginStream],
    ["anthropic-messages", "claude-sonnet-4-5", 3_000, 1_200, 1_024, 1],
    ["anthropic-messages", "claude-sonnet-4-5", 3_000, 1_200, 256, 0],
    ["google-generative-ai", "gemini-2.5-pro", 3_000, 1_200, undefined, 1, { provider: "google" }],
    ["google-generative-ai", "gemini-2.5-pro", 3_000, 1_200, 256, 0, { provider: "google" }],
    ["google-generative-ai", "gemini-2.5-pro", 3_000, 1_200, 256, 1, pluginStream],
  ] as const)(
    "reserves the reply on %s/%s (%i to %s, thinking budget %s) case %#",
    async (
      api,
      id,
      limit,
      maxTokens,
      budget,
      count,
      route: {
        window?: number;
        provider?: string | null;
        nativeLimit?: number;
        numCtx?: number;
      } = {},
    ) => {
      const { window: contextTokenBudget = 8_000, provider: outputProvider, nativeLimit } = route;
      const history = SessionManager.inMemory();
      await history.appendMessageAsync({
        role: "user",
        content: "Check the result. ".repeat(172),
        timestamp: 1,
      });
      const f = await fixture({
        history,
        contextTokenBudget,
        outputProvider,
        model: {
          ...model,
          api,
          id,
          provider: outputProvider ?? model.provider,
          params:
            api === "ollama"
              ? { num_predict: nativeLimit, num_ctx: route.numCtx }
              : { maxTokens: nativeLimit },
          reasoning: true,
          maxTokens: limit,
          contextWindow: contextTokenBudget,
        },
      });
      f.session.agent.state.tools[0]!.description = "Read a record. ".repeat(
        contextTokenBudget === 8_000 ? 1_400 : 19_774,
      );
      const compact = vi
        .spyOn(f.session, agentSessionRunWarmCompaction)
        .mockResolvedValue(undefined);
      await f.prepareRequest(undefined, {
        maxTokens,
        reasoning: "low",
        thinkingBudgets: budget === undefined ? undefined : { low: budget },
      });
      expect(compact).toHaveBeenCalledTimes(count);
    },
  );

  it("does not assume a reply cap when a request hook can raise it", async () => {
    const f = await fixture({
      history: SessionManager.inMemory(),
      systemPrompt: "Read a record. ".repeat(1_400),
    });
    const compact = vi.spyOn(f.session, agentSessionRunWarmCompaction).mockResolvedValue(undefined);
    await f.prepareRequest();
    expect(compact).not.toHaveBeenCalled();
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_model_request",
          handler: async () => ({ payload: { max_tokens: 3_000 } }),
        },
      ]),
    );
    try {
      await f.prepareRequest();
      expect(compact).toHaveBeenCalledOnce();
    } finally {
      resetGlobalHookRunner();
    }
  });

  it("keeps the soft trigger on the runner budget when a native window is smaller", async () => {
    const f = await fixture({
      history: SessionManager.inMemory(),
      model: { ...model, provider: "ollama", api: "ollama", params: { num_ctx: 8_000 } },
      outputProvider: "ollama",
      contextTokenBudget: 32_000,
    });
    const compact = vi.spyOn(f.session, agentSessionRunWarmCompaction).mockResolvedValue(undefined);
    await f.prepareRequest(7_000);
    expect(compact).not.toHaveBeenCalled();
  });

  it("rejects a prompt above the native window even below the runner threshold", async () => {
    const f = await fixture({
      history: SessionManager.inMemory(),
      model: { ...model, provider: "ollama", api: "ollama", params: { num_ctx: 8_000 } },
      outputProvider: "ollama",
      contextTokenBudget: 32_000,
      systemPrompt: "Read a record. ".repeat(2_400),
    });
    await expect(f.prepareRequest()).rejects.toThrow(
      /exceeds the 8000-token model window .*fixed instructions and tools: \d+.*retained history: 0.*Use \/context detail/,
    );
    expect(requests).toHaveLength(0);
    expect(f.onCompacted).not.toHaveBeenCalled();
  });

  async function oversizedHistory(options: Parameters<typeof fixture>[0] = {}) {
    const f = await fixture({ model: { ...model, contextWindow: 8_000 }, ...options });
    await f.sessionManager.appendMessageAsync({
      role: "user",
      content: "Latest request",
      timestamp: 3,
    });
    await f.sessionManager.appendMessageAsync(createAssistant(model, "Latest answer"));
    return f;
  }

  it("replies with shortened history when a chat over the window gets no checkpoint", async () => {
    const f = await oversizedHistory();
    const before = structuredClone(f.sessionManager.getBranch());
    replies = ["length", "length", "done"];

    await f.submit("still there?");

    expect(requests.map(isSummaryRequest)).toEqual([true, true, false]);
    const sent = JSON.stringify(requests[2]!.messages);
    expect(sent).toContain("remember copper");
    expect(sent).toContain("still there?");
    expect(sent).toContain("characters omitted]");
    expect(estimateJsonPayloadTokenPressure(requests[2]!.messages)).toBeLessThan(8_000);
    expect(f.session.getLastAssistantText()).toBe("done");
    expect(f.onHistoryOmitted).toHaveBeenCalledOnce();
    expect(f.onModelRequest.mock.lastCall?.[1].messages).not.toEqual(f.session.messages);
    expect(completedCompactions(f.events)).toHaveLength(0);
    expect(f.sessionManager.getBranch().slice(0, before.length)).toEqual(before);

    replies = ["done"];
    await f.prepareRequest();
    expect(f.onHistoryOmitted).toHaveBeenCalledOnce();
  });

  it("preserves a billing failure on a rewrite even if later checkpoints are invalid", async () => {
    const f = await oversizedHistory();
    replies = ["done", "billing-error", "done", "done"];

    await expect(f.prepareRequest()).rejects.toThrow("Insufficient Balance");
  });

  it("preserves a billing failure during oversized-history compaction and can resume the session", async () => {
    const f = await oversizedHistory();
    const before = structuredClone(f.sessionManager.getBranch());
    const sessionId = f.session.sessionId;
    replies = ["billing-error", "billing-error"];

    const failure = await f.prepareRequest().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect(requests).toHaveLength(2);
    expect(requests.every(isSummaryRequest)).toBe(true);
    expect(classifyFailoverReason((failure as Error).message), (failure as Error).message).toBe(
      "billing",
    );
    expect((failure as Error).message).toContain("Insufficient Balance");
    expect((failure as Error).message).not.toMatch(/context overflow|\/reset|\/new/i);
    expect(f.sessionManager.getBranch()).toEqual(before);
    expect(f.session.sessionId).toBe(sessionId);
    expect(completedCompactions(f.events)).toHaveLength(0);

    f.session.dispose();
    const resumed = await fixture({
      history: f.sessionManager,
      model: { ...model, contextWindow: 8_000 },
    });
    replies = ["summary", "done"];
    await resumed.submit("continue after restoring provider balance");

    expect(completedCompactions(resumed.events)).toHaveLength(1);
    expect(resumed.onCompacted).toHaveBeenCalledOnce();
    await resumed.submit("continue after restoring provider balance");
    expect(resumed.session.getLastAssistantText()).toBe("done");
    expect(resumed.session.sessionId).toBe(sessionId);
  });

  it("hands a failed summary on without writing a checkpoint", async () => {
    const onFallbackRequested = vi.fn();
    const f = await oversizedHistory({ onFallbackRequested });
    const before = structuredClone(f.sessionManager.getBranch());
    replies = ["billing-error", "billing-error"];

    const handedOver = await f.prepareRequest().catch((error: unknown) => error);

    expect(handedOver).toBeInstanceOf(RequestBoundaryCompactedSignal);
    expect(requests.map(isSummaryRequest)).toEqual([true, true]);
    expect(onFallbackRequested).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reason: "billing", provider: model.provider, model: model.id }),
    );
    expect(f.sessionManager.getBranch()).toEqual(before);
  });

  it.each([
    { need: "optional", contextWindow: 32_000, guard: false },
    { need: "required", contextWindow: 8_000, guard: false },
    { need: "history-guarded", contextWindow: 32_000, guard: true },
  ])(
    "asks no model again for a $need summary once the fallbacks failed, and reports their failure once",
    async ({ need, contextWindow, guard }) => {
      const failed = new FailoverError("Insufficient Balance", { reason: "billing" });
      const onFallbackRequested = vi.fn();
      const f = await oversizedHistory({
        model: { ...model, contextWindow },
        onFallbackRequested,
        summaryHandOff: { failed },
      });
      if (guard) {
        vi.spyOn(f.sessionManager, "getHistoryGuardPressure").mockReturnValueOnce({
          shouldCompact: true,
          historyDropped: false,
        });
      }

      const result = f.prepareRequest();

      if (need !== "required") {
        await expect(result).resolves.toBeUndefined();
        await expect(f.prepareRequest()).resolves.toBeUndefined();
      } else {
        await expect(result).rejects.toBe(failed);
        await expect(f.prepareRequest()).resolves.toMatchObject({ messages: expect.any(Array) });
      }
      expect(requests).toEqual([]);
      expect(onFallbackRequested).not.toHaveBeenCalled();
    },
  );

  it("announces a summary retried on another account only once", async () => {
    const f = await oversizedHistory({ summaryHandOff: { retrying: true } });
    replies = ["summary"];

    await expect(f.prepareRequest()).rejects.toBeInstanceOf(RequestBoundaryCompactedSignal);
    expect(hookCalls).not.toContain("hooks:before");
    expect(completedCompactions(f.events)).toHaveLength(1);
  });

  it("hands off an optional summary after an unrelated engine decline", async () => {
    const onFallbackRequested = vi.fn();
    const f = await oversizedHistory({
      model: { ...model, contextWindow: 32_000 },
      onFallbackRequested,
    });
    declineEngineCompaction("warm-run");
    replies = ["billing-error", "billing-error"];

    await expect(f.prepareRequest()).rejects.toBeInstanceOf(RequestBoundaryCompactedSignal);
    expect(requests.map(isSummaryRequest)).toEqual([true, true]);
    expect(onFallbackRequested).toHaveBeenCalledOnce();
  });

  it("keeps a summary refused as too long on the chat's model", async () => {
    const onFallbackRequested = vi.fn();
    const f = await oversizedHistory({ onFallbackRequested });
    replies = ["too-long", "too-long"];

    const failure = await f.prepareRequest().catch((error: unknown) => error);

    expect(failure).not.toBeInstanceOf(RequestBoundaryCompactedSignal);
    expect(onFallbackRequested).not.toHaveBeenCalled();
  });

  it("does not reuse a fitting request's compaction error on a later oversized request", async () => {
    const selectedModel = { ...model };
    const f = await fixture({ model: selectedModel });
    replies = ["billing-error", "billing-error"];

    await expect(f.prepareRequest()).resolves.toBeUndefined();
    expect(requests).toHaveLength(2);
    selectedModel.contextWindow = 8_000;

    await expect(f.prepareRequest()).resolves.toMatchObject({ messages: expect.any(Array) });
    expect(requests).toHaveLength(2);
    expect(completedCompactions(f.events)).toHaveLength(0);
  });

  it("preserves credential resolution errors before an oversized summary request", async () => {
    const f = await fixture({ model: { ...model, contextWindow: 8_000 } });
    const failure = new Error("Authentication failed: credentials expired");
    vi.spyOn(f.modelRegistry, "getApiKeyAndHeaders").mockRejectedValue(failure);
    const before = structuredClone(f.sessionManager.getBranch());

    await expect(f.prepareRequest()).rejects.toBe(failure);

    expect(requests).toHaveLength(0);
    expect(f.sessionManager.getBranch()).toEqual(before);
    expect(completedCompactions(f.events)).toHaveLength(0);
  });

  it("continues a fitting request with nothing to compact and fails clearly over the window", async () => {
    const f = await fixture({ history: SessionManager.inMemory() });
    const boundary = createRequestBoundaryCompaction({
      session: f.session,
      contextTokenBudget: 110_000,
      reserveTokens: 20_000,
      isToolBoundarySafe: () => true,
      runId: "fresh-knowledge",
      timeoutMs: 30_000,
      assertActive: () => {},
      withTranscriptWrite: (write) => withSessionManagerWrite(f.sessionManager, write),
      onCompacted: () => {},
    });
    const context = {
      systemPrompt: "Use the configured tools to answer the current request. ".repeat(1_500),
      tools: [
        {
          name: "knowledge_record",
          description: "Read source evidence and update the selected knowledge record. ".repeat(
            5_000,
          ),
          parameters: Type.Object({}),
        },
      ],
      messages: [{ role: "user" as const, content: "BUDGET-QA-PING", timestamp: 1 }],
    };
    const send = () =>
      boundary(f.session.agent.streamFn, { ...model, contextWindow: 110_000 }, context, {
        sessionId: f.session.sessionId,
      });
    await expect(send()).resolves.toBeUndefined();
    expect(requests).toHaveLength(0);
    context.messages[0]!.content = "中".repeat(110_000);
    await expect(send()).rejects.toThrow(CONTEXT_OVERFLOW_ERROR_MESSAGE);
    expect(requests).toHaveLength(0);
  });

  it("replays a text checkpoint without charging the system prompt twice", async () => {
    const manager = SessionManager.inMemory();
    const keptId = await manager.appendMessageAsync({
      role: "user",
      content: "recall the codeword",
      timestamp: 1,
    });
    if (!keptId) {
      throw new Error("Could not append the retained checkpoint message");
    }
    const checkpointId = await manager.appendCompactionAsync(
      "Keep the codeword copper.",
      keptId,
      7_500,
    );
    const systemPrompt = "Follow the instructions and use the saved context. ".repeat(240);
    await manager.appendMessageAsync({
      ...createAssistant(model, "copper", "stop", 3_500),
      timestamp: Date.parse(manager.getEntry(checkpointId)!.timestamp) + 1,
    });
    const f = await fixture({ history: manager, systemPrompt });
    await f.submit("recall it again");

    expect(requests.map(isSummaryRequest)).toEqual([false]);
    expect(JSON.stringify(requests[0]?.messages)).toContain("Keep the codeword copper.");
    expect(completedCompactions(f.events)).toHaveLength(0);
  });

  it("labels warm and cold checkpoint requests without changing the following tool turn", async () => {
    const f = await fixture();
    const policy = vi.fn((_event: unknown) => {});
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "before_model_request", handler: policy }]),
    );
    try {
      f.session.agent.streamFn = wrapStreamFnWithModelRequestGate(
        f.session.agent.streamFn!,
        { sessionId: f.session.sessionId },
        "turn",
      );
      replies = ["length", "summary", "tool", "done"];
      await f.submit();
      expect(completedCompactions(f.events)).toHaveLength(1);
      await f.submit();
      expect(f.session.getLastAssistantText()).toBe("done");
      expect(requests.map(isSummaryRequest)).toEqual([true, true, false, false]);
      expect(policy.mock.calls.map(([event]) => event)).toMatchObject([
        { requestKind: "compaction" },
        { requestKind: "compaction" },
        { requestKind: "turn" },
        { requestKind: "turn" },
      ]);
    } finally {
      resetGlobalHookRunner();
    }
  });

  it("sends the cached prefix unchanged plus one unmarked summarize item", async () => {
    const plain = await fixture({ boundary: false });
    await plain.submit();
    const [normal] = requests;
    expect(requests).toHaveLength(1);

    requests = [];
    replies = ["summary"];
    const f = await fixture();
    await f.submit();
    expect(requests).toHaveLength(1);
    const warm = requests[0]!;
    expect(isSummaryRequest(warm)).toBe(true);
    const { messages: warmMessages, ...warmParams } = warm;
    const { messages: normalMessages, ...normalParams } = normal!;
    expect(warmParams).toEqual({ ...normalParams, tool_choice: { type: "none" } });
    expect(warmMessages.slice(0, -1)).toEqual(normalMessages);
    const appended = warmMessages.at(-1)!;
    expect(appended.role).toBe("user");
    expect(JSON.stringify(appended)).not.toContain("cache_control");
  });

  it("summarizes the full branch cold when the request carries a switch view", async () => {
    // A switch view omits history the cut replaces, so the summary does not extend the request.
    const plain = await fixture({ boundary: false });
    await plain.submit();
    const [normal] = requests;
    requests = [];
    replies = ["summary"];
    const f = await fixture({ projectedHistory: true });
    await f.submit();
    expect(requests.map(isSummaryRequest)).toEqual([true]);
    expect(requests[0]!.messages.slice(0, -1)).not.toEqual(normal!.messages);
    expect(completedCompactions(f.events)).toHaveLength(1);
  });

  it.each([true, false])(
    "holds readiness through the memory checkpoint and summary (committed: %s)",
    async (committed) => {
      replies = committed ? ["summary"] : ["length", "length", "done"];
      const order: string[] = [];
      let held = false;
      const checkpoint = vi.fn(async () => {
        expect(held).toBe(true);
        expect(requests).toHaveLength(0);
        order.push("checkpoint");
        return "flushed";
      });
      const f: Awaited<ReturnType<typeof fixture>> = await fixture({
        projectedHistory: true,
        beforeBoundaryCompaction: checkpoint,
        holdCompactionReadiness: () => {
          held = true;
          order.push("held");
          return () => {
            order.push("released:" + f.onCompacted.mock.calls.length + ":" + requests.length);
            held = false;
          };
        },
      });
      await f.submit();
      expect(checkpoint).toHaveBeenCalledOnce();
      expect(held).toBe(false);
      expect(order, "compaction readiness must cover checkpoint and summary").toEqual([
        "held",
        "checkpoint",
        committed ? "released:1:1" : "released:0:2",
      ]);
      expect(requests.map(isSummaryRequest)).toEqual(committed ? [true] : [true, true, false]);
      expect(completedCompactions(f.events)).toHaveLength(committed ? 1 : 0);
    },
  );

  it("keeps the requested warm summary budget without a verified stream cap", async () => {
    const f = await fixture({
      model: { ...model, contextWindow: 8_000, maxTokens: 4_096 },
      outputProvider: null,
    });
    const compact = vi.spyOn(f.session, agentSessionRunWarmCompaction).mockResolvedValue(undefined);
    await f.prepareRequest(6_200, { maxTokens: 512 });
    const warm = expectDefined(compact.mock.calls[0]?.[0], "warm summary");
    replies = ["summary"];
    await warm(CHECKPOINT_INSTRUCTION_MARKER, new AbortController().signal);
    expect(requests.map(isSummaryRequest)).toEqual([true]);
    expect(requests[0]?.max_tokens).toBe(512);
  });

  it.each([
    { cause: "leaves room for a summary", promptTokens: 300_500, cached: true },
    { cause: "leaves too little room", promptTokens: 342_000, cached: false },
    {
      cause: "leaves room and the provider sends no reply limit",
      promptTokens: 300_500,
      cached: true,
      resolveOutputTokens: () => undefined,
    },
    {
      cause: "leaves room but the provider limit is unknown",
      promptTokens: 300_500,
      cached: false,
      resolveOutputTokens: () => null,
    },
    {
      cause: "holds a reply that includes its thinking",
      promptTokens: 328_000,
      cached: true,
      thinking: { id: "claude-sonnet-4-6", reasoning: true },
    },
    {
      cause: "holds the configured reply limit",
      promptTokens: 328_000,
      cached: true,
      thinking: { id: "claude-sonnet-4-6", reasoning: true },
      limit: 16_000,
    },
    {
      cause: "holds the reply and its thinking budget",
      promptTokens: 320_000,
      cached: true,
      thinking: { id: "claude-sonnet-4-5", reasoning: true },
    },
    {
      cause: "cannot hold the thinking budget too",
      promptTokens: 328_000,
      cached: false,
      thinking: { id: "claude-sonnet-4-5", reasoning: true },
    },
  ])(
    "summarizes a full chat from its cached prefix when it fits: the window $cause",
    async ({ promptTokens, cached, thinking, limit, resolveOutputTokens }) => {
      const f = await fixture({
        model: { ...model, ...thinking, contextWindow: 353_000, maxTokens: 128_000 },
        contextTokenBudget: 353_000,
        maxOutputTokens: limit,
        resolveOutputTokens,
      });
      const compact = vi
        .spyOn(f.session, agentSessionRunWarmCompaction)
        .mockResolvedValue(undefined);
      await f.prepareRequest(promptTokens, thinking ? { reasoning: "high" } : {});
      const warm = expectDefined(compact.mock.calls[0]?.[0], "cached summary");
      replies = ["summary"];
      const attempt = warm(CHECKPOINT_INSTRUCTION_MARKER, new AbortController().signal);
      if (!cached) {
        await expect(attempt).rejects.toThrow("exceed the context window");
        expect(requests).toHaveLength(0);
        return;
      }
      await attempt;
      expect(requests.map(isSummaryRequest)).toEqual([true]);
      expect(requests[0]?.max_tokens).toBeLessThanOrEqual(limit ?? 353_000 - promptTokens);
    },
  );

  it("summarizes cold when the warm request cannot carry its output in the window", async () => {
    replies = ["summary"];
    const f = await fixture({ model: { ...model, contextWindow: 12_000, maxTokens: 4_000 } });
    await f.submit();
    expect(requests.map(isSummaryRequest)).toEqual([true]);
    expect(requests[0]?.max_tokens).toBe(1_600);
    expect(completedCompactions(f.events)).toHaveLength(1);
  });

  it.each([
    [0, "absent"],
    [1, "absent"],
    [0, "measured"],
    [1, "measured"],
    [0, "estimated"],
    [1, "estimated"],
  ] as const)(
    "checks the warm summary at the transport limit plus %i tokens with hosted tools=%s",
    async (excess, hosted) => {
      const additionalInput = hosted !== "absent" ? { tools: [{ type: "web_search" }] } : undefined;
      const extra =
        hosted === "estimated"
          ? Math.ceil(estimateJsonPayloadTokenPressure(additionalInput) * SAFETY_MARGIN)
          : 0;
      const f = await fixture({
        contextTokenBudget: 32_000,
        resolveOutputTokens: () => ({ contextWindow: 26_000, maxTokens: null, additionalInput }),
      });
      const compact = vi
        .spyOn(f.session, agentSessionRunWarmCompaction)
        .mockResolvedValue(undefined);
      // The measured anchor excludes the request boundary. Price it once with the appended message.
      const framed = createFreshLlmBoundaryTokenEstimator({})({
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: CHECKPOINT_INSTRUCTION_MARKER }],
            timestamp: 1,
          },
        ],
        prompt: "",
      });
      const room = 26_000 - framed - 512 - extra + excess;
      if (hosted === "estimated") {
        const boundary = createFreshLlmBoundaryTokenEstimator({})({ messages: [], prompt: "" });
        await f.prepareRequest(undefined, { maxTokens: 512 }, room + boundary);
      } else {
        await f.prepareRequest(room, { maxTokens: 512 });
      }
      const warm = expectDefined(compact.mock.calls[0]?.[0], "warm summary");
      replies = ["summary"];
      const attempt = warm(CHECKPOINT_INSTRUCTION_MARKER, new AbortController().signal);
      if (excess) {
        await expect(attempt).rejects.toThrow("exceed the context window");
        expect(requests).toHaveLength(0);
      } else {
        await attempt;
        expect(requests.map(isSummaryRequest)).toEqual([true]);
        expect(requests[0]?.max_tokens).toBe(512);
      }
    },
  );

  it("lets a warm request hook lower the transport's preliminary limit", async () => {
    const f = await fixture({
      resolveOutputTokens: () => ({ contextWindow: 26_000, maxTokens: 6_000 }),
    });
    const compact = vi.spyOn(f.session, agentSessionRunWarmCompaction).mockResolvedValue(undefined);
    const onPayload = vi.fn((payload: unknown) => ({ ...(payload as object), max_tokens: 512 }));
    await f.prepareRequest(22_000, { maxTokens: 512, onPayload });
    const warm = expectDefined(compact.mock.calls[0]?.[0], "warm summary");
    replies = ["summary"];
    await warm(CHECKPOINT_INSTRUCTION_MARKER, new AbortController().signal);
    expect(onPayload).toHaveBeenCalledOnce();
    expect(requests[0]?.max_tokens).toBe(512);
  });

  it("includes hosted declarations in the measured baseline for a rebuilt summary", async () => {
    const active = { ...model, contextWindow: 8_192 };
    const history = SessionManager.inMemory();
    const additionalInput = {
      tools: [{ type: "web_search", allowed_domains: ["example.test".repeat(480)] }],
    };
    const tokens = Math.ceil(estimateJsonPayloadTokenPressure(additionalInput) * SAFETY_MARGIN);
    await history.appendMessageAsync({ role: "user", content: "remember copper", timestamp: 1 });
    await history.appendMessageAsync(
      createAssistant(active, "earlier answer", "stop", tokens + 128),
    );
    await history.appendMessageAsync({ role: "user", content: "latest request", timestamp: 3 });
    const f = await fixture({
      model: active,
      history,
      projectedHistory: true,
      resolveOutputTokens: () => ({ maxTokens: 512, additionalInput }),
    });
    replies = ["summary"];
    await expect(f.prepareRequest(8_193)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(requests.map(isSummaryRequest)).toEqual([true]);
    expect(JSON.stringify(requests[0]?.messages)).toContain("remember copper");
  });

  it("can keep the warm prefix when the encoder fits the output after measuring input", async () => {
    const history = SessionManager.inMemory();
    await history.appendMessageAsync({ role: "user", content: "remember copper", timestamp: 1 });
    const f = await fixture({
      history,
      model: {
        ...model,
        api: "openai-completions",
        provider: "vllm",
        id: "local",
        baseUrl: "http://localhost:8000/v1",
        contextWindow: 10_000,
        maxTokens: 10_000,
      },
      outputProvider: "vllm",
      contextTokenBudget: 10_000,
    });
    const compact = vi.spyOn(f.session, agentSessionRunWarmCompaction).mockResolvedValue(undefined);
    await f.prepareRequest(8_100);
    const warm = expectDefined(compact.mock.calls[0]?.[0], "warm summary");
    replies = ["summary"];
    await warm(CHECKPOINT_INSTRUCTION_MARKER, new AbortController().signal);
    expect(requests.map(isSummaryRequest)).toEqual([true]);
    expect(JSON.stringify(requests[0]?.messages)).toContain("remember copper");
  });

  it.each(["onPayload", "before_model_request"])(
    "leaves a mutable reply limit to %s",
    async (hook) => {
      const f = await fixture({
        model: { ...model, contextWindow: 8_000, maxTokens: 8_000 },
        projectedHistory: true,
      });
      await f.sessionManager.appendMessageAsync({
        role: "user",
        content: "last request",
        timestamp: 3,
      });
      if (hook === "before_model_request") {
        initializeGlobalHookRunner(
          createMockPluginRegistry([
            {
              hookName: "before_model_request",
              handler: async () => ({ payload: { max_tokens: 512 } }),
            },
          ]),
        );
      }
      try {
        replies = ["summary"];
        await expect(
          f.prepareRequest(10_000, {
            maxTokens: 8_000,
            onPayload: hook === "onPayload" ? () => ({ max_tokens: 512 }) : undefined,
          }),
        ).rejects.toMatchObject({ name: "RequestBoundaryCompactedSignal" });
        expect(completedCompactions(f.events)).toHaveLength(1);
      } finally {
        resetGlobalHookRunner();
      }
    },
  );

  it.each([
    [6_000, 6_000, false, 10_000, 10_000],
    [10_000, 512, false, 10_000, 10_000],
    [10_000, 10_000, true, 10_000, 10_000],
    [8_000, 512, false, 8_000, 16_000],
  ] as const)(
    "uses a fixed output override when choosing cold summary input (cap %i, override %i, final hook %s)",
    async (maxTokens, override, finalHook, contextWindow, contextTokens) => {
      const active: Model<"openai-completions"> = {
        ...model,
        api: "openai-completions",
        provider: "vllm",
        id: "local",
        baseUrl: "http://localhost:8000/v1",
        contextWindow,
        contextTokens,
        maxTokens,
        compat: { maxTokensField: "max_tokens" },
      };
      const history = SessionManager.inMemory();
      for (let i = 0; i < 8; i++) {
        await history.appendMessageAsync({
          role: "user",
          content: `turn ${i}`,
          timestamp: i * 2 + 1,
        });
        await history.appendMessageAsync(
          createAssistant(active, "old detail. ".repeat(200), "stop", (i + 1) * 600),
        );
      }
      await history.appendMessageAsync({ role: "user", content: "last request", timestamp: 17 });
      const base = expectDefined(createBoundaryAwareStreamFnForModel(active), "proxy transport");
      const wrapped = createOpenAICompletionsPayloadPolicyWrapper(
        (m, c, o) => base(m, c, { ...o, apiKey: "sk-test" }),
        [{ extra_body: { max_tokens: override } }],
        base.resolveOutputTokens,
      );
      const f = await fixture({
        model: active,
        history,
        contextTokenBudget: contextWindow,
        projectedHistory: true,
        resolveOutputTokens: wrapped.resolveOutputTokens,
      });
      const policy = vi.fn(async (event: unknown) => ({
        payload: { ...(event as { payload: object }).payload, max_tokens: 512 },
      }));
      if (finalHook) {
        initializeGlobalHookRunner(
          createMockPluginRegistry([{ hookName: "before_model_request", handler: policy }]),
        );
      }
      try {
        f.session.agent.streamFn = wrapStreamFnWithModelRequestGate(
          wrapped,
          { sessionId: f.session.sessionId },
          "turn",
        );
        replies = ["summary"];
        await expect(f.prepareRequest(10_001, { maxTokens })).rejects.toMatchObject({
          name: "RequestBoundaryCompactedSignal",
        });
        expect(requests.map(isSummaryRequest)).toEqual([true]);
        const sent = expectDefined(requests[0], "cold request");
        const sentLimit = finalHook ? 512 : override;
        expect(sent.max_tokens).toBe(sentLimit);
        if (finalHook) {
          expect(policy.mock.calls[0]?.[0]).toMatchObject({
            requestKind: "compaction",
            payload: { max_tokens: override },
          });
        }
        const input = JSON.stringify([sent.messages, sent.tools]);
        expect(input).toContain("last request");
        expect(Math.ceil(input.length / 4) + sentLimit).toBeLessThanOrEqual(
          Math.min(contextWindow, contextTokens - 1),
        );
      } finally {
        resetGlobalHookRunner();
      }
    },
  );

  it("reserves a larger native output allowance before sending a warm summary", async () => {
    const f = await fixture({
      model: {
        ...model,
        provider: "ollama",
        api: "ollama",
        params: { num_ctx: 26_000, num_predict: 2_000 },
      },
      outputProvider: "ollama",
      contextTokenBudget: 32_000,
    });
    const compact = vi.spyOn(f.session, agentSessionRunWarmCompaction).mockResolvedValue(undefined);
    await f.prepareRequest(25_000);
    const warm = expectDefined(compact.mock.calls[0]?.[0], "warm summary");
    replies = ["summary"];
    await expect(warm(CHECKPOINT_INSTRUCTION_MARKER, new AbortController().signal)).rejects.toThrow(
      "exceed the context window",
    );
    expect(requests).toHaveLength(0);
  });

  it("fits cold summary history to the smaller window on both fallback and projected history", async () => {
    async function summarize(
      contextWindow: number,
      transportWindow: number,
      projectedHistory?: true,
    ) {
      const active = { ...model, contextWindow, maxTokens: 2_000 };
      const history = SessionManager.inMemory();
      for (let i = 0; i < 8; i++) {
        await history.appendMessageAsync({
          role: "user",
          content: `turn ${i}`,
          timestamp: i * 2 + 1,
        });
        await history.appendMessageAsync(
          createAssistant(
            active,
            i === 7 ? "latest answer" : "old detail. ".repeat(460),
            "stop",
            (i + 1) * 3_200,
          ),
        );
      }
      await history.appendMessageAsync({ role: "user", content: "last request", timestamp: 17 });
      const f = await fixture({
        history,
        model: active,
        projectedHistory,
        contextTokenBudget: 32_000,
        resolveOutputTokens: () => ({ contextWindow: transportWindow, maxTokens: 2_000 }),
      });
      replies = ["summary"];
      const start = requests.length;
      await expect(f.prepareRequest(25_700, { maxTokens: 2_000 })).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
      expect(requests.slice(start).map(isSummaryRequest)).toEqual([true]);
      expect(completedCompactions(f.events)).toHaveLength(1);
      const sent = expectDefined(requests[start], "checkpoint");
      expect(sent.max_tokens).toBe(2_000);
      return sent.messages.slice(0, -1);
    }
    const bounded = await summarize(26_000, 26_000);
    const text = JSON.stringify(bounded);
    expect(text.match(/turn \d+|last request/g)).toHaveLength(9);
    expect(text).toContain("characters omitted]");
    expect.soft(await summarize(32_000, 26_000)).toEqual(bounded);
    expect.soft(await summarize(32_000, 26_000, true)).toEqual(bounded);
    expect.soft(await summarize(26_000, 32_000)).toEqual(bounded);
  });

  it("resumes after rebuilding a summary when the runner reserve fills the transport window", async () => {
    const f = await fixture({
      contextTokenBudget: 32_000,
      resolveOutputTokens: () => ({ contextWindow: 8_000, maxTokens: 512 }),
    });
    const sessionId = f.session.sessionId;
    const before = f.sessionManager.getBranch();
    replies = ["summary", "done"];
    await f.submit();
    expect(completedCompactions(f.events)).toHaveLength(1);
    expect(requests.map(isSummaryRequest)).toEqual([true]);
    expect(requests[0]?.max_tokens).toBe(512);
    await f.submit("continue");
    expect(requests.map(isSummaryRequest)).toEqual([true, false]);
    const sent = JSON.stringify(requests[1]?.messages);
    expect(sent).toContain("current request");
    expect(sent).not.toContain("Old detail.");
    expect(f.sessionManager.getBranch().slice(0, before.length)).toEqual(before);
    expect(f.session.getLastAssistantText()).toBe("done");
    expect(f.session.sessionId).toBe(sessionId);
    expect(f.onCompacted).toHaveBeenCalledOnce();
  });

  it("sizes a rebuilt summary independently of the reply on a small connection", async () => {
    const f = await fixture({
      model: { ...model, maxTokens: 8_000 },
      contextTokenBudget: 32_000,
      resolveOutputTokens: () => ({ contextWindow: 4_096, maxTokens: 512 }),
    });
    await f.sessionManager.appendMessageAsync({
      role: "user",
      content: "last request",
      timestamp: 3,
    });
    replies = ["summary"];
    await expect(f.prepareRequest(25_700, { maxTokens: 512 })).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(requests.map(isSummaryRequest)).toEqual([true]);
    expect(requests[0]?.max_tokens).toBe(819);
    expect(completedCompactions(f.events)).toHaveLength(1);
  });

  it.each(["transport", "anthropic-messages", "azure-openai-responses"] as const)(
    "leaves room for a larger transport reply beside the retained tail on %s",
    async (route) => {
      const window = route === "transport" ? 8_000 : 16_000;
      const maxTokens = window - 2_000;
      const active: Model = {
        ...model,
        ...(route === "azure-openai-responses"
          ? {
              api: route,
              id: "gpt-4.1",
              provider: "azure-openai",
              baseUrl: "https://example.openai.azure.com",
            }
          : {}),
        contextWindow: route === "transport" ? 32_000 : window,
        maxTokens,
      };
      const history = SessionManager.inMemory();
      for (let i = 0; i < 8; i++) {
        await history.appendMessageAsync({
          role: "user",
          content: `turn ${i}`,
          timestamp: i * 2 + 1,
        });
        await history.appendMessageAsync(
          createAssistant(active, "old detail. ".repeat(200), "stop", (i + 1) * 1000),
        );
      }
      await history.appendMessageAsync({ role: "user", content: "last request", timestamp: 17 });
      const f = await fixture({
        model: active,
        history,
        contextTokenBudget: 32_000,
        settingsManager: SettingsManager.inMemory({
          compaction: { enabled: true, reserveTokens: 2_000, keepRecentTokens: 12_000 },
          retry: { enabled: false },
        }),
        resolveOutputTokens:
          route === "transport" ? () => ({ contextWindow: window, maxTokens }) : undefined,
      });
      replies = ["summary"];
      await expect(f.prepareRequest(25_700, { maxTokens })).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
      const { systemPrompt, tools, messages } = f.session.agent.state;
      expect(JSON.stringify(messages)).toContain("last request");
      const estimate = createFreshLlmBoundaryTokenEstimator({ systemPrompt, tools });
      expect(estimate({ messages, prompt: "" }) + maxTokens).toBeLessThanOrEqual(window);
      expect(completedCompactions(f.events)).toHaveLength(1);
    },
  );

  it("keeps the branch intact without a request when the reply fills the transport window", async () => {
    const f = await fixture({
      contextTokenBudget: 32_000,
      resolveOutputTokens: () => ({ contextWindow: 512, maxTokens: 512 }),
    });
    const before = structuredClone(f.sessionManager.getBranch());
    const messages = structuredClone(f.session.messages);
    replies = ["summary"];
    await expect(f.prepareRequest(25_700)).rejects.toThrow("No complete recent message fits");
    expect(requests).toHaveLength(0);
    expect(f.sessionManager.getBranch()).toEqual(before);
    expect(f.session.messages).toEqual(messages);
    expect(f.onCompacted).not.toHaveBeenCalled();
    expect(completedCompactions(f.events)).toHaveLength(0);
  });

  it("forbids a tool call in the summary where tool_choice is outside the cache key", async () => {
    replies = ["tool-unless-none"];
    const f = await fixture();
    await f.submit();
    expect(requests).toHaveLength(1);
    expect(completedCompactions(f.events)).toHaveLength(1);
  });

  it("commits the summary with the retained tail and continues from it", async () => {
    replies = ["summary"];
    const f = await fixture();
    await f.submit();
    expect(completedCompactions(f.events)).toHaveLength(1);
    expect(hookCalls).toEqual(["hooks:before", "post-compaction", "hooks:after"]);
    expect(f.events.find((event) => event.type === "compaction_start")).toMatchObject({
      hooksHandled: true,
    });
    const compaction = f.sessionManager
      .getEntries()
      .findLast((entry) => entry.type === "compaction");
    expect(compaction).toMatchObject({
      summary: expect.stringContaining("Keep the codeword copper"),
    });
    expect(compaction && "summary" in compaction ? compaction.summary : "").not.toContain(
      "Turn Context (split turn)",
    );

    const retried = f.sessionManager
      .buildSessionContext()
      .messages.map((message) => JSON.stringify(message));
    expect(retried[0]).toContain("Keep the codeword copper");
    expect(retried.slice(1).filter((text) => text.includes("current request"))).toHaveLength(1);
    expect(retried.slice(1).join("\n")).not.toContain("remember copper");
  });

  it("compacts a split turn after the settled tool round switches to legacy", async () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage({ role: "user", content: "remember copper", timestamp: 1 });
    manager.appendMessage(createAssistant(model, [{ type: "text", text: "noted" }], "stop", 10));
    const owner = { info: { id: "custom", name: "custom", ownsCompaction: true } };
    const f = await fixture({
      history: manager,
      engineRequest: { owner, compactionRequested: () => false, onRequested: vi.fn() },
    });
    f.session.agent.state.tools[0]!.execute = async () => {
      owner.info = { id: "legacy", name: "legacy", ownsCompaction: false };
      return {
        content: [{ type: "text", text: "large tool output. ".repeat(1_800) }],
        details: {},
      };
    };
    replies = ["tool", "summary"];
    await f.submit();
    expect(requests.map(isSummaryRequest)).toEqual([false, true]);
    expect(JSON.stringify(requests[1])).toContain("large tool output.");
    const compaction = manager.getEntries().findLast((entry) => entry.type === "compaction");
    expect(compaction).toBeDefined();
    expect(compaction && "summary" in compaction ? compaction.summary : "").not.toContain(
      "Turn Context (split turn)",
    );
    const kept = manager.buildSessionContext().messages;
    expect(kept.filter((message) => message.role === "toolResult")).toHaveLength(1);
  });

  it.each([false, true])(
    "finishes with the intact tool result and no checkpoint (runtime carrier: %s)",
    async (carrier) => {
      const runtimeContext = "The current request is a release review.";
      const f = await fixture({
        history: SessionManager.inMemory(),
        runtimeContext: carrier ? runtimeContext : undefined,
      });
      const evidence = "Release evidence. ".repeat(1_200);
      f.session.agent.state.tools[0]!.execute = async () => ({
        content: [{ type: "text", text: evidence }],
        details: {},
      });
      replies = ["tool", "done"];
      await f.submit();
      expect(requests.map(isSummaryRequest)).toEqual([false, false]);
      expect(JSON.stringify(requests[1]!.messages)).toContain(evidence);
      if (carrier) {
        expect(JSON.stringify(requests[1]!.messages)).toContain(runtimeContext);
      }
      expect(completedCompactions(f.events)).toHaveLength(0);
    },
  );

  it.each([
    { carrier: false, requested: 512, verified: undefined, defer: true, measured: true },
    { carrier: true, requested: 512, verified: 3_000, defer: true, measured: true },
    {
      carrier: false,
      requested: 512,
      verified: undefined,
      defer: false,
      measured: true,
      clientHistoryTokens: 1_024,
    },
    {
      carrier: false,
      requested: 2_300,
      verified: undefined,
      defer: false,
      measured: false,
      clientHistoryTokens: 1_300,
    },
    { carrier: false, requested: 2_048, verified: 512, defer: false, measured: true },
    { carrier: true, requested: 2_048, verified: 512, defer: false, measured: false },
  ])(
    "reserves the requested reply and client history after tools ($requested, $verified, $measured, $defer)",
    async ({ carrier, requested, verified, defer, measured, clientHistoryTokens }) => {
      const f = await fixture({ history: SessionManager.inMemory() });
      const compact = vi
        .spyOn(f.session, agentSessionRunWarmCompaction)
        .mockResolvedValue(undefined);
      const result = {
        role: "toolResult" as const,
        toolName: "lookup",
        toolCallId: "finished-call",
        content: [{ type: "text" as const, text: "complete" }],
        timestamp: 1,
        isError: false,
      };
      const context = {
        role: "user" as const,
        runtimeContextCarrier: true,
        content: "context",
        timestamp: 2,
      };
      const send = () => {
        const messages = carrier ? [result, context] : [result];
        return createRequestBoundaryCompaction({
          session: f.session,
          resolveOutputTokens: () => verified,
          runId: `tool-retry-${String(carrier)}-${clientHistoryTokens ?? 0}`,
          clientHistoryTokens,
          contextTokenBudget: 8_000,
          reserveTokens: 2_000,
          isToolBoundarySafe: () => true,
          timeoutMs: 30_000,
          assertActive: () => {},
          withTranscriptWrite: <T>(write: () => Promise<T>) => write(),
          onCompacted: () => {},
        })(
          f.session.agent.streamFn,
          { ...model, maxTokens: 4_096 },
          {
            messages,
            systemPrompt: measured
              ? undefined
              : "Read a record. ".repeat(clientHistoryTokens ? 1_000 : 1_400),
          },
          { maxTokens: requested },
          measured
            ? { requestIndex: 1, messageCount: messages.length, contextTokens: 6_988 }
            : undefined,
        );
      };
      await expect(send()).resolves.toBeUndefined();
      if (defer) {
        expect(compact).not.toHaveBeenCalled();
        await expect(send()).resolves.toBeUndefined();
      }
      expect(compact).toHaveBeenCalledOnce();
    },
  );

  it("does not checkpoint a single answer larger than the remaining retry space", async () => {
    const f = await fixture({
      model: { ...model, maxTokens: 20_000 },
      contextTokenBudget: 32_000,
      projectedHistory: true,
    });
    const before = structuredClone(f.sessionManager.getBranch());
    await expect(f.prepareRequest(24_000)).resolves.toBeUndefined();
    expect(f.events).toContainEqual(
      expect.objectContaining({
        type: "compaction_end",
        outcome: {
          status: "failed",
          reason: expect.stringContaining("No complete recent message fits"),
        },
      }),
    );
    expect(f.sessionManager.getBranch()).toEqual(before);
    expect(requests).toHaveLength(0);
    expect(f.onCompacted).not.toHaveBeenCalled();
  });

  it.each([
    { contextWindow: 128_000, reserve: 20_000, threshold: 108_000, maxTokens: 16_000 },
    { contextWindow: 32_000, reserve: 8_000, threshold: 24_000, maxTokens: 6_400 },
  ])(
    "starts cold compaction at $threshold tokens in a $contextWindow-token window",
    async ({ contextWindow, reserve, threshold, maxTokens }) => {
      const settingsManager = SettingsManager.inMemory({
        compaction: { keepRecentTokens: 500 },
        retry: { enabled: false },
      });
      applyAgentCompactionSettingsFromConfig({
        settingsManager,
        contextTokenBudget: contextWindow,
      });
      expect(settingsManager.getCompactionReserveTokens()).toBe(reserve);
      const f = await fixture({
        model: { ...model, contextWindow, maxTokens: 20_000 },
        contextTokenBudget: contextWindow,
        settingsManager,
        projectedHistory: true,
      });
      // Keep a complete recent turn beside the foreground reply on the smaller model.
      await f.sessionManager.appendMessageAsync({
        role: "user",
        content: "next request",
        timestamp: 3,
      });
      const emptyBoundaryTokens = createFreshLlmBoundaryTokenEstimator({})({
        messages: [],
        prompt: "",
      });
      const measuredPrefix = threshold - emptyBoundaryTokens;
      await expect(f.prepareRequest(measuredPrefix - 1)).resolves.toBeUndefined();
      expect(requests).toHaveLength(0);
      expect(f.events.some((event) => event.type === "compaction_start")).toBe(false);

      replies = ["summary"];
      await expect(f.prepareRequest(measuredPrefix)).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
      expect(requests.map(isSummaryRequest)).toEqual([true]);
      expect(requests[0]?.max_tokens).toBe(maxTokens);
      expect(completedCompactions(f.events)).toMatchObject([{ reason: "threshold" }]);
    },
  );

  it("checkpoints memory before a threshold boundary compaction", async () => {
    const f = await fixture({ history: SessionManager.inMemory() });
    const compact = vi.spyOn(f.session, agentSessionRunWarmCompaction).mockResolvedValue(undefined);
    const checkpoint = vi.fn(async () => "flushed");
    const messages = [{ role: "user" as const, content: "near the limit", timestamp: 1 }];
    const send = (contextTokens: number) =>
      createRequestBoundaryCompaction({
        session: f.session,
        runId: "threshold-memory-flush",
        contextTokenBudget: 8_000,
        reserveTokens: 2_000,
        isToolBoundarySafe: () => true,
        timeoutMs: 30_000,
        beforeBoundaryCompaction: checkpoint,
        assertActive: () => {},
        withTranscriptWrite: <T>(write: () => Promise<T>) => write(),
        onCompacted: () => {},
      })(
        f.session.agent.streamFn,
        model,
        { messages },
        { maxTokens: 512 },
        { requestIndex: 1, messageCount: messages.length, contextTokens },
      );
    await expect(send(1_000)).resolves.toBeUndefined();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
    await expect(send(6_988)).resolves.toBeUndefined();
    expect(checkpoint).toHaveBeenCalledExactlyOnceWith(undefined, true);
    expect(compact).toHaveBeenCalledOnce();
    expect(checkpoint.mock.invocationCallOrder[0]).toBeLessThan(
      compact.mock.invocationCallOrder[0]!,
    );
  });

  it("keeps memory notes off the chat's prompt once the request is over the window", async () => {
    const f = await fixture({ history: SessionManager.inMemory() });
    vi.spyOn(f.session, agentSessionRunWarmCompaction).mockResolvedValue(undefined);
    const checkpoint = vi.fn(async () => "flushed");
    const messages = [{ role: "user" as const, content: "over the limit", timestamp: 1 }];
    await createRequestBoundaryCompaction({
      session: f.session,
      runId: "over-window-memory-flush",
      contextTokenBudget: 8_000,
      reserveTokens: 2_000,
      isToolBoundarySafe: () => true,
      timeoutMs: 30_000,
      beforeBoundaryCompaction: checkpoint,
      assertActive: () => {},
      withTranscriptWrite: <T>(write: () => Promise<T>) => write(),
      onCompacted: () => {},
    })(
      f.session.agent.streamFn,
      { ...model, contextWindow: 8_000 },
      { messages },
      { maxTokens: 512 },
      { requestIndex: 1, messageCount: messages.length, contextTokens: 9_000 },
    ).catch(() => undefined);
    expect(checkpoint).toHaveBeenCalledExactlyOnceWith(undefined, false);
  });

  it.each([
    { room: "a smaller provider window", limit: { contextWindow: 7_500, maxTokens: 512 } },
    { room: "no room for a reply", limit: { contextWindow: 8_000, maxTokens: 1_500 } },
  ])("keeps memory notes off the chat's prompt with $room", async ({ limit }) => {
    const f = await fixture({ history: SessionManager.inMemory() });
    vi.spyOn(f.session, agentSessionRunWarmCompaction).mockResolvedValue(undefined);
    const checkpoint = vi.fn(async () => "flushed");
    const messages = [{ role: "user" as const, content: "near the limit", timestamp: 1 }];
    await createRequestBoundaryCompaction({
      session: f.session,
      runId: "small-window-memory-flush",
      contextTokenBudget: 8_000,
      reserveTokens: 2_000,
      resolveOutputTokens: () => limit,
      isToolBoundarySafe: () => true,
      timeoutMs: 30_000,
      beforeBoundaryCompaction: checkpoint,
      assertActive: () => {},
      withTranscriptWrite: <T>(write: () => Promise<T>) => write(),
      onCompacted: () => {},
    })(
      f.session.agent.streamFn,
      { ...model, contextWindow: 8_000 },
      { messages },
      { maxTokens: 512 },
      { requestIndex: 1, messageCount: messages.length, contextTokens: 7_200 },
    ).catch(() => undefined);
    expect(checkpoint).toHaveBeenCalledExactlyOnceWith(undefined, false);
  });

  it("warns and still compacts when the memory checkpoint fails", async () => {
    const f = await fixture({ history: SessionManager.inMemory() });
    const compact = vi.spyOn(f.session, agentSessionRunWarmCompaction).mockResolvedValue(undefined);
    const checkpoint = vi.fn(async () => {
      throw new Error("flush failed");
    });
    const messages = [{ role: "user" as const, content: "near the limit", timestamp: 1 }];
    await expect(
      createRequestBoundaryCompaction({
        session: f.session,
        runId: "threshold-memory-flush-failed",
        contextTokenBudget: 8_000,
        reserveTokens: 2_000,
        isToolBoundarySafe: () => true,
        timeoutMs: 30_000,
        beforeBoundaryCompaction: checkpoint,
        assertActive: () => {},
        withTranscriptWrite: <T>(write: () => Promise<T>) => write(),
        onCompacted: () => {},
      })(
        f.session.agent.streamFn,
        model,
        { messages },
        { maxTokens: 512 },
        { requestIndex: 1, messageCount: messages.length, contextTokens: 6_988 },
      ),
    ).resolves.toBeUndefined();
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(compact).toHaveBeenCalledOnce();
  });

  it("stops compaction when the caller is inactive after a failed checkpoint", async () => {
    const f = await fixture({ history: SessionManager.inMemory() });
    const compact = vi.spyOn(f.session, agentSessionRunWarmCompaction).mockResolvedValue(undefined);
    let aborted = false;
    const messages = [{ role: "user" as const, content: "near the limit", timestamp: 1 }];
    await expect(
      createRequestBoundaryCompaction({
        session: f.session,
        runId: "threshold-memory-flush-aborted",
        contextTokenBudget: 8_000,
        reserveTokens: 2_000,
        isToolBoundarySafe: () => true,
        timeoutMs: 30_000,
        beforeBoundaryCompaction: async () => {
          aborted = true;
          throw new Error("flush failed");
        },
        assertActive: () => {
          if (aborted) {
            throw new Error("boundary is no longer active");
          }
        },
        withTranscriptWrite: <T>(write: () => Promise<T>) => write(),
        onCompacted: () => {},
      })(
        f.session.agent.streamFn,
        model,
        { messages },
        { maxTokens: 512 },
        { requestIndex: 1, messageCount: messages.length, contextTokens: 6_988 },
      ),
    ).rejects.toThrow("boundary is no longer active");
    expect(compact).not.toHaveBeenCalled();
  });

  it.each(["tool", "length"] as const)(
    "summarizes cold once when the warm reply is a %s stop",
    async (reply) => {
      replies = [reply, "summary"];
      const f = await fixture();
      await f.submit();
      expect(requests.slice(0, 2).map(isSummaryRequest)).toEqual([true, true]);
      expect(completedCompactions(f.events)).toHaveLength(1);
      expect(
        f.sessionManager.getEntries().findLast((entry) => entry.type === "compaction"),
      ).toMatchObject({ summary: expect.stringContaining("Keep the codeword copper") });
    },
  );

  it("retries an invalid warm checkpoint without rewriting the conversation", async () => {
    replies = ["done", "summary"];
    const f = await fixture();
    const observer = createPromptCacheRequestObserver(
      { sessionId: f.session.sessionId, streamStrategy: "test" },
      () => {},
    );
    f.onModelRequest.mockImplementation(async (requestModel, context, signal) => {
      await observer.onModelRequest(requestModel, context, signal);
      return undefined;
    });
    await f.submit();
    expect(JSON.stringify(requests[1]?.messages.at(-1))).toContain(
      "Your previous reply was not accepted",
    );
    expect(completedCompactions(f.events)).toHaveLength(1);
  });

  it("continues without compacting when warm and cold both fail", async () => {
    replies = ["length", "done", "done"];
    const f = await fixture();
    const before = f.sessionManager.getEntries().length;
    await f.submit();
    expect(requests.map(isSummaryRequest)).toEqual([true, true, true, false]);
    expect(f.sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
    expect(
      f.sessionManager
        .getEntries()
        .slice(before)
        .map((entry) => (entry.type === "message" ? entry.message.role : entry.type)),
    ).toEqual(["user", "custom", "custom", "custom", "assistant"]);
    expect(hookCalls).toEqual(["hooks:before"]);
  });

  it("abandons a cold summary request that never answers at the compaction timeout", async () => {
    replies = ["length", "hang"];
    const f = await fixture({ timeoutMs: 1_000 });
    const before = f.sessionManager.getEntries().length;
    await f.submit();
    expect(requests.map(isSummaryRequest)).toEqual([true, true, false]);
    expect(f.sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
    expect(f.events.findLast((event) => event.type === "compaction_end")).toMatchObject({
      outcome: { status: "failed", reason: expect.stringContaining("Compaction timed out") },
    });
    expect(
      f.sessionManager
        .getEntries()
        .slice(before)
        .map((entry) => (entry.type === "message" ? entry.message.role : entry.type)),
    ).toEqual(["user", "custom", "assistant"]);
  });

  it("keeps a summary that streams past the compaction timeout while output arrives", async () => {
    replies = ["slow-summary"];
    const f = await fixture({ timeoutMs: 1_000 });
    await f.submit();
    expect(requests.map(isSummaryRequest)).toEqual([true]);
    expect(completedCompactions(f.events)).toHaveLength(1);
  });

  it("stops all summary attempts of one compaction at its shared ceiling", async () => {
    slowGapMs = 50;
    slowDeltas = 30;
    replies = ["slow-done", "slow-done"];
    const f = await fixture({ timeoutMs: 200 });
    await f.submit();
    expect(f.sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
    expect(f.events.findLast((event) => event.type === "compaction_end")).toMatchObject({
      outcome: { status: "failed", reason: expect.stringContaining("Compaction timed out") },
    });
  });
});

describe("idle summary held by keep-warm", () => {
  const idleKey = promptCacheKeepWarmCandidateKey("main", "agent:main:main");
  const heldFor = (manager: SessionManager) =>
    promptCacheKeepWarmState.held.get(idleKey, manager.getSessionTarget());
  const heldSummary = "Held summary: the codeword is copper.";
  const idleOn: OpenClawConfig = { agents: { defaults: { compaction: { idle: true } } } };
  afterEach(() => {
    promptCacheKeepWarmState.held.clear();
  });

  const dirs = useSessionStoreTempDirs(afterAll, "openclaw-held-compaction-");
  async function storedManager() {
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:main",
      sessionId: "idle",
      storePath: path.join(dirs.make(), "sessions.json"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    return { scope, manager: await SessionManager.openAsync(scope) };
  }

  async function idleSession(
    options: {
      endedAt?: number;
      tokensBefore?: number;
      firstKeptEntryId?: string;
      callableToolNames?: ReadonlySet<string>;
      config?: OpenClawConfig;
      toolSafe?: boolean;
      beforeBoundaryCompaction?: NonNullable<
        Parameters<typeof fixture>[0]
      >["beforeBoundaryCompaction"];
      modelSwitch?: NonNullable<Parameters<typeof fixture>[0]>["modelSwitch"];
      extension?: NonNullable<Parameters<typeof fixture>[0]>["extension"];
      summary?: string;
      resolveOutputTokens?: NonNullable<Parameters<typeof fixture>[0]>["resolveOutputTokens"];
      createLateSummaryWriter?: NonNullable<
        Parameters<typeof fixture>[0]
      >["createLateSummaryWriter"];
    } = {},
    store?: Awaited<ReturnType<typeof storedManager>>,
  ) {
    const { scope, manager } = store ?? (await storedManager());
    await manager.appendMessageAsync({ role: "user", content: "remember copper", timestamp: 1 });
    await manager.appendMessageAsync(
      createAssistant(model, [{ type: "text", text: "Old detail. ".repeat(300) }], "stop", 5),
    );
    await manager.appendMessageAsync({ role: "user", content: "anything else?", timestamp: 6 });
    const anchorId = await manager.appendMessageAsync(
      createAssistant(model, [{ type: "text", text: "noted" }], "stop", 10),
    );
    if (!anchorId) {
      throw new Error("Could not append the summarized reply");
    }
    const source = await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: anchorId });
    if (!source) {
      throw new Error("Missing idle source");
    }
    promptCacheKeepWarmState.held
      .prepare(idleKey, manager.getSessionTarget()!, source.storePath)
      .hold({
        source,
        route: { provider: model.provider, model: model.id },
        expiresAt: (options.endedAt ?? Date.now() - 6 * 60_000) + 5 * 60_000,
        endedAt: options.endedAt ?? Date.now() - 6 * 60_000,
        result: {
          summary: options.summary ?? heldSummary,
          firstKeptEntryId: options.firstKeptEntryId ?? anchorId,
          tokensBefore: options.tokensBefore ?? 150_000,
        },
      });
    return {
      scope,
      manager,
      ...(await fixture({
        history: manager,
        config: options.config ?? idleOn,
        callableToolNames: options.callableToolNames,
        toolSafe: options.toolSafe,
        beforeBoundaryCompaction: options.beforeBoundaryCompaction,
        modelSwitch: options.modelSwitch,
        extension: options.extension,
        resolveOutputTokens: options.resolveOutputTokens,
        createLateSummaryWriter: options.createLateSummaryWriter,
      })),
    };
  }

  const compactionEntries = (history: SessionManager) =>
    history.getEntries().filter((entry) => entry.type === "compaction");

  function ordinaryRequestMessages() {
    expect(requests.map(isSummaryRequest)).toEqual([false]);
    return JSON.stringify(requests[0]!.messages);
  }

  async function loseCheckpointAcknowledgement({
    manager,
    prepareRequest,
  }: Awaited<ReturnType<typeof idleSession>>) {
    const append = manager.appendCompactionAsync.bind(manager);
    vi.spyOn(manager, "appendCompactionAsync").mockImplementationOnce(async (...args) => {
      await append(...args);
      vi.spyOn(manager, "reloadPersistedTranscriptAsync").mockRejectedValueOnce(
        new Error("recovery unavailable"),
      );
      throw new Error("lost acknowledgement");
    });
    await expect(prepareRequest()).rejects.toThrow("recovery unavailable");
    return expectDefined(heldFor(manager)?.pendingAppend?.itemId, "unacknowledged checkpoint");
  }

  async function observeRecovery(history: SessionManager) {
    const retry = vi.spyOn(history, "appendCompactionAsync");
    const compactHook = vi.fn();
    const attempt = await fixture({
      history,
      config: idleOn,
      extension(api) {
        api.on("session_compact", compactHook);
      },
    });
    return { ...attempt, retry, compactHook };
  }

  it.each([true, false])(
    "records an active compaction for the running turn only at the trigger: %s",
    async (atTrigger) => {
      const recordCompaction = vi.fn();
      Object.assign(getProviderPromptState("warm-run"), {
        persistentReasoning: { recordCompaction },
      });
      try {
        const f = await idleSession(atTrigger ? { endedAt: Date.now() } : {});
        await expect(f.prepareRequest(atTrigger ? 7_000 : undefined)).rejects.toThrow();
        const [applied] = compactionEntries(f.manager);
        expect(applied).toMatchObject({ summary: heldSummary });
        expect(recordCompaction).toHaveBeenCalledTimes(atTrigger ? 1 : 0);
        expect(applied?.type === "compaction" && applied["__openclaw"]?.idle).toBe(
          atTrigger ? undefined : true,
        );
        expect(applied?.type === "compaction" && applied.tokensBefore === 150_000).toBe(!atTrigger);
        expect(requests).toHaveLength(0);
      } finally {
        clearProviderPromptState("warm-run");
      }
    },
  );

  it.each([true, false])(
    "does not apply a ready summary that exceeds the verified input limit (at the trigger: %s)",
    async (atTrigger) => {
      hookCalls.length = 0;
      const summary = `${heldSummary}${" detail".repeat(2_500)}`;
      const f = await idleSession({
        ...(atTrigger ? { endedAt: Date.now() } : {}),
        summary,
        resolveOutputTokens: () => ({ contextWindow: 8_000, maxTokens: 6_500 }),
      });
      replies = ["summary"];
      await f.prepareRequest(atTrigger ? 7_000 : 100).catch(() => {});
      expect(requests.map(isSummaryRequest)).toEqual(atTrigger ? [true] : []);
      expect(compactionEntries(f.manager)).toHaveLength(atTrigger ? 1 : 0);
      expect(JSON.stringify(compactionEntries(f.manager))).not.toContain(" detail detail");
      expect(hookCalls.filter((call) => call === "hooks:before")).toHaveLength(1);
      expect(heldFor(f.manager)).toBeUndefined();
      expect(
        f.events.flatMap(({ type }) => (type.startsWith("compaction_") ? [type] : [])),
      ).toEqual(atTrigger ? ["compaction_start", "compaction_end"] : []);
    },
  );

  it("applies a ready summary after its first try failed on the model credentials", async () => {
    const f = await idleSession({ endedAt: Date.now() });
    const held = heldFor(f.manager);
    vi.spyOn(f.modelRegistry, "getApiKeyAndHeaders").mockRejectedValue(new Error("no credentials"));
    replies = [];
    await f.prepareRequest(7_000).catch(() => {});
    expect(compactionEntries(f.manager)).toHaveLength(0);
    expect(heldFor(f.manager)).toBe(held);
    requests.length = 0;
    const next = await fixture({ history: f.manager, config: idleOn });
    await expect(next.prepareRequest(7_000)).rejects.toThrow();
    expect(compactionEntries(f.manager)).toEqual([
      expect.objectContaining({ summary: heldSummary }),
    ]);
    expect(requests).toHaveLength(0);
  });

  it.each([
    { name: "background summaries are turned off during one", idle: false, tokensBefore: 7_000 },
    { name: "the running summary covers too little", idle: true, tokensBefore: 100 },
  ])("compacts at once when $name", async ({ idle, tokensBefore }) => {
    const f = await idleSession({
      endedAt: Date.now(),
      tokensBefore,
      config: { agents: { defaults: { compaction: { idle } } } },
    });
    const cancel = vi.fn();
    promptCacheKeepWarmState.summaries.set(idleKey, {
      route: { provider: model.provider, model: model.id },
      sent: {
        throughEntryId: expectDefined(heldFor(f.manager), "held summary").source.entryId,
        firstKeptEntryId: expectDefined(heldFor(f.manager), "held summary").result.firstKeptEntryId,
        tokensBefore,
        ended: new Promise<void>(() => {}),
        end: () => {},
      },
      cancel,
      cancelIfReplaced: () => {},
      signal: new AbortController().signal,
      onAttempt: () => {},
      onProgress: () => {},
      end: () => {},
      done: new Promise<void>(() => {}),
    });
    try {
      replies = ["summary"];
      await expect(f.prepareRequest(7_000)).rejects.toThrow();
      expect(cancel).toHaveBeenCalledOnce();
      expect(requests.map(isSummaryRequest)).toEqual([true]);
      expect(compactionEntries(f.manager)).toHaveLength(1);
    } finally {
      promptCacheKeepWarmState.summaries.delete(idleKey);
    }
  });

  it("records an ordinary compaction for the running turn", async () => {
    const recordCompaction = vi.fn();
    Object.assign(getProviderPromptState("warm-run"), {
      persistentReasoning: { recordCompaction },
    });
    try {
      const f = await fixture();
      replies = ["summary", "done"];
      await f.submit();
      expect(completedCompactions(f.events)).toHaveLength(1);
      expect(recordCompaction).toHaveBeenCalledOnce();
    } finally {
      clearProviderPromptState("warm-run");
    }
  });

  it("answers a fitting tool result without waiting for or applying a summary", async () => {
    const f = await idleSession({ endedAt: Date.now() });
    const evidence = "Release evidence. ".repeat(1_200);
    f.session.agent.state.tools[0]!.execute = async () => ({
      content: [{ type: "text", text: evidence }],
      details: {},
    });
    promptCacheKeepWarmState.summaries.set(idleKey, {
      route: { provider: model.provider, model: model.id },
      sent: {
        throughEntryId: expectDefined(heldFor(f.manager), "held summary").source.entryId,
        firstKeptEntryId: expectDefined(heldFor(f.manager), "held summary").result.firstKeptEntryId,
        tokensBefore: 7_000,
        ended: new Promise<void>(() => {}),
        end: () => {},
      },
      cancel: vi.fn(),
      cancelIfReplaced: () => {},
      signal: new AbortController().signal,
      onAttempt: () => {},
      onProgress: () => {},
      end: () => {},
      done: new Promise<void>(() => {}),
    });
    try {
      replies = ["tool", "done"];
      await f.submit();
      expect(requests.map(isSummaryRequest)).toEqual([false, false]);
      expect(JSON.stringify(requests[1]!.messages)).toContain(evidence);
      expect(compactionEntries(f.manager)).toHaveLength(0);
      expect(heldFor(f.manager)).toBeDefined();
    } finally {
      promptCacheKeepWarmState.summaries.delete(idleKey);
    }
  });

  it("keeps the held summary until its replacement is ready", async () => {
    const f = await idleSession();
    const { held } = promptCacheKeepWarmState;
    const target = f.manager.getSessionTarget()!;
    const first = expectDefined(heldFor(f.manager), "held summary");
    const second = { ...first, result: { ...first.result, summary: "Newer summary." } };
    {
      held.prepare(idleKey, target, first.source.storePath)[Symbol.dispose]();
      expect(heldFor(f.manager)).toBe(first);
    }
    expect(heldFor(f.manager)).toBe(first);
    {
      using replacement = held.prepare(idleKey, target, first.source.storePath);
      replacement.hold(second);
    }
    expect(heldFor(f.manager)).toBe(second);
    {
      using replacement = held.prepare(idleKey, target, first.source.storePath);
      held.discard(idleKey, second);
      expect(heldFor(f.manager)).toBeUndefined();
      replacement.hold(first);
    }
    expect(heldFor(f.manager)).toBe(first);
    held.discard(idleKey, first);
    expect(heldFor(f.manager)).toBeUndefined();
  });

  it("settles the model-selected checkpoint when the bounded history header displaces it", async () => {
    const store = await storedManager();
    store.manager = await SessionManager.openAsync(store.scope, "/project/" + "p".repeat(512));
    const f = await idleSession({}, store);
    const held = expectDefined(heldFor(f.manager), "held summary");
    held.result.summary += "s".repeat(360);
    const itemId = await loseCheckpointAcknowledgement(f);
    const writer = await SessionManager.openAsync(f.scope);
    await writer.appendMessageAsync({ role: "user", content: "x", timestamp: 30 });
    await waitForSessionTranscriptProjection(f.scope);
    const reopened = await SessionManager.openBoundedAsync(
      f.scope,
      resolveEmbeddedSessionContextLimits({
        operation: "settled-tool-finalization",
        contextTokenBudget: 128,
      }),
    );
    expect(reopened.getBranch().some((entry) => entry.id === itemId)).toBe(false);
    const current = await observeRecovery(reopened);
    expect(JSON.stringify(current.session.messages)).toContain(held.result.summary);
    await expect(current.prepareRequest()).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(current.events).toContainEqual(
      expect.objectContaining({
        type: "compaction_end",
        itemId,
        outcome: expect.objectContaining({ status: "completed" }),
      }),
    );
    expect(JSON.stringify(current.session.messages)).toContain(held.result.summary);
    expect(hookCalls).toEqual(["hooks:before", "post-compaction", "hooks:after"]);
    expect(current.compactHook).toHaveBeenCalledExactlyOnceWith(
      {
        type: "session_compact",
        fromExtension: false,
        compactionEntry: writer.getEntry(itemId),
      },
      expect.anything(),
    );
    expect(current.retry).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });

  it.each(["full", "bounded", "admitted"] as const)(
    "skips a superseded prepared checkpoint after losing its acknowledgement: %s",
    async (view) => {
      const f = await idleSession();
      const held = expectDefined(heldFor(f.manager), "held summary");
      const itemId = await loseCheckpointAcknowledgement(f);
      const writer = await SessionManager.openAsync(f.scope);
      const replacement = "Current replacement checkpoint.";
      const newer = await writer.appendCompactionAsync(
        replacement,
        held.result.firstKeptEntryId,
        9000,
      );
      const admitted =
        view === "admitted"
          ? await writer.appendMessageWithTranscriptAnchorAsync({
              role: "user",
              content: "later admitted input",
              timestamp: 30,
            })
          : undefined;
      const admission = admitted && {
        ...expectDefined(admitted.anchor, "later admission"),
        logicalTurnId: "after-supersession",
        role: "user" as const,
      };
      await waitForSessionTranscriptProjection(f.scope);
      await runWithSessionTranscriptReadFence(admission, async () => {
        const reopened =
          view === "bounded"
            ? await SessionManager.openBoundedAsync(f.scope, { maxEvents: 30, maxBytes: 32_768 })
            : await SessionManager.openAsync(f.scope);
        const branch = reopened.getBranch().filter((entry) => entry.type === "compaction");
        expect(branch.at(-1)?.id).toBe(newer);
        if (view !== "bounded") {
          expect(branch.map((entry) => entry.id)).toEqual([itemId, newer]);
        }
        const selected = await observeRecovery(reopened);
        let messages: string;
        if (admission) {
          expect(reopened.getBranch().some((entry) => entry.id === admission.entryId)).toBe(false);
          await expect(selected.prepareRequest()).resolves.toBeUndefined();
          messages = JSON.stringify(selected.session.messages);
        } else {
          await selected.submit("Use the replacement context.");
          messages = ordinaryRequestMessages();
          expect(messages).toContain("Use the replacement context.");
        }
        expect(messages).toContain(replacement);
        expect(messages).not.toContain(heldSummary);
        expect(selected.events).toContainEqual(
          expect.objectContaining({
            type: "compaction_end",
            itemId,
            outcome: expect.objectContaining({ status: "skipped" }),
          }),
        );
        expect(completedCompactions(selected.events)).toHaveLength(0);
        expect(hookCalls).toEqual(["hooks:before"]);
        expect(selected.compactHook).not.toHaveBeenCalled();
        expect(selected.retry).not.toHaveBeenCalled();
        expect(heldFor(reopened)).toBeUndefined();
      });
      expect(compactionEntries(await SessionManager.openAsync(f.scope)).map((e) => e.id)).toEqual([
        itemId,
        newer,
      ]);
    },
  );

  it("settles an off-branch checkpoint already present in a full fenced prefix", async () => {
    const f = await idleSession();
    const itemId = await loseCheckpointAcknowledgement(f);
    const writer = await SessionManager.openAsync(f.scope);
    const first = expectDefined(
      writer.getBranch().find((entry) => entry.type === "message"),
      "original first message",
    );
    await writer.appendLeafControlAsync({ targetId: first.id, appendParentId: first.id });
    await waitForSessionTranscriptProjection(f.scope);
    const selectedWriter = await SessionManager.openAsync(f.scope);
    const nextId = expectDefined(
      await selectedWriter.appendMessageAsync({
        role: "user",
        content: "admitted on new branch",
        timestamp: 30,
      }),
      "persisted user",
    );
    await waitForSessionTranscriptProjection(f.scope);
    const anchor = await readActiveTranscriptEntryAnchorAsync({ ...f.scope, entryId: nextId });
    const admission = {
      ...expectDefined(anchor, "active stored user anchor"),
      logicalTurnId: "new-branch-recovery",
      role: "user" as const,
    };
    await runWithSessionTranscriptReadFence(admission, async () => {
      const reopened = await SessionManager.openAsync(f.scope);
      expect(reopened.getEntry(itemId)).toMatchObject({ type: "compaction", summary: heldSummary });
      expect(
        reopened.getBranch().some((entry) => entry.id === itemId || entry.id === admission.entryId),
      ).toBe(false);
      const selected = await observeRecovery(reopened);
      const assembled = [reopened.getLeafId(), reopened.getTranscriptSnapshotVersion()];
      await expect(selected.prepareRequest()).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
      expect([reopened.getLeafId(), reopened.getTranscriptSnapshotVersion()]).not.toEqual(
        assembled,
      );
      expect(selected.events).toContainEqual(
        expect.objectContaining({
          type: "compaction_end",
          itemId,
          outcome: expect.objectContaining({ status: "skipped" }),
        }),
      );
      expect(selected.onCompacted).toHaveBeenCalledOnce();
      expect(selected.retry).not.toHaveBeenCalled();
      expect(selected.compactHook).not.toHaveBeenCalled();
      expect(hookCalls).toEqual(["hooks:before"]);
      expect(heldFor(reopened)).toBeUndefined();
      expect(JSON.stringify(selected.session.messages)).not.toContain(heldSummary);
      const fresh = await fixture({
        history: await SessionManager.openAsync(f.scope),
        config: idleOn,
      });
      await expect(fresh.prepareRequest()).resolves.toBeUndefined();
      expect(fresh.onCompacted).not.toHaveBeenCalled();
      expect(heldFor(fresh.sessionManager)).toBeUndefined();
    });
    expect(compactionEntries(await SessionManager.openAsync(f.scope)).map((e) => e.id)).toEqual([
      itemId,
    ]);
  });

  it("recovers the committed recovery advice once when a later turn has different tools", async () => {
    const f = await idleSession({
      callableToolNames: new Set(["sessions_search", "sessions_history"]),
    });
    const held = expectDefined(heldFor(f.manager), "neutral checkpoint");
    const itemId = await loseCheckpointAcknowledgement(f);
    expect(held.result.summary).toBe(heldSummary);
    const reopened = await SessionManager.openAsync(f.scope);
    const committed = expectDefined(compactionEntries(reopened)[0], "committed checkpoint");
    expect(committed.id).toBe(itemId);
    expect(committed.summary).toContain("use the `sessions_search` tool");
    const recovery = await observeRecovery(reopened);
    await expect(recovery.prepareRequest()).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(JSON.stringify(recovery.session.messages)).toContain("use the `sessions_search` tool");
    expect(completedCompactions(recovery.events)).toHaveLength(1);
    expect(recovery.retry).not.toHaveBeenCalled();
    expect(heldFor(reopened)).toBeUndefined();
  });

  it("names the history guard when a prepared summary is used for it", async () => {
    const f = await idleSession();
    vi.spyOn(f.manager, "getHistoryGuardPressure").mockReturnValue({
      shouldCompact: true,
      historyDropped: false,
    });
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(requests).toHaveLength(0);
    expect(completedCompactions(f.events)).toMatchObject([{ reason: "history_guard" }]);
  });

  it.each([
    { name: "an ordinary chat", key: "agent:main:main", config: idleOn, noted: 1 },
    { name: "a subagent", key: "agent:main:subagent:near", config: idleOn, noted: 1 },
    {
      name: "a chat with background summaries off",
      key: "agent:main:main",
      config: { agents: { defaults: { promptCacheKeepWarm: false } } },
      noted: 0,
    },
  ])("notes a large history only where a summary can start: $name", async (row) => {
    promptCacheKeepWarmState.nearHistoryGuard.clear();
    const { manager } = await storedManager();
    vi.spyOn(manager, "isNearHistoryGuard").mockReturnValue(true);
    const f = await fixture({ history: manager, config: row.config, sessionKey: row.key });
    await f.prepareRequest(100);
    expect(promptCacheKeepWarmState.nearHistoryGuard.size).toBe(row.noted);
    clearPromptCacheKeepWarmState();
    expect(promptCacheKeepWarmState.nearHistoryGuard.size).toBe(0);
  });

  it("discards a cold idle summary that leaves too much history under the guard", async () => {
    const f = await idleSession();
    vi.spyOn(f.manager, "fitsHistoryGuardFrom").mockReturnValue(false);
    vi.spyOn(f.manager, "getHistoryGuardPressure").mockReturnValueOnce({
      shouldCompact: true,
      historyDropped: false,
    });
    replies = ["summary"];
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(completedCompactions(f.events)).toMatchObject([{ reason: "history_guard" }]);
    expect(heldFor(f.manager)).toBeUndefined();
    await expect(f.prepareRequest(100)).resolves.toBeUndefined();
    expect(compactionEntries(f.manager)).toHaveLength(1);
    expect(compactionEntries(f.manager)[0]?.["__openclaw"]).not.toHaveProperty("idle");
  });

  it("commits a held summary on a cold return without a summary request", async () => {
    const f = await idleSession();
    await f.submit("what is the codeword?");
    expect(requests).toHaveLength(0);
    expect(completedCompactions(f.events)).toHaveLength(1);
    expect(hookCalls).toEqual(["hooks:before", "post-compaction", "hooks:after"]);
    expect(f.manager.getEntries().findLast((entry) => entry.type === "compaction")).toMatchObject({
      summary: heldSummary,
      __openclaw: { idle: true },
    });
    const retried = f.manager.buildSessionContext().messages.map((m) => JSON.stringify(m));
    expect(retried[0]).toContain(heldSummary);
    expect(retried.slice(1).join("\n")).not.toContain("remember copper");
    expect(retried.filter((text) => text.includes("what is the codeword?"))).toHaveLength(1);
    expect(heldFor(f.manager)).toBeUndefined();
  });

  it.each([
    ["commits nothing", true],
    ["is refused before it is tried", false],
  ])("rebuilds a waiting cold return once when its held summary %s", async (_name, toolSafe) => {
    const f = await idleSession({ toolSafe });
    const held = heldFor(f.manager);
    const compact = vi.spyOn(f.session, agentSessionRunWarmCompaction).mockResolvedValue(undefined);
    expect(waitForHeldSummary("warm-run", true)).toBe(true);
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(f.onCompacted).toHaveBeenCalledOnce();
    expect(waitForHeldSummary("warm-run", true)).toBe(false);
    // The rebuilt request leaves the summary, still valid, for a later compaction.
    await expect(f.prepareRequest(100)).resolves.toBeUndefined();
    expect(compact).toHaveBeenCalledTimes(toolSafe ? 1 : 0);
    expect(held).toBeDefined();
    expect(heldFor(f.manager)).toBe(held);
    expect(compactionEntries(f.manager)).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it("rebuilds a cold return without asking the utility model after a plugin cancels", async () => {
    const before = vi.fn().mockReturnValueOnce({ cancel: true });
    const createLateSummaryWriter = vi.fn(async () => undefined);
    const f = await idleSession({
      createLateSummaryWriter,
      extension(api) {
        api.on("session_before_compact", before);
      },
    });
    expect(waitForHeldSummary("warm-run", true)).toBe(true);
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(before).toHaveBeenCalledOnce();
    expect(createLateSummaryWriter).not.toHaveBeenCalled();
    expect(compactionEntries(f.manager)).toHaveLength(0);
  });

  it("rebuilds a cold return when the utility model cannot be prepared", async () => {
    const f = await idleSession({
      createLateSummaryWriter: async () => {
        throw new Error("The account store cannot be read.");
      },
    });
    promptCacheKeepWarmState.held.clear();
    expect(waitForHeldSummary("warm-run", true)).toBe(true);
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(compactionEntries(f.manager)).toHaveLength(0);
  });

  it("keeps the notes of a late summary when an older held summary goes away", async () => {
    const f = await idleSession({
      createLateSummaryWriter: async () => ({
        route: { provider: "utility", model: "small" },
        createRequest: () => async () => ({
          content: [{ type: "text", text: checkpointText({ Goal: "Keep the codeword copper." }) }],
          stopReason: "stop",
        }),
      }),
    });
    const held = expectDefined(heldFor(f.manager), "held summary");
    held.row = f.scope;
    await f.manager.appendMessageAsync({ role: "user", content: "and silver?", timestamp: 11 });
    const lastReply = await f.manager.appendMessageAsync(
      createAssistant(model, [{ type: "text", text: "silver too" }], "stop", 12),
    );
    await f.manager.appendMessageAsync({ role: "user", content: "I am back", timestamp: 13 });
    f.session.agent.state.messages = f.manager.buildSessionContext().messages;
    expect(waitForHeldSummary("warm-run", true)).toBe(true);
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(compactionEntries(f.manager)).toHaveLength(1);
    expect(heldFor(f.manager)).toBeUndefined();
    await f.prepareRequest(100);
    expect(loadSessionEntry(f.scope)?.idleSummary).toMatchObject({
      applied: true,
      source: { entryId: lastReply },
    });
  });

  it.each([
    ["cannot be read", undefined],
    ["is no longer in the transcript", "gone"],
  ])("rebuilds a cold return when its last reply %s", async (_name, missingReply) => {
    let breakHistory = () => {};
    const lookup = vi.fn(() => {
      if (!missingReply) {
        throw new Error("history unavailable");
      }
      return [{ ...reply, id: missingReply }];
    });
    const request = vi.fn();
    const f = await idleSession({
      createLateSummaryWriter: async () => {
        breakHistory();
        return {
          route: { provider: "utility", model: "small" },
          createRequest: () => request,
        };
      },
    });
    const branch = f.manager[sessionManagerReadTranscriptBranch]();
    const reply = expectDefined(
      branch.findLast((entry) => entry.type === "message" && entry.message.role === "assistant"),
      "last reply",
    );
    breakHistory = () => {
      vi.spyOn(f.manager, sessionManagerReadTranscriptBranch).mockImplementationOnce(lookup);
    };
    promptCacheKeepWarmState.held.clear();
    expect(waitForHeldSummary("warm-run", true)).toBe(true);
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(lookup).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
    expect(compactionEntries(f.manager)).toEqual([]);
  });

  it("asks for no late summary while a ready one is kept after a failed append", async () => {
    const createLateSummaryWriter = vi.fn(async () => undefined);
    const f = await idleSession({ createLateSummaryWriter });
    vi.spyOn(f.manager, "appendCompactionAsync").mockRejectedValueOnce(new Error("disk is busy"));
    expect(waitForHeldSummary("warm-run", true)).toBe(true);
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(heldFor(f.manager)).toBeDefined();
    expect(compactionEntries(f.manager)).toEqual([]);
    expect(createLateSummaryWriter).not.toHaveBeenCalled();
  });

  it("keeps the notes of a late summary that was saved although its append failed", async () => {
    const f = await idleSession({
      createLateSummaryWriter: async () => ({
        route: { provider: "utility", model: "small" },
        createRequest: () => async () => ({
          content: [{ type: "text", text: checkpointText({ Goal: "Keep the codeword copper." }) }],
          stopReason: "stop",
        }),
      }),
    });
    const held = expectDefined(heldFor(f.manager), "held summary");
    promptCacheKeepWarmState.held.clear();
    const append = f.manager.appendCompactionAsync.bind(f.manager);
    vi.spyOn(f.manager, "appendCompactionAsync").mockImplementationOnce(async (...args) => {
      await append(...args);
      throw new Error("lost acknowledgement");
    });
    expect(waitForHeldSummary("warm-run", true)).toBe(true);
    await expect(f.prepareRequest(100)).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(compactionEntries(f.manager)).toHaveLength(1);
    expect(loadSessionEntry(f.scope)?.idleSummary).toMatchObject({
      applied: true,
      source: { entryId: held.source.entryId },
    });
  });

  it.each(["saves", "removes"] as const)(
    "%s the row of a held summary when a transcript write is still open",
    async (action) => {
      const f = await idleSession();
      const held = expectDefined(heldFor(f.manager), "held summary");
      held.row = f.scope;
      await persistIdleSummary(held);
      const { generation } = held.source;
      const entryId = await f.manager.appendMessageAsync({
        role: "user",
        content: "and silver?",
        timestamp: 11,
      });
      const anchor = expectDefined(
        await readActiveTranscriptEntryAnchorAsync({ ...f.scope, entryId: entryId! }),
        "message anchor",
      );
      const changes: SessionRowChange[] = [];
      const unsubscribe = sessionChanges.subscribeFacts((change) => {
        changes.push(change);
      });
      try {
        await capturePreparedTranscriptModelPromptProjection(
          anchor,
          "[media attached: notes.txt]\n\nand silver?",
          () => {},
        );
      } finally {
        unsubscribe();
      }
      await runOpenClawAgentWriteAdmission(
        toDatabaseOptions(resolveSqliteTranscriptScope(anchor)),
        async () => {
          if (action === "removes") {
            promptCacheKeepWarmState.held.discard(idleKey, held);
          } else {
            changes.forEach((change) => notePromptCacheKeepWarmChange(change, Date.now()));
            expect(held.source.generation).not.toBe(generation);
          }
          await import("../../prompt-cache-idle-summary-store.js");
          await nextTurn();
          await nextTurn();
        },
        false,
        undefined,
        undefined,
        undefined,
        "transcript-only",
      );
      await vi.waitFor(() =>
        expect(loadSessionEntry(f.scope)?.idleSummary?.source.generation).toBe(
          action === "saves" ? held.source.generation : undefined,
        ),
      );
    },
  );

  it("asks a plugin once when it cancels the compaction that applies a held summary", async () => {
    const before = vi.fn().mockReturnValueOnce({ cancel: true });
    const f = await idleSession({
      endedAt: Date.now(),
      extension(api) {
        api.on("session_before_compact", before);
      },
    });
    await expect(f.prepareRequest(7_000)).resolves.toBeUndefined();
    expect(before).toHaveBeenCalledOnce();
    expect(compactionEntries(f.manager)).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it("saves the notes of a switched chat on the account that served it", async () => {
    const checkpoint = vi.fn(async () => "flushed");
    const previous = { provider: model.provider, model: model.id, authProfileId: "work" };
    const f = await idleSession({
      endedAt: Date.now(),
      beforeBoundaryCompaction: checkpoint,
      modelSwitch: { previous, previousAvailable: true },
    });
    expectDefined(heldFor(f.manager), "held summary").notesDue = true;
    await expect(f.prepareRequest(7_000)).rejects.toThrow();
    expect(checkpoint).toHaveBeenCalledExactlyOnceWith(previous, true);
    expect(compactionEntries(f.manager)).toHaveLength(1);
  });

  it("applies a held summary without the threshold memory checkpoint", async () => {
    const checkpoint = vi.fn(async () => "flushed");
    const f = await idleSession({ beforeBoundaryCompaction: checkpoint });
    await f.submit("what is the codeword?");
    expect(completedCompactions(f.events)).toHaveLength(1);
    expect(f.manager.getEntries().findLast((entry) => entry.type === "compaction")).toMatchObject({
      summary: heldSummary,
    });
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it("saves the notes that an early summary still needs before it applies it", async () => {
    let compactionsAtCheckpoint: number | undefined;
    const checkpoint = vi.fn(async () => {
      compactionsAtCheckpoint = compactionEntries(f.manager).length;
      return "flushed";
    });
    const f = await idleSession({ beforeBoundaryCompaction: checkpoint });
    expectDefined(heldFor(f.manager), "held summary").notesDue = true;
    await f.submit("what is the codeword?");
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(compactionsAtCheckpoint).toBe(0);
    expect(compactionEntries(f.manager)).toMatchObject([{ summary: heldSummary }]);
  });

  it("leaves the notes that need the returning owner until after a cold return", async () => {
    const checkpoint = vi.fn(async () => "flushed");
    const f = await idleSession({ beforeBoundaryCompaction: checkpoint });
    const held = expectDefined(heldFor(f.manager), "held summary");
    held.notesDue = "return";
    held.row = f.scope;
    await f.submit("what is the codeword?");
    expect(checkpoint).not.toHaveBeenCalled();
    expect(heldFor(f.manager)).toBeUndefined();
    expect(loadSessionEntry(f.scope)?.idleSummary).toMatchObject({
      applied: true,
      source: { entryId: held.source.entryId },
    });
    expect(compactionEntries(f.manager)).toMatchObject([{ summary: heldSummary }]);
  });

  it("keeps the summary and refuses another write when failure reconciliation cannot read history", async () => {
    const f = await idleSession();
    const held = heldFor(f.manager);
    const append = vi
      .spyOn(f.manager, "appendCompactionAsync")
      .mockRejectedValueOnce(new Error("checkpoint acknowledgement failed"));
    await f.prepareRequest();
    expect(compactionEntries(f.manager)).toHaveLength(0);
    expect(heldFor(f.manager)).toBe(held);
    expect(requests).toHaveLength(0);
    vi.spyOn(f.manager, "reloadPersistedTranscriptAsync").mockRejectedValueOnce(
      new Error("history unavailable"),
    );

    await expect(f.prepareRequest()).rejects.toThrow("history unavailable");

    expect(append).toHaveBeenCalledOnce();
    expect(heldFor(f.manager)).toBe(held);
    await expect(f.prepareRequest()).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(append).toHaveBeenCalledTimes(2);
    expect(compactionEntries(f.manager)).toEqual([
      expect.objectContaining({ summary: heldSummary }),
    ]);
    expect(heldFor(f.manager)).toBeUndefined();
    expect(requests).toHaveLength(0);
  });

  it("rebuilds the current request when a prepared summary committed but acknowledgement failed", async () => {
    const f = await idleSession();
    const runId = "held-summary-replay";
    const recorder = createUserTurnTranscriptRecorder({
      target: { ...f.scope, sessionEntry: undefined },
      input: { text: "what is the codeword?", timestamp: 20, idempotencyKey: `${runId}:user` },
    });
    await recorder.stageApproved!({ runId, assertCurrent: () => {} });
    const first = await fixture({
      history: guardSessionManager(f.manager, {
        runId,
        preparedUserTurnMessage: await recorder.resolveMessage(),
        preparedUserTurnTranscriptRecorder: recorder,
      }),
      recorder,
      config: idleOn,
    });
    const appendCompaction = f.manager.appendCompactionAsync.bind(f.manager);
    const append = vi
      .spyOn(f.manager, "appendCompactionAsync")
      .mockImplementationOnce(async (...args) => {
        await appendCompaction(...args);
        throw new Error("checkpoint acknowledgement failed");
      });

    await first.submit("what is the codeword?");
    expect(recorder.hasPersisted()).toBe(true);
    expect(hookCalls).toEqual(["hooks:before", "post-compaction", "hooks:after"]);
    expect(completedCompactions(first.events)).toHaveLength(1);

    expect(append).toHaveBeenCalledOnce();
    expect(compactionEntries(f.manager)).toEqual([
      expect.objectContaining({ summary: heldSummary }),
    ]);
    expect(heldFor(f.manager)).toBeUndefined();
    expect(requests).toHaveLength(0);
    const resumed = await fixture({
      history: await SessionManager.openAsync(f.scope),
      recorder,
      replayCurrentTranscript: true,
      config: idleOn,
    });
    await resumed.submit("what is the codeword?");
    expect(resumed.onModelRequest).toHaveBeenCalledOnce();
    const sent = ordinaryRequestMessages();
    expect(sent).toContain(heldSummary);
    expect(sent).toContain("noted");
    expect(sent.split("what is the codeword?")).toHaveLength(2);
    expect(sent).not.toContain("Old detail");
    expect(sent).not.toContain("remember copper");
  });

  it.each([false, true])(
    "rebuilds only when prompt metadata adopts a later assistant after request assembly: %s",
    async (interveningAssistant) => {
      const { scope } = await idleSession();
      const original = "What is the codeword?";
      const later = "A later assistant reply.";
      const recorder = createUserTurnTranscriptRecorder({
        target: { ...scope, sessionEntry: undefined },
        input: { text: original, timestamp: 20, idempotencyKey: "metadata-race:user" },
      });
      await recorder.persistApproved();
      await recorder.captureModelPromptProjection!(original, () => {});
      expect(readModelPromptProjection(recorder.getPersistedMessage?.())).toBe(original);
      const manager = guardSessionManager(await SessionManager.openAsync(scope));
      const writer = await SessionManager.openAsync(scope);
      using lease = retainEmbeddedSessionPromptState(scope.sessionId);
      prepareSessionSystemPrompt({
        state: lease.state,
        entries: manager.getBranch(),
        routeKey: model.id,
        systemPrompt: "stable system",
      }).commit();
      let markerParent = manager.getLeafId();
      const first = await fixture({
        history: manager,
        recorder,
        replayCurrentTranscript: true,
        config: idleOn,
        persistToolResultProjections: () =>
          withSessionManagerWrite(manager, () =>
            persistSessionSystemPrompt(lease.state, async (kind, data) => {
              if (interveningAssistant) {
                markerParent = expectDefined(
                  await writer.appendMessageAsync(createAssistant(model, later)),
                  "expected independent assistant append",
                );
              }
              return manager.appendCustomEntryAsync(kind, data);
            }),
          ),
      });
      await first.submit(original);

      expect(markerParent).toBeTruthy();
      expect(manager.getBranch()).toContainEqual(
        expect.objectContaining({
          type: "custom",
          customType: "openclaw.system-prompt",
          parentId: markerParent,
        }),
      );
      if (!interveningAssistant) {
        expect(completedCompactions(first.events)).toHaveLength(1);
        expect(requests).toHaveLength(0);
        return;
      }
      expect(manager.buildSessionContext().messages).toContainEqual(
        expect.objectContaining({ role: "assistant", content: [{ type: "text", text: later }] }),
      );
      expect(first.onModelRequest).toHaveBeenCalledOnce();
      const assembled = JSON.stringify(first.onModelRequest.mock.calls[0]?.[1].messages);
      expect(assembled).toContain(original);
      expect(assembled).not.toContain(later);
      expect(heldFor(manager)).toBeDefined();
      expect(requests).toHaveLength(0);
      expect(first.onCompacted).toHaveBeenCalledOnce();
      const resumed = await fixture({
        history: await SessionManager.openAsync(scope),
        recorder,
        replayCurrentTranscript: true,
        config: idleOn,
      });
      await resumed.submit(original);
      const sent = ordinaryRequestMessages();
      expect(sent).toContain(original);
      expect(sent.split(later)).toHaveLength(2);
    },
  );

  it("rebuilds after a user append during the first source lookup and reuses the summary", async () => {
    const { scope } = await idleSession();
    const original = "What is the codeword?";
    const incoming = "Please spell it.";
    const recorder = createUserTurnTranscriptRecorder({
      target: { ...scope, sessionEntry: undefined },
      input: { text: original, timestamp: 20, idempotencyKey: "racing-append:user" },
    });
    await recorder.persistApproved();
    expect(recorder.hasPersisted()).toBe(true);
    const openAttempt = async () =>
      fixture({
        history: guardSessionManager(await SessionManager.openAsync(scope)),
        recorder,
        replayCurrentTranscript: true,
        config: idleOn,
      });
    const stale = await openAttempt();
    const held = expectDefined(heldFor(stale.sessionManager), "expected idle summary");
    const read = transcriptAnchors.readActiveTranscriptEntryAnchorAsync;
    const lookup = vi
      .spyOn(transcriptAnchors, "readActiveTranscriptEntryAnchorAsync")
      .mockImplementationOnce(async (...args) => {
        await stale.sessionManager.appendMessageAsync({
          role: "user",
          content: incoming,
          timestamp: 21,
        });
        return read(...args);
      });
    try {
      await stale.submit(original);
      expect(lookup).toHaveBeenCalledOnce();
      expect(stale.onCompacted).toHaveBeenCalledOnce();
      expect(completedCompactions(stale.events)).toHaveLength(0);
      expect(requests).toHaveLength(0);
      expect(heldFor(stale.sessionManager)).toBe(held);
    } finally {
      lookup.mockRestore();
    }

    const rebuilt = await openAttempt();
    await rebuilt.submit(original);
    expect(compactionEntries(rebuilt.sessionManager)).toEqual([
      expect.objectContaining({ summary: heldSummary }),
    ]);
    expect(heldFor(stale.sessionManager)).toBeUndefined();
    expect(requests).toHaveLength(0);

    const resumed = await openAttempt();
    await resumed.submit(original);
    expect(requests).toHaveLength(1);
    const sent = expectDefined(requests[0], "expected rebuilt provider request").messages.flatMap(
      ({ content }) =>
        typeof content === "string" ? [content] : content.map((block) => block.text),
    );
    expect(sent).toContainEqual(expect.stringContaining(heldSummary));
    expect(sent.filter((text) => text === original || text === incoming)).toEqual([
      original,
      incoming,
    ]);
    expect(sent).not.toContainEqual(expect.stringContaining("Old detail"));
  });

  it.each(["first application", "retry after append failure"] as const)(
    "refuses the old request when another writer removes the summarized branch during lookup: %s",
    async (phase) => {
      const f = await idleSession();
      const { scope } = f;
      if (phase === "retry after append failure") {
        const append = vi
          .spyOn(f.manager, "appendCompactionAsync")
          .mockRejectedValueOnce(new Error("checkpoint acknowledgement failed"));
        await f.prepareRequest();
        expect(append).toHaveBeenCalledOnce();
        expect(heldFor(f.manager)?.applicationAttempted).toBe(true);
      }
      const original = "Original branch question";
      const recorder = createUserTurnTranscriptRecorder({
        target: { ...scope, sessionEntry: undefined },
        input: { text: original, timestamp: 20, idempotencyKey: "branch-change:user" },
      });
      await recorder.persistApproved();
      await recorder.captureModelPromptProjection!(original, () => {});
      const stale = await fixture({
        history: guardSessionManager(await SessionManager.openAsync(scope)),
        recorder,
        replayCurrentTranscript: true,
        config: idleOn,
      });
      const reload = vi.spyOn(stale.sessionManager, "reloadPersistedTranscriptAsync");
      let reloadedBeforeRead = false;
      const read = transcriptAnchors.readActiveTranscriptEntryAnchorAsync;
      const lookup = vi
        .spyOn(transcriptAnchors, "readActiveTranscriptEntryAnchorAsync")
        .mockImplementationOnce(async (...args) => {
          reloadedBeforeRead = reload.mock.settledResults.some(
            (result) => result.type === "fulfilled",
          );
          const writer = await SessionManager.openAsync(scope);
          const first = expectDefined(
            writer.getBranch().find((e) => e.type === "message"),
            "first message",
          );
          await writer.appendLeafControlAsync({ targetId: first.id, appendParentId: first.id });
          return read(...args);
        });
      try {
        await stale.submit(original);
        expect(lookup).toHaveBeenCalledOnce();
        expect(reloadedBeforeRead).toBe(phase === "retry after append failure");
        expect(requests).toHaveLength(0);
        expect(stale.onCompacted).toHaveBeenCalledOnce();
        expect(stale.session.messages.some(isRequestBoundaryCompactedMessage)).toBe(true);
        expect(heldFor(f.manager)).toBeUndefined();
      } finally {
        lookup.mockRestore();
      }

      const rebuilt = await fixture({
        history: await SessionManager.openAsync(scope),
        config: idleOn,
      });
      await rebuilt.submit("New branch question");
      const sent = ordinaryRequestMessages();
      expect(sent).toContain("remember copper");
      expect(sent).toContain("New branch question");
      expect(sent).not.toContain(original);
      expect(sent).not.toContain("Old detail");
      expect(sent).not.toContain(heldSummary);
      expect(compactionEntries(rebuilt.sessionManager)).toEqual([]);
    },
  );

  it.each(["full", "bounded"] as const)(
    "settles a pre-commit failure after an unavailable reload and a later user append: %s",
    async (view) => {
      const f = await idleSession();
      const held = expectDefined(heldFor(f.manager), "held summary");
      vi.spyOn(f.manager, "appendCompactionAsync").mockImplementationOnce(async () => {
        vi.spyOn(f.manager, "reloadPersistedTranscriptAsync").mockRejectedValueOnce(
          new Error("read unavailable"),
        );
        throw new Error("write did not commit");
      });
      await expect(f.prepareRequest()).rejects.toThrow("read unavailable");
      const other = await SessionManager.openAsync(f.scope);
      expect(compactionEntries(other)).toHaveLength(0);
      await other.appendMessageAsync({ role: "user", content: "later user append", timestamp: 31 });
      const restored = await fixture({
        history:
          view === "full"
            ? await SessionManager.openAsync(f.scope)
            : await SessionManager.openBoundedAsync(f.scope, { maxBytes: 16_384, maxEvents: 10 }),
        config: idleOn,
      });
      await expect(restored.prepareRequest()).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
      expect(compactionEntries(restored.sessionManager)).toEqual([
        expect.objectContaining({ summary: held.result.summary }),
      ]);
      const originalStart = f.events.find((event) => event.type === "compaction_start");
      expect(originalStart).toBeDefined();
      expect(restored.events).toContainEqual(
        expect.objectContaining({
          type: "compaction_end",
          itemId: originalStart?.itemId,
          outcome: expect.objectContaining({ status: "failed" }),
        }),
      );
      expect(requests).toHaveLength(0);
    },
  );

  it.each(["full", "bounded"] as const)(
    "continues on the selected branch after a checkpoint loses its acknowledgement on another branch: %s",
    async (view) => {
      const f = await idleSession();
      const itemId = await loseCheckpointAcknowledgement(f);
      const writer = await SessionManager.openAsync(f.scope);
      const first = expectDefined(
        writer.getBranch().find((entry) => entry.type === "message"),
        "first message",
      );
      await writer.appendLeafControlAsync({ targetId: first.id, appendParentId: first.id });
      await waitForSessionTranscriptProjection(f.scope);
      const reopened =
        view === "full"
          ? await SessionManager.openAsync(f.scope)
          : await SessionManager.openBoundedAsync(f.scope, { maxBytes: 16_384, maxEvents: 10 });
      const retry = vi.spyOn(reopened, "appendCompactionAsync");
      expect(compactionEntries(writer)).toHaveLength(1);
      expect(reopened.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
      const selected = await fixture({ history: reopened, config: idleOn });
      await selected.submit("Question on the selected branch");
      expect(selected.events).toContainEqual(
        expect.objectContaining({
          type: "compaction_end",
          itemId,
          outcome: expect.objectContaining({ status: "skipped" }),
        }),
      );
      expect(completedCompactions(selected.events)).toHaveLength(0);
      expect(selected.onCompacted).not.toHaveBeenCalled();
      expect(hookCalls).toEqual(["hooks:before"]);
      expect(retry).not.toHaveBeenCalled();
      expect(heldFor(reopened)).toBeUndefined();
      const sent = ordinaryRequestMessages();
      expect(sent).toContain("remember copper");
      expect(sent).toContain("Question on the selected branch");
      expect(sent).not.toContain(heldSummary);
      expect(sent).not.toContain("Old detail");
    },
  );

  it.each(["checkpoint", "source and checkpoint"])(
    "does not repeat an unacknowledged checkpoint hidden by a reopened admission fence: %s",
    async (hidden) => {
      const f = await idleSession();
      const { anchor } = await f.manager.appendMessageWithTranscriptAnchorAsync({
        role: "user",
        content: "admitted question",
        timestamp: 20,
      });
      const first = expectDefined(
        f.manager.getBranch().find((entry) => entry.type === "message"),
        "first stored user",
      );
      const earlier = await readActiveTranscriptEntryAnchorAsync({ ...f.scope, entryId: first.id });
      const admission = {
        ...expectDefined(hidden === "checkpoint" ? anchor : earlier, "expected stored admission"),
        logicalTurnId: "fenced-ack",
        role: "user" as const,
      };
      await loseCheckpointAcknowledgement(f);
      await runWithSessionTranscriptReadFence(admission, async () => {
        const reopened = await SessionManager.openAsync(f.scope);
        expect(reopened.getBranch().some((e) => e.type === "compaction")).toBe(false);
        const retry = vi.spyOn(reopened, "appendCompactionAsync");
        const fenced = await fixture({ history: reopened, config: idleOn });
        await expect(fenced.prepareRequest()).rejects.toThrow(
          "Cannot verify the prepared compaction write",
        );
        expect(retry).not.toHaveBeenCalled();
        expect(requests).toHaveLength(0);
      });
      const held = expectDefined(heldFor(f.manager), "pending original");
      const originalItemId = expectDefined(held.pendingAppend?.itemId, "original append");
      const store = await storedManager();
      await store.manager.appendMessageAsync({
        role: "user",
        content: "replacement question",
        timestamp: 25,
      });
      const beforeSummary = await fixture({ history: store.manager, config: idleOn });
      await expect(beforeSummary.prepareRequest()).resolves.toBeUndefined();
      const replacement = await idleSession({}, store);
      const newer = expectDefined(heldFor(replacement.manager), "replacement summary");
      newer.result.summary = "Replacement context only.";
      await expect(replacement.prepareRequest()).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
      expect(compactionEntries(replacement.manager)).toEqual([
        expect.objectContaining({ summary: newer.result.summary }),
      ]);
      expect(heldFor(f.manager)).toBe(held);
      const durable = await SessionManager.openAsync(f.scope);
      expect(compactionEntries(durable)).toHaveLength(1);
      const resumed = await fixture({ history: durable, config: idleOn });
      await expect(resumed.prepareRequest()).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
      expect(completedCompactions(resumed.events)).toHaveLength(1);
      expect(resumed.events).toContainEqual(
        expect.objectContaining({ type: "compaction_end", itemId: originalItemId }),
      );
      expect(hookCalls).toEqual([
        "hooks:before",
        "hooks:before",
        "post-compaction",
        "hooks:after",
        "post-compaction",
        "hooks:after",
      ]);
      expect(heldFor(f.manager)).toBeUndefined();
    },
  );

  it("stops a stale request when navigation keeps the summary anchor but drops a later reply", async () => {
    const { scope, manager } = await idleSession();
    const held = expectDefined(heldFor(manager), "held summary");
    const retainedUserId = expectDefined(
      await manager.appendMessageAsync({
        role: "user",
        content: "retained follow-up",
        timestamp: 11,
      }),
      "retained user",
    );
    await manager.appendMessageAsync(
      createAssistant(model, [{ type: "text", text: "abandoned reply" }], "stop", 12),
    );
    const stale = await fixture({ history: await SessionManager.openAsync(scope), config: idleOn });
    const read = transcriptAnchors.readActiveTranscriptEntryAnchorAsync;
    const lookup = vi
      .spyOn(transcriptAnchors, "readActiveTranscriptEntryAnchorAsync")
      .mockImplementationOnce(async (...args) => {
        const surviving = await read(...args);
        expect(surviving?.entryId).toBe(held.source.entryId);
        const writer = await SessionManager.openAsync(scope);
        await writer.appendLeafControlAsync({
          targetId: retainedUserId,
          appendParentId: retainedUserId,
        });
        return surviving;
      });
    try {
      await expect(stale.prepareRequest()).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
      expect(lookup).toHaveBeenCalledOnce();
      expect(requests).toHaveLength(0);
      expect(stale.onCompacted).toHaveBeenCalledOnce();
      const selected = (await SessionManager.openAsync(scope)).getBranch();
      expect(selected.some((entry) => entry.id === held.source.entryId)).toBe(true);
      expect(selected.some((entry) => entry.id === retainedUserId)).toBe(true);
      expect(JSON.stringify(selected)).not.toContain("abandoned reply");
    } finally {
      lookup.mockRestore();
    }
  });

  it("refuses an unreadable branch but does not restart when it already excludes the anchor", async () => {
    const { scope, manager: writer } = await idleSession();
    const first = expectDefined(
      writer.getBranch().find((entry) => entry.type === "message"),
      "first message",
    );
    await writer.appendLeafControlAsync({ targetId: first.id, appendParentId: first.id });

    const manager = await SessionManager.openAsync(scope);
    const attempt = await fixture({ history: manager, config: idleOn });
    vi.spyOn(manager, "reloadPersistedTranscriptAsync").mockRejectedValueOnce(
      new Error("history unavailable"),
    );

    await expect(attempt.prepareRequest()).rejects.toThrow("history unavailable");
    expect(heldFor(manager)).toBeDefined();
    await expect(attempt.prepareRequest()).resolves.toBeUndefined();
    expect(attempt.onCompacted).not.toHaveBeenCalled();
    expect(heldFor(manager)).toBeUndefined();
    expect(requests).toHaveLength(0);
  });

  it.each(["rewrite", "rebind"] as const)(
    "stops a stale request after %s during the first source lookup",
    async (change) => {
      const f = await idleSession();
      const manager = await SessionManager.openAsync(f.scope);
      const resumed = await fixture({ history: manager, config: idleOn });
      const first = manager.getBranch().find((entry) => entry.type === "message")!;
      const anchor = await readActiveTranscriptEntryAnchorAsync({ ...f.scope, entryId: first.id });
      if (!anchor) {
        throw new Error("Expected original message anchor");
      }
      const read = transcriptAnchors.readActiveTranscriptEntryAnchorAsync;
      const lookup = vi
        .spyOn(transcriptAnchors, "readActiveTranscriptEntryAnchorAsync")
        .mockImplementationOnce(async (...args) => {
          if (change === "rewrite") {
            await rewritePreparedTranscriptMessageAtAnchor(anchor, () => ({
              role: "user",
              content: "Changed earlier request",
              timestamp: 1,
            }));
          } else {
            const other = await storedManager();
            await manager.setSessionTargetAsync(other.scope);
          }
          return read(...args);
        });
      try {
        await expect(resumed.prepareRequest()).rejects.toMatchObject({
          name:
            change === "rewrite"
              ? "RequestBoundaryCompactedSignal"
              : "SessionTranscriptWriterClaimReboundError",
        });
        expect(requests).toHaveLength(0);
        if (change === "rewrite") {
          expect(heldFor(f.manager)).toBeUndefined();
        }
      } finally {
        lookup.mockRestore();
      }
    },
  );

  it("does not recover a released session view", async () => {
    const { manager } = await storedManager();
    manager[sessionManagerReleaseTranscript]();
    await expect(manager.reloadPersistedTranscriptAsync()).rejects.toThrow("view was released");
    expect(() => manager.getEntries()).toThrow("view was released");
  });

  it("does not discard a replacement summary when an older application finishes", async () => {
    const f = await idleSession();
    const held = heldFor(f.manager)!;
    const replacement = { ...held, result: { ...held.result, summary: "Newer prepared summary." } };
    const current = await fixture({
      history: f.manager,
      config: idleOn,
      extension(api) {
        api.on("session_compact", () => {
          using prepared = promptCacheKeepWarmState.held.prepare(
            idleKey,
            f.manager.getSessionTarget()!,
            replacement.source.storePath,
          );
          prepared.hold(replacement);
        });
      },
    });
    await expect(current.prepareRequest()).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });

    expect(heldFor(f.manager)).toBe(replacement);
    expect(compactionEntries(f.manager)).toHaveLength(1);
    expect(requests).toHaveLength(0);
  });

  it.each(["warm", "disabled"] as const)(
    "sends the ordinary request without reading an ineligible held summary's anchor: %s",
    async (change) => {
      const { manager, scope } = await idleSession({
        endedAt: change === "warm" ? Date.now() - 60_000 : undefined,
      });
      const reopened = await SessionManager.openAsync(scope);
      const attempt = await fixture({
        history: reopened,
        config:
          change === "disabled"
            ? { agents: { defaults: { compaction: { idle: false } } } }
            : idleOn,
      });
      using lookup = vi
        .spyOn(transcriptAnchors, "readActiveTranscriptEntryAnchorAsync")
        .mockRejectedValue(new Error("anchor reader unavailable"));
      await attempt.submit("what is the codeword?");
      expect(ordinaryRequestMessages()).toContain("what is the codeword?");
      expect(lookup).not.toHaveBeenCalled();
      expect(compactionEntries(reopened)).toHaveLength(0);
      expect(heldFor(manager) !== undefined).toBe(change === "warm");
    },
  );

  it.each([
    ["kept history off the branch", "kept"],
    ["keep-warm was turned off", "off"],
    ["the original generation was replaced", "generation"],
    ["another session reused the key", "sessionId"],
    ["another store reused the key", "storePath"],
  ] as const)("discards a held summary after %s", async (_name, change) => {
    const f = await idleSession({
      ...(change === "kept" ? { firstKeptEntryId: "missing" } : {}),
      ...(change === "off"
        ? {
            config: {
              agents: { defaults: { promptCacheKeepWarm: false, compaction: { idle: true } } },
            },
          }
        : {}),
    });
    if (change === "sessionId" || change === "storePath" || change === "generation") {
      const held = heldFor(f.manager)!;
      held.source = { ...held.source, [change]: "other" };
    }
    await f.submit("what is the codeword?");
    expect(requests.map(isSummaryRequest)).toEqual([false]);
    expect(f.manager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
    expect(heldFor(f.manager)).toBeUndefined();
  });

  it.each([
    ["a reply after the summarized one", "reply"],
    ["a model change", "model_change"],
    ["an unsafe tool boundary", "unsafe"],
  ] as const)("keeps a held summary for the trigger after %s", async (_name, change) => {
    const f = await idleSession({ toolSafe: change !== "unsafe" });
    if (change === "reply") {
      await f.manager.appendMessageAsync({ role: "user", content: "and now?", timestamp: 20 });
      await f.manager.appendMessageAsync(
        createAssistant(model, [{ type: "text", text: "still copper" }], "stop", 30),
      );
    } else if (change === "model_change") {
      await f.manager.appendModelChange(model.provider, "claude-other");
    }
    const held = expectDefined(heldFor(f.manager), "held summary");
    await f.submit("what is the codeword?");
    expect(requests.map(isSummaryRequest)).toEqual([false]);
    expect(compactionEntries(f.manager)).toHaveLength(0);
    expect(heldFor(f.manager)).toBe(held);
  });

  it("keeps another model's held summary for its switch view and never commits it", async () => {
    const f = await idleSession();
    const held = expectDefined(heldFor(f.manager), "held summary");
    held.route.model = "claude-other";
    await f.submit("what is the codeword?");
    expect(requests.map(isSummaryRequest)).toEqual([false]);
    expect(compactionEntries(f.manager)).toHaveLength(0);
    expect(heldFor(f.manager)).toBe(held);
    held.route.model = model.id;
    await f.manager.appendMessageAsync(
      createAssistant(model, [{ type: "text", text: "copper" }], "stop", 40),
    );
    const back = await fixture({ history: f.manager, config: idleOn });
    await back.submit("and now?");
    expect(compactionEntries(f.manager)).toHaveLength(0);
    expect(heldFor(f.manager)).toBe(held);
  });

  it.each([
    ["idle compaction", { compaction: { idle: false } }],
    ["keep-warm", { promptCacheKeepWarm: false, compaction: { idle: true } }],
  ] as const)("discards another model's held summary once %s is off", async (_name, defaults) => {
    const f = await idleSession({ config: { agents: { defaults } } });
    expectDefined(heldFor(f.manager), "held summary").route.model = "claude-other";
    await f.submit("what is the codeword?");
    expect(requests.map(isSummaryRequest)).toEqual([false]);
    expect(heldFor(f.manager)).toBeUndefined();
  });

  it.each([false, true])(
    "keeps threshold compaction independent of an idle failure (%s)",
    async (idleFailed) => {
      const { scope, manager } = await storedManager();
      await manager.appendMessageAsync({ role: "user", content: "remember copper", timestamp: 1 });
      const entryId = await manager.appendMessageAsync(
        createAssistant(
          model,
          [{ type: "text", text: "Old detail. ".repeat(3_500) }],
          "stop",
          7_000,
        ),
      );
      const source = entryId && (await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId }));
      if (!source) {
        throw new Error("Missing idle source");
      }
      const f = await fixture({
        history: manager,
        config: idleOn,
        ...(idleFailed ? { model: { ...model, contextWindow: 8_000 } } : {}),
      });
      promptCacheKeepWarmState.held
        .prepare(idleKey, manager.getSessionTarget()!, source.storePath)
        .hold({
          source,
          route: { provider: model.provider, model: model.id },
          expiresAt: Date.now() - 60_000,
          endedAt: Date.now() - 6 * 60_000,
          result: { summary: heldSummary, firstKeptEntryId: source.entryId, tokensBefore: 7_000 },
        });
      const compact = vi
        .spyOn(f.session, agentSessionRunWarmCompaction)
        .mockImplementationOnce(async (_summary, options) => {
          if (idleFailed) {
            options.onError?.(new Error("Authentication failed: credentials expired"));
          }
          return undefined;
        });
      if (idleFailed) {
        compact.mockResolvedValueOnce(undefined);
        await expect(f.prepareRequest()).resolves.toMatchObject({ messages: expect.any(Array) });
        expect(compact).toHaveBeenCalledTimes(2);
        expect(compactionEntries(manager)).toHaveLength(0);
        return;
      }
      replies = ["summary"];
      await f.submit();
      expect(requests.map(isSummaryRequest)).toEqual([true]);
      expect(completedCompactions(f.events)).toHaveLength(1);
    },
  );
});

describe("engine-requested compaction at the request boundary", () => {
  it.each([
    ["stops after the settled tool round", { declined: false, safe: true, folded: false }, 1],
    [
      "stops after the settled tool round when the engine folds it into a summary",
      { declined: false, safe: true, folded: true },
      1,
    ],
    [
      "sends the request once requests are declined",
      { declined: true, safe: false, folded: false },
      2,
    ],
    [
      "sends the request while a tool batch is unsettled",
      { declined: false, safe: false, folded: false },
      2,
    ],
  ] as const)("%s", async (_name, { declined, safe, folded }, sent) => {
    const manager = SessionManager.inMemory();
    manager.appendMessage({ role: "user", content: "remember copper", timestamp: 1 });
    manager.appendMessage(createAssistant(model, [{ type: "text", text: "noted" }], "stop", 10));
    const onRequested = vi.fn();
    const f = await fixture({
      history: manager,
      compactBeforeRequest: (session) => {
        const boundary = createEngineRequestedCompactionBoundary({
          session,
          runId: "engine-run",
          contextTokenBudget: 8_000,
          isToolBoundarySafe: () => safe || declined,
          compactionRequested: () => true,
          onRequested,
        });
        return folded
          ? (streamFn, activeModel, context) =>
              boundary(streamFn, activeModel, {
                ...context,
                messages: [{ role: "user", content: "folded summary", timestamp: 2 }],
              })
          : boundary;
      },
    });
    if (declined) {
      declineEngineCompaction("engine-run");
    }
    replies = ["tool", "done"];
    await f.submit();
    expect(requests).toHaveLength(sent);
    expect(requests.some(isSummaryRequest)).toBe(false);
    expect(onRequested).toHaveBeenCalledTimes(sent === 1 ? 1 : 0);
    expect(completedCompactions(f.events)).toHaveLength(0);
    const messages = manager.buildSessionContext().messages;
    expect(
      messages.filter(
        (message) =>
          message.role === "assistant" &&
          message.content.some((block) => block.type === "toolCall"),
      ),
    ).toHaveLength(1);
    expect(messages.filter((message) => message.role === "toolResult")).toHaveLength(1);
  });
});

describe("context engine view admission", () => {
  it.each([
    ["sends a view over the reserve that still fits the window", 30_000, 1],
    ["refuses a view over the window", 33_000, 0],
  ] as const)("%s", async (_name, viewTokens, sent) => {
    const manager = SessionManager.inMemory();
    const f = await fixture({
      history: manager,
      compactBeforeRequest: (session) => {
        const boundary = createEngineRequestedCompactionBoundary({
          session,
          runId: "engine-view-run",
          contextTokenBudget: 8_000,
          isToolBoundarySafe: () => true,
          compactionRequested: () => false,
          onRequested: () => {},
        });
        return (streamFn, activeModel, context, options, requestAnchor, fixedTokenPressure) =>
          boundary(
            streamFn,
            activeModel,
            {
              ...context,
              messages: [
                { role: "user", content: "x".repeat(viewTokens * 4), timestamp: 1 },
                ...context.messages,
              ],
            },
            options,
            requestAnchor,
            fixedTokenPressure,
          );
      },
    });
    replies = ["done"];
    await f.submit();
    expect(requests).toHaveLength(sent);
    const failed = f.session.messages.findLast((message) => message.role === "assistant");
    const error = failed?.stopReason === "error" ? failed.errorMessage : undefined;
    expect(error).toEqual(
      sent ? undefined : expect.stringMatching(/prompt is too long: \d+ tokens > 32000 maximum/),
    );
    if (error) {
      expect(isLikelyContextOverflowError(error)).toBe(true);
      expect(isCompactionFailureError(error)).toBe(false);
      expect(extractObservedOverflowTokenCount(error)).toBeGreaterThan(32_000);
      expect(extractObservedOverflowContextWindow(error)).toBeUndefined();
    }
  });
});

describe("stored provider compaction checkpoints", () => {
  const ciphertext =
    "gAAAAABpQnQrXzzZqcAfo3unbAY-ku84xgsvB0fpLkbDvSh3WS5qzfSCmcgwr8_abcdefghijvK2RyV2GQ4ohzcfYwhRwTvY76TvR7Tvr_";
  const serverSummary = "SERVER-SIDE-SUMMARY-SENTINEL";
  const legacySignature = "RETIRED-COMPACTION-SIGNATURE";
  const legacyTool = "retired_compaction_tool";
  const openAIModel = {
    id: "gpt-5.4",
    name: "GPT-5.4",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://responses.example.test/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_000,
    maxTokens: 512,
  } satisfies Model<"openai-responses">;

  it("sends an embedded cold checkpoint through the direct OpenAI Responses endpoint", async () => {
    const activeModel = { ...openAIModel, baseUrl: "https://api.openai.com/v1" };
    const history = SessionManager.inMemory();
    await appendHistory(
      history,
      createAssistant(activeModel, "Old detail. ".repeat(3_500), "stop", 7_000),
    );
    const f = await fixture({ model: activeModel, history, projectedHistory: true });
    replies = ["summary"];

    await f.submit("recall it");

    expect(requestUrls).toEqual(["https://api.openai.com/v1/responses"]);
    expect(requests.map(isSummaryRequest)).toEqual([true]);
    const request = expectDefined(requests[0], "direct Responses checkpoint");
    expect(request).not.toHaveProperty("context_management");
    expect(request.input).not.toContainEqual(expect.objectContaining({ type: "compaction" }));
    expect(completedCompactions(f.events)).toHaveLength(1);
    expect(
      f.sessionManager.getEntries().findLast((entry) => entry.type === "compaction"),
    ).toMatchObject({ summary: expect.stringContaining("Keep the codeword copper") });
  });

  const route = (activeModel: Model) => ({
    v: 1 as const,
    provider: activeModel.provider,
    api: activeModel.api,
    model: activeModel.id,
    baseUrlHash: "ozhevd1smnk8s",
  });
  const cases: Array<[string, Model, Record<string, unknown>]> = [
    [
      "OpenAI Responses V2 checkpoint",
      openAIModel,
      {
        ...route(openAIModel),
        type: "openai-responses-retained-compaction",
        id: "cmp_1",
        data: ciphertext,
        compactedWindow: {
          state: "ready",
          output: JSON.stringify([
            {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "remember copper" }],
            },
            { type: "compaction", id: "cmp_1", encrypted_content: ciphertext },
          ]),
        },
      },
    ],
    [
      "Anthropic compaction block",
      model,
      {
        ...route(model),
        type: "anthropic-compaction",
        data: serverSummary,
        encryptedContent: ciphertext,
        signature: legacySignature,
        tool_changes: [
          { type: "tool_removal", tool: { type: "tool_reference", name: legacyTool } },
        ],
        replayIndex: 0,
      },
    ],
  ];

  async function storedSession(
    activeModel: Model,
    replay: Record<string, unknown>,
    detail: string,
  ) {
    const manager = SessionManager.inMemory();
    await manager.appendMessageAsync({ role: "user", content: "remember copper", timestamp: 1 });
    await manager.appendMessageAsync({
      ...createAssistant(activeModel, detail, "stop", 7_000),
      providerReplay: replay as unknown as ProviderReplayState,
    });
    return await fixture({ history: manager, model: activeModel });
  }

  function expectNoCheckpoint() {
    const sent = JSON.stringify(requests);
    expect(sent).not.toContain(ciphertext);
    expect(sent).not.toContain(serverSummary);
    expect(sent).not.toContain(legacySignature);
    expect(sent).not.toContain(legacyTool);
    expect(sent).not.toContain('"tool_changes"');
    expect(sent).not.toContain('"type":"compaction"');
  }

  it.each(cases)("sends the visible history without the %s", async (_name, activeModel, replay) => {
    const f = await storedSession(activeModel, replay, "Old detail.");
    await f.submit("recall it");

    expect(requests.map(isSummaryRequest)).toEqual([false]);
    expect(JSON.stringify(requests[0])).toContain("Old detail.");
    expectNoCheckpoint();
    expect(completedCompactions(f.events)).toEqual([]);
  });

  it.each(cases)(
    "compacts cold before sending when history with the %s exceeds the window",
    async (_name, activeModel, replay) => {
      replies = ["summary"];
      const f = await storedSession(activeModel, replay, "Old detail. ".repeat(12_000));
      await f.submit("recall it");

      expect(requests.map(isSummaryRequest)).toEqual([true]);
      expectNoCheckpoint();
      expect(completedCompactions(f.events)).toHaveLength(1);
      expect(
        f.sessionManager.getEntries().findLast((entry) => entry.type === "compaction"),
      ).toMatchObject({ summary: expect.stringContaining("Keep the codeword copper") });
    },
  );

  it.each(cases)(
    "compacts through the single path when history with the %s exceeds the budget",
    async (_name, activeModel, replay) => {
      replies = ["summary"];
      const f = await storedSession(activeModel, replay, "Old detail. ".repeat(3_500));
      await f.submit("recall it");

      expect(isSummaryRequest(requests[0]!)).toBe(true);
      expectNoCheckpoint();
      expect(completedCompactions(f.events)).toHaveLength(1);
      expect(
        f.sessionManager.getEntries().findLast((entry) => entry.type === "compaction"),
      ).toMatchObject({ summary: expect.stringContaining("Keep the codeword copper") });
    },
  );
});
