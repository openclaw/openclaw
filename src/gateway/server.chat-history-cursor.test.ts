import path from "node:path";
import { createSessionProjection, reduceSessionProjection } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { extractText } from "../../ui/src/lib/chat/message-extract.ts";
import { extractToolCardsCached } from "../../ui/src/lib/chat/tool-cards.ts";
import { resolveAssistantReplyPhase } from "../../ui/src/pages/chat/chat-assistant-reply.ts";
import { buildChatItems } from "../../ui/src/pages/chat/chat-thread-build.ts";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { HEARTBEAT_PROMPT } from "../auto-reply/heartbeat.js";
import { composeTranscriptDisplay } from "../chat/transcript-display-position.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-transcript-reconcile.js";
import { applyAssistantDeliveryDirectives } from "../config/sessions/transcript-assistant-delivery.js";
import {
  captureBlockedReply,
  runSplitToolResponse,
} from "../plugin-sdk/test-helpers/split-tool-response.js";
import { createNestedToolActivity } from "../sessions/nested-tool-activity.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../state/openclaw-agent-db.js";
import * as userProfileList from "../state/user-profile-list.js";
import { setAvatar } from "../state/user-profile-writes.worker.js";
import * as userProfiles from "../state/user-profiles.js";
import { useUserProfileCatalogForTest } from "../test-utils/user-profile-catalog.js";
import { buildControlUiUserAvatarPath } from "./control-ui-contract.js";
import * as managedOutgoingMedia from "./managed-image-attachments.js";
import { serializeGatewayFrame } from "./serialized-json.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import {
  disposeSessionReadContexts,
  initializeSessionReadContext,
} from "./server-methods/sessions-read-cache.test-support.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";
import { createTranscriptUpdateBroadcastHandler } from "./server-session-events.js";
import { readActivitySummarySource } from "./session-activity-summary-source.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { installGatewayTestHooks, testState, writeSessionStore } from "./test-helpers.js";
installGatewayTestHooks({ scope: "suite" });
const tempDirs = createTempDirTracker();
const prepareProfileCatalog = useUserProfileCatalogForTest();

type ChatMethod = "chat.history" | "chat.startup";
type History = { deltaCursor: string; messages: unknown[] };
type Envelope = { message: unknown; messageId: string; messageSeq: number };
type Delta = { kind: string; deltaCursor: string; messages: Envelope[] };
type RpcResult<T = Record<string, unknown>> = {
  error?: unknown;
  ok: boolean;
  payload?: T;
};

const sessionKey = "agent:main:main";
const sessionId = "cursor-session";

function transcriptEvent(id: string, parentId: string | null, role: string, content: unknown) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: { role, content, timestamp: Date.now() },
  };
}

function currentScope(storePath: string) {
  return { agentId: "main", sessionId, sessionKey, storePath };
}

function appendMessage(
  storePath: string,
  eventId: string,
  parentId: string,
  message: Parameters<typeof appendTranscriptMessage>[1]["message"],
) {
  return appendTranscriptMessage(currentScope(storePath), { eventId, parentId, message });
}

async function createCursorSession(
  initialEvents?: unknown[],
  metadata: Record<string, unknown> = {},
) {
  const directory = tempDirs.make("openclaw-history-cursor-");
  const storePath = path.join(directory, "sessions.json");
  testState.sessionStorePath = storePath;
  await writeSessionStore({
    entries: {
      main: { ...metadata, sessionId, updatedAt: Date.now() },
    },
  });
  await replaceTranscriptEvents(
    currentScope(storePath),
    (initialEvents ?? [transcriptEvent("cached", null, "user", "cached")]) as Parameters<
      typeof replaceTranscriptEvents
    >[1],
  );
  const config = { session: { store: storePath } };
  const context = createDirectChatContext({ getRuntimeConfig: () => config });
  await initializeSessionReadContext(context);
  return { context, storePath };
}

async function callChat<T extends Record<string, unknown>>(
  context: GatewayRequestContext,
  method: ChatMethod,
  params: Record<string, unknown> = {},
): Promise<RpcResult<T>> {
  const { chatHandlers } = await import("./server-methods/chat.js");
  const result: RpcResult<T> = { ok: false };
  await chatHandlers[method]?.({
    client: null,
    context,
    acceptsSerializedJson: true,
    isWebchatConnect: () => false,
    params: { sessionKey: "main", ...params },
    req: { id: method, method, params, type: "req" },
    respond: (ok, payload, error) => {
      result.ok = ok;
      result.payload = JSON.parse(
        serializeGatewayFrame({ type: "res", payload }).toString(),
      ).payload;
      result.error = error;
    },
  });
  return result;
}

function renderedMessages(messages: readonly unknown[]): unknown[] {
  return messages.map((message) => {
    const record = asOptionalRecord(message);
    const metadata = asOptionalRecord(record?.["__openclaw"]);
    if (!metadata) {
      return message;
    }
    const { recordTimestampMs: _recordTimestampMs, ...visibleMetadata } = metadata;
    return { ...record, __openclaw: visibleMetadata };
  });
}

function messageIds(messages: readonly unknown[]) {
  return messages.map((message) => asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.id);
}

function expectSenderDisplay(messages: unknown[], profileId: string, avatarUrl: string) {
  for (const message of messages) {
    expect(message).toMatchObject({
      __openclaw: {
        senderIdentity: { type: "profile", id: profileId },
        senderProfileAvatarUrl: avatarUrl,
      },
    });
  }
}

afterEach(async () => {
  await disposeSessionReadContexts();
  for (const directory of tempDirs.dirs) {
    await closeOpenClawAgentDatabasesAsync(directory);
    closeOpenClawAgentDatabasesForTest(directory);
  }
  testState.sessionStorePath = undefined;
  tempDirs.cleanup();
});

describe("chat.history cursor catch-up", () => {
  test("keeps live and cursor sequences identical after compaction and a same-session reset", async () => {
    const oldEvents: Array<Record<string, unknown>> = [];
    for (let turn = 1; turn <= 3; turn += 1) {
      oldEvents.push({
        type: "message",
        id: `old-user-${turn}`,
        message: { role: "user", content: `ARCHIVED_USER_${turn}` },
      });
      if (turn === 1) {
        oldEvents.push(
          { type: "thinking_level_change", id: "thinking", thinkingLevel: "off" },
          { type: "custom", id: "model", customType: "model-snapshot" },
        );
      }
      oldEvents.push(
        {
          type: "message",
          id: `old-reply-${turn}`,
          message: { role: "assistant", content: `ARCHIVED_REPLY_${turn}` },
        },
        {
          type: "custom",
          id: `old-bootstrap-${turn}`,
          customType: "openclaw:bootstrap-context:full",
        },
      );
    }
    for (const [index, event] of oldEvents.entries()) {
      event.parentId = oldEvents[index - 1]?.id ?? null;
    }
    const { context, storePath } = await createCursorSession(
      [{ type: "session", version: 3, id: sessionId }, ...oldEvents],
      {
        compactionCheckpoints: [
          {
            preCompaction: { sessionId },
            postCompaction: { sessionId, entryId: "fresh-compaction" },
            tokensBefore: 42_000,
            tokensAfter: 8_000,
          },
        ],
      },
    );
    const scope = currentScope(storePath);
    await appendTranscriptEvent(scope, {
      type: "compaction",
      id: "old-compaction",
      parentId: "old-bootstrap-3",
      summary: "old summary",
      firstKeptEntryId: "old-user-3",
      timestamp: new Date().toISOString(),
    });
    await appendTranscriptEvent(scope, {
      type: "reset",
      id: "reset",
      parentId: "old-compaction",
      reason: "reset",
      timestamp: new Date().toISOString(),
    });
    const cleanup = vi
      .spyOn(managedOutgoingMedia, "cleanupManagedOutgoingMediaRecords")
      .mockResolvedValue(undefined);
    onTestFinished(() => cleanup.mockRestore());
    const cached = await callChat<History>(context, "chat.history");
    expect(cached.ok).toBe(true);
    expect(cleanup).not.toHaveBeenCalled();
    cleanup.mockRestore();
    expect(cached.payload?.messages).toMatchObject([
      { __openclaw: { id: "reset", seq: 1, transcriptPosition: { rawSeq: 13 } } },
    ]);
    let cursor = cached.payload!.deltaCursor;
    let projection = createSessionProjection({ sessionId, sessionKey }, cached.payload!.messages);
    const broadcast = vi.fn();
    const handler = createTranscriptUpdateBroadcastHandler({
      getSessionRowProjection: () => getSessionRowProjection(context),
      broadcastToConnIds: broadcast,
      sessionEventSubscribers: { getAll: () => new Set<string>() },
      sessionMessageSubscribers: { get: () => new Set(["subscriber"]) },
    });
    const replay = (envelope: Envelope) => {
      projection = reduceSessionProjection(projection, {
        type: "messagePersisted",
        message: envelope.message,
        envelope,
        sessionId,
        sessionKey,
      });
    };
    let parentId = "reset";
    for (let turn = 1; turn <= 3; turn += 1) {
      for (const role of ["user", "assistant"] as const) {
        const id = `fresh-${role}-${turn}`;
        const message = { role, content: `FRESH_${role === "user" ? "USER" : "REPLY"}_${turn}` };
        const appended = await appendTranscriptMessage(scope, { eventId: id, parentId, message });
        parentId = id;
        broadcast.mockClear();
        await handler({
          target: scope,
          messageId: id,
          message: appended!.message,
          ...(appended?.anchor ? { anchor: appended.anchor } : {}),
        });
        expect(broadcast).toHaveBeenCalledTimes(1);
        expect(broadcast.mock.calls[0]?.[0]).toBe("session.message");
        const live = broadcast.mock.calls[0]?.[1] as Envelope;
        replay(live);
        const delta = await callChat<Delta>(context, "chat.history", { cursor });
        expect(delta).toMatchObject({ ok: true, payload: { kind: "delta" } });
        expect(delta.payload!.messages).toHaveLength(1);
        const caughtUp = delta.payload!.messages[0]!;
        expect.soft(caughtUp.messageSeq).toBe(live.messageSeq);
        expect.soft(renderedMessages([caughtUp.message])).toEqual(renderedMessages([live.message]));
        replay(caughtUp);
        cursor = delta.payload!.deltaCursor;
      }
      const bootstrapId = `fresh-bootstrap-${turn}`;
      await appendTranscriptEvent(scope, {
        type: "custom",
        id: bootstrapId,
        parentId,
        customType: "openclaw:bootstrap-context:full",
      });
      parentId = bootstrapId;
    }
    const fresh = await callChat<History>(context, "chat.history");
    expect
      .soft(renderedMessages(projection.messages))
      .toEqual(renderedMessages(fresh.payload!.messages));
    const expectedIds = [
      "reset",
      ...[1, 2, 3].flatMap((n) => [`fresh-user-${n}`, `fresh-assistant-${n}`]),
    ];
    expect.soft(messageIds(projection.messages)).toEqual(expectedIds);
    await appendTranscriptEvent(scope, {
      type: "compaction",
      id: "fresh-compaction",
      parentId,
      summary: "fresh summary",
      firstKeptEntryId: "fresh-user-3",
      timestamp: new Date().toISOString(),
    });
    expect(await callChat(context, "chat.history", { cursor })).toMatchObject({
      ok: true,
      payload: { kind: "reset" },
    });
    const reloaded = await callChat<History>(context, "chat.history");
    expect(messageIds(reloaded.payload!.messages)).toEqual([...expectedIds, "fresh-compaction"]);
    expect(reloaded.payload!.messages.at(-1)).toMatchObject({
      __openclaw: { tokensBefore: 42_000, tokensAfter: 8_000 },
    });
  });

  test("composes nested completions identically after cursor catch-up and fresh history", async () => {
    const { context, storePath } = await createCursorSession();
    const cached = await callChat<History>(context, "chat.history");
    let parentId = "cached";
    for (const [id, afterEntryId, startOrder] of [
      ["exec", undefined, 0],
      ["wait", undefined, 0],
      ["second", "exec", 1],
      ["first", "exec", 0],
      ["later", "second", 2],
    ] as const) {
      const message =
        afterEntryId === undefined
          ? { role: "assistant", content: id }
          : createNestedToolActivity({
              runId: "nested-run",
              scopeId: "attempt",
              afterEntryId,
              startOrder,
              parentToolCallId: "exec",
              toolCallId: id,
              toolName: "read",
              input: {},
              result: { content: [{ type: "text", text: id }] },
              isError: false,
              startedAt: 1,
              timestamp: 2,
            });
      await appendMessage(storePath, id, parentId, message);
      parentId = id;
    }
    const delta = await callChat<Delta>(context, "chat.history", {
      cursor: cached.payload?.deltaCursor,
    });
    const fresh = await callChat<History>(context, "chat.history");
    expect(delta).toMatchObject({ ok: true, payload: { kind: "delta" } });
    expect(fresh.ok).toBe(true);
    let projection = createSessionProjection(
      { sessionId, sessionKey },
      cached.payload?.messages ?? [],
    );
    for (const envelope of delta.payload?.messages ?? []) {
      projection = reduceSessionProjection(projection, {
        type: "messagePersisted",
        message: envelope.message,
        envelope,
        sessionId,
        sessionKey,
      });
    }
    const composed = composeTranscriptDisplay([...projection.messages]);
    expect(renderedMessages(composed)).toEqual(renderedMessages(fresh.payload?.messages ?? []));
    expect(messageIds(composed)).toEqual(["cached", "exec", "first", "second", "wait", "later"]);
  });

  test("refreshes sender display across transferred history pages and cursor deltas", async () => {
    await prepareProfileCatalog();
    const { context, storePath } = await createCursorSession();
    const profile = userProfiles.ensureProfileForEmail("cursor-profile@example.test");
    const cached = await callChat<{ deltaCursor: string }>(context, "chat.history");
    expect(cached.ok).toBe(true);
    expect(cached.payload?.deltaCursor).toEqual(expect.any(String));
    let parentId = "cached";
    for (let index = 0; index < 3; index += 1) {
      const eventId = `profile-message-${index}`;
      await appendMessage(storePath, eventId, parentId, {
        role: "user",
        content: `question ${index}`,
        __openclaw: { senderIdentity: { type: "profile", id: profile.id } },
      });
      parentId = eventId;
    }
    const avatarUrls: string[] = [];
    for (const byte of [1, 2]) {
      expect(setAvatar(profile.id, new Uint8Array([byte]), "image/png").ok).toBe(true);
      const { avatarRevision } = userProfileList.getUserProfileDisplay(profile.id);
      const avatarUrl = buildControlUiUserAvatarPath(profile.id, avatarRevision);
      avatarUrls.push(avatarUrl);
      const history = await callChat<History>(context, "chat.history");
      expect(history.ok).toBe(true);
      expect(history.payload?.messages).toHaveLength(4);
      expectSenderDisplay(history.payload?.messages.slice(-3) ?? [], profile.id, avatarUrl);
      const delta = await callChat<Delta>(context, "chat.history", {
        cursor: cached.payload?.deltaCursor,
      });
      expect(delta).toMatchObject({ ok: true, payload: { kind: "delta" } });
      expect(delta.payload?.messages).toHaveLength(3);
      expectSenderDisplay(
        delta.payload?.messages.map(({ message }) => message) ?? [],
        profile.id,
        avatarUrl,
      );
    }
    expect(avatarUrls[1]).not.toBe(avatarUrls[0]);
  });

  test.each<{
    text: Parameters<typeof captureBlockedReply>[0];
    enforce: boolean;
    replies: string[];
    followUp?: Parameters<typeof captureBlockedReply>[3];
    progress?: string;
    mediaUrls?: string[];
  }>([
    ...[false, true].flatMap((enforce) =>
      [false, true].map((sameItem) => ({
        text: [
          enforce ? "<final>\n~~~" : "~~~",
          "ts\nconst n = 1;\n~~~" + (enforce ? "\n</final>" : ""),
        ].map((text, index) => ({
          type: "text" as const,
          text,
          textSignature: JSON.stringify({
            v: 1,
            phase: "final_answer",
            id: sameItem ? "code" : "code-" + index,
          }),
        })),
        enforce,
        replies: [sameItem ? "~~~ts\nconst n = 1;\n~~~" : "~~~\nts\nconst n = 1;\n~~~"],
      })),
    ),
    { text: "<tool_call>", enforce: false, replies: ["Counter B."] },
    {
      text: ["~~~sh\necho ready", "~~~\nTool call: lookup\nArguments:", '{"counter":"B"}'].map(
        (text, index) => ({
          type: "text" as const,
          text,
          textSignature: JSON.stringify({ v: 1, id: "item-" + index, phase: "final_answer" }),
        }),
      ),
      enforce: false,
      replies: ['~~~sh\necho ready\n~~~\n{"counter":"B"}'],
    },
    ...["Tool call: lookup", "Tool call: lookup\nArguments:", "<tool_call>"].map((header) => {
      const json = '{"counter":"B"}';
      const progress = "Checking.";
      return {
        text: [header, progress, json].map((text, index) => ({
          type: "text" as const,
          text,
          textSignature: JSON.stringify({
            v: 1,
            id: "item-" + index,
            phase: index === 1 ? "commentary" : "final_answer",
          }),
        })),
        enforce: false,
        progress,
        replies: [json],
      };
    }),
    { text: "Tool result: <final>Done.</final>", enforce: true, replies: ["Counter B."] },
    {
      text: "<final>Done.\nTool result: OK</final>\nOutside the answer.",
      enforce: true,
      replies: ["Done."],
    },
    {
      text: "<final>```ts\nconst n=1;\n```\n[[reply_to_current]]\nAfter</final>",
      enforce: true,
      replies: ["```ts\nconst n=1;\n```\n\nAfter"],
    },
    { text: "", followUp: "Checking again.", enforce: true, replies: [] },
    ...["alone", "before", "after"].map((order) => {
      const note = {
        type: "text" as const,
        text: "Checking.",
        textSignature: JSON.stringify({ v: 1, id: "progress", phase: "commentary" }),
      };
      const draft = { type: "text" as const, text: "Unconfirmed." };
      const followUp =
        order === "alone" ? [note] : order === "before" ? [note, draft] : [draft, note];
      return { text: "", followUp, enforce: true, progress: note.text, replies: [] };
    }),
    { text: "", followUp: "Counter B.", enforce: false, replies: ["Counter B."] },
    { text: "Checking again. <final>Counter B.</final>", enforce: true, replies: ["Counter B."] },
    {
      text: "Checking again. <final>Counter B.</final>",
      enforce: false,
      replies: ["Checking again. Counter B."],
    },
    { text: ["<fin", "al>Counter B.</final>"], enforce: true, replies: ["Counter B."] },
    {
      text: [
        "NO_",
        {
          type: "text" as const,
          text: "Checking.",
          textSignature: JSON.stringify({ v: 1, id: "progress", phase: "commentary" }),
        },
        "REPLY",
      ],
      enforce: false,
      progress: "Checking.",
      replies: ["NO_\nREPLY"],
    },
    { text: ["NO_REPLY"], enforce: false, replies: [] },
    {
      text: [
        {
          type: "text" as const,
          text: "Checking.",
          textSignature: JSON.stringify({ v: 1, id: "photo", phase: "commentary" }),
        },
        "Unconfirmed.",
      ],
      mediaUrls: ["https://example.test/counter.png"],
      enforce: true,
      progress: "Checking.",
      replies: [],
    },
    ...["before", "after"].map((order) => {
      const progress = {
        type: "text" as const,
        text: "Checking.",
        textSignature: JSON.stringify({ v: 1, id: "note", phase: "commentary" }),
      };
      const tagged = "<final>Counter B.</final>";
      return {
        text: order === "before" ? [progress, tagged] : [tagged, progress],
        enforce: true,
        progress: progress.text,
        replies: ["Counter B."],
      };
    }),
    { text: ["<final>Counter B.</fi", "nal>"], enforce: true, replies: ["Counter B."] },
    {
      text: "Checking again. <final>NO_REPLY [[reply_to_current]]</final>",
      enforce: true,
      replies: [],
    },
    { text: "<|im_end|>\n<|im_end|>", enforce: false, replies: ["Counter B."] },
    {
      text: '<tool_call>{"example":"<final>Done</final>"}</tool_call>',
      enforce: true,
      replies: ["Counter B."],
    },
    {
      text: "",
      followUp: "Checking again. <final>[[reply_to_current]] NO_REPLY</final>",
      enforce: true,
      replies: [],
    },
    {
      text: "Checking again. <final>[[reply_to_current]] NO_REPLY</final>",
      enforce: true,
      replies: [],
    },
  ])(
    "reopens a blocked call without publishing control text: $text (enforced=$enforce, follow-up=$followUp)",
    async ({ text, enforce, replies, followUp, progress, mediaUrls }) => {
      const { context, storePath } = await createCursorSession([]);
      const scope = currentScope(storePath);
      const manager = await SessionManager.openAsync(scope);
      const { agent, reads, requests } = captureBlockedReply(
        text,
        enforce,
        "Counter B.",
        followUp,
        mediaUrls,
      );
      agent.subscribe(async (event) => {
        if (event.type !== "message_end") {
          return;
        }
        const message = event.message;
        if (message.role === "assistant") {
          await manager.appendMessageAsync(
            applyAssistantDeliveryDirectives(structuredClone(message)),
          );
        } else if (message.role === "user" || message.role === "toolResult") {
          await manager.appendMessageAsync(message);
        }
      });
      await agent.prompt("Where is the counter?");
      expect(reads).toHaveLength(19);
      if (Array.isArray(text)) {
        expect(requests).toHaveLength(2);
      }
      const saved = (await SessionManager.openAsync(scope)).getBranch();
      if (Array.isArray(followUp)) {
        expect(requests).toHaveLength(3);
        expect(saved).toContainEqual(
          expect.objectContaining({
            type: "message",
            message: expect.objectContaining({
              role: "assistant",
              content: followUp,
              openclawDisplayContent: followUp.filter((part) => part.text === progress),
            }),
          }),
        );
      }
      if (progress && enforce && Array.isArray(text)) {
        const original = text.map((part) =>
          typeof part === "string" ? { type: "text", text: part } : part,
        );
        const projected = mediaUrls
          ? original.filter((part) => part.text === progress)
          : original.map((part) =>
              part.text === progress
                ? part
                : {
                    type: "text",
                    text: "Counter B.",
                    textSignature: JSON.stringify({ v: 1, phase: "final_answer" }),
                  },
            );
        if (mediaUrls) {
          expect(saved.at(-1)).toMatchObject({ message: { openclawDelivery: { mediaUrls } } });
        }
        expect(saved).toContainEqual(
          expect.objectContaining({
            type: "message",
            message: expect.objectContaining({
              role: "assistant",
              content: original,
              openclawDisplayContent: projected,
            }),
          }),
        );
      }
      if (text === "Checking again. <final>Counter B.</final>") {
        expect(
          saved.some(
            (row) =>
              row.type === "message" &&
              row.message.role === "assistant" &&
              row.message.content.some((block) => block.type === "text" && block.text === text),
          ),
        ).toBe(true);
      }
      expect(
        saved.some(
          (row) =>
            row.type === "message" &&
            row.message.role === "toolResult" &&
            row.message.toolCallId === "blocked" &&
            row.message.isError,
        ),
      ).toBe(true);
      const history = await callChat<History>(context, "chat.history");
      expect(history.ok).toBe(true);
      const messages = history.payload!.messages;
      const assistants = messages.filter((row) => asOptionalRecord(row)?.role === "assistant");
      if (progress) {
        expect(
          assistants
            .filter((row) => resolveAssistantReplyPhase(row) === "commentary")
            .map((row) => extractText(row)),
        ).toEqual([progress]);
      }
      expect(
        assistants
          .filter((row) => !progress || resolveAssistantReplyPhase(row) !== "commentary")
          .flatMap((row) => extractText(row) || []),
      ).toEqual(replies);
    },
  );

  test.each([
    ["~~~", "ts\nconst n = 1;\n~~~"],
    ["~~~", "hello\n~~~"],
    ["~~~", "text\nstatus=ready\n~~~"],
    ["~~~", "~/bin/check\n~~~"],
    ["```", "`value`\n```"],
    ["~~~", "bash\n~~~"],
    ["```", "hello\nworld\n```"],
    ["```", "python\n>>> 2 + 2\n4\n```"],
  ])("preserves code in ordinary saved replies split after %s before %s", async (marker, body) => {
    const { context } = await createCursorSession(
      ["unsigned", "same", "distinct"].map((identity, index) =>
        transcriptEvent(
          "example-" + index,
          index ? "example-" + (index - 1) : null,
          "assistant",
          [marker, body].map((text, part) => ({
            type: "text",
            text,
            textSignature:
              identity === "unsigned"
                ? undefined
                : JSON.stringify({
                    v: 1,
                    phase: "final_answer",
                    id: identity === "same" ? "code" : "code-" + part,
                  }),
          })),
        ),
      ),
    );
    const history = await callChat<History>(context, "chat.history");
    expect(history.ok).toBe(true);
    const expected = marker + "\n" + body;
    expect(history.payload?.messages.map((row) => extractText(row))).toEqual([
      expected,
      expected,
      expected,
    ]);
  });

  test("keeps a literal fence inside a longer saved example across provider items", async () => {
    const parts = ["````md", "```", "ts\nconst n = 1;\n````"];
    const { context } = await createCursorSession([
      transcriptEvent(
        "example",
        null,
        "assistant",
        parts.map((text, index) => ({
          type: "text",
          text,
          textSignature: JSON.stringify({
            v: 1,
            phase: "final_answer",
            id: index ? "body" : "start",
          }),
        })),
      ),
    ]);
    const history = await callChat<History>(context, "chat.history");
    expect(history.payload?.messages.map((row) => extractText(row))).toEqual([parts.join("\n")]);
  });

  test.each([true, false])(
    "reopens held pre-call text as progress (async=%s)",
    async (asyncCall) => {
      const { context, storePath } = await createCursorSession([]);
      const scope = currentScope(storePath);
      const manager = await SessionManager.openAsync(scope);
      const requests = await runSplitToolResponse(asyncCall, async (message) => {
        await manager.appendMessageAsync(message);
      });
      expect(requests).toHaveLength(3);
      const reopened = (await SessionManager.openAsync(scope))
        .getBranch()
        .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
      expect.soft(reopened).toMatchObject([
        { role: "user" },
        {
          role: "assistant",
          content: [{ text: "Checking the counter." }, { type: "toolCall", id: "lookup_1" }],
          openclawDisplayContent: [
            {
              type: "text",
              text: "Checking the counter.",
              textSignature: JSON.stringify({ v: 1, phase: "commentary" }),
            },
            { type: "toolCall", id: "lookup_1" },
          ],
          stopReason: "toolUse",
          openclawSplitAnswer: true,
          usage: { totalTokens: 0 },
        },
        { role: "toolResult", toolCallId: "lookup_1" },
        {
          role: "assistant",
          content: [{ text: "The counter might be closed." }],
          endTurn: false,
          usage: { totalTokens: 8 },
        },
        { role: "assistant", content: [{ text: "Counter B is open." }] },
        { role: "user", content: expect.anything() },
        { role: "assistant", content: [{ text: "It is near the entrance." }] },
      ]);
      const history = await callChat<History>(context, "chat.history");
      expect(history.ok).toBe(true);
      const messages = history.payload!.messages;
      for (const persistCommentary of [false, true]) {
        const items = buildChatItems({
          paneId: "reopened",
          sessionKey,
          messages,
          streamSegments: [],
          toolMessages: [],
          stream: null,
          streamStartedAt: null,
          showToolCalls: true,
          persistCommentary,
        });
        const groups = items.flatMap((item) => (item.kind === "group" ? [item] : []));
        const replies = groups
          .filter((group) => group.role === "assistant")
          .flatMap((group) => group.messages.map(({ message }) => message));
        const progress = replies.filter(
          (message) => resolveAssistantReplyPhase(message) === "commentary",
        );
        expect(
          progress.map(extractText).filter((text) => text === "Checking the counter."),
        ).toEqual(persistCommentary ? ["Checking the counter."] : []);
        expect(
          replies
            .filter((message) => resolveAssistantReplyPhase(message) !== "commentary")
            .flatMap((message) => extractText(message) || []),
        ).toEqual(["Counter B is open.", "It is near the entrance."]);
        expect(
          groups.flatMap((group) =>
            group.messages.flatMap(({ message }) => extractToolCardsCached(message)),
          ),
        ).toContainEqual(
          expect.objectContaining({
            name: "lookup",
            callId: "lookup_1",
            outputText: "lookup result",
          }),
        );
      }
      expect.soft(messages).toContainEqual(
        expect.objectContaining({
          openclawStreamFallback: expect.objectContaining({
            replacementText: "Checking the counter.",
          }),
        }),
      );
      expect(messages).toContainEqual(
        expect.objectContaining({
          content: [expect.objectContaining({ type: "toolCall", id: "lookup_1" })],
        }),
      );
      expect(messages).toContainEqual(
        expect.objectContaining({ role: "toolResult", toolCallId: "lookup_1" }),
      );
    },
  );

  test("keeps the recovered answer after a commentary reset and in the recap", async () => {
    const { context, storePath } = await createCursorSession();
    const cached = await callChat<History>(context, "chat.history");
    expect(cached.payload?.deltaCursor).toEqual(expect.any(String));
    const answer = {
      type: "text",
      text: "Use counter B.",
      textSignature: JSON.stringify({ v: 1, id: "msg_answer" }),
    };
    await appendMessage(storePath, "recovered", "cached", {
      role: "assistant",
      stopReason: "stop",
      openclawSplitAnswer: true,
      content: [
        {
          type: "text",
          text: "Checking.",
          textSignature: JSON.stringify({ v: 1, id: "msg_note", phase: "commentary" }),
        },
        answer,
      ],
      timestamp: 2,
    });
    const delta = await callChat<Delta>(context, "chat.history", {
      cursor: cached.payload?.deltaCursor,
    });
    expect(delta).toMatchObject({ ok: true, payload: { kind: "reset" } });
    const reloaded = await callChat<History>(context, "chat.history");
    expect(reloaded).toMatchObject({
      ok: true,
      payload: {
        deltaCursor: expect.any(String),
        messages: [
          { role: "user" },
          {
            role: "assistant",
            content: [{ text: "Checking." }],
            openclawStreamFallback: { source: "segment", itemId: "msg_note" },
          },
          { role: "assistant", content: [answer] },
        ],
      },
    });
    const recap = await readActivitySummarySource({
      scope: currentScope(storePath),
      assertCurrent() {},
    });
    expect(recap?.notes).toEqual(["user: cached", "assistant: Use counter B."]);
  });

  test.each([
    { name: "no sibling", sibling: [] },
    {
      name: "a tool sibling",
      sibling: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
    },
  ])("keeps heartbeat boundaries after filtered commentary with $name", async ({ sibling }) => {
    const { context, storePath } = await createCursorSession();
    const cached = await callChat<{ deltaCursor: string }>(context, "chat.history");
    expect(cached.ok).toBe(true);
    expect(cached.payload?.deltaCursor).toEqual(expect.any(String));
    await appendMessage(storePath, "heartbeat", "cached", {
      role: "user",
      content: HEARTBEAT_PROMPT,
      timestamp: 2,
    });
    await appendMessage(storePath, "commentary", "heartbeat", {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "NO_REPLY",
          textSignature: JSON.stringify({ v: 1, id: "commentary", phase: "commentary" }),
        },
        ...sibling,
      ],
      timestamp: 3,
    });
    await appendMessage(storePath, "after-commentary", "commentary", {
      role: "assistant",
      content: "visible after commentary",
      timestamp: 4,
    });

    const delta = await callChat<{
      kind: string;
      messages: Array<{ messageId: string; message: Record<string, unknown> }>;
    }>(context, "chat.history", { cursor: cached.payload?.deltaCursor });
    expect(delta).toMatchObject({ ok: true, payload: { kind: "delta" } });
    expect(
      delta.payload?.messages.map(({ messageId, message }) => ({
        messageId,
        content: message.content,
        turnBoundary: asOptionalRecord(message["__openclaw"])?.turnBoundary === true,
      })),
    ).toEqual([
      ...(sibling.length > 0
        ? [{ messageId: "commentary", content: sibling, turnBoundary: true }]
        : []),
      {
        messageId: "after-commentary",
        content: "visible after commentary",
        turnBoundary: sibling.length === 0,
      },
    ]);
  });

  test("offers backscroll without an unusable delta cursor after switching away from Claude", async () => {
    const { context } = await createCursorSession(
      [
        transcriptEvent("first", null, "user", "First"),
        transcriptEvent("last", "first", "assistant", "Last"),
      ],
      {
        providerOverride: "openai",
        modelOverride: "gpt-4.1",
        cliSessionBindings: { "claude-cli": { sessionId: "prior-claude" } },
      },
    );
    const page = await callChat(context, "chat.history", { limit: 1 });
    expect(page).toMatchObject({ ok: true, payload: { olderCursor: expect.any(String) } });
    expect(page.payload).not.toHaveProperty("deltaCursor");
    const older = await callChat(context, "chat.history", { cursor: page.payload?.olderCursor });
    expect(older.payload?.messages).toMatchObject([{ __openclaw: { id: "first" } }]);
  });

  test("resets cached history after an appended leaf rewinds the active branch", async () => {
    const { context, storePath } = await createCursorSession([
      transcriptEvent("root", null, "user", "retained"),
      transcriptEvent("abandoned", "root", "assistant", "rejected draft"),
    ]);
    const cached = await callChat<{ deltaCursor: string }>(context, "chat.history");
    expect(cached).toMatchObject({
      ok: true,
      payload: {
        deltaCursor: expect.any(String),
        messages: [{ __openclaw: { id: "root" } }, { __openclaw: { id: "abandoned" } }],
      },
    });
    const scope = currentScope(storePath);
    await appendTranscriptEvent(scope, {
      type: "leaf",
      id: "rewind",
      parentId: "abandoned",
      targetId: "root",
      appendParentId: "root",
    });
    await waitForSessionTranscriptProjection(scope);

    const fresh = await callChat(context, "chat.history");
    expect(fresh).toMatchObject({
      ok: true,
      payload: { messages: [{ __openclaw: { id: "root" } }] },
    });
    const delta = await callChat(context, "chat.history", { cursor: cached.payload!.deltaCursor });
    expect(delta).toMatchObject({ ok: true, payload: { kind: "reset" } });
  });

  test.each(["offset", "messageId"] as const)("rejects cursor with %s", async (field) => {
    const { context } = await createCursorSession();
    const result = await callChat(context, "chat.history", {
      cursor: "cursor",
      [field]: field === "offset" ? 0 : "cached",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: "INVALID_REQUEST" });
  });

  test("chat.startup returns startup projections with a delta", async () => {
    const { context, storePath } = await createCursorSession();
    context.readChatStartupProjection = async () => ({
      metadata: { swarmEnabled: false },
      sessionModelCatalog: [],
      defaultModelCatalog: [],
    });
    const page = await callChat<{ deltaCursor?: string }>(context, "chat.startup");
    await appendMessage(storePath, "startup-append", "cached", {
      role: "assistant",
      content: "startup delta",
      timestamp: 2,
    });
    const delta = await callChat(context, "chat.startup", { cursor: page.payload?.deltaCursor });
    expect(delta).toMatchObject({
      ok: true,
      payload: {
        kind: "delta",
        messages: [expect.any(Object)],
        sessionInfo: expect.any(Object),
        metadata: expect.any(Object),
      },
    });
    expect(delta.payload).not.toHaveProperty("agentsList");
  });
});
