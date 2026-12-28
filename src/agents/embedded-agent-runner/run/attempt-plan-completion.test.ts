import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProgressCardPutResult } from "../../../../packages/gateway-protocol/src/index.js";
import type { Context, Model } from "../../../llm/types.js";
import { createHookRunner } from "../../../plugins/hooks.js";
import { createMockPluginRegistry } from "../../../plugins/hooks.test-helpers.js";
import { createReplyOperation, type ReplyOperation } from "../../../sessions/session-controller.js";
import { createOpenClawCodingToolsInternal } from "../../agent-tools.js";
import { ConversationScribeWork } from "../../knowledge-conversation-scribe.js";
import { MemoryScribeWork } from "../../knowledge-memory-scribe.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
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
});

it("skips a complete empty source and still checkpoints the readable source", () => {
  const empty = "agent:main:empty";
  const readable = "agent:main:readable";
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    "- Conversations: active only, from any time.\nUse knowledge_plan_conversations.",
  )!;
  const observe = (name: string, details: Record<string, unknown>) =>
    work.observe(name, { details }, false);
  observe("sessions_list", {
    sessions: [
      { key: empty, updatedAt: 2000 },
      { key: readable, updatedAt: 3000 },
    ],
    hasMore: false,
  });
  observe("knowledge_plan_conversations", {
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
  observe("knowledge_finish_conversation", {
    state: "published",
    sessionKey: readable,
    through: 1234,
    items: [{ key: "checkpoint" }],
  });
  expect(work.check()).toBeUndefined();
  expect(work.failure).toBeUndefined();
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

it("returns the unread daily note to the same Memory scribe turn once", async () => {
  const work = new MemoryScribeWork(["daily-notes"]);
  const note = { path: "memory/2026-10-04.md", sha256: "a".repeat(64) };
  await work.observe({ files: [note], completed: [] }, undefined, [note.path], async () => [
    note.path,
  ]);
  const { session } = await createTestSession();
  const prepared = prepare({
    activeSession: session,
    attempt: { completionCheck: { unfinishedPlan: false, memoryScribe: work } },
  });
  const premature = work.formatReport("Scribe status: done")!;
  const requests = mockTurns(premature, (model, context) => {
    const followUp = JSON.stringify(context.messages.at(-1));
    expect(followUp).toContain(note.path);
    expect(followUp).toContain(note.sha256);
    return respond(model, premature);
  });
  await session.prompt("Import my daily notes.");
  await prepared.subscription.waitForPendingEvents();
  expect(requests()).toBe(2);
  expect(work.report()).toMatch(/^Scribe status: needs attention/);
});

it("continues a restarted Memory import after a premature plain-text final", async () => {
  const files = [
    "MEMORY.md",
    ...["01", "02", "03", "04-payment-processor", "05", "06"].map(
      (day) => `memory/2026-10-${day}.md`,
    ),
  ].map((path, i) => ({ path, sha256: String(i).repeat(64) }));
  const expected = files.map(({ path }) => path);
  const completed = expected.slice(0, 2);
  const work = new MemoryScribeWork(["memory-md", "daily-notes"]);
  await work.observe({ files, completed }, undefined, expected, async () => expected.slice(1));
  const { session } = await createTestSession();
  const prepared = prepare({
    activeSession: session,
    attempt: {
      trigger: "event",
      inputProvenance: { kind: "internal_system", sourceTool: "restart" },
      terminalReplyExpectation: "result-required",
      completionCheck: { unfinishedPlan: false, memoryScribe: work },
    },
  });
  const requests = mockTurns((model, context, request) => {
    const file = files[request + 1]!;
    if (request > 1) {
      expect(JSON.stringify(context.messages.at(-1))).toContain(file.path);
    }
    completed.push(file.path);
    void work.observe({ completed: [file.path] }, file);
    return respond(model, "I finished copying the memories.");
  });
  await session.prompt("Resume the Memory import.");
  await prepared.subscription.waitForPendingEvents();
  expect(completed).toEqual(expected);
  expect(requests()).toBe(5);
  expect(work.report()).toMatch(/^Scribe status: done/);
});

it("keeps explicit stops and limits plain restart corrections to one per pending action", async () => {
  const work = new MemoryScribeWork(["daily-notes"]);
  const files = ["01", "02"].map((day) => ({
    path: `memory/2026-10-${day}.md`,
    sha256: "a".repeat(64),
  }));
  await work.observe({ files, completed: [] });
  expect(work.continueIncomplete("Stopped.", true)).toBeUndefined();
  await work.observe({ completed: [files[0]!.path] }, files[0]);
  expect(work.continueIncomplete("Scribe status: failed", true)).toBeUndefined();
  expect(work.continueIncomplete("Scribe status: needs attention — stopped", true)).toBeUndefined();
  expect(work.continueIncomplete("Finished.")).toBeUndefined();
  expect(work.continueIncomplete("Finished.", true)).toContain(files[1]!.path);
  expect(work.continueIncomplete("Finished.", true)).toBeUndefined();
});
