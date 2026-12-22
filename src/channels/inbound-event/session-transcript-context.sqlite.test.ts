import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { buildInboundUserContext } from "../../auto-reply/reply/inbound-meta.js";
import type { FinalizedMsgContext } from "../../auto-reply/templating.js";
import {
  applySessionEntryLifecycleMutation,
  loadTranscriptEvents,
  persistSessionTranscriptTurn as persistTurn,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import {
  appendAssistantMessageToSessionTranscript as mirrorReply,
  readRecentUserAssistantTextForSession as readRecent,
} from "../../config/sessions/transcript.js";
import { persistUserTurnTranscript } from "../../sessions/user-turn-transcript.persistence.js";
import { CRON_DIRECT_DELIVERY_CONTEXT_KIND } from "../../shared/transcript-only-openclaw-assistant.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { runPreparedChannelTurn } from "../turn/execution.js";
import {
  shouldRecoverSessionContextRecord,
  mergeSessionTranscriptContext,
} from "./session-transcript-context.runtime.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "source-reply-context-");
const chatWindow = (source: string, messages: object[]) => [
  { label: "Conversation context", source, type: "chat_window", payload: { messages } },
];

it.each([false, true])(
  "reconciles completed replies and recent requests (aborted: %s)",
  async (aborted) => {
    const scope = {
      agentId: "main",
      sessionId: "conversation",
      sessionKey: "agent:main:main",
      storePath: path.join(sessionDirs.make(), "sessions.json"),
    };
    const sessionEntry = { sessionId: scope.sessionId, chatType: "channel" as const, updatedAt: 1 };
    await replaceSessionEntry(scope, sessionEntry);
    const append = (...messages: unknown[]) =>
      persistTurn(scope, {
        updateMode: "none",
        messages: messages.map((message) => ({ message })),
      });
    const user = (text: string, messageId: string) =>
      persistUserTurnTranscript({
        ...scope,
        sessionEntry,
        input: { text, timestamp: Date.now(), transport: { channel: "discord", messageId } },
      });
    const ctx: FinalizedMsgContext = {
      Body: "What do you think of it?",
      SessionKey: scope.sessionKey,
      AgentId: scope.agentId,
      Provider: "telegram",
      CommandAuthorized: false,
      SessionTranscriptContext: {
        chatWindow: true,
        historyLimit: 4,
        senderLabels: { assistant: "OpenClaw", user: "User" },
      },
    };
    const render = async () => {
      let prompt = "";
      await runPreparedChannelTurn({
        channel: ctx.Provider!,
        routeSessionKey: scope.sessionKey,
        storePath: scope.storePath,
        ctxPayload: ctx,
        recordInboundSession: async () => undefined,
        runDispatch: async () => {
          prompt = buildInboundUserContext(ctx).text;
          return { queuedFinal: false };
        },
      });
      return prompt;
    };
    const exchanges = [
      ["How was the task performed?", "Done: the task used the local tool."],
      ["Send the summary.", "Done: here is the summary."],
    ] as const;
    for (const [index, [question, answer]] of exchanges.entries()) {
      const toolCallId = `send-${index}`;
      await user(question, toolCallId);
      await append({
        role: "assistant",
        stopReason: "toolUse",
        content: [
          {
            type: "toolCall",
            id: toolCallId,
            name: "message",
            arguments: { action: "send", message: answer, final: true },
          },
        ],
      });
      const deliveryMirror = {
        kind: "message-tool-source-reply" as const,
        final: true,
        sourceTurnId: `source-turn-${index}`,
        toolCallId,
      };
      expect((await mirrorReply({ ...scope, text: answer, deliveryMirror })).ok).toBe(true);
      await append({
        role: "toolResult",
        toolName: "message",
        toolCallId,
        isError: aborted,
        content: [{ type: "text", text: aborted ? "aborted by user" : '{"ok":true}' }],
      });
    }
    const stored = await loadTranscriptEvents(scope);
    ctx.Timestamp = Date.now() + 1_000;
    const prompt = await render();
    const expectedMessages = exchanges.flatMap(([question, answer]) => [
      { sender: "User", body: question },
      { sender: "OpenClaw", body: answer },
    ]);
    expect(ctx.ChannelStructuredContext).toMatchObject(chatWindow("session", expectedMessages));
    for (const text of exchanges.flat()) {
      expect(prompt.split(text)).toHaveLength(2);
    }
    ctx.ChannelStructuredContext = chatWindow("telegram", [
      {
        message_id: "native-answer",
        sender: "OpenClaw (you)",
        timestamp_ms: 1_000,
        body: exchanges[0][1],
      },
    ]);
    await mergeSessionTranscriptContext({ ...scope, ctx });
    expect(buildInboundUserContext(ctx).text.split(exchanges[0][1])).toHaveLength(2);
    expect(await loadTranscriptEvents(scope)).toEqual(stored);

    const mirrorOrigin = "codex-app-server";
    const incomplete = [
      [
        "commentary",
        {
          stopReason: "stop",
          openclawStreamFallback: {
            replacementText: "Checking",
            source: "segment",
            itemId: "item",
          },
          __openclaw: { mirrorOrigin, runId: "commentary-run" },
        },
      ],
      ["failed", { stopReason: "error", errorMessage: "provider failed" }],
      ["interrupted", { stopReason: "aborted" }],
      ["truncated", { stopReason: "length" }],
      ["tool-progress", { stopReason: "toolUse" }],
      ["phased-commentary", { stopReason: "stop", phase: "commentary" }],
      ["unsettled-native", { stopReason: "stop", __openclaw: { mirrorOrigin } }],
    ] as const;
    for (const [id, message] of incomplete) {
      await user(`request ${id}`, id);
      await append({ role: "assistant", content: "Checking", ...message });
    }
    await user("request no-output", "no-output");
    await user("request completed", "completed");
    await append({
      role: "assistant",
      content: "Done",
      stopReason: "stop",
      __openclaw: { mirrorOrigin, runTerminal: true },
    });
    ctx.Provider = "discord";
    ctx.ChannelStructuredContext = [];
    ctx.SessionTranscriptContext = { historyLimit: 20, historyKind: "recent" };
    ctx.InboundHistory = [
      { messageId: "send-0", sender: "Alice", body: exchanges[0][0] },
      { messageId: "send-1", sender: "Alice", body: exchanges[1][0] + " edited" },
      { messageId: "completed", sender: "Alice", body: "request completed" },
      { messageId: "no-output", sender: "Alice", body: "request no-output" },
      { messageId: "unseen", sender: "Bob", body: "unseen side discussion" },
      ...incomplete.map(([id]) => ({ messageId: id, sender: "Alice", body: `request ${id}` })),
    ];
    const recentPrompt = await render();
    const retained = ["send-1", "no-output", "unseen", ...incomplete.map(([id]) => id)];
    expect(ctx.InboundHistory.map((entry) => entry.messageId)).toEqual(retained);
    expect(recentPrompt).toContain(`"history_count":${retained.length}`);
    for (const { body } of ctx.InboundHistory) {
      expect(recentPrompt).toContain(body);
    }
    expect(recentPrompt).not.toContain(exchanges[0][0]);
    expect(recentPrompt).not.toContain("request completed");
    for (const turn of await readRecent(scope)) {
      expect(turn).not.toHaveProperty("messageId");
      expect(turn).not.toHaveProperty("isCompletedAnswer");
    }
  },
);

it("suppresses already-replayed DM turns while preserving delivery-only context after restart", async () => {
  const scope = {
    agentId: "main",
    sessionId: "telegram-dm-delivery-only",
    sessionKey: "agent:main:main",
    storePath: path.join(sessionDirs.make(), "sessions.json"),
  };
  await replaceSessionEntry(scope, {
    sessionId: scope.sessionId,
    chatType: "direct",
    updatedAt: 1,
  });
  await persistTurn(scope, {
    updateMode: "none",
    messages: [
      { message: { role: "user", content: "ordinary user turn", timestamp: 1_000 } },
      { message: { role: "assistant", content: "ordinary assistant reply", timestamp: 2_000 } },
    ],
  });

  const ordinaryCtx: FinalizedMsgContext = {
    Body: "follow-up",
    RawBody: "follow-up",
    CommandBody: "follow-up",
    From: "telegram:123",
    To: "telegram:123",
    SessionKey: scope.sessionKey,
    AgentId: scope.agentId,
    Provider: "telegram",
    ChatType: "direct",
    Timestamp: 5_000,
    CommandAuthorized: false,
    SessionTranscriptContext: {
      chatWindow: true,
      deliveryOnly: true,
      historyLimit: 10,
      senderLabels: { assistant: "OpenClaw", user: "User" },
    },
  };
  await runPreparedChannelTurn({
    channel: "telegram",
    routeSessionKey: scope.sessionKey,
    storePath: scope.storePath,
    ctxPayload: ordinaryCtx,
    recordInboundSession: async () => undefined,
    runDispatch: async () => ({ queuedFinal: false }),
  });
  expect(ordinaryCtx.ChannelStructuredContext).toBeUndefined();

  expect(
    await mirrorReply({
      ...scope,
      text: "Time for your weigh-in.",
      idempotencyKey: "cron-weigh-in",
      deliveryMirror: { kind: CRON_DIRECT_DELIVERY_CONTEXT_KIND },
    }),
  ).toMatchObject({ ok: true });

  const restartFollowUpCtx: FinalizedMsgContext = {
    ...ordinaryCtx,
    Body: "200 pounds",
    RawBody: "200 pounds",
    CommandBody: "200 pounds",
    Timestamp: Date.now() + 1_000,
  };
  let prompt = "";
  await runPreparedChannelTurn({
    channel: "telegram",
    routeSessionKey: scope.sessionKey,
    storePath: scope.storePath,
    ctxPayload: restartFollowUpCtx,
    recordInboundSession: async () => undefined,
    runDispatch: async () => {
      prompt = buildInboundUserContext(restartFollowUpCtx).text;
      return { queuedFinal: false };
    },
  });

  expect(restartFollowUpCtx.ChannelStructuredContext).toMatchObject([
    {
      source: "session",
      type: "chat_window",
      payload: {
        messages: [{ sender: "OpenClaw", body: "Time for your weigh-in." }],
      },
    },
  ]);
  expect(prompt).toContain("Time for your weigh-in.");
  expect(prompt).not.toContain("ordinary user turn");
  expect(prompt).not.toContain("ordinary assistant reply");
});

it("recovers only cleared records absent from replayable context", async () => {
  const scope = {
    agentId: "main",
    sessionId: "root-window",
    sessionKey: "agent:main:slack:direct:peer",
    storePath: path.join(sessionDirs.make(), "sessions.json"),
  };
  const sessionEntry = { sessionId: scope.sessionId, chatType: "direct" as const, updatedAt: 1 };
  await replaceSessionEntry(scope, sessionEntry);
  const record = "[slack message id: 100.000 channel: D123]";
  const params = {
    ...scope,
    record,
    timestamp: 100_000,
    cfg: { channels: { slack: { dmHistoryLimit: 10, accounts: { work: { dmHistoryLimit: 1 } } } } },
    accountId: "work",
  };
  const append = (...messages: unknown[]) =>
    persistTurn(scope, { updateMode: "none", messages: messages.map((message) => ({ message })) });
  const reset = (context: "clear" | "preserve-tail") =>
    applySessionEntryLifecycleMutation({
      skipMaintenance: true,
      storePath: scope.storePath,
      upserts: [
        {
          entry: sessionEntry,
          resetBoundary: { context, reason: "reset", cwd: path.dirname(scope.storePath) },
          sessionKey: scope.sessionKey,
        },
      ],
    });
  await append(
    { role: "user", content: "Old task" },
    { role: "assistant", content: "Done.", stopReason: "stop" },
  );
  expect(await shouldRecoverSessionContextRecord(params)).toBe(false);
  await reset("preserve-tail");
  expect(await shouldRecoverSessionContextRecord(params)).toBe(false);
  await reset("clear");
  await append(
    { role: "user", content: "Unrelated task: Done." },
    { role: "assistant", content: "Done.", stopReason: "stop" },
  );
  expect(
    (
      await mirrorReply({
        ...scope,
        text: `Done.
${record}`,
      })
    ).ok,
  ).toBe(true);
  expect(await shouldRecoverSessionContextRecord(params)).toBe(true);
  await append(
    {
      role: "user",
      content: "Earlier correction",
      __openclaw: {
        modelPromptProjection: {
          version: 1,
          text: `[Thread history - for context]
Done.
${record}`,
        },
      },
    },
    { role: "assistant", content: "Corrected", stopReason: "stop" },
  );
  const beforeRead = await loadTranscriptEvents(scope);
  expect(await shouldRecoverSessionContextRecord(params)).toBe(false);
  expect(
    await shouldRecoverSessionContextRecord({
      ...params,
      record: "[slack message id: 100.000 channel: D456]",
    }),
  ).toBe(true);
  expect(await loadTranscriptEvents(scope)).toEqual(beforeRead);
  for (let index = 0; index < 3; index++) {
    await append(
      { role: "user", content: `question ${index}` },
      { role: "assistant", content: `answer ${index}`, stopReason: "stop" },
    );
  }
  expect(await shouldRecoverSessionContextRecord(params)).toBe(true);
  expect(await shouldRecoverSessionContextRecord({ ...params, accountId: undefined })).toBe(false);
});

it.each([
  ["group", { historyLimit: 50 }],
  ["direct", { historyLimit: 50, historyKind: "pending" as const }],
] as const)(
  "sends each replayed %s turn once and nothing from before /new",
  async (chatType, SessionTranscriptContext) => {
    const scope = {
      agentId: "main",
      sessionId: `pending-${chatType}`,
      sessionKey: "agent:main:main",
      storePath: path.join(sessionDirs.make(), "sessions.json"),
    };
    const sessionEntry = { sessionId: scope.sessionId, chatType, updatedAt: 1 };
    await replaceSessionEntry(scope, sessionEntry);
    const exchange = async (question: string, answer: string, messageId: string) => {
      await persistUserTurnTranscript({
        ...scope,
        sessionEntry,
        input: {
          text: question,
          timestamp: Date.now(),
          transport: { channel: "whatsapp", messageId },
        },
      });
      await persistTurn(scope, {
        updateMode: "none",
        messages: [{ message: { role: "assistant", content: answer, stopReason: "stop" } }],
      });
    };
    await exchange("question before reset", "answer before reset", "m-before");
    await applySessionEntryLifecycleMutation({
      skipMaintenance: true,
      storePath: scope.storePath,
      upserts: [
        {
          entry: { ...sessionEntry, updatedAt: 2 },
          resetBoundary: { context: "clear", reason: "new", cwd: "/tmp/workspace" },
          sessionKey: scope.sessionKey,
        },
      ],
    });
    await exchange("question after reset", "answer after reset", "m-after");
    const ctx: FinalizedMsgContext = {
      Body: "next message",
      RawBody: "next message",
      CommandBody: "next message",
      SessionKey: scope.sessionKey,
      AgentId: scope.agentId,
      Provider: "whatsapp",
      ChatType: chatType,
      Timestamp: Date.now() + 1_000,
      CommandAuthorized: false,
      SessionTranscriptContext,
      InboundHistory: [
        { messageId: "side", sender: "Bob", body: "side note", timestamp: Date.now() },
      ],
    };
    let prompt = "";
    await runPreparedChannelTurn({
      channel: "whatsapp",
      routeSessionKey: scope.sessionKey,
      storePath: scope.storePath,
      ctxPayload: ctx,
      recordInboundSession: async () => undefined,
      runDispatch: async () => {
        prompt = buildInboundUserContext(ctx).text;
        return { queuedFinal: false };
      },
    });

    expect((await readRecent(scope)).map((turn) => turn.text)).toEqual([
      "question after reset",
      "answer after reset",
    ]);
    expect(prompt).toContain("side note");
    for (const text of [
      "question before reset",
      "answer before reset",
      "question after reset",
      "answer after reset",
    ]) {
      expect(prompt).not.toContain(text);
    }
  },
);

it.each(["stop", "error", "aborted", "length", "commentary", "unsettled"])(
  "reconciles original and accepted steering only with completed run evidence (%s)",
  async (completion) => {
    const scope = {
      agentId: "main",
      sessionId: "steering",
      sessionKey: "agent:main:steering",
      storePath: path.join(sessionDirs.make(), "sessions.json"),
    };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const user = (id: string, metadata: Record<string, unknown>) => ({
      role: "user",
      content: `request ${id}`,
      __openclaw: { transport: { channel: "discord", messageId: id }, ...metadata },
    });
    await persistTurn(scope, {
      updateMode: "none",
      messages: [
        user("unanswered", { runId: "other-run" }),
        user("original", { runId: "accepted-run" }),
        { role: "assistant", content: "Working", stopReason: "stop", phase: "commentary" },
        user("steering", { runId: "accepted-run", steerTargetRunId: "accepted-run" }),
        user("metadata-light", { steerTargetRunId: "accepted-run" }),
        {
          role: "assistant",
          content: "Combined answer",
          stopReason: ["commentary", "unsettled"].includes(completion) ? "stop" : completion,
          ...(completion === "commentary" ? { phase: "commentary" } : {}),
          __openclaw: {
            mirrorOrigin: "codex-app-server",
            runId: "accepted-run",
            ...(completion !== "unsettled" ? { runTerminal: true } : {}),
          },
        },
      ].map((message) => ({ message })),
    });
    const history = ["unanswered", "original", "steering", "metadata-light", "unseen"].map(
      (messageId) => ({ messageId, sender: "User", body: `request ${messageId}` }),
    );
    const ctx: FinalizedMsgContext = {
      Body: "Next request",
      SessionKey: scope.sessionKey,
      AgentId: scope.agentId,
      Provider: "discord",
      CommandAuthorized: false,
      SessionTranscriptContext: { historyLimit: 10, historyKind: "recent" },
      InboundHistory: history,
    };
    await mergeSessionTranscriptContext({ ...scope, ctx });
    expect(ctx.InboundHistory?.map((entry) => entry.messageId)).toEqual(
      completion === "stop" ? ["unanswered", "unseen"] : history.map((entry) => entry.messageId),
    );
    if (completion === "stop") {
      ctx.InboundHistory = structuredClone(history);
      ctx.InboundHistory.find((entry) => entry.messageId === "original")!.body += " edited";
      await mergeSessionTranscriptContext({ ...scope, ctx });
      expect(ctx.InboundHistory?.map((entry) => entry.messageId)).toEqual([
        "unanswered",
        "original",
        "unseen",
      ]);
      ctx.InboundHistory = structuredClone(history);
      ctx.InboundHistory.find((entry) => entry.messageId === "original")!.media = [
        { url: "https://example.com/image.png" },
      ];
      await mergeSessionTranscriptContext({ ...scope, ctx });
      expect(ctx.InboundHistory?.map((entry) => entry.messageId)).toEqual([
        "unanswered",
        "original",
        "unseen",
      ]);
    }
    for (const entry of await readRecent(scope)) {
      expect(entry).not.toHaveProperty("runId");
      expect(entry).not.toHaveProperty("steerTargetRunId");
    }
  },
);

it.each([
  { userRun: "pending", answerRun: "completed", targetRun: undefined, retained: true },
  { userRun: "completed", answerRun: "completed", targetRun: "pending", retained: true },
  { userRun: "completed", answerRun: "completed", targetRun: undefined, retained: false },
  { userRun: undefined, answerRun: "completed", targetRun: undefined, retained: false },
  { userRun: "pending", answerRun: undefined, targetRun: undefined, retained: false },
])(
  "respects explicit run mismatch and legacy missing identity: %j",
  async ({ userRun, answerRun, targetRun, retained }) => {
    const scope = {
      agentId: "main",
      sessionId: "identity",
      sessionKey: "agent:main:identity",
      storePath: path.join(sessionDirs.make(), "sessions.json"),
    };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    await persistTurn(scope, {
      updateMode: "none",
      messages: [
        {
          role: "user",
          content: "pending",
          __openclaw: {
            transport: { messageId: "pending" },
            runId: userRun,
            steerTargetRunId: targetRun,
          },
        },
        {
          role: "assistant",
          content: "answer",
          stopReason: "stop",
          __openclaw: { runId: answerRun },
        },
      ].map((message) => ({ message })),
    });
    const ctx: FinalizedMsgContext = {
      Body: "next",
      SessionKey: scope.sessionKey,
      AgentId: scope.agentId,
      CommandAuthorized: false,
      SessionTranscriptContext: { historyLimit: 1, historyKind: "recent" },
      InboundHistory: [{ messageId: "pending", sender: "User", body: "pending" }],
    };
    await mergeSessionTranscriptContext({ ...scope, ctx });
    expect(ctx.InboundHistory?.map((entry) => entry.messageId)).toEqual(
      retained ? ["pending"] : [],
    );
  },
);

it.each([
  { content: "" },
  { content: [{ type: "image", data: "fixture", mimeType: "image/png" }] },
])("keeps a textless user as an attribution barrier (%j)", async ({ content }) => {
  const scope = {
    agentId: "main",
    sessionId: "textless",
    sessionKey: "agent:main:textless",
    storePath: path.join(sessionDirs.make(), "sessions.json"),
  };
  await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  await persistTurn(scope, {
    updateMode: "none",
    messages: [
      {
        role: "user",
        content: "unanswered",
        __openclaw: { transport: { messageId: "unanswered" } },
      },
      { role: "user", content },
      { role: "assistant", content: "image answer", stopReason: "stop" },
    ].map((message) => ({ message })),
  });
  const history = [
    { messageId: "unanswered", sender: "User", body: "unanswered" },
    { messageId: "unseen", sender: "User", body: "unseen" },
  ];
  const ctx: FinalizedMsgContext = {
    Body: "next",
    SessionKey: scope.sessionKey,
    AgentId: scope.agentId,
    CommandAuthorized: false,
    SessionTranscriptContext: { historyLimit: 2, historyKind: "recent" },
    InboundHistory: history,
  };
  await mergeSessionTranscriptContext({ ...scope, ctx });
  expect(ctx.InboundHistory).toEqual(history);
  expect((await readRecent(scope)).map((entry) => entry.text)).toEqual([
    "unanswered",
    "image answer",
  ]);
});

it.each([false, true])(
  "does not let internal runtime rows resurface answered recent requests (internal pair: %s)",
  async (internalPair) => {
    const scope = {
      agentId: "main",
      sessionId: "coverage",
      sessionKey: "agent:main:coverage",
      storePath: path.join(sessionDirs.make(), "sessions.json"),
    };
    const sessionEntry = { sessionId: scope.sessionId, chatType: "channel" as const, updatedAt: 1 };
    await replaceSessionEntry(scope, sessionEntry);
    const append = (...messages: unknown[]) =>
      persistTurn(scope, {
        updateMode: "none",
        messages: messages.map((message) => ({ message })),
      });
    const user = (messageId: string, text: string) =>
      persistUserTurnTranscript({
        ...scope,
        sessionEntry,
        input: { text, timestamp: Date.now(), transport: { channel: "discord", messageId } },
      });
    const answer = (content: string) => append({ role: "assistant", content, stopReason: "stop" });
    const candidates = ["target", "newer-1", "newer-2", "newer-3", "newer-4", "newer-5"].map(
      (messageId) => ({
        messageId,
        sender: "User",
        body: `question ${messageId}`,
        timestamp: Date.now(),
      }),
    );
    for (const [index, entry] of candidates.entries()) {
      await user(entry.messageId, entry.body);
      await answer(`answer ${entry.messageId}`);
      if (index === 0 && internalPair) {
        await append({ role: "user", content: "Continue the runtime event." });
        await answer("NO_REPLY");
      }
    }
    const ctx: FinalizedMsgContext = {
      Body: "A new current question",
      RawBody: "A new current question",
      SessionKey: scope.sessionKey,
      AgentId: scope.agentId,
      Provider: "discord",
      CommandAuthorized: false,
      SessionTranscriptContext: { historyLimit: 20, historyKind: "recent" },
      InboundHistory: structuredClone(candidates),
    };
    const render = async () => {
      let prompt = "";
      await runPreparedChannelTurn({
        channel: "discord",
        routeSessionKey: scope.sessionKey,
        storePath: scope.storePath,
        ctxPayload: ctx,
        recordInboundSession: async () => undefined,
        runDispatch: async () => {
          prompt = buildInboundUserContext(ctx).text;
          return { queuedFinal: false };
        },
      });
      return prompt;
    };
    const prompt = await render();
    expect(ctx.InboundHistory).toEqual([]);
    expect(prompt).not.toContain("question target");

    await user("unanswered", "Unanswered external request");
    await append({ role: "user", content: "An unrelated internal request" });
    await answer("NO_REPLY");
    await user("image-barrier", "Unanswered request before an unrelated image");
    await append({
      role: "user",
      content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
    });
    await answer("NO_REPLY");
    await user("incomplete", "An unfinished request");
    await append({ role: "assistant", content: "Working", stopReason: "aborted" });
    ctx.InboundHistory = [
      { ...candidates[0]!, body: "Edited question target" },
      { ...candidates[1]!, media: [{ url: "fixture:attachment" }] },
      { messageId: "unanswered", sender: "User", body: "Unanswered external request" },
      {
        messageId: "image-barrier",
        sender: "User",
        body: "Unanswered request before an unrelated image",
      },
      { messageId: "incomplete", sender: "User", body: "An unfinished request" },
      { messageId: "unseen", sender: "Other", body: "Unseen side discussion" },
    ];
    const retained = structuredClone(ctx.InboundHistory);
    const retainedPrompt = await render();
    expect((await readRecent(scope)).every((entry) => entry.text.length > 0)).toBe(true);
    expect(ctx.InboundHistory).toEqual(retained);
    for (const entry of retained) {
      expect(retainedPrompt).toContain(entry.body);
    }
  },
);
