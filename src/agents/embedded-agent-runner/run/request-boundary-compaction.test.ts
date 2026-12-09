import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import type { Model, ProviderReplayState, StreamFn } from "@openclaw/llm-core";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { Type } from "typebox";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureAiTransportHost, getAiTransportHost } from "../../../../packages/ai/src/host.js";
import { streamSimpleAnthropic } from "../../../../packages/ai/src/providers/anthropic.js";
import { createOpenAIResponsesTransportStreamFn } from "../../../../packages/ai/src/transports/openai-responses-client.js";
import { upsertSessionEntryCore } from "../../../config/sessions/session-accessor.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../../../config/sessions/session-message-rewrite.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../../config/sessions/session-transcript-anchor-read.js";
import * as transcriptAnchors from "../../../config/sessions/session-transcript-anchor-read.js";
import type { OpenClawConfig } from "../../../config/types.js";
import {
  createUserTurnTranscriptRecorder,
  type UserTurnTranscriptRecorder,
} from "../../../sessions/user-turn-transcript.js";
import { CONTEXT_OVERFLOW_ERROR_MESSAGE } from "../../../shared/assistant-error-format.js";
import { useSessionStoreTempDirs } from "../../../test-utils/session-state-cleanup.js";
import { clearBoundaryMaintenance, declineEngineCompaction } from "../../context-pressure.js";
import {
  extractObservedOverflowContextWindow,
  extractObservedOverflowTokenCount,
  isCompactionFailureError,
} from "../../embedded-agent-helpers/context-overflow-observation.js";
import { isLikelyContextOverflowError } from "../../failover/context-overflow.js";
import {
  promptCacheKeepWarmCandidateKey,
  promptCacheKeepWarmState,
} from "../../prompt-cache-keep-warm-candidates.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import {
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
import { sessionManagerReleaseTranscript } from "../../sessions/session-manager-core.js";
import { withSessionManagerWrite } from "../../sessions/session-manager-write-admission.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import { createToolResultPromptProjectionState } from "../session-prompt-state.js";
import { normalizeMessagesForLlmBoundary } from "./attempt-llm-boundary.js";
import { submitEmbeddedAttemptPrompt } from "./attempt-prompt-submit.js";
import {
  createEngineRequestedCompactionBoundary,
  createRequestBoundaryCompaction,
} from "./request-boundary-compaction.js";
import { buildRuntimeContextCustomMessage } from "./runtime-context-prompt.js";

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
// "tool-unless-none" calls a tool unless the request forbids tool calls; "hang" never answers;
// "slow-summary" and "slow-done" stream their text in `slowDeltas` deltas `slowGapMs` apart.
type Reply =
  | "summary"
  | "tool"
  | "length"
  | "done"
  | "summary+tool"
  | "tool-unless-none"
  | "hang"
  | "slow-summary"
  | "slow-done";
let requests: Payload[];
let replies: Reply[];
let slowGapMs: number;
let slowDeltas: number;

const anthropicEvents = (
  reply: Exclude<Reply, "tool-unless-none" | "hang" | "slow-summary" | "slow-done">,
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

// One assistant text output in OpenAI Responses stream form.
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
  replies = [];
  slowGapMs = 300;
  slowDeltas = 6;
  const captureFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const raw = Buffer.from(await request.arrayBuffer());
    const payload = JSON.parse(
      (request.headers.get("content-encoding") === "zstd"
        ? zstdDecompressSync(raw)
        : raw
      ).toString(),
    ) as Payload;
    requests.push(payload);
    const next = replies.shift() ?? "done";
    if (next === "hang") {
      return await new Promise<Response>(() => {});
    }
    if (next === "slow-summary" || next === "slow-done") {
      const summary = next === "slow-summary";
      const text = summary
        ? checkpointText({ Goal: "Keep the codeword copper." })
        : "No checkpoint sections here. ".repeat(10);
      const step = Math.ceil(text.length / slowDeltas);
      const events: Array<{ type: string }> = anthropicEvents(summary ? "summary" : "done");
      // The one text delta becomes `slowDeltas`.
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
            // Real time: the compaction timeout runs on the monotonic clock under real fetch
            // streaming, which fake timers do not drive.
            await new Promise((resolve) => {
              setTimeout(resolve, slowGapMs);
            });
          }
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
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
});

const isSummaryRequest = (payload: Payload) =>
  JSON.stringify((payload.messages ?? payload.input)?.at(-1) ?? "").includes(
    CHECKPOINT_INSTRUCTION_MARKER,
  );

async function fixture(
  options: {
    boundary?: boolean;
    toolSafe?: boolean;
    engineRequest?: Parameters<typeof createRequestBoundaryCompaction>[0]["engineRequest"];
    compactBeforeRequest?: (
      session: AgentSession,
    ) => Parameters<typeof submitEmbeddedAttemptPrompt>[0]["compactBeforeRequest"];
    history?: SessionManager;
    model?: Model;
    systemPrompt?: string;
    runtimeContext?: string;
    timeoutMs?: number;
    config?: OpenClawConfig;
    recorder?: UserTurnTranscriptRecorder;
    replayCurrentTranscript?: true;
  } = {},
) {
  const systemPrompt = options.systemPrompt ?? "stable system";
  const activeModel = options.model ?? model;
  const sessionManager = options.history ?? SessionManager.inMemory();
  if (!options.history) {
    sessionManager.appendMessage({ role: "user", content: "remember copper", timestamp: 1 });
    sessionManager.appendMessage(
      createAssistant(model, [{ type: "text", text: "Old detail. ".repeat(3_500) }], "stop", 7_000),
    );
  }
  const { session } = await createTestSession({
    model: activeModel,
    sessionManager,
    systemPrompt,
    settingsManager: SettingsManager.inMemory({
      compaction: { enabled: true, reserveTokens: 2_000, keepRecentTokens: 500 },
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
  const openAIStream = createOpenAIResponsesTransportStreamFn();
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
  const boundary = options.compactBeforeRequest
    ? options.compactBeforeRequest(session)
    : options.boundary === false
      ? undefined
      : createRequestBoundaryCompaction({
          session,
          engineRequest: options.engineRequest,
          contextTokenBudget: 8_000,
          reserveTokens: 2_000,
          isToolBoundarySafe: () => options.toolSafe ?? true,
          runId: "warm-run",
          timeoutMs: options.timeoutMs ?? 30_000,
          assertActive: () => {},
          withTranscriptWrite,
          onCompacted: () => {},
          hookContext: {
            sessionId: session.sessionId,
            sessionKey: "agent:main:main",
            sessionAgentId: "main",
            workspaceDir: "/tmp/warm-workspace",
          },
          postCompaction: {
            sessionKey: "agent:main:main",
            agentId: "main",
            sessionFile: "warm.sqlite",
            ...(options.config ? { config: options.config } : {}),
          },
        });
  const submit = (prompt = "current request") =>
    submitEmbeddedAttemptPrompt({
      attempt: {
        sessionId: session.sessionId,
        userTurnTranscriptRecorder: options.recorder,
        replayCurrentTranscript: options.replayCurrentTranscript,
      },
      activeSession: session,
      contextTokenBudget: 8_000,
      ...(boundary ? { compactBeforeRequest: boundary } : {}),
      images: [],
      modelPrompt: prompt,
      transcriptPrompt: prompt,
      onFinalPromptText: () => {},
      onModelRequest,
      persistToolResultProjections: async () => {},
      withTranscriptWrite,
      runtimeOnly: false,
      runtimeContextMessage: buildRuntimeContextCustomMessage(options.runtimeContext),
      systemPrompt,
      toolResultAggregateMaxChars: 80_000,
      toolResultMaxChars: 80_000,
      toolResultPromptProjectionState: createToolResultPromptProjectionState(),
      trajectoryRecorder: null,
      transcriptLeafId: sessionManager.getLeafId(),
      promptActiveSession: (text, promptOptions) => {
        const promptSession = () => session.prompt(text, promptOptions);
        return options.recorder?.withPendingInput
          ? options.recorder.withPendingInput(promptSession)
          : promptSession();
      },
    });
  const prepareRequest = async () => {
    if (!boundary) {
      throw new Error("Expected a request boundary");
    }
    return boundary(
      providerStream,
      activeModel,
      {
        systemPrompt,
        messages: await session.agent.convertToLlm(session.messages),
        tools: session.agent.state.tools,
      },
      {},
    );
  };
  return { session, sessionManager, events, onModelRequest, submit, prepareRequest };
}

const completedCompactions = (events: AgentSessionEvent[]) =>
  events.filter((event) => event.type === "compaction_end" && event.outcome.status === "completed");

describe("warm text compaction at the request boundary", () => {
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
    // An empty session has nothing to compact; the fitting request continues unchanged.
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
    // Reopen with a measured answer from after the checkpoint, not before it.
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
    // System, tools, every earlier message and its cache markers are unchanged. Anthropic keeps
    // tool_choice out of its cache key, so the summary forbids tool calls.
    const { messages: warmMessages, ...warmParams } = warm;
    const { messages: normalMessages, ...normalParams } = normal!;
    expect(warmParams).toEqual({ ...normalParams, tool_choice: { type: "none" } });
    expect(warmMessages.slice(0, -1)).toEqual(normalMessages);
    const appended = warmMessages.at(-1)!;
    expect(appended.role).toBe("user");
    expect(JSON.stringify(appended)).not.toContain("cache_control");
  });

  it("summarizes cold when the warm request cannot carry its output in the window", async () => {
    // The next request (~10.6k) fits the 12k window on its own, but not with 4k of output.
    replies = ["summary"];
    const f = await fixture({ model: { ...model, contextWindow: 12_000, maxTokens: 4_000 } });
    await f.submit();
    expect(requests.map(isSummaryRequest)).toEqual([true]);
    // The cold summary asks for its own output ceiling (80% of the 2k reserve).
    expect(requests[0]?.max_tokens).toBe(1_600);
    expect(completedCompactions(f.events)).toHaveLength(1);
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
    // The boundary owns internal hooks and post-compaction sync, as the reply-level path did.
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
    // One request covers the whole history; no turn-prefix section is generated.
    expect(compaction && "summary" in compaction ? compaction.summary : "").not.toContain(
      "Turn Context (split turn)",
    );

    // The run's retry rebuilds its request from this context: the summary, then the
    // kept tail with the pending request once and none of the summarized history.
    const retried = f.sessionManager
      .buildSessionContext()
      .messages.map((message) => JSON.stringify(message));
    expect(retried[0]).toContain("Keep the codeword copper");
    expect(retried.slice(1).filter((text) => text.includes("current request"))).toHaveLength(1);
    expect(retried.slice(1).join("\n")).not.toContain("remember copper");
  });

  it("compacts a split turn after the settled tool round switches to legacy", async () => {
    // The first request fits; its tool round pushes the next boundary over the trigger.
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

  it.each([false, true])(
    "defers once across rebuilt attempt boundaries (runtime carrier: %s)",
    async (carrier) => {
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
          runId: "pr205959-check-" + String(carrier),
          contextTokenBudget: 8_000,
          reserveTokens: 2_000,
          isToolBoundarySafe: () => true,
          timeoutMs: 30_000,
          assertActive: () => {},
          withTranscriptWrite: <T>(write: () => Promise<T>) => write(),
          onCompacted: () => {},
        })(
          f.session.agent.streamFn,
          model,
          { messages },
          { maxTokens: 512 },
          { requestIndex: 1, messageCount: messages.length, contextTokens: 6_988 },
        );
      };
      await expect(send()).resolves.toBeUndefined();
      expect(compact).not.toHaveBeenCalled();
      // A compaction that commits nothing continues the fitting request.
      await expect(send()).resolves.toBeUndefined();
      expect(compact).toHaveBeenCalledOnce();
    },
  );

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
    ).toEqual(["user", "assistant"]);
    expect(hookCalls).toEqual(["hooks:before"]);
  });

  it("abandons a cold summary request that never answers at the compaction timeout", async () => {
    // The warm reply is truncated, so the cold variant runs; its provider never answers.
    replies = ["length", "hang"];
    const f = await fixture({ timeoutMs: 1_000 });
    const before = f.sessionManager.getEntries().length;
    await f.submit();
    // Nothing is committed and the fitting turn is sent after the abandoned request.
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
    ).toEqual(["user", "assistant"]);
  });

  it("keeps a summary that streams past the compaction timeout while output arrives", async () => {
    // About 3 s of steady output against a 1 s silence timeout.
    replies = ["slow-summary"];
    const f = await fixture({ timeoutMs: 1_000 });
    await f.submit();
    // The warm summary is accepted: no cold retry, one committed compaction.
    expect(requests.map(isSummaryRequest)).toEqual([true]);
    expect(completedCompactions(f.events)).toHaveLength(1);
  });

  it("stops all summary attempts of one compaction at its shared ceiling", async () => {
    // Ceiling: ten 200 ms windows. Each reply streams steadily for about 1.75 s and lacks the
    // checkpoint sections, so the regeneration runs past the ceiling of the first request.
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
      firstKeptEntryId?: string;
      config?: OpenClawConfig;
      toolSafe?: boolean;
    } = {},
  ) {
    const { scope, manager } = await storedManager();
    await manager.appendMessageAsync({ role: "user", content: "remember copper", timestamp: 1 });
    // History above keepRecentTokens and below the threshold: only the held summary compacts.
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
    promptCacheKeepWarmState.held.set(idleKey, {
      source,
      route: { provider: model.provider, model: model.id },
      expiresAt: (options.endedAt ?? Date.now() - 6 * 60_000) + 5 * 60_000,
      // The summary response ended six minutes ago: a 5-minute cache is cold.
      endedAt: options.endedAt ?? Date.now() - 6 * 60_000,
      result: {
        summary: heldSummary,
        firstKeptEntryId: options.firstKeptEntryId ?? anchorId,
        tokensBefore: 150_000,
      },
    });
    return {
      scope,
      manager,
      ...(await fixture({
        history: manager,
        config: options.config ?? idleOn,
        toolSafe: options.toolSafe,
      })),
    };
  }

  it("commits a held summary on a cold return without a summary request", async () => {
    const f = await idleSession();
    await f.submit("what is the codeword?");
    // No provider request: the commit ends the attempt and the run retries from it.
    expect(requests).toHaveLength(0);
    expect(completedCompactions(f.events)).toHaveLength(1);
    expect(hookCalls).toEqual(["hooks:before", "post-compaction", "hooks:after"]);
    expect(f.manager.getEntries().findLast((entry) => entry.type === "compaction")).toMatchObject({
      summary: heldSummary,
    });
    const retried = f.manager.buildSessionContext().messages.map((m) => JSON.stringify(m));
    expect(retried[0]).toContain(heldSummary);
    expect(retried.slice(1).join("\n")).not.toContain("remember copper");
    expect(retried.filter((text) => text.includes("what is the codeword?"))).toHaveLength(1);
    expect(promptCacheKeepWarmState.held.has(idleKey)).toBe(false);
  });

  it("retains a prepared summary after an append failure and applies it on the next boundary", async () => {
    const f = await idleSession();
    const held = promptCacheKeepWarmState.held.get(idleKey);
    const append = vi
      .spyOn(f.manager, "appendCompactionAsync")
      .mockRejectedValueOnce(new Error("checkpoint acknowledgement failed"));

    await f.prepareRequest();

    expect(f.manager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(0);
    expect(promptCacheKeepWarmState.held.get(idleKey)).toBe(held);
    expect(requests).toHaveLength(0);

    await expect(f.prepareRequest()).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });

    expect(append).toHaveBeenCalledTimes(2);
    expect(f.manager.getEntries().filter((entry) => entry.type === "compaction")).toEqual([
      expect.objectContaining({ summary: heldSummary }),
    ]);
    expect(promptCacheKeepWarmState.held.has(idleKey)).toBe(false);
    expect(requests).toHaveLength(0);
  });

  it("keeps the summary and refuses another write when failure reconciliation cannot read history", async () => {
    const f = await idleSession();
    const held = promptCacheKeepWarmState.held.get(idleKey);
    const append = vi
      .spyOn(f.manager, "appendCompactionAsync")
      .mockRejectedValueOnce(new Error("checkpoint acknowledgement failed"));
    await f.prepareRequest();
    const reload = vi
      .spyOn(f.manager, "reloadPersistedTranscriptAsync")
      .mockRejectedValueOnce(new Error("history unavailable"));

    await expect(f.prepareRequest()).rejects.toThrow("history unavailable");

    expect(append).toHaveBeenCalledOnce();
    expect(promptCacheKeepWarmState.held.get(idleKey)).toBe(held);
    await expect(f.prepareRequest()).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });
    expect(reload).toHaveBeenCalledTimes(2);
    expect(f.manager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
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

    expect(append).toHaveBeenCalledOnce();
    expect(f.manager.getEntries().filter((entry) => entry.type === "compaction")).toEqual([
      expect.objectContaining({ summary: heldSummary }),
    ]);
    expect(promptCacheKeepWarmState.held.has(idleKey)).toBe(false);
    expect(requests).toHaveLength(0);
    const resumed = await fixture({
      history: await SessionManager.openAsync(f.scope),
      recorder,
      replayCurrentTranscript: true,
      config: idleOn,
    });
    await resumed.submit("what is the codeword?");
    expect(resumed.onModelRequest).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
    const sent = JSON.stringify(
      expectDefined(requests[0], "expected resumed provider request").messages,
    );
    expect(sent).toContain(heldSummary);
    expect(sent).toContain("noted");
    expect(sent.split("what is the codeword?")).toHaveLength(2);
    expect(sent).not.toContain("Old detail");
    expect(sent).not.toContain("remember copper");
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
            await manager.reloadPersistedTranscriptAsync();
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
          expect(promptCacheKeepWarmState.held.has(idleKey)).toBe(false);
        }
      } finally {
        lookup.mockRestore();
      }
    },
  );

  it.each(["warm", "profile", "disabled"] as const)(
    "does not read an anchor for an unattempted summary that is %s",
    async (change) => {
      const f = await idleSession(change === "warm" ? { endedAt: Date.now() } : {});
      if (change === "profile") {
        promptCacheKeepWarmState.held.get(idleKey)!.route.authProfileId = "other";
      }
      const resumed = await fixture({
        history: await SessionManager.openAsync(f.scope),
        config: change === "disabled" ? {} : idleOn,
      });
      const lookup = vi
        .spyOn(transcriptAnchors, "readActiveTranscriptEntryAnchorAsync")
        .mockRejectedValue(new Error("anchor reader unavailable"));
      try {
        await resumed.submit("what is the codeword?");
        expect(requests.map(isSummaryRequest)).toEqual([false]);
        expect(lookup).not.toHaveBeenCalled();
        expect(promptCacheKeepWarmState.held.has(idleKey)).toBe(false);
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
    const held = promptCacheKeepWarmState.held.get(idleKey)!;
    const replacement = { ...held, result: { ...held.result, summary: "Newer prepared summary." } };
    const appendCompaction = f.manager.appendCompactionAsync.bind(f.manager);
    vi.spyOn(f.manager, "appendCompactionAsync").mockImplementationOnce(async (...args) => {
      const id = await appendCompaction(...args);
      promptCacheKeepWarmState.held.set(idleKey, replacement);
      return id;
    });

    await expect(f.prepareRequest()).rejects.toMatchObject({
      name: "RequestBoundaryCompactedSignal",
    });

    expect(promptCacheKeepWarmState.held.get(idleKey)).toBe(replacement);
    expect(f.manager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
    expect(requests).toHaveLength(0);
  });

  it("discards a held summary while the cache is still warm", async () => {
    const f = await idleSession({ endedAt: Date.now() - 60_000 });
    await f.submit("what is the codeword?");
    expect(requests.map(isSummaryRequest)).toEqual([false]);
    expect(f.manager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
    expect(promptCacheKeepWarmState.held.has(idleKey)).toBe(false);
  });

  it.each([
    ["a reply after the summarized one", "reply"],
    ["a model change", "model_change"],
    ["another route", "route"],
    ["another credential profile", "profile"],
    ["kept history off the branch", "kept"],
    ["keep-warm was turned off", "off"],
    ["idle compaction was turned off", "idle-off"],
    ["the original generation was replaced", "generation"],
    ["another session reused the key", "sessionId"],
    ["another store reused the key", "storePath"],
    ["an unsafe tool boundary", "unsafe"],
  ] as const)("discards a held summary after %s", async (_name, change) => {
    const f = await idleSession({
      toolSafe: change !== "unsafe",
      ...(change === "kept" ? { firstKeptEntryId: "missing" } : {}),
      ...(change === "off"
        ? {
            config: {
              agents: { defaults: { promptCacheKeepWarm: false, compaction: { idle: true } } },
            },
          }
        : {}),
      ...(change === "idle-off" ? { config: {} } : {}),
    });
    if (change === "reply") {
      await f.manager.appendMessageAsync({ role: "user", content: "and now?", timestamp: 20 });
      await f.manager.appendMessageAsync(
        createAssistant(model, [{ type: "text", text: "still copper" }], "stop", 30),
      );
    } else if (change === "model_change") {
      await f.manager.appendModelChange(model.provider, "claude-other");
    } else if (change === "sessionId" || change === "storePath" || change === "generation") {
      const held = promptCacheKeepWarmState.held.get(idleKey)!;
      held.source = { ...held.source, [change]: "other" };
    } else if (change === "profile") {
      promptCacheKeepWarmState.held.get(idleKey)!.route.authProfileId = "other";
    } else if (change === "route") {
      promptCacheKeepWarmState.held.get(idleKey)!.route.model = "claude-other";
    }
    await f.submit("what is the codeword?");
    expect(requests.map(isSummaryRequest)).toEqual([false]);
    expect(f.manager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
    expect(promptCacheKeepWarmState.held.has(idleKey)).toBe(false);
  });

  it("keeps threshold compaction available when the held commit writes nothing", async () => {
    const { scope, manager } = await storedManager();
    await manager.appendMessageAsync({ role: "user", content: "remember copper", timestamp: 1 });
    const entryId = await manager.appendMessageAsync(
      createAssistant(model, [{ type: "text", text: "Old detail. ".repeat(3_500) }], "stop", 7_000),
    );
    const source = entryId && (await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId }));
    if (!source) {
      throw new Error("Missing idle source");
    }
    const f = await fixture({ history: manager, config: idleOn });
    promptCacheKeepWarmState.held.set(idleKey, {
      source,
      route: { provider: model.provider, model: model.id },
      expiresAt: Date.now() - 60_000,
      endedAt: Date.now() - 6 * 60_000,
      result: { summary: heldSummary, firstKeptEntryId: source.entryId, tokensBefore: 7_000 },
    });
    vi.spyOn(f.session, agentSessionRunWarmCompaction).mockResolvedValueOnce(undefined);
    replies = ["summary"];
    await f.submit();
    // The threshold path still sends its own summary and commits it.
    expect(requests.map(isSummaryRequest)).toEqual([true]);
    expect(completedCompactions(f.events)).toHaveLength(1);
  });
});

// Sessions written while provider server compaction existed keep its opaque checkpoints on
// assistant messages. Nothing replays them now: the next request is the visible transcript,
// and history over the window compacts through the single client path first.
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
        // A non-deferred engine view can replace the settled tool exchange with a summary.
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
    // The first request has no settled tool round yet; no summary or inflated request is sent.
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
    // The fixture window is 32,000 tokens.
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
        // The engine's assembled view, not the transcript, is what the provider receives.
        return (streamFn, activeModel, context, ...rest) =>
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
            ...rest,
          );
      },
    });
    replies = ["done"];
    await f.submit();
    expect(requests).toHaveLength(sent);
    // Overflow recovery reads the refusal from the failed model step.
    const failed = f.session.messages.findLast((message) => message.role === "assistant");
    const error = failed?.stopReason === "error" ? failed.errorMessage : undefined;
    expect(error).toEqual(
      sent ? undefined : expect.stringMatching(/prompt is too long: \d+ tokens > 32000 maximum/),
    );
    if (error) {
      // Recovery reads the refused size as an overflow and never records it as a serving window.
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
  const route = (activeModel: Model) => ({
    v: 1 as const,
    provider: activeModel.provider,
    api: activeModel.api,
    model: activeModel.id,
    baseUrlHash: "ozhevd1smnk8s",
  });
  // Rows written by older builds carry fields the current replay type no longer declares.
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

      // Only the checkpoint request is sent; the over-window request never leaves. The run
      // loop retries the attempt from the compacted transcript.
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
