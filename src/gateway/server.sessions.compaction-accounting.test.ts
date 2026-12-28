import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, test, vi } from "vitest";
import type { QueuedCompactionHostOptions } from "../agents/embedded-agent-runner/compact.types.js";
import { createSessionCompactionEntry } from "../agents/sessions/session-compaction-persistence.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../config/sessions.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { getSessionBindingService } from "../infra/outbound/session-binding-service.js";
import * as deadlines from "../utils/absolute-deadline.js";
import { isCompactOperationEvent } from "./server.sessions.compaction-fixtures.test-support.js";
import { embeddedRunMock, onceMessage, rpcReq } from "./test-helpers.js";
import {
  seedLinearSessionTranscript,
  sessionStoreEntry,
  setupGatewaySessionsTestHarness,
} from "./test/server-sessions.test-helpers.js";
import "./server-methods/sessions-compact.js";

const { createSessionStoreDir, openClient } = setupGatewaySessionsTestHarness();
const initial = { compactionCount: 2, totalTokens: 120, totalTokensFresh: true };
const committed = { label: "Edited during summary", compactionCount: 4, totalTokens: 80 };

test.each([
  { tokensAfter: 55, cleanupFailed: false },
  { tokensAfter: undefined, cleanupFailed: false },
  { tokensAfter: 80, cleanupFailed: true },
])(
  "sessions.compact counts the boundary once (tokensAfter=$tokensAfter, cleanupFailed=$cleanupFailed)",
  async ({ tokensAfter, cleanupFailed }) => {
    const { storePath } = await createSessionStoreDir();
    const scope = {
      agentId: "main",
      sessionId: "sess-compact-token-correction",
      sessionKey: "agent:main:main",
      storePath,
    };
    const readEntry = () => loadSessionEntry({ ...scope, readConsistency: "latest" });
    await upsertSessionEntryCore(scope, sessionStoreEntry(scope.sessionId, initial));
    await seedLinearSessionTranscript({
      ...scope,
      contents: ["Retained first message", "Retained second message"],
    });
    const schedule = deadlines.scheduleAbsoluteDeadline;
    const timers = vi.spyOn(deadlines, "scheduleAbsoluteDeadline").mockImplementation(schedule);
    embeddedRunMock.compactEmbeddedAgentSession.mockImplementationOnce(
      async (params, hostInput) => {
        const host = hostInput as QueuedCompactionHostOptions;
        const keptEvent = (await loadTranscriptEvents(scope)).find(
          (event) => isRecord(event) && event.type === "message",
        );
        const keptId =
          isRecord(keptEvent) && typeof keptEvent.id === "string" ? keptEvent.id : undefined;
        if (!host.preparedSession || !keptId || !host.withCompactionPersistenceAsync) {
          throw new Error("expected prepared Gateway compaction persistence");
        }
        await upsertSessionEntryCore(scope, {
          ...readEntry(),
          sessionId: scope.sessionId,
          label: "Edited during summary",
          compactionCount: 3,
        });
        await host.withCompactionPersistenceAsync({
          scope: host.preparedSession.sessionTarget,
          event: createSessionCompactionEntry(
            null,
            "summary",
            keptId,
            120,
            undefined,
            undefined,
            undefined,
            80,
          ),
          appendIntent: "active-branch",
        });
        expect(readEntry()).toMatchObject(committed);
        if (cleanupFailed) {
          throw new Error("Summary cleanup failed after commit");
        }
        if (tokensAfter === 55) {
          if (!isRecord(params) || !(params.abortSignal instanceof AbortSignal)) {
            throw new Error("Expected the Gateway compaction signal");
          }
          const expire = timers.mock.calls.find(([at]) => at === params.compactionDeadlineAt)?.[1];
          expire?.();
          expect(params.abortSignal.aborted).toBe(true);
        }
        return {
          ok: true,
          compacted: true,
          compactionKind: "context-engine",
          result: { summary: "summary", firstKeptEntryId: keptId, tokensBefore: 120, tokensAfter },
        };
      },
    );

    const { ws } = await openClient();
    try {
      await rpcReq(ws, "sessions.subscribe", {});
      const [response, end] = await Promise.all([
        rpcReq(ws, "sessions.compact", { key: "main" }),
        onceMessage(ws, (message) => isCompactOperationEvent(message, "end")),
      ]);
      expect(end.payload).toMatchObject({ completed: true, sessionKey: scope.sessionKey });
      expect(response, JSON.stringify(response)).toMatchObject({
        ok: true,
        payload: { key: "agent:main:main", compacted: true },
      });
      if (cleanupFailed) {
        expect(response.payload).toMatchObject({
          ok: true,
          result: { summary: "summary", tokensBefore: 120, tokensAfter: 80 },
        });
      }
      const entry = readEntry();
      expect(entry).toMatchObject({
        ...committed,
        totalTokens: tokensAfter ?? 80,
        totalTokensFresh: tokensAfter !== undefined,
      });
      expect(entry?.totalTokensVersion).toBe(
        tokensAfter !== undefined ? SESSION_TOTAL_TOKENS_VERSION : undefined,
      );
      expect(await loadTranscriptEvents(scope)).toMatchObject([
        { type: "session" },
        { type: "message", message: { content: "Retained first message" } },
        { type: "message", message: { content: "Retained second message" } },
        { type: "compaction" },
      ]);
    } finally {
      timers.mockRestore();
      ws.close();
    }
  },
);

test.each([
  ["an ACP session key", "agent:main:acp:28be091c"],
  [
    "a dashboard bound to an ACP session",
    "agent:main:dashboard:11111111-1111-4111-8111-111111111111",
  ],
])("sessions.compact leaves %s uncompacted instead of reporting success", async (_, sessionKey) => {
  const { storePath } = await createSessionStoreDir();
  const scope = { agentId: "main", sessionId: "sess-acp-compact", sessionKey, storePath };
  await upsertSessionEntryCore(scope, sessionStoreEntry(scope.sessionId, initial));
  await seedLinearSessionTranscript({ ...scope, contents: ["Harness turn", "Harness reply"] });
  if (!sessionKey.includes(":acp:")) {
    await getSessionBindingService().bind({
      targetSessionKey: "agent:claude:acp:22222222-2222-4222-8222-222222222222",
      targetKind: "session",
      placement: "current",
      conversation: { channel: "webchat", accountId: "default", conversationId: sessionKey },
    });
  }
  embeddedRunMock.compactEmbeddedAgentSession.mockResolvedValueOnce({ ok: true, compacted: true });

  const { ws } = await openClient();
  try {
    const response = await rpcReq(ws, "sessions.compact", { key: sessionKey });
    expect(response, JSON.stringify(response)).toMatchObject({
      ok: true,
      payload: {
        ok: false,
        compacted: false,
        reason:
          "this conversation is bound to an ACP harness, which manages its own context; nothing was compacted",
      },
    });
    expect(embeddedRunMock.compactEmbeddedAgentSession).not.toHaveBeenCalled();
    expect(loadSessionEntry({ ...scope, readConsistency: "latest" })).toMatchObject(initial);
  } finally {
    ws.close();
  }
});
