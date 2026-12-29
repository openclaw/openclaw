import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProgressCardPutResult } from "../../../../packages/gateway-protocol/src/index.js";
import type { Context, Model } from "../../../llm/types.js";
import { createHookRunner } from "../../../plugins/hooks.js";
import { createMockPluginRegistry } from "../../../plugins/hooks.test-helpers.js";
import { createReplyOperation, type ReplyOperation } from "../../../sessions/session-controller.js";
import { createOpenClawCodingToolsInternal } from "../../agent-tools.js";
import { createAgentToolResultMiddlewareRunner } from "../../harness/tool-result-middleware.js";
import { ConversationScribeWork } from "../../knowledge-conversation-scribe.js";
import { conversationReadActivity, learningProgress } from "../../knowledge-scribe-scope.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { snapshotToolSearchTargetTranscriptResult } from "../../tool-search-transcript.js";
import * as gatewayTool from "../../tools/in-process-gateway.js";
import { createProgressCardTool } from "../../tools/progress-card-tool.js";
import { clearTestEmbeddedRun as clearActiveEmbeddedRun } from "../runs.test-support.js";
import { prepareCatalogExecutor } from "./attempt-stream-prepare.test-support.js";
import { buildEmbeddedRunPayloads } from "./payloads.js";
import type { EmbeddedRunCompletionCheck } from "./terminal-retry-state.js";

registerAgentSessionLoopTestLifecycle();
const streams: ReturnType<typeof prepareCatalogExecutor>[] = [];
let replyOperation: ReplyOperation;
beforeEach(() => {
  replyOperation = createReplyOperation({
    sessionId: "session-output-schema",
    sessionKey: "agent:main:main",
    resetTriggered: false,
  });
});
afterEach(() => {
  for (const stream of streams.splice(0)) {
    stream.subscription.unsubscribe();
    clearActiveEmbeddedRun("session-output-schema", stream.queueHandle, "agent:main:main");
  }
  replyOperation.complete();
  vi.restoreAllMocks();
});

function respond(...args: Parameters<typeof createAssistant>) {
  return createAssistantResultStream(createAssistant(...args));
}
type Turn = (model: Model, context: Context, request: number) => ReturnType<typeof respond>;
type ScriptedTurn = string | ReturnType<typeof toolCall>[] | Turn;
function mockTurns(...turns: [ScriptedTurn, ...ScriptedTurn[]]) {
  let requests = 0;
  streamMocks.streamSimple.mockImplementation((model, context) => {
    const turn = turns[Math.min(requests++, turns.length - 1)]!;
    return typeof turn === "function"
      ? turn(model, context, requests)
      : respond(model, turn, typeof turn === "string" ? "stop" : "toolUse");
  });
  return () => requests;
}
function toolCall(id: string, name: string, args: Record<string, unknown> = {}) {
  return { type: "toolCall" as const, id, name, arguments: args };
}
function cardWith(
  steps: NonNullable<ProgressCardPutResult["card"]>["steps"],
): ProgressCardPutResult {
  return { card: { sessionKey: "agent:main:main", steps, revision: 1, updatedAt: 1 } };
}

function prepare(options: Parameters<typeof prepareCatalogExecutor>[0]) {
  const prepared = prepareCatalogExecutor({ replyOperation, ...options });
  streams.push(prepared);
  return prepared;
}

function payloadsFor({ subscription }: ReturnType<typeof prepareCatalogExecutor>) {
  const assistant = subscription.getCurrentAttemptAssistant();
  return buildEmbeddedRunPayloads({
    assistantTexts: subscription.assistantTexts,
    answerSegments: subscription.answerSegments,
    lastAssistant: assistant,
    currentAssistant: assistant ?? null,
    sessionKey: "agent:main:main",
  });
}

it.each([
  { nested: false, nonStreamedMedia: false },
  { nested: true, nonStreamedMedia: false },
  { nested: false, nonStreamedMedia: true },
])(
  "ends the turn with its answer and reports the unfinished plan (nested=$nested, nonStreamedMedia=$nonStreamedMedia)",
  async ({ nested, nonStreamedMedia }) => {
    const completionCheck = { unfinishedPlan: false };
    const plan = [
      { step: "Inspect", status: "completed" as const },
      { step: "Publish repair", status: "completed" as const },
      { step: "Repair remaining failure", status: "pending" as const },
    ];
    using gatewayCall = vi
      .spyOn(gatewayTool, "callInProcessGatewayTool")
      .mockResolvedValue(cardWith(plan));
    const progress = createOpenClawCodingToolsInternal({
      agentId: "main",
      sessionKey: "agent:main:main",
      config: {
        plugins: { enabled: false },
        tools: { allow: ["progress_card"], toolSearch: false },
      },
      onProgressCardPlanSaved: (unfinished) => {
        completionCheck.unfinishedPlan = unfinished;
      },
    }).find((tool) => tool.name === "progress_card");
    if (!progress) {
      throw new Error("The registered progress-card tool is missing");
    }
    const mediaUrl = "/tmp/completion-repair.ogg";
    const attachment = { path: mediaUrl, mimeType: "audio/ogg", name: "repair.ogg" };
    const media = {
      mediaUrls: [mediaUrl],
      attachments: [attachment],
      audioAsVoice: true,
      trustedLocalMedia: true,
    };
    const repair = vi.fn(async (id: string) => ({
      content: [{ type: "text" as const, text: "Repaired" }],
      details: {
        receipt: id,
        ...(nonStreamedMedia && id === "first-repair" ? { media } : {}),
      },
    }));
    const { session } = await createTestSession({
      customTools: [
        {
          ...progress,
          name: nested ? "exec" : progress.name,
          execute: (id, args, signal, update) =>
            nested
              ? prepared.toolSearchCatalogExecutor({
                  tool: progress,
                  toolName: progress.name,
                  toolId: "openclaw:core:progress_card",
                  toolCallId: "nested-plan",
                  parentToolCallId: id,
                  source: "openclaw",
                  sourceName: "core",
                  input: args,
                  signal,
                  onUpdate: update,
                  acceptResultBeforeProjection: async (result) => structuredClone(result),
                })
              : progress.execute(id, args, signal, update),
        },
        { ...createStubTool("repair"), execute: repair },
      ],
    });
    const events: Array<{ stream: string; data: Record<string, unknown> }> = [];
    const prepared = prepare({
      activeSession: session,
      attempt: { completionCheck },
      onAgentEvent: (event) => events.push(event),
      streamReplies: !nonStreamedMedia,
      trustedLocalMediaToolNames: new Set(["repair"]),
    });
    const requests = mockTurns(
      [
        toolCall("first-repair", "repair"),
        toolCall("save-plan", nested ? "exec" : "progress_card", { plan }),
      ],
      "Stopped: one repair remains.",
      "Both repairs verified.",
    );

    await session.prompt("Repair both failures and verify them.");
    await prepared.subscription.waitForPendingEvents();

    expect(requests()).toBe(2);
    expect(repair.mock.calls.map(([id]) => id)).toEqual(["first-repair"]);
    expect(gatewayCall).toHaveBeenCalledOnce();
    expect(completionCheck.unfinishedPlan).toBe(true);
    expect(session.messages.filter((message) => message.role === "custom")).toHaveLength(0);
    expect(
      events.filter((event) => event.stream === "lifecycle" && event.data.phase === "end"),
    ).toHaveLength(1);
    expect(payloadsFor(prepared).map((payload) => payload.text)).toEqual([
      "Stopped: one repair remains.",
    ]);
    if (nonStreamedMedia) {
      expect(prepared.subscription.getPendingToolMediaReply()).toMatchObject({
        mediaUrls: [mediaUrl],
      });
    }
  },
);

it("does not report an unfinished plan after a plugin finalizes the turn", async () => {
  const completionCheck = { unfinishedPlan: false };
  const plan = [{ step: "Remaining repair", status: "pending" as const }];
  vi.spyOn(gatewayTool, "callInProcessGatewayTool").mockResolvedValue(cardWith(plan));
  const onFinalize = vi.fn(async () => ({ action: "finalize" as const }));
  const hookRunner = createHookRunner(
    createMockPluginRegistry([{ hookName: "before_agent_finalize", handler: onFinalize }]),
  );
  const progress = createProgressCardTool({
    agentSessionKey: "agent:main:main",
    onPlanSaved: (unfinished) => {
      completionCheck.unfinishedPlan = unfinished;
    },
  });
  const { session } = await createTestSession({ customTools: [progress] });
  const prepared = prepare({
    activeSession: session,
    hookRunner,
    attempt: {
      completionCheck,
      provider: testModel.provider,
      modelId: testModel.id,
      model: testModel,
    },
  });
  mockTurns([toolCall("save", "progress_card", { plan })], "The plugin stopped this work.");

  await session.prompt("Repair the remaining failure.");
  await prepared.subscription.waitForPendingEvents();

  expect(onFinalize).toHaveBeenCalledOnce();
  expect(completionCheck.unfinishedPlan).toBe(false);
});

it("ends a one-shot CLI turn that saved an unfinished plan without a hidden recheck", async () => {
  const completionCheck = { unfinishedPlan: false };
  const plan = [{ step: "Remaining repair", status: "pending" as const }];
  vi.spyOn(gatewayTool, "callInProcessGatewayTool").mockResolvedValue(cardWith(plan));
  const progress = createProgressCardTool({
    agentSessionKey: "agent:main:main",
    onPlanSaved: (unfinished) => {
      completionCheck.unfinishedPlan = unfinished;
    },
  });
  const { session } = await createTestSession({ customTools: [progress] });
  const prepared = prepare({
    activeSession: session,
    attempt: {
      completionCheck,
      oneShotCliRun: true,
      terminalReplyExpectation: "result-required",
    },
  });
  const requests = mockTurns([toolCall("save", "progress_card", { plan })], "");

  await session.prompt("Repair the remaining failure.");
  await prepared.subscription.waitForPendingEvents();

  expect(requests()).toBe(2);
  expect(completionCheck.unfinishedPlan).toBe(true);
  expect(session.messages.filter((message) => message.role === "custom")).toHaveLength(0);
});

it("delivers a channel tool turn's final answer once", async () => {
  const repair = vi.fn(async (_id: string) => ({
    content: [{ type: "text" as const, text: "ok" }],
    details: {},
  }));
  const { session } = await createTestSession({
    customTools: [{ ...createStubTool("repair"), execute: repair }],
  });
  const prepared = prepare({
    activeSession: session,
    attempt: {
      completionCheck: { unfinishedPlan: false },
      currentInboundEventKind: "user_request",
    },
    streamReplies: false,
  });
  const requests = mockTurns(
    [toolCall("first", "repair")],
    "Fixed the failing check.",
    "Also looked at the build cache; nothing else to do.",
  );
  await session.prompt("Fix the failing check.");
  await prepared.subscription.waitForPendingEvents();
  expect(requests()).toBe(2);
  expect(repair.mock.calls.map(([id]) => id)).toEqual(["first"]);
  expect(payloadsFor(prepared).map((p) => p.text)).toEqual(["Fixed the failing check."]);
});

it("ends a parent turn after a child settles at its reply", async () => {
  const { session } = await createTestSession();
  const prepared = prepare({
    activeSession: session,
    attempt: {
      completionCheck: { unfinishedPlan: false },
      inputProvenance: { kind: "inter_session", sourceTool: "subagent_settle" },
      terminalReplyExpectation: "optional",
      silentExpected: true,
    },
    streamReplies: false,
  });
  const requests = mockTurns(
    "The child finished: both checks pass.",
    "Also re-checked the deployment; nothing else to do.",
  );
  await session.prompt("Child completion: both checks pass.");
  await prepared.subscription.waitForPendingEvents();
  expect(requests()).toBe(1);
  expect(
    session.messages.filter(
      (message) =>
        message.role === "custom" && message.customType === "openclaw.plan-completion-check",
    ),
  ).toHaveLength(0);
  expect(payloadsFor(prepared).map((p) => p.text)).toEqual([
    "The child finished: both checks pass.",
  ]);
});

it("tracks scheduled conversation checkpoints without continuing an optional reply", async () => {
  const key = "agent:main:source";
  const prompt = "- Conversations: active only, from any time.\nUse knowledge_plan_conversations.";
  const completionCheck: EmbeddedRunCompletionCheck = { unfinishedPlan: false };
  const tool = (name: string, details: Record<string, unknown>) => ({
    ...createStubTool(name),
    execute: async () => ({
      content: [{ type: "text" as const, text: JSON.stringify(details) }],
      details,
    }),
  });
  const { session } = await createTestSession({
    customTools: [
      tool("sessions_list", { sessions: [{ key, updatedAt: 2000 }], hasMore: false }),
      tool("knowledge_plan_conversations", {
        pending: [key],
        covered: [],
        previousCursors: [{ sessionKey: key, through: 500 }],
      }),
      tool("sessions_history", {
        sessionKey: key,
        offset: 0,
        messages: [{ timestamp: 1000 }],
        hasMore: false,
      }),
    ],
  });
  const prepared = prepare({
    activeSession: session,
    attempt: {
      prompt,
      completionCheck,
      terminalReplyExpectation: "optional",
      toolBindings: { knowledge_scribe: "conversations" },
    },
  });
  const requests = mockTurns(
    [toolCall("list", "sessions_list")],
    [toolCall("plan", "knowledge_plan_conversations")],
    [toolCall("read", "sessions_history")],
    "Scribe status: done",
  );
  await session.prompt(prompt);
  await prepared.subscription.waitForPendingEvents();
  expect(completionCheck.conversationScribe?.historyAfter(key)).toBe(500);
  expect(completionCheck.conversationScribe?.publicationWindow(key, 1000)).toBe(2000);
  expect(requests()).toBe(4);
});

it.each(["missing", "incomplete"])("finishes readable work after a %s source", async (kind) => {
  const sessionKey = replyOperation.key;
  const remaining = "agent:main:remaining";
  const missing = "agent:main:cron:removed";
  const previous = { key: "agent:main:already-learned", updatedAt: Date.now() };
  const result = (details: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: JSON.stringify(details) }],
    details,
  });
  const history = vi.fn(async (_id: string, args: { sessionKey: string }) =>
    args.sessionKey === missing
      ? result(
          kind === "missing"
            ? { status: "error", error: "No session found: " + missing }
            : {
                sessionKey: missing,
                offset: 0,
                hasMore: false,
                messages: [{ timestamp: 1, content: "clipped" }],
                truncated: true,
                contentTruncated: true,
              },
        )
      : result({
          sessionKey: remaining,
          offset: 0,
          messages: [{ timestamp: 1234, content: "A source decision." }],
          hasMore: false,
        }),
  );
  const publish = vi.fn(async () =>
    result({
      state: "published",
      sessionKey: remaining,
      through: 1234,
      items: [{ key: "checkpoint" }, { key: "lesson0" }],
    }),
  );
  const { session } = await createTestSession({
    customTools: [
      {
        ...createStubTool("sessions_list"),
        execute: async () =>
          result({
            sessions: [
              { key: "agent:main:old", updatedAt: Date.now() - 90 * 86_400_000 },
              previous,
              { key: missing, updatedAt: Date.now() },
              { key: remaining, updatedAt: Date.now() },
            ],
            hasMore: false,
          }),
      },
      {
        ...createStubTool("knowledge_plan_conversations"),
        execute: async () =>
          result({
            pending: [missing, remaining],
            covered: [
              {
                sessionKey: previous.key,
                updatedAt: previous.updatedAt,
                through: previous.updatedAt - 46,
              },
            ],
          }),
      },
      {
        ...createStubTool("sessions_history"),
        parameters: Type.Object({ sessionKey: Type.String() }),
        execute: history,
      },
      { ...createStubTool("knowledge_finish_conversation"), execute: publish },
    ],
  });
  const prompt =
    "- Conversations: active only, from the last 30 days.\nUse knowledge_plan_conversations and finish all pending sources.";
  const completionCheck = { unfinishedPlan: false };
  const prepared = prepare({
    activeSession: session,
    sessionKey,
    attempt: {
      runId: "knowledge:scribe:conversations:" + sessionKey + ":attempt",
      toolBindings: { knowledge_scribe: "conversations" },
      prompt,
      completionCheck,
    },
  });
  const premature =
    kind === "missing"
      ? "Scribe status: done — no further work"
      : "Scribe status: needs attention — incomplete source";
  const final =
    kind === "missing"
      ? "Scribe status: done — readable source checkpointed"
      : "Scribe status: needs attention — 1 learned, 1 incomplete";
  mockTurns(
    [toolCall("list", "sessions_list")],
    [toolCall("plan", "knowledge_plan_conversations")],
    [toolCall("missing", "sessions_history", { sessionKey: missing })],
    premature,
    premature,
    [toolCall("next", "sessions_history", { sessionKey: remaining })],
    premature,
    [toolCall("save", "knowledge_finish_conversation")],
    final,
  );
  await session.prompt(prompt);
  await prepared.subscription.waitForPendingEvents();
  expect(history.mock.calls.map(([, args]) => args.sessionKey)).toEqual([missing, remaining]);
  expect(publish).toHaveBeenCalledOnce();
  expect(payloadsFor(prepared).map((payload) => payload.text)).toEqual([final]);
});

it("isolates an unverifiable segment without blocking its sibling", () => {
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    "- Conversations: active only, from any time.\n- Each run: learn up to 8 pending conversations.\nUse knowledge_plan_conversations.",
  )!;
  const bad = "agent:main:bad",
    good = "agent:main:good";
  const observe = (name: string, details: object) => work.observe(name, { details }, false);
  observe("sessions_list", {
    sessions: [bad, good].map((key) => ({ key, updatedAt: 3000 })),
    hasMore: false,
  });
  const sources = work.inventory()!.sources;
  expect(work.resumeSegment(sources, bad, "A", 1000, "receipt", true)).toBe(true);
  observe("knowledge_plan_conversations", {
    pending: [bad, good],
    covered: [],
    coveredCount: 0,
    remaining: 0,
  });
  for (const sessionKey of [bad, good]) {
    const page = { sessionKey, offset: 0, hasMore: false, messages: [{ timestamp: 2000 }] };
    work.historyAfter(sessionKey, page);
    observe("sessions_history", page);
  }
  expect(() => work.publicationWindow(bad, 2000)).toThrow(/complete read/);
  expect(work.publicationWindow(good, 2000)).toBe(3000);
  observe("knowledge_finish_conversation", {
    sessionKey: good,
    through: 2000,
    state: "published",
    items: [{ key: "checkpoint" }],
  });
  expect(work.formatReport("Scribe status: on")).toContain("1 learned, 0 skipped, 1 incomplete");
});

it.each(["replay", "move", "retirement"])("uses the new plan after segment %s", (mode) => {
  const retired = mode === "retirement";
  const next = mode === "move" ? "B" : "A";
  const key = "agent:main:source";
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    "- Conversations: active only, from any time.\n- Each run: learn up to 8 pending conversations.\nUse knowledge_plan_conversations.",
  )!;
  const observe = (name: string, details: object) => work.observe(name, { details }, false);
  const plan = (updatedAt: number, forward?: string) => {
    observe("sessions_list", { sessions: [{ key, updatedAt }], hasMore: false });
    const inventory = work.inventory()!;
    if (forward) {
      expect(work.resumeSegment(inventory.sources, key, forward, 1000)).toBe(true);
    }
    observe("knowledge_plan_conversations", {
      pending: [key],
      covered: [],
      remaining: 0,
      coveredCount: 0,
    });
  };
  plan(2000, "A");
  const page = {
    sessionKey: key,
    offset: 0,
    hasMore: false,
    messages: retired ? [] : [{ timestamp: 1000 }],
    ...(retired ? { finishThrough: 1000 } : {}),
  };
  work.historyAfter(key, page);
  Object.assign(
    conversationReadActivity.get(page)!.segment!,
    retired ? { through: 1000, retire: true } : { next },
  );
  observe("sessions_history", page);
  expect(work.publicationWindow(key, 1000)).toMatchObject({ segment: { from: "A" } });
  observe("knowledge_finish_conversation", {
    sessionKey: key,
    through: 1000,
    state: "published",
    items: [{ key: "checkpoint" }],
    alreadyPublished: !retired,
    ...(mode === "move"
      ? { checkpointReceipt: { state: "published", items: [{ key: "checkpoint" }] } }
      : {}),
  });
  const progress = {};
  learningProgress.run(progress, () => work.formatReport("Scribe status: on"));
  expect(progress).toMatchObject(
    retired ? { advanced: true, remaining: 0 } : { advanced: mode === "move", remaining: 1 },
  );
  plan(3000, retired ? undefined : next);
  const tail = { sessionKey: key, offset: 0, hasMore: false, messages: [{ timestamp: 3000 }] };
  work.historyAfter(key, tail);
  expect(conversationReadActivity.get(tail)?.segment).toEqual(
    retired ? {} : { from: next, previous: 1000 },
  );
  observe("sessions_history", tail);
  if (retired) {
    expect(work.publicationWindow(key, 3000, true)).toBe(3000);
  }
  observe("knowledge_finish_conversation", {
    sessionKey: key,
    through: 3000,
    state: "published",
    items: [{ key: "checkpoint" }],
  });
  learningProgress.run(progress, () => work.formatReport("Scribe status: on"));
  expect(progress).toMatchObject({ advanced: true, remaining: 0 });
});

it("asks for the unread page on an early failure but preserves a real read error", () => {
  const key = "agent:main:source",
    missing = "agent:main:missing";
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    "- Conversations: active only, from any time.\n- Each run: learn up to 8 pending conversations.\nUse knowledge_plan_conversations.",
  )!;
  work.observe(
    "sessions_list",
    {
      details: {
        sessions: [
          { key, updatedAt: 2000 },
          { key: missing, updatedAt: 2000 },
        ],
        hasMore: false,
      },
    },
    false,
  );
  work.inventory();
  work.observe(
    "knowledge_plan_conversations",
    { details: { pending: [key, missing], covered: [], remaining: 0, coveredCount: 0 } },
    false,
  );
  work.observe(
    "sessions_history",
    { details: { status: "error", error: `No session found: ${missing}` } },
    true,
  );
  const details = {
    sessionKey: key,
    messages: [{ timestamp: 1000 }],
    offset: 0,
    hasMore: true,
    nextOffset: 95,
  };
  work.historyAfter(key, details);
  work.observe("sessions_history", { details }, false);
  expect(work.checkReply("Scribe status: failed")).toContain("offset 95");
  work.observe("sessions_history", { details: { status: "error" } }, true);
  expect(work.checkReply("Scribe status: failed")).toBeUndefined();
});

it("does not checkpoint a final history page reached across a gap", () => {
  const key = "agent:main:source";
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    "- Conversations: active only, from any time.\nUse knowledge_plan_conversations.",
  )!;
  const observe = (name: string, details: Record<string, unknown>) =>
    work.observe(name, { details }, false);
  observe("sessions_list", { sessions: [{ key, updatedAt: 1046 }], hasMore: false });
  observe("knowledge_plan_conversations", { pending: [key], covered: [] });
  const page = (offset: number, hasMore: boolean) =>
    observe("sessions_history", {
      sessionKey: key,
      messages: [{ timestamp: 1000 - offset }],
      offset,
      hasMore,
      nextOffset: offset + 1,
    });
  page(0, true);
  page(2, false);
  expect(() => work.publicationWindow(key, 1000)).toThrow("No complete read");
  page(1, false);
  expect(work.publicationWindow(key, 1000)).toBe(1046);
  observe("sessions_history", { sessionKey: key, offset: 0, windowReset: true, messages: [] });
  expect(() => work.publicationWindow(key, 1000)).toThrow("No complete read");
  expect(work.check()).toContain("offset 0");
  page(0, false);
  expect(work.publicationWindow(key, 1000)).toBe(1046);
});

it.each([false, true, "unstamped", "stale", "lost"])("slots: %s", async (emptyRefill) => {
  const empty = "agent:main:empty";
  const readable = "agent:main:readable";
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    "- Conversations: active only, from any time.\n- Each run: learn up to 2 pending conversations.\nUse knowledge_plan_conversations.",
  )!;
  const observe = (name: string, details: Record<string, unknown>) => {
    if (name === "sessions_history" && typeof details.sessionKey === "string") {
      work.historyAfter(details.sessionKey, details);
    }
    work.observe(name, { details }, false);
  };
  observe("sessions_list", {
    sessions: [
      { key: empty, updatedAt: 2000 },
      { key: readable, updatedAt: 3000 },
    ],
    hasMore: false,
  });
  work.inventory();
  observe("knowledge_plan_conversations", {
    remaining: 0,
    coveredCount: 0,
    pending: [empty, readable],
    covered: [],
    previousCursors: [{ sessionKey: empty, through: 500 }],
  });
  observe("sessions_history", {
    sessionKey: empty,
    messages: [],
    offset: 0,
    hasMore: true,
    nextOffset: 1,
  });
  observe("sessions_history", { sessionKey: empty, messages: [], offset: 1, hasMore: false });
  work.resumeAfterRefresh();
  work.inventory();
  work.observe("knowledge_plan_conversations", { details: { status: "error" } }, true);
  expect(work.formatReport("Scribe status: on — 0 remaining")).toContain("1 remaining");
  expect(work.check()).toContain(readable);
  observe("sessions_history", {
    sessionKey: readable,
    messages: [{ timestamp: 1234 }],
    offset: 0,
    hasMore: false,
  });
  expect(() => work.publicationWindow(empty, 500)).toThrow("No complete read");
  expect(() => work.publicationWindow(empty, 0)).toThrow("No complete read");
  expect(work.check()).toContain(readable);
  expect(work.publicationWindow(readable, 1234)).toBe(3000);
  const refresh = (updatedAt?: number) =>
    observe("sessions_list", {
      sessions: [
        { key: empty, updatedAt: 2000 },
        { key: readable, updatedAt },
      ],
      listOffset: 0,
      archived: false,
      fullInventory: true,
      hasMore: false,
    });
  refresh();
  expect(work.inventory()).toMatchObject({ outstanding: [], unavailable: 1 });
  expect(() => work.publicationWindow(readable, 1234)).toThrow("No complete read");
  refresh(3000);
  expect(work.inventory()?.outstanding).toEqual([readable]);
  observe("knowledge_plan_conversations", {
    pending: [readable],
    covered: [],
    coveredCount: 0,
    remaining: 0,
  });
  const receipt = {
    state: "published",
    sessionKey: readable,
    through: 1234,
    items: [{ key: "checkpoint" }],
  };
  observe("knowledge_finish_conversation", receipt);
  observe("knowledge_finish_conversation", { ...receipt, alreadyPublished: true });
  expect(work.check()).toBeUndefined();
  expect(work.failure).toBeUndefined();
  expect(
    work.formatReport("Scribe status: on — 91 learned, 92 skipped, 93 incomplete, 0 remaining"),
  ).toBe("Scribe status: on — 1 learned, 1 skipped, 0 incomplete, 0 remaining");
  observe("sessions_list", { sessions: [{ key: readable, updatedAt: 4000 }], hasMore: false });
  expect(work.inventory()?.sources).toEqual([{ sessionKey: readable, updatedAt: 4000 }]);
  observe("knowledge_plan_conversations", {
    pending: [readable],
    covered: [],
    remaining: 0,
    coveredCount: 0,
  });
  expect(work.formatReport("Scribe status: on")).toContain("1 remaining");
  expect(work.check()).toContain(readable);
  observe("sessions_history", {
    sessionKey: readable,
    offset: 0,
    messages: [],
    hasMore: true,
    nextOffset: 1,
  });
  expect(work.check()).toContain("offset 1");
  const listing = { fullInventory: true, archived: false, sessions: [] };
  observe("sessions_list", { ...listing, listOffset: 0, hasMore: true, nextOffset: 200 });
  expect(work.check()).toContain("offset 200");
  observe("sessions_list", { ...listing, listOffset: 200, hasMore: false });
  expect(work.inventory()).toMatchObject({ outstanding: [], sources: [] });
  const repeated = { ...listing, sessions: [{ key: empty, updatedAt: 2000 }] };
  observe("sessions_list", { ...repeated, listOffset: 0, hasMore: true, nextOffset: 200 });
  observe("sessions_list", { ...repeated, listOffset: 200, hasMore: false });
  const finish = () => {
    expect(work.inventory()).toMatchObject({ sources: [], outstanding: [] });
    observe("knowledge_plan_conversations", {
      pending: [],
      covered: [],
      coveredCount: 0,
      remaining: 0,
    });
    expect(work.check()).toBeUndefined();
  };
  finish();
  expect(work.formatReport("Scribe status: on")).toContain("remaining unknown");
  observe("sessions_list", { ...listing, listOffset: 0, hasMore: false });
  finish();
  expect(work.formatReport("Scribe status: on")).toContain("0 remaining");

  const replacement = "agent:main:replacement";
  const refill = (keys: string[], updatedAt = 5000) => {
    const sessions = keys.map((key) => ({ key, updatedAt }));
    observe("sessions_list", { ...listing, listOffset: 0, hasMore: false, sessions });
    const batch = work.inventory();
    observe("knowledge_plan_conversations", {
      pending: [replacement],
      covered: [],
      remaining: 0,
      coveredCount: 0,
    });
    return batch;
  };
  refill([replacement]);
  const unstamped = {
    sessionKey: readable,
    offset: 0,
    messages: [{ timestamp: 4900 }],
    hasMore: false,
  };
  work.historyAfter(readable, unstamped);
  expect(refill([readable, replacement])).toMatchObject({
    outstanding: [replacement],
    batchLimit: 0,
  });
  expect(work.check()).toContain(replacement);
  observe("sessions_history", {
    sessionKey: replacement,
    offset: 0,
    messages: emptyRefill ? [] : [{ timestamp: 1234 }],
    hasMore: false,
  });
  if (emptyRefill) {
    expect(work.check()).toContain(`"${readable}" with offset 0`);
    if (emptyRefill === "unstamped" || emptyRefill === "lost") {
      const details = emptyRefill === "lost" ? { ...unstamped } : unstamped;
      work.observe(
        "sessions_history",
        snapshotToolSearchTargetTranscriptResult({ content: [], details }),
        false,
      );
      expect(() => work.publicationWindow(readable, 4900)).toThrow("No complete read");
      return;
    }
    const page = { ...unstamped };
    const continuation = { ...page, offset: 1, messages: [{ timestamp: 3000 }] };
    work.historyAfter(readable, continuation);
    refresh(5500);
    work.inventory();
    work.historyAfter(readable, page);
    if (emptyRefill === "stale") {
      Object.assign(page, { hasMore: true, nextOffset: 1 });
      work.observe("sessions_history", { details: page }, false);
      work.observe("sessions_history", { details: continuation }, false);
      expect(() => work.publicationWindow(readable, 4900)).toThrow("No complete read");
      return;
    }
    refresh(6000);
    const runner = createAgentToolResultMiddlewareRunner({ runtime: "openclaw" }, [
      ({ result }) => ({ result: structuredClone(result) }),
    ]);
    const copied = await runner.applyToolResultMiddleware({
      toolCallId: "history",
      toolName: "sessions_history",
      args: {},
      result: { content: [], details: page },
    });
    work.observe("sessions_history", snapshotToolSearchTargetTranscriptResult(copied), false);
    expect(work.publicationWindow(readable, 4900)).toBe(5500);
    refill([replacement], 7000);
    expect(work.inventory()?.outstanding).toEqual([replacement]);
    observe("knowledge_finish_conversation", { ...receipt, through: 4900 });
    expect(work.inventory()).toMatchObject({ outstanding: [], batchLimit: 0 });
    return;
  }
  observe("knowledge_finish_conversation", { ...receipt, sessionKey: replacement });
  expect(work.check()).toBeUndefined();
  expect(work.formatReport("Scribe status: on")).toContain("1 remaining");
});

it("does not skip a terminal empty page after readable messages", () => {
  const key = "agent:main:source";
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    "- Conversations: active only, from any time.\nUse knowledge_plan_conversations.",
  )!;
  const observe = (name: string, details: Record<string, unknown>) =>
    work.observe(name, { details }, false);
  observe("sessions_list", { sessions: [{ key, updatedAt: 2000 }], hasMore: false });
  observe("knowledge_plan_conversations", { pending: [key], covered: [] });
  observe("sessions_history", {
    sessionKey: key,
    messages: [{ timestamp: 1000 }],
    offset: 0,
    hasMore: true,
    nextOffset: 1,
  });
  observe("sessions_history", { sessionKey: key, messages: [], offset: 1, hasMore: false });
  expect(work.publicationWindow(key, 1000)).toBe(2000);
  expect(work.check()).toContain("knowledge_finish_conversation");
});

it("rejects repeated Scribe success with an unread planned source", async () => {
  const key = "agent:main:unfinished";
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    "- Conversations: active only, from any time.\nUse knowledge_plan_conversations.",
  )!;
  for (const nextOffset of [200, 400, 600]) {
    work.observe("sessions_list", { details: { sessions: [], hasMore: true, nextOffset } }, false);
    expect(work.check()).toContain(`offset ${nextOffset}`);
  }
  expect(work.failure).toBeUndefined();
  work.observe("sessions_list", { details: { sessions: [{ key }], hasMore: false } }, false);
  work.observe("knowledge_plan_conversations", { details: { pending: [key], covered: [] } }, false);
  const { session } = await createTestSession();
  const prepared = prepare({
    activeSession: session,
    attempt: {
      completionCheck: { unfinishedPlan: false, conversationScribe: work },
    },
  });
  const requests = mockTurns("Scribe status: done — nothing left");
  await session.prompt("Process every planned source.");
  await prepared.subscription.waitForPendingEvents();
  expect(requests()).toBe(3);
  expect(work.failure).toMatch(/^Scribe status: failed/);
  expect(prepared.getBeforeAgentFinalizeRevisionReason()).toBe(work.failure);
});
