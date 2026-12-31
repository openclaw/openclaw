import { createHook } from "node:async_hooks";
import { expectDefined } from "@openclaw/normalization-core";
import {
  createAssistantMessageEventStream,
  type Context,
  type Model,
} from "openclaw/plugin-sdk/llm";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import { steerActiveSessionWithOptionalDeliveryWait } from "../embedded-agent-runner/run/attempt-queue-message.js";
import { createStubTool } from "../test-helpers/agent-tool-stubs.js";
import { createZeroUsageFixture } from "../test-helpers/usage-fixtures.js";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../usage.js";
import { agentSessionAutomaticCompaction } from "./agent-session-compaction.js";
import {
  appendHistory,
  createAssistant,
  createAssistantResultStream,
  createAutoCompactionSettings,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import {
  createCompactionExtension,
  createResourceLoader,
} from "./agent-session-loop-resource-loader.test-support.js";
import type { AgentSessionEvent } from "./agent-session-types.js";
import { CHECKPOINT_INSTRUCTION_MARKER } from "./compaction/checkpoint.js";
import { checkpointText } from "./compaction/checkpoint.test-support.js";
import type {
  ExtensionAPI,
  ToolDefinition,
  TurnEndEvent,
  TurnStartEvent,
} from "./extensions/types.js";
import { sessionManagerOpenTranscriptCohort } from "./session-manager-core.js";
import { withTranscriptState } from "./session-manager-fixtures.test-support.js";
import { withSelectedTranscriptReader } from "./session-manager-reader.test-support.js";
import { SessionManager } from "./session-manager.js";
import { text as textContent } from "./session-message-fixtures.test-support.js";
import { getSteeringMessageIdentity } from "./steering-message-identity.js";

registerAgentSessionLoopTestLifecycle();
it("keeps writable originals for session_start after another writer switches branches", () =>
  withTranscriptState("original-view", async ({ scope }) => {
    const writer = await SessionManager.openAsync(scope);
    const root = expectDefined(
      await writer.appendMessageAsync(makeUserMessage("question", 1)),
      "root",
    );
    await writer.appendMessageAsync(
      createAssistant(
        testModel,
        [{ type: "toolCall", name: "read", id: "call", arguments: {} }],
        "toolUse",
      ),
    );
    const text = "x".repeat(70000);
    const id = expectDefined(
      await writer.appendMessageAsync({
        role: "toolResult",
        toolName: "read",
        toolCallId: "call",
        content: [{ type: "text", text }],
        timestamp: 2,
        isError: false,
      }),
      "result",
    );
    const leaf = await writer.appendMessageAsync(createAssistant(testModel, "done"));
    await withSelectedTranscriptReader(scope, async () => {
      const manager = await SessionManager[sessionManagerOpenTranscriptCohort](
        scope,
        { maxEvents: 1, maxBytes: 8192 },
        { sessionKey: scope.sessionKey, entryIds: [] },
        () => {},
      );
      expect(manager.getEntry(id)).toBeUndefined();
      let observed: unknown;
      const { session } = await createTestSession({
        sessionManager: manager,
        initialHistoryGuard: true,
        extension(api) {
          api.on("session_start", (_, ctx) => {
            const view = ctx.sessionManager;
            const readText = (entry: ReturnType<typeof view.getEntry>) => {
              const block =
                entry?.type === "message" && entry.message.role === "toolResult"
                  ? entry.message.content[0]
                  : undefined;
              return block?.type === "text" ? block : undefined;
            };
            const block = readText(view.getEntry(id));
            const branch = view.getBranch();
            const original = [
              block,
              readText(branch.find((row) => row.id === id)),
              readText(view.getEntries().find((row) => row.id === id)),
            ].map((result) => result?.text === text);
            if (block) {
              block.text = "edited";
            }
            observed = {
              selected: branch.some((row) => row.id === leaf),
              original,
              edit: readText(view.getEntry(id))?.text,
            };
          });
        },
      });
      await runWithoutOwnedSessionTranscriptWrites(async () => {
        await writer.branchAsync(root);
        await writer.appendMessageAsync(makeUserMessage("alternate", 4));
      });
      await session.bindExtensions({});
      expect(observed).toEqual({ selected: true, original: [true, true, true], edit: "edited" });
      expect(session.messages.find((m) => m.role === "toolResult")?.content).toEqual([
        { type: "text", text },
      ]);
      session.dispose();
    });
  }));

function textResponse(model: Model, text: string, tokens = 1) {
  return createAssistantResultStream(createAssistant(model, text, "stop", tokens));
}

function toolResponse(model: Model, name: string, tokens = 1) {
  return createAssistantResultStream(
    createAssistant(
      model,
      [{ type: "toolCall", id: `call-${name}`, name, arguments: {} }],
      "toolUse",
      tokens,
    ),
  );
}

function toolResult(text: string, terminate?: boolean) {
  return {
    content: [{ type: "text" as const, text }],
    details: {},
    ...(terminate === undefined ? {} : { terminate }),
  };
}

function isSummaryRequest(context: Context) {
  return JSON.stringify(context.messages.at(-1)).includes(CHECKPOINT_INSTRUCTION_MARKER);
}

function invalidSummary(model: Model) {
  return createAssistant(model, [{ type: "thinking", thinking: "summary reasoning" }], "stop");
}

const summaryUsageEntry = expect.objectContaining({
  type: "custom",
  customType: COMPACTION_ATTEMPT_CUSTOM_TYPE,
  data: expect.objectContaining({
    provider: testModel.provider,
    model: testModel.id,
    usage: expect.objectContaining({ input: 1, output: 1, totalTokens: 2 }),
  }),
});

function queuedEvents(session: Awaited<ReturnType<typeof createTestSession>>["session"]) {
  type QueuedMessage = Parameters<SessionManager["appendMessage"]>[0];
  return {
    queuedMessages: (session.agent as unknown as { steeringQueue: { messages: QueuedMessage[] } })
      .steeringQueue.messages,
    handleAgentEvent: Reflect.get(session, "handleAgentEvent") as (event: {
      type: "message_start" | "message_end";
      message: QueuedMessage;
    }) => Promise<void>,
  };
}

function onUserMessageEnd(
  session: Awaited<ReturnType<typeof createTestSession>>["session"],
  listener: (event: Extract<AgentSessionEvent, { type: "message_end" }>) => void,
) {
  return session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "user") {
      listener(event);
    }
  });
}

async function createCompactingSession(options: Parameters<typeof createTestSession>[0] = {}) {
  return createTestSession({
    settingsManager: createAutoCompactionSettings(),
    extension: createCompactionExtension(),
    ...options,
  });
}

describe("AgentSession loop correctness", () => {
  it("rejects a consumed steer immediately when its transcript append fails", async () => {
    const { session, sessionManager } = await createTestSession();
    const { queuedMessages, handleAgentEvent } = queuedEvents(session);
    const persistenceError = new Error("SQLite transcript append failed");
    vi.spyOn(sessionManager, "appendMessageAsync").mockRejectedValue(persistenceError);
    const publishedUserMessages: unknown[] = [];
    onUserMessageEnd(session, (event) => publishedUserMessages.push(event.message));
    const abortController = new AbortController();
    const wait = steerActiveSessionWithOptionalDeliveryWait(session, "retain queued source", {
      deliveryTimeoutMs: 10_000,
      waitForTranscriptCommit: true,
      abortSignal: abortController.signal,
    });
    const rejection = expect(wait).rejects.toBe(persistenceError);

    try {
      await vi.waitFor(() => expect(queuedMessages).toHaveLength(1));
      const message = expectDefined(queuedMessages.shift(), "queued message");
      await handleAgentEvent({ type: "message_start", message });
      await expect(handleAgentEvent({ type: "message_end", message })).rejects.toBe(
        persistenceError,
      );
      await rejection;

      expect(publishedUserMessages).toEqual([]);
      expect(sessionManager.getEntries().filter((entry) => entry.type === "message")).toEqual([]);
    } finally {
      abortController.abort();
      await Promise.allSettled([wait, rejection]);
    }
  });

  it("confirms identical queued messages only after their own transcript commits", async () => {
    const waiterCount = 3;
    const { session, sessionManager } = await createTestSession();
    const { queuedMessages, handleAgentEvent } = queuedEvents(session);
    const confirmed: number[] = [];
    const persistedAtPublication: number[] = [];
    onUserMessageEnd(session, (event) => {
      const persisted = sessionManager.getEntries().filter((entry) => entry.type === "message");
      expect(persisted.at(-1)).toMatchObject({
        message: {
          role: "user",
          timestamp: event.message.timestamp,
        },
      });
      persistedAtPublication.push(persisted.length);
    });
    const waits = Array.from({ length: waiterCount }, (_, index) =>
      steerActiveSessionWithOptionalDeliveryWait(session, "same queued message", {
        deliveryTimeoutMs: 10_000,
        waitForTranscriptCommit: true,
      }).then(() => confirmed.push(index + 1)),
    );

    await vi.waitFor(() => expect(queuedMessages).toHaveLength(waiterCount));
    const originalMessages = [...queuedMessages];

    try {
      for (let index = 0; index < waiterCount; index += 1) {
        const message = expectDefined(queuedMessages.shift(), "queued message");
        await handleAgentEvent({ type: "message_start", message });
        await handleAgentEvent({ type: "message_end", message });
        await vi.waitFor(() =>
          expect(confirmed).toEqual(
            Array.from({ length: index + 1 }, (_, position) => position + 1),
          ),
        );
      }
      await Promise.all(waits);
      expect(persistedAtPublication).toEqual([1, 2, 3]);

      const identities = originalMessages.map(getSteeringMessageIdentity);
      expect(identities.every((identity) => typeof identity === "string")).toBe(true);
      expect(new Set(identities).size).toBe(waiterCount);
      for (const message of originalMessages) {
        expect(JSON.stringify(message)).not.toContain(getSteeringMessageIdentity(message));
      }
      const persistedMessages = sessionManager
        .getEntries()
        .filter((entry) => entry.type === "message")
        .map((entry) => entry.message);
      expect(persistedMessages).toHaveLength(waiterCount);
      expect(persistedMessages.every((message) => !getSteeringMessageIdentity(message))).toBe(true);
    } finally {
      for (const message of queuedMessages.splice(0)) {
        await handleAgentEvent({ type: "message_end", message });
      }
      await Promise.allSettled(waits);
    }
  });

  it("snapshots ordinary listeners before self-removal, other removal, and late subscription", async () => {
    streamMocks.streamSimple.mockImplementation((activeModel: Model) =>
      textResponse(activeModel, "complete answer"),
    );
    const { session } = await createTestSession();
    const observed: string[] = [];
    const unsubscribeFirst = onUserMessageEnd(session, () => {
      observed.push("first");
      unsubscribeFirst();
      unsubscribeThird();
      onUserMessageEnd(session, () => observed.push("late"));
    });
    onUserMessageEnd(session, () => observed.push("second"));
    const unsubscribeThird = onUserMessageEnd(session, () => observed.push("third"));

    await session.prompt("first prompt");
    expect(observed).toEqual(["first", "second", "third"]);
    await session.prompt("second prompt");
    expect(observed).toEqual(["first", "second", "third", "second", "late"]);
  });

  it("scans extensions once per streamed update without a forwarding promise", async () => {
    const updates = 16;
    let promises = 0;
    let delivered = 0;
    const hook = createHook({
      init(_id, type) {
        if (type === "PROMISE") {
          promises++;
        }
      },
    });
    const message = createAssistant(testModel, "synthetic answer");
    const resourceLoader = await createResourceLoader((api) => {
      api.on("session_start", () => {});
    });
    const handlers = resourceLoader.getExtensions().extensions[0]!.handlers;
    using lookups = vi.spyOn(handlers, "get");
    const { session } = await createTestSession({ resourceLoader });
    session.agent.streamFn = () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial: message } as const;
        for (let index = 0; index < updates; index++) {
          hook.enable();
          yield { type: "text_delta", contentIndex: 0, delta: "x", partial: message } as const;
        }
        yield { type: "done", reason: "stop", message } as const;
      },
      result: async () => message,
    });
    session.subscribe((event) => {
      if (event.type === "message_update") {
        hook.disable();
        delivered++;
      }
    });
    try {
      await session.agent.prompt("answer");
    } finally {
      hook.disable();
    }
    expect(delivered).toBe(updates);
    expect(lookups.mock.calls.filter(([event]) => event === "message_update")).toHaveLength(
      updates,
    );
    if (!process.versions.bun) {
      expect(promises).toBeLessThanOrEqual(updates * 5);
    }
  });

  it("carries the canonical assistant entry id through ordered terminal listeners", async () => {
    const assistant = createAssistant(testModel, "same answer");
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage(makeUserMessage("old prompt", 1));
    const priorAssistantEntryId = sessionManager.appendMessage({ ...assistant });
    streamMocks.streamSimple.mockImplementation(() => createAssistantResultStream(assistant));
    const lifecycleEvents: string[] = [];
    const { session } = await createTestSession({
      sessionManager,
      extension: (api) => {
        api.on("agent_end", async () => {
          lifecycleEvents.push("agent_end");
        });
        api.on("agent_settled", async () => {
          lifecycleEvents.push("agent_settled");
        });
      },
    });
    const order: string[] = [];
    const releaseFirst = createDeferred();
    let terminalEntryId: string | undefined;

    session.subscribe(async (event) => {
      if (event.type !== "agent_end") {
        return;
      }
      terminalEntryId = event.assistantEntryId;
      order.push("first:start");
      session.subscribe((lateEvent) => {
        if (lateEvent.type === "agent_end") {
          order.push("late");
        }
      });
      unsubscribeSecond();
      await releaseFirst.promise;
      order.push("first:end");
      throw new Error("listener rejected");
    });
    const unsubscribeSecond = session.subscribe(async (event) => {
      if (event.type === "agent_end") {
        order.push("second");
      }
    });

    const prompt = session.prompt("new prompt").then(() => order.push("settled"));
    await vi.waitFor(() => expect(order).toEqual(["first:start"]));

    releaseFirst.resolve();
    await prompt;

    const persistedAssistant = sessionManager
      .getEntries()
      .findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
    expect(persistedAssistant).toMatchObject({ type: "message", message: assistant });
    expect(persistedAssistant?.id).not.toBe(priorAssistantEntryId);
    expect(terminalEntryId).toBe(persistedAssistant?.id);
    expect(order).toEqual(["first:start", "first:end", "second", "settled"]);
    expect(lifecycleEvents).toEqual(["agent_end", "agent_settled"]);
  });

  it("manually compacts a completed turn smaller than the retained-token budget", async () => {
    const sessionManager = SessionManager.inMemory();
    await appendHistory(sessionManager, createAssistant(testModel, "short answer"));
    const settingsManager = createAutoCompactionSettings({ keepRecentTokens: 10_000 });
    const { session } = await createCompactingSession({
      sessionManager,
      settingsManager,
    });

    const result = await session.compact();

    expect(result.summary).toBe("condensed history");
    expect(sessionManager.getBranch().at(-1)).toMatchObject({
      type: "compaction",
      summary: result.summary,
    });
  });

  it("does not pre-prompt compact from usage before a zero unavailable marker", async () => {
    const model = { ...testModel, contextWindow: 1_000 };
    const sessionManager = SessionManager.inMemory();
    await appendHistory(sessionManager, createAssistant(model, "old cumulative turn", "stop", 950));
    sessionManager.appendMessage(makeUserMessage("CLI prompt", Date.now()));
    sessionManager.appendMessage({
      ...createAssistant(model, "usage unavailable"),
      usage: {
        ...createZeroUsageFixture(),
        contextUsage: { state: "unavailable" },
      },
    });
    const settingsManager = createAutoCompactionSettings({
      reserveTokens: 100,
      keepRecentTokens: 20,
    });
    const compactionEvents: AgentSessionEvent[] = [];
    streamMocks.streamSimple.mockImplementation((activeModel: Model) =>
      textResponse(activeModel, "complete answer", 20),
    );
    const { session } = await createCompactingSession({
      model,
      sessionManager,
      settingsManager,
    });
    session.subscribe((event) => {
      if (event.type === "compaction_start" || event.type === "compaction_end") {
        compactionEvents.push(event);
      }
    });

    expect(session.getContextUsage()?.tokens).toBeLessThan(900);
    await session.prompt("continue after CLI turn");

    expect(streamMocks.streamSimple).toHaveBeenCalledOnce();
    expect(compactionEvents).toEqual([]);
    expect(session.getLastAssistantText()).toBe("complete answer");
  });

  it.each([true, false])("honors plugin terminal state %s", async (pluginTerminate) => {
    const passthroughTool: ToolDefinition = {
      ...createStubTool("finish_via_middleware"),
      execute: async () => toolResult("raw tool result", pluginTerminate ? undefined : true),
    };
    const resourceLoader = await createResourceLoader((api) => {
      api.on("tool_result", async (event) => ({ ...event, terminate: pluginTerminate }));
    });
    let modelTurns = 0;
    streamMocks.streamSimple.mockImplementation((activeModel: Model) => {
      modelTurns += 1;
      return modelTurns === 1
        ? toolResponse(activeModel, "finish_via_middleware")
        : textResponse(activeModel, "continued");
    });
    const { session } = await createTestSession({
      resourceLoader,
      customTools: [passthroughTool],
    });

    await session.prompt("finish through loaded middleware");

    expect(modelTurns).toBe(pluginTerminate ? 1 : 2);
  });

  it.each(["manual", "automatic"] as const)(
    "commits nothing on %s summary failure and keeps the selected route usable",
    async (mode) => {
      const sessionManager = SessionManager.inMemory();
      await appendHistory(
        sessionManager,
        createAssistant(testModel, "historical answer to preserve"),
      );
      let conversationRequests = 0;
      let summaryRequests = 0;
      streamMocks.streamSimple.mockImplementation((activeModel: Model, context: Context) => {
        expect(activeModel.provider).toBe(testModel.provider);
        if (isSummaryRequest(context)) {
          summaryRequests++;
          return createAssistantResultStream(invalidSummary(activeModel));
        }
        conversationRequests++;
        return textResponse(activeModel, "usable next reply");
      });
      const { session } = await createTestSession({
        sessionManager,
        settingsManager: createAutoCompactionSettings(),
        resourceLoader: await createResourceLoader(),
      });
      const originalEntries = sessionManager.getEntries();
      await expect(
        mode === "automatic" ? session[agentSessionAutomaticCompaction]() : session.compact(),
      ).rejects.toThrow("Compaction could not produce a summary");
      expect(summaryRequests).toBeGreaterThan(1);
      expect(sessionManager.getEntries()).toEqual([
        ...originalEntries,
        ...Array.from({ length: summaryRequests }, () => summaryUsageEntry),
      ]);
      expect(session.model).toBe(testModel);
      await session.prompt("continue on the selected provider");
      expect(conversationRequests).toBe(1);
      expect(sessionManager.getBranch().at(-1)).toMatchObject({
        message: { role: "assistant", content: textContent("usable next reply") },
      });
    },
  );

  it.each(["manual retry", "automatic retry", "cancelled", "unmetered"] as const)(
    "records each billed summary request of a %s compaction once",
    async (scenario) => {
      const sessionManager = SessionManager.inMemory();
      await appendHistory(
        sessionManager,
        createAssistant(testModel, "historical answer to preserve"),
      );
      let summaryRequests = 0;
      streamMocks.streamSimple.mockImplementation((activeModel: Model, context: Context) => {
        if (!isSummaryRequest(context)) {
          return textResponse(activeModel, "usable next reply");
        }
        summaryRequests++;
        const reply = createAssistant(activeModel, checkpointText({ Goal: "Keep the answer." }));
        if (scenario === "unmetered") {
          reply.usage = createZeroUsageFixture();
        }
        return createAssistantResultStream(
          scenario.endsWith("retry") && summaryRequests === 1 ? invalidSummary(activeModel) : reply,
        );
      });
      const { session } = await createTestSession({
        sessionManager,
        settingsManager: createAutoCompactionSettings(),
        resourceLoader: await createResourceLoader(),
      });
      const originalEntries = sessionManager.getEntries();
      const run =
        scenario === "manual retry"
          ? session.compact()
          : session[agentSessionAutomaticCompaction](undefined, undefined, {
              onSummaryReady: () => {
                if (scenario === "cancelled") {
                  session.abortCompaction();
                }
              },
            });
      if (scenario === "cancelled") {
        await expect(run).rejects.toThrow();
      } else {
        await run;
      }
      const added = sessionManager.getEntries().slice(originalEntries.length);
      expect(added.filter((entry) => entry.type === "custom")).toEqual(
        scenario === "unmetered"
          ? []
          : Array.from({ length: summaryRequests }, () => summaryUsageEntry),
      );
      expect(added.some((entry) => entry.type === "compaction")).toBe(scenario !== "cancelled");
      expect(summaryRequests).toBe(scenario.endsWith("retry") ? 2 : 1);
    },
  );
});

describe("AgentSession extension dispatch", () => {
  function streamAnswer(model: Model, consumed: readonly Promise<void>[]) {
    const stream = createAssistantMessageEventStream();
    const message = createAssistant(model, "abc");
    stream.push({ type: "start", partial: { ...message, content: [] } });
    stream.push({
      type: "text_start",
      contentIndex: 0,
      partial: { ...message, content: [{ type: "text", text: "" }] },
    });
    void (async () => {
      for (const [index, delta] of ["a", "b", "c"].entries()) {
        stream.push({ type: "text_delta", contentIndex: 0, delta });
        await consumed[index];
      }
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
    })();
    return stream;
  }

  async function extensionFixture() {
    const registration: { api?: ExtensionAPI } = {};
    const loader = await createResourceLoader((api) => {
      registration.api = api;
    });
    return { loader, api: expectDefined(registration.api, "loaded extension API") };
  }

  it("keeps tool delivery and turn indices when handlers register after an unobserved turn", async () => {
    const { loader, api } = await extensionFixture();
    let responses = 0;
    streamMocks.streamSimple.mockImplementation((model) =>
      responses++ === 0 ? toolResponse(model, "read") : textResponse(model, "done"),
    );
    const { session } = await createTestSession({
      resourceLoader: loader,
      customTools: [
        {
          ...createStubTool("read"),
          execute: async (_id, _args, _signal, onUpdate) => {
            onUpdate?.(toolResult("reading"));
            return toolResult("value");
          },
        },
      ],
    });
    const tools: string[] = [];
    const turns: string[] = [];
    let registered = false;
    const recordTurn = async (event: TurnStartEvent | TurnEndEvent) => {
      turns.push(`${event.type}:${event.turnIndex}`);
    };
    session.subscribe((event) => {
      if (event.type.startsWith("tool_execution_")) {
        tools.push(event.type);
      }
      if (event.type === "turn_end" && !registered) {
        registered = true;
        api.on("turn_start", recordTurn);
        api.on("turn_end", recordTurn);
      }
    });

    await session.prompt("read then answer");
    await session.prompt("answer again");

    expect(tools).toEqual(["tool_execution_start", "tool_execution_update", "tool_execution_end"]);
    expect(turns).toEqual("turn_start:1 turn_end:1 turn_start:0 turn_end:0".split(" "));
    expect(session.messages.map((message) => message.role)).toEqual(
      "user assistant toolResult assistant user assistant".split(" "),
    );
  });

  it("observes live handler registration and awaits handlers inside write settlement", async () => {
    const { loader, api } = await extensionFixture();
    const handlers = loader.getExtensions().extensions[0]!.handlers;
    let settling = false;
    const observed: string[] = [];
    const consumed = [createDeferred(), createDeferred(), createDeferred()];
    streamMocks.streamSimple.mockImplementation((model) =>
      streamAnswer(
        model,
        consumed.map(({ promise }) => promise),
      ),
    );
    const { session } = await createTestSession({
      resourceLoader: loader,
      withSessionWriteSettlement: async (run) => {
        settling = true;
        try {
          return await run();
        } finally {
          settling = false;
        }
      },
    });
    session.subscribe((event) => {
      if (event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") {
        return;
      }
      const delta = event.assistantMessageEvent.delta;
      observed.push(`listener:${delta}:${settling}`);
      if (delta === "a") {
        api.on("message_update", async () => {
          await Promise.resolve();
          observed.push(`handler:${settling}`);
          handlers.delete("message_update");
        });
      }
      consumed.shift()?.resolve();
    });

    await session.prompt("answer");

    expect(observed).toEqual(
      "listener:a:false handler:true listener:b:true listener:c:false".split(" "),
    );
  });
});
