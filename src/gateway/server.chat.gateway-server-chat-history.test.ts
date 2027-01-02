import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import type { WebSocket } from "ws";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  addSession,
  deleteSession,
  markExited,
  markProcessAwaitedByYield,
  settleNotifyOnExit,
} from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import { seedUnindexedTranscriptForTest } from "../config/sessions/session-accessor.sqlite-import.test-support.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import { getActiveGatewayRootWorkCount } from "../process/gateway-work-admission.js";
import { extractFirstTextBlock } from "../shared/chat-message-content.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import { drainOpenClawAgentWriteQueuesForTest } from "../state/openclaw-agent-write-admission.test-support.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { openWs } from "./server.auth.test-helpers.js";
import { writeMainChatSessionTranscript } from "./server.chat-session-store.test-support.js";
import { installGatewayServerChatTestSuite } from "./server.chat.gateway-server-chat.test-support.js";
import {
  collectHistoryTextValues,
  createGatewayHistoryText,
} from "./session-history-fixtures.test-support.js";
import { removeChatTestDirectory as removeTempDir } from "./session-test-directories.test-support.js";
import { createResetKeptTailTranscriptFixture } from "./session-transcript-archive.test-support.js";
import {
  agentDiscoveryMock,
  connectOk,
  connectWebchatClient,
  dispatchInboundMessageMock,
  mockGetReplyFromConfigOnce,
  rpcReq,
  testState,
  writeSessionStore,
} from "./test-helpers.js";
import { agentCommandMock } from "./test-helpers.runtime-state.js";

let ws: WebSocket;
let port: number;

const gatewaySuite = installGatewayServerChatTestSuite((started) => {
  ws = started.ws;
  port = started.port;
});
const { settleGatewayFixture, waitForAgentRunDrained, withMainSessionStore } = gatewaySuite;
const assistantContent = (text: string, timestamp: number, type = "text") => ({
  role: "assistant",
  content: [{ type, text }],
  timestamp,
});
const sessionEntry = (sessionId: string, fields: Record<string, unknown> = {}) => ({
  sessionId,
  updatedAt: Date.now(),
  ...fields,
});
async function sendChat(idempotencyKey: string, fields: Record<string, unknown> = {}, client = ws) {
  return rpcReq(client, "chat.send", {
    sessionKey: "main",
    message: "hello",
    idempotencyKey,
    ...fields,
  });
}
async function readHistory() {
  const res = await rpcReq<{ messages?: unknown[]; sessionId?: string }>(ws, "chat.history", {
    sessionKey: "main",
  });
  expect(res.ok).toBe(true);
  return res.payload;
}
const textFieldReply = (content: string, timestamp: number) => ({
  role: "assistant",
  text: "real text field reply",
  content,
  timestamp,
});

describe("gateway server chat", () => {
  const loadChatHistoryWithMessages = async (
    messages: Array<Record<string, unknown>>,
  ): Promise<unknown[]> => {
    return withMainSessionStore(async () => {
      await replaceMainTranscriptMessages(messages);

      return (await readHistory())?.messages ?? [];
    });
  };

  const replaceMainTranscriptMessages = async (
    messages: Record<string, unknown>[],
  ): Promise<void> => {
    await writeMainChatSessionTranscript(
      messages.map((message, index) => ({ message, id: `message-${index}`, type: "message" })),
      "sess-main",
      { sessionKey: "main" },
    );
  };

  test.each([
    ["reset by a person", "reset", false, false],
    ["started anew by a person", "new", false, false],
    ["reset with its tail kept", "reset", true, true],
    ["expired overnight", "daily", true, true],
    ["expired while idle", "idle", true, true],
    ["expired without a tail", "daily", false, true],
  ])(
    "decides on offline messages after the chat was %s",
    async (_label, reason, kept, admitted) => {
      await withMainSessionStore(async () => {
        await writeMainChatSessionTranscript([
          { type: "message", id: "seed", message: { role: "user", content: "original" } },
          {
            type: "reset",
            id: "boundary",
            parentId: "seed",
            timestamp: new Date(0).toISOString(),
            reason,
            ...(kept ? { firstKeptEntryId: "seed" } : {}),
          },
        ]);
        dispatchInboundMessageMock.mockResolvedValue({});
        const send = (key: string, fields: Record<string, unknown> = {}) =>
          sendChat(key, {
            sessionId: "sess-main",
            expectedLeafEntryId: "seed",
            queueMode: "followup",
            ...fields,
          });
        const offline = { expectedSessionId: "sess-main" };
        for (const key of ["offline-first", "offline-second"]) {
          expect(await send(key, offline)).toMatchObject(
            admitted
              ? { ok: true }
              : { ok: false, error: { details: { reason: "active-leaf-changed" } } },
          );
        }
        expect(await send("online")).toMatchObject({ ok: true });
        expect(
          await send("offline-reviewed", { ...offline, expectedLeafEntryId: "boundary" }),
        ).toMatchObject({ ok: true });
      });
    },
  );

  test("recognizes an offline message sent again after a lost reply and a reset", async () => {
    await withMainSessionStore(async () => {
      await writeMainChatSessionTranscript([
        { type: "message", id: "seed", message: { role: "user", content: "original" } },
      ]);
      dispatchInboundMessageMock.mockResolvedValue({});
      const send = () =>
        sendChat("offline-once", {
          sessionId: "sess-main",
          expectedSessionId: "sess-main",
          expectedLeafEntryId: "seed",
          queueMode: "followup",
        });
      expect(await send()).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(dispatchInboundMessageMock).toHaveBeenCalledOnce());
      expect((await rpcReq(ws, "sessions.reset", { key: "main" })).ok).toBe(true);
      expect(await send()).toMatchObject({ ok: true });
      expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
    });
  });

  test("admits only one competing idle send and retries the other from its original leaf", async ({
    signal,
  }) => {
    await withMainSessionStore(async () => {
      await writeMainChatSessionTranscript([
        { type: "message", id: "seed", message: { role: "user", content: "original" } },
      ]);
      const second = await openWs(port);
      const started = createDeferred();
      const release = createDeferred();
      const keys = ["idle-a", "idle-b"] as const;
      const anchor = {
        sessionId: "sess-main",
        expectedSessionId: "sess-main",
        expectedLeafEntryId: "seed",
        requireIdle: true,
      };
      const send = (key: string, client: WebSocket, changes: Record<string, unknown> = {}) =>
        sendChat(key, { ...anchor, message: key, ...changes }, client);
      dispatchInboundMessageMock
        .mockImplementationOnce(async () => {
          started.resolve();
          await release.promise;
          return {};
        })
        .mockResolvedValueOnce({});
      try {
        const hello = await connectOk(second);
        const bothReady = createDeferred();
        const chatAdmission = await import("./server-methods/chat-send-admission.js");
        const begin = chatAdmission.admitChatSend;
        let arrivals = 0;
        using admission = vi.spyOn(chatAdmission, "admitChatSend");
        admission.mockImplementation(async (...args) => {
          if (++arrivals === 2) {
            bothReady.resolve();
          }
          await withinTest(bothReady.promise, signal);
          return begin(...args);
        });
        const responses = await Promise.all([send(keys[0], ws), send(keys[1], second)]);
        expect(arrivals).toBe(2);
        admission.mockRestore();
        const winner = keys[responses[0].ok ? 0 : 1];
        const loser = keys[responses[0].ok ? 1 : 0];
        expect(responses.find((r) => r.ok)?.payload).toMatchObject({
          runId: winner,
          status: "started",
        });
        expect(responses.find((r) => !r.ok)?.error).toMatchObject({
          code: "UNAVAILABLE",
          retryable: true,
          details: { reason: "chat-session-busy" },
        });
        expect(hello).toMatchObject({
          features: { capabilities: expect.arrayContaining(["chat.send.requireIdle"]) },
        });
        await withinTest(started.promise, signal);
        const other = responses[0].ok ? second : ws;
        expect(await send(winner, other)).toMatchObject({
          ok: true,
          payload: { status: "in_flight" },
        });
        expect(await send(winner, other, { message: "changed" })).toMatchObject({
          ok: false,
          error: { details: { reason: "chat-request-conflict" } },
        });
        const history = await rpcReq<{ messages: unknown[] }>(ws, "chat.history", {
          sessionKey: "main",
          inputRunIds: keys,
        });
        expect(history).toMatchObject({
          ok: true,
          payload: { inputReceipts: [{ runId: winner }] },
        });
        expect(collectHistoryTextValues(history.payload?.messages ?? [])).toEqual([
          "original",
          winner,
        ]);
        expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
        release.resolve();
        await waitForAgentRunDrained(winner);
        expect(await send(winner, other)).toMatchObject({ ok: true, payload: { status: "ok" } });
        expect(
          await send(loser, other, { sessionId: "old", expectedSessionId: "old" }),
        ).toMatchObject({
          ok: false,
          error: { details: { reason: "session-incarnation-changed" } },
        });
        expect(await send(loser, other, { expectedLeafEntryId: "off-path" })).toMatchObject({
          ok: false,
          error: { details: { reason: "active-leaf-changed" } },
        });
        expect(await send(loser, other)).toMatchObject({
          ok: true,
          payload: { status: "started" },
        });
        await waitForAgentRunDrained(loser);
        expect(collectHistoryTextValues((await readHistory())?.messages ?? [])).toEqual([
          "original",
          winner,
          loser,
        ]);
        expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(2);
      } finally {
        release.resolve();
        second.close();
      }
    });
  });

  test("refuses an idle-only send while the agent waits for a command it yielded for", async () => {
    await withMainSessionStore(async () => {
      await writeMainChatSessionTranscript([
        { type: "message", id: "seed", message: { role: "user", content: "original" } },
      ]);
      const command = createProcessSessionFixture({ id: "awaited-command", backgrounded: true });
      Object.assign(command, {
        agentId: "main",
        sessionKey: "agent:main:main",
        scopeKey: "agent:main:main",
      });
      addSession(command);
      onTestFinished(() => deleteSession(command.id));
      const send = (key: string) =>
        sendChat(key, {
          sessionId: "sess-main",
          expectedSessionId: "sess-main",
          expectedLeafEntryId: "seed",
          requireIdle: true,
        });
      void markProcessAwaitedByYield(command, "yielded-run");
      expect(await send("while-waiting")).toMatchObject({
        ok: false,
        error: { retryable: true, details: { reason: "chat-session-busy" } },
      });
      markExited(command, 0, null, "completed");
      settleNotifyOnExit(command);
      dispatchInboundMessageMock.mockResolvedValueOnce({});
      expect(await send("after-the-result")).toMatchObject({
        ok: true,
        payload: { status: "started" },
      });
      await waitForAgentRunDrained("after-the-result");
    });
  });

  test("sanitizes inbound chat.send message text and rejects null bytes", async () => {
    const nullByteRes = await sendChat("idem-null-byte-1", { message: "hello\u0000world" });
    expect(nullByteRes).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/null bytes/i) },
    });

    mockGetReplyFromConfigOnce(async () => ({ text: "Sanitized input received." }));
    const sanitizedRes = await sendChat("idem-sanitized-1", { message: "Cafe\u0301\u0007\tline" });
    expect(sanitizedRes.ok).toBe(true);
    await waitForAgentRunDrained("idem-sanitized-1");
  });

  test("handles chat send and history flows", async () => {
    const tempDirs = createTempDirTracker();
    const useStore = async (entries: Record<string, Record<string, unknown>>) => {
      const dir = tempDirs.make("openclaw-gw-");
      testState.sessionStorePath = path.join(dir, "sessions.json");
      await writeSessionStore({ entries });
    };
    let webchatWs: WebSocket | undefined;
    agentDiscoveryMock.enabled = true;
    agentDiscoveryMock.models = [
      {
        id: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        provider: "anthropic",
        input: ["text", "image"],
      },
    ];

    try {
      webchatWs = await connectWebchatClient({
        port,
        client: {
          id: GATEWAY_CLIENT_NAMES.CONTROL_UI,
          version: "dev",
          platform: "web",
          mode: GATEWAY_CLIENT_MODES.WEBCHAT,
        },
      });

      mockGetReplyFromConfigOnce(async () => ({ text: "WebChat reply." }));
      const webchatRes = await sendChat("idem-webchat-1", {}, webchatWs);
      expect(webchatRes.ok).toBe(true);
      await waitForAgentRunDrained("idem-webchat-1");

      webchatWs.close();
      webchatWs = undefined;

      mockGetReplyFromConfigOnce(async () => ({ text: "Subagent session reply." }));
      const sessionRes = await sendChat("idem-session-key-1", {
        sessionKey: "agent:main:subagent:abc",
      });
      expect(sessionRes.ok).toBe(true);
      expect(sessionRes.payload?.runId).toBe("idem-session-key-1");
      await waitForAgentRunDrained("idem-session-key-1");

      testState.sessionConfig = {
        sendPolicy: {
          default: "allow",
          rules: [{ action: "deny", match: { channel: "discord", chatType: "group" } }],
        },
      };

      await useStore({
        "discord:group:dev": sessionEntry("sess-discord", {
          chatType: "group",
          channel: "discord",
        }),
      });

      const blockedRes = await sendChat("idem-1", { sessionKey: "discord:group:dev" });
      expect(blockedRes).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/send blocked/i) },
      });

      testState.sessionStorePath = undefined;
      testState.sessionConfig = undefined;

      testState.sessionConfig = {
        sendPolicy: {
          default: "allow",
          rules: [{ action: "deny", match: { keyPrefix: "cron:" } }],
        },
      };

      await useStore({ "cron:job-1": sessionEntry("sess-cron") });

      vi.mocked(agentCommandMock).mockClear();
      const agentAllowedRes = await rpcReq(ws, "agent", {
        sessionKey: "cron:job-1",
        message: "hi",
        idempotencyKey: "idem-2",
      });
      expect(agentAllowedRes).toMatchObject({
        ok: true,
        payload: { status: "accepted", runId: "idem-2" },
      });
      await gatewaySuite.requestExecution.waitForCompletion("idem-2");
      expect(agentCommandMock).toHaveBeenCalled();
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      await drainOpenClawAgentWriteQueuesForTest();

      testState.sessionStorePath = undefined;
      testState.sessionConfig = undefined;

      const pngB64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/woAAn8B9FD5fHAAAAAASUVORK5CYII=";
      const inlineDispatches: { runId?: string; images?: unknown[] }[] = [];
      const captureInlineDispatch = async (args: unknown) => {
        const replyOptions = (args as { replyOptions?: { runId?: string; images?: unknown[] } })
          .replyOptions;
        inlineDispatches.push({ runId: replyOptions?.runId, images: replyOptions?.images });
        return { queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } };
      };

      const expectedDispatches: { runId: string; images: unknown[] }[] = [];
      for (const [runId, message, attachment] of [
        [
          "idem-img",
          "see image",
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: pngB64 },
          },
        ],
        [
          "idem-img-only",
          "",
          {
            type: "image",
            mimeType: "image/png",
            fileName: "dot.png",
            content: `data:image/png;base64,${pngB64}`,
          },
        ],
      ] as const) {
        dispatchInboundMessageMock.mockImplementationOnce(captureInlineDispatch);
        const response = await sendChat(runId, { message, attachments: [attachment] });
        expect(response.ok).toBe(true);
        expect(typeof response.payload?.runId).toBe("string");
        await waitForAgentRunDrained(runId);
        expectedDispatches.push({ runId, images: [expect.anything()] });
        expect(inlineDispatches).toEqual(expectedDispatches);
      }

      await useStore({ main: sessionEntry("sess-main") });

      await replaceMainTranscriptMessages(
        Array.from({ length: 201 }, (_, i) => ({
          role: "user",
          content: [{ type: "text", text: `m${i}` }],
          timestamp: Date.now() + i,
        })),
      );

      const defaultMsgs = (await readHistory())?.messages ?? [];
      expect(defaultMsgs.length).toBe(200);
      expect(extractFirstTextBlock(defaultMsgs[0])).toBe("m1");
    } finally {
      await settleGatewayFixture();
      Object.assign(agentDiscoveryMock, { enabled: false, models: [] });
      testState.agentConfig = undefined;
      testState.sessionStorePath = undefined;
      testState.sessionConfig = undefined;
      if (webchatWs) {
        webchatWs.close();
      }
      await Promise.all([...tempDirs.dirs].map((dir) => removeTempDir(dir)));
    }
  });

  test("chat.send accepts the backing session id returned by chat.history", async () => {
    await withMainSessionStore(async () => {
      const sessionId = (await readHistory())?.sessionId;
      expect(sessionId).toBe("sess-main");

      const runId = "idem-chat-send-history-session-id";
      const sendRes = await sendChat(runId, {
        sessionId,
        message: "/context list",
      });
      expect(sendRes.ok).toBe(true);
      expect(sendRes.payload?.status).toBe("started");

      await waitForAgentRunDrained(runId);
    });
  });

  test("chat.history applies the reset kept-tail cut and preserves its marker", async () => {
    await withMainSessionStore(async () => {
      await writeMainChatSessionTranscript(createResetKeptTailTranscriptFixture(), "sess-main", {
        sessionKey: "main",
      });

      expect(collectHistoryTextValues((await readHistory())?.messages ?? [])).toEqual([
        "kept question",
        "kept answer",
        "Reset",
        "new turn",
      ]);
    });
  });

  test.each(["NUL", "overdepth", "type-only", "type-only-after-prefix", "NUL-ID"])(
    "chat.history preserves imported inheritance after %s legacy rows",
    async (kind) => {
      await withMainSessionStore(async (dir) => {
        const sessionId = "sess-main";
        const copiedId = kind === "NUL-ID" ? "legacy\0answer" : "legacy-answer";
        const scope = {
          agentId: "main",
          sessionKey: "agent:main:main",
          storePath: path.join(dir, "sessions.json"),
        };
        const invalidHeader = { type: "session", inheritedThrough: ["local-answer"] };
        const prefix =
          kind === "type-only"
            ? [invalidHeader]
            : kind === "type-only-after-prefix"
              ? [null, invalidHeader]
              : [null];
        await seedUnindexedTranscriptForTest({
          ...scope,
          entry: { sessionId, updatedAt: Date.now() },
          events: [
            ...prefix,
            {
              type: "session",
              version: 3,
              id: sessionId,
              inheritedThrough: [copiedId],
            },
            {
              type: "message",
              id: copiedId,
              parentId: null,
              message: assistantContent("Readable imported history", 1),
            },
            {
              type: "message",
              id: "local-answer",
              parentId: copiedId,
              message: assistantContent("Local answer", 2),
            },
          ].map((event, seq) => ({
            session_id: sessionId,
            seq,
            event_json: JSON.stringify(event),
            created_at: seq,
          })),
        });
        if (kind === "NUL" || kind === "overdepth" || kind === "NUL-ID") {
          runOpenClawAgentWriteTransaction(
            ({ db }) => {
              db.prepare(
                "UPDATE transcript_events SET event_json = ? WHERE session_id = ? AND seq = 0",
              ).run(
                kind === "overdepth" ? "[".repeat(1001) + "0" + "]".repeat(1001) : "null\0",
                sessionId,
              );
            },
            toDatabaseOptions(resolveSqliteScope(scope)),
          );
        }

        const history = await rpcReq<{ messages: unknown[] }>(ws, "chat.history", {
          sessionKey: "main",
        });
        expect(history.ok, JSON.stringify(history.error)).toBe(true);
        expect(collectHistoryTextValues(history.payload?.messages ?? [])).toEqual([
          "Readable imported history",
          "Local answer",
        ]);
        expect(history.payload?.messages).toMatchObject([
          {
            __openclaw: {
              id: copiedId,
              transcriptPosition: { rawSeq: prefix.length + 1, inherited: true },
            },
          },
          { __openclaw: { id: "local-answer", transcriptPosition: { rawSeq: prefix.length + 2 } } },
        ]);
        expect(history.payload?.messages[1]).not.toHaveProperty(
          "__openclaw.transcriptPosition.inherited",
        );
      });
    },
  );

  const contextOverflowCopy =
    "Context overflow: prompt too large for the model. Try /reset (or /new) to start a fresh session, or use a larger-context model.";

  test.each([
    [
      "structured context-overflow code",
      "context_overflow",
      "private upstream body: 203557 tokens sent",
      contextOverflowCopy,
    ],
    [
      "token-per-minute rate limit",
      "rate_limit_exceeded",
      "413 request too large: 203557 tokens per minute (TPM)",
      "⚠️ The AI service needs a short break. Please try again in a few minutes.",
    ],
    [
      "private upstream failure",
      undefined,
      "private upstream at secret.internal.example failed",
      "The agent run failed before producing a reply.",
    ],
  ] as const)(
    "chat.history safely displays %s over authenticated WebSocket",
    async (_name, errorCode, errorMessage, expected) => {
      const historyMessages = await loadChatHistoryWithMessages([
        {
          role: "assistant",
          content: [],
          stopReason: "error",
          ...(errorCode ? { errorCode } : {}),
          errorMessage,
          timestamp: 1,
        },
      ]);

      expect(collectHistoryTextValues(historyMessages)).toEqual([expected]);
      const wirePayload = JSON.stringify(historyMessages);
      expect(wirePayload).not.toContain("203557");
      expect(wirePayload).not.toContain("196607");
      expect(wirePayload).not.toContain("secret.internal.example");
      expect(historyMessages[0]).not.toHaveProperty("errorCode");
      expect(historyMessages[0]).not.toHaveProperty("errorType");
      expect(historyMessages[0]).not.toHaveProperty("errorMessage");
    },
  );

  test.each([
    {
      name: "hides assistant control replies in Responses output blocks",
      messages: [
        assistantContent("NO_REPLY", 1, "output_text"),
        assistantContent("visible response", 2, "output_text"),
        assistantContent("NO_REPLY", 3, "input_text"),
        assistantContent("visible assistant input", 4, "input_text"),
      ],
      expected: ["assistant:visible response", "assistant:visible assistant input"],
    },
    {
      name: "hides commentary-only assistant entries",
      messages: [
        createGatewayHistoryText("user", "hello", 1),
        { ...assistantContent("thinking like caveman", 2), phase: "commentary" },
        createGatewayHistoryText("assistant", "real reply", 3),
      ],
      expected: ["user:hello", "assistant:real reply"],
    },
    {
      name: "preserves literal announce/reply skip text outside its owning protocol",
      messages: [
        createGatewayHistoryText("assistant", "ANNOUNCE_SKIP", 1),
        createGatewayHistoryText("assistant", "REPLY_SKIP", 2),
        textFieldReply("ANNOUNCE_SKIP", 3),
        createGatewayHistoryText("assistant", "real reply", 4),
      ],
      expected: [
        "assistant:ANNOUNCE_SKIP",
        "assistant:REPLY_SKIP",
        "assistant:real text field reply",
        "assistant:real reply",
      ],
    },
    {
      name: "hides assistant NO_REPLY-only entries and keeps mixed-content assistant entries",
      messages: [
        createGatewayHistoryText("user", "hello", 1),
        createGatewayHistoryText("assistant", "NO_REPLY", 2),
        createGatewayHistoryText("assistant", "real reply", 3),
        textFieldReply("NO_REPLY", 4),
        createGatewayHistoryText("user", "NO_REPLY", 5),
        createGatewayHistoryText("assistant", "<think>Sent.</think><final>NO_REPLY</final>", 5),
        {
          role: "assistant",
          content: [
            { type: "text", text: "NO_REPLY" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } },
          ],
          timestamp: 6,
        },
      ],
      expected: [
        "user:hello",
        "assistant:real reply",
        "assistant:real text field reply",
        "user:NO_REPLY",
        "assistant:NO_REPLY",
      ],
    },
  ])("chat.history $name", async ({ messages, expected }) => {
    const historyMessages = await loadChatHistoryWithMessages(messages);
    const roleAndText = historyMessages.map((message) => {
      const entry = isRecord(message) ? message : {};
      const role = typeof entry.role === "string" ? entry.role : "unknown";
      const text = collectHistoryTextValues([message])[0] ?? "";
      return `${role}:${text}`;
    });

    expect(roleAndText).toEqual(expected);
  });
});
