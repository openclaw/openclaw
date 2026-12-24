import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { upsertAcpSessionMeta } from "../acp/runtime/session-meta.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import {
  appendTranscriptMessage,
  loadSessionEntryReadOnly,
  replaceSessionEntry,
  waitForSessionTranscriptProjection,
} from "../config/sessions/session-accessor.js";
import { readTranscriptDisplayDelta } from "../config/sessions/session-accessor.sqlite-history-events.test-support.js";
import * as inputVisibility from "../config/sessions/session-accessor.sqlite-history-input-visibility.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { readSessionHistoryPageInWorker } from "../config/sessions/session-history-worker-runtime.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { projectChatDisplayMessages } from "./chat-display-projection.js";
import { readChatHistoryPageKernel } from "./chat-history-page-kernel.js";
import { readChatHistoryDelta } from "./server-methods/chat-history-delta.js";
import { readActivitySummarySource } from "./session-activity-summary-source.js";
import { createPreparedSessionHistorySubagentProjection } from "./session-history-delta-visibility.js";
import { createReadonlySessionHistoryReader } from "./session-history-readonly-reader.js";
import { readSessionHistorySnapshotKernel } from "./session-history-snapshot.js";
import {
  readSessionHistorySnapshotAsync,
  SessionHistorySseState,
} from "./session-history-state.js";
import * as subagentSources from "./session-history-subagent-sources.js";
import { readChatHistoryMessageId } from "./session-history-tail.js";
import { collectSessionTranscriptMessages } from "./session-transcript-source-pages.js";

const childKey = "agent:main:dashboard:spawned-worker";
const peerKey = "agent:main:dashboard:independent-peer";
const childInput = (runId: string) => ({
  role: "user",
  content: "Worker integration checkpoint",
  idempotencyKey: `${runId}:user`,
  provenance: { kind: "inter_session", sourceTool: "sessions_send", sourceSessionKey: childKey },
});
const response = (runId: string, text: string) => ({
  role: "assistant",
  content: text,
  stopReason: "stop",
  __openclaw: { runId },
});

async function withHistory(
  messages: Array<[string, Record<string, unknown>]>,
  run: (fixture: {
    scope: { agentId: string; sessionId: string; sessionKey: string; storePath: string };
    entry: { sessionId: string; updatedAt: number };
    readers: ReturnType<typeof createReadonlySessionHistoryReader>;
    state: OpenClawTestState;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    const scope = {
      agentId: "main",
      sessionId: "history-coordination",
      sessionKey: "agent:main:dashboard:parent",
      storePath: database.path,
    };
    const entry = { sessionId: scope.sessionId, updatedAt: 1 };
    await replaceSessionEntry(scope, entry);
    await replaceSessionEntry(
      { ...scope, sessionKey: childKey },
      { sessionId: "spawned-worker", updatedAt: 1, spawnedBy: scope.sessionKey, spawnDepth: 1 },
    );
    await replaceSessionEntry(
      { ...scope, sessionKey: peerKey },
      {
        sessionId: "independent-peer",
        updatedAt: 1,
        parentSessionKey: scope.sessionKey,
        spawnDepth: 0,
      },
    );
    await replaceTranscriptEvents(scope, [
      { type: "session", version: 3, id: scope.sessionId },
      ...messages.map(([id, message], index) => ({
        type: "message" as const,
        id,
        parentId: messages[index - 1]?.[0] ?? null,
        message,
      })),
    ]);
    await waitForSessionTranscriptProjection(scope);
    await run({
      scope,
      entry,
      state,
      readers: createReadonlySessionHistoryReader({
        transcript: { ...scope, sessionFile: scope.sessionKey },
        database: { agentId: database.agentId, path: database.path },
        entryValidationKey: scope.sessionKey,
      }),
    });
  });
}

describe("subagent coordination history", () => {
  it("prepares inline source and run visibility without calling native readers on the host", async () => {
    await withHistory(
      [["human-input", { role: "user", content: "Question", idempotencyKey: "human-run:user" }]],
      async ({ scope, entry, readers }) => {
        setRuntimeConfigSnapshot({ agents: { entries: { main: {}, other: {} } } });
        const snapshot = await readSessionHistorySnapshotKernel(
          { target: { ...scope, sessionEntry: entry } },
          { readers, readOnly: true },
        );
        const inputRead = vi
          .spyOn(inputVisibility, "readSessionTranscriptRunInputVisibilityFromProjection")
          .mockImplementation(() => {
            throw new Error("host run visibility read");
          });
        const sourceRead = vi
          .spyOn(subagentSources, "createBoundSessionHistorySubagentSource")
          .mockImplementation(() => {
            throw new Error("host source visibility read");
          });
        try {
          for (const message of [
            { role: "user", content: "Next question" },
            response("human-run", "Visible answer"),
            {
              ...childInput("explicit-child"),
              provenance: {
                kind: "inter_session",
                sourceTool: "sessions_send",
                sourceRole: "subagent",
              },
            },
          ]) {
            const history = SessionHistorySseState.fromSnapshot({
              target: { ...scope, sessionEntry: entry },
              snapshot,
            });
            const result = (await history.prepareInlineMessage({ message, messageSeq: 2 }))();
            if ("provenance" in message) {
              expect(result).toBeNull();
              expect(history.snapshot().messages).toEqual(snapshot.history.messages);
            } else {
              expect(result?.messageSeq).toBe(2);
              expect(history.snapshot().messages).toHaveLength(2);
            }
          }
          expect(inputRead).not.toHaveBeenCalled();
          expect(sourceRead).not.toHaveBeenCalled();
        } finally {
          inputRead.mockRestore();
          sourceRead.mockRestore();
        }
      },
    );
  });

  it("hides cross-agent dashboard coordination through worker history pages and deltas", async () => {
    const sourceChild = "agent:worker:dashboard:child";
    const sourcePeer = "agent:worker:dashboard:peer";
    const forwarded = (runId: string, sourceSessionKey: string) => ({
      ...childInput(runId),
      provenance: { kind: "inter_session", sourceTool: "sessions_send", sourceSessionKey },
    });
    const messages: Array<[string, Record<string, unknown>]> = [
      ["cross-child", forwarded("cross-run", sourceChild)],
      ["cross-answer", response("cross-run", "Cross-agent internal acknowledgement")],
      ["cross-peer", forwarded("peer-run", sourcePeer)],
      ["peer-answer", response("peer-run", "Independent peer decision")],
    ];
    await withHistory(messages, async ({ scope, entry, readers, state }) => {
      const sourceDatabase = openOpenClawAgentDatabase({ agentId: "worker", env: state.env });
      expect(sourceDatabase.path).not.toBe(scope.storePath);
      for (const key of [sourceChild, sourcePeer]) {
        await replaceSessionEntry(
          { agentId: "worker", storePath: sourceDatabase.path, sessionKey: key },
          {
            sessionId: key,
            updatedAt: 1,
            spawnDepth: key === sourceChild ? 1 : 0,
            ...(key === sourceChild ? { spawnedBy: scope.sessionKey } : {}),
          },
        );
      }
      const page = await readSessionHistorySnapshotAsync({
        target: { ...scope, sessionEntry: entry },
        limit: 10,
      });
      expect
        .soft(page.history.messages.map(readChatHistoryMessageId))
        .toEqual(["cross-peer", "peer-answer"]);
      const recap = await readActivitySummarySource({ scope, assertCurrent() {} });
      expect(recap?.notes).toEqual([
        "assistant: Worker integration checkpoint",
        "assistant: Independent peer decision",
      ]);
      const sse = SessionHistorySseState.fromSnapshot({
        target: { ...scope, sessionEntry: entry },
        snapshot: page,
      });
      const initial = readTranscriptDisplayDelta(scope);
      if (initial.kind !== "page") {
        throw new Error("Expected a current history cursor");
      }
      await appendTranscriptMessage(scope, {
        eventId: "cross-late",
        now: 2,
        message: forwarded("cross-late-run", sourceChild),
      });
      await appendTranscriptMessage(scope, {
        eventId: "cross-late-answer",
        now: 3,
        message: response("cross-late-run", "Later cross-agent acknowledgement"),
      });
      expect(
        (
          await sse.prepareInlineMessage({
            message: forwarded("cross-late-run", sourceChild),
            messageSeq: 5,
          })
        )(),
      ).toBeNull();
      expect(
        (
          await sse.prepareInlineMessage({
            message: response("cross-late-run", "Later cross-agent acknowledgement"),
            messageSeq: 6,
          })
        )(),
      ).toBeNull();
      expect(sse.snapshot().messages).toEqual(page.history.messages);
      const delta = await readChatHistoryDelta({
        agentId: scope.agentId,
        scope,
        sessionKey: scope.sessionKey,
        sessionSnapshot: {},
        cursor: initial.cursor,
      });
      expect.soft(delta).toMatchObject({ kind: "delta", messages: [] });
      const raw = await collectSessionTranscriptMessages(
        readers.readSessionMessagesWithSourceAsync,
        scope,
        {
          mode: "full",
          reason: "raw cross-agent transcript proof",
        },
      );
      expect(raw.map(readChatHistoryMessageId)).toEqual([
        ...messages.map(([id]) => id),
        "cross-late",
        "cross-late-answer",
      ]);
    });
  });

  it("keeps message-tool replies from a hidden child coordination run in history and live", async () => {
    const reply = (runId: string, text: string, callId = "call-1") => ({
      role: "assistant",
      content: [{ type: "text", text }],
      api: "openclaw-transcript",
      provider: "openclaw",
      model: "delivery-mirror",
      stopReason: "stop",
      openclawDeliveryMirror: { kind: "message-tool-send", channel: "telegram", recipient: "Ivan" },
      idempotencyKey: `${runId}:message-tool:${callId}`,
      __openclaw: { runId },
    });
    await withHistory(
      [
        ["child-input", childInput("coordination-run")],
        [
          "private-call",
          {
            ...response("coordination-run", ""),
            content: [
              { type: "toolCall", id: "call-1", name: "message", arguments: { message: "draft" } },
            ],
            display: false,
          },
        ],
        [
          "private-result",
          {
            role: "toolResult",
            toolCallId: "call-1",
            toolName: "message",
            content: [{ type: "text", text: "internal receipt" }],
            __openclaw: { runId: "coordination-run" },
            display: false,
          },
        ],
        ["user-update", reply("coordination-run", "Update for the human")],
        ["private-final", response("coordination-run", "Private coordination note")],
      ],
      async ({ scope, entry }) => {
        const page = await readSessionHistorySnapshotAsync({
          target: { ...scope, sessionEntry: entry },
          limit: 10,
        });
        expect(page.history.messages.map(readChatHistoryMessageId)).toEqual(["user-update"]);
        const recap = await readActivitySummarySource({ scope, assertCurrent() {} });
        expect(recap?.notes).toEqual(["assistant: Update for the human"]);
        const sse = SessionHistorySseState.fromSnapshot({
          target: { ...scope, sessionEntry: entry },
          snapshot: page,
        });
        const late = reply("coordination-run", "Second update for the human", "call-2");
        await appendTranscriptMessage(scope, { eventId: "late-update", now: 6, message: late });
        const live = (await sse.prepareInlineMessage({ message: late, messageSeq: 6 }))();
        expect(live?.message).toMatchObject({
          content: [{ type: "text", text: "Second update for the human" }],
        });
      },
    );
  });

  it("rejects prepared inline visibility when shared-state custody retires before publication", async () => {
    await withHistory([["worker-input", childInput("worker-run")]], async ({ scope, entry }) => {
      const snapshot = await readSessionHistorySnapshotAsync({
        target: { ...scope, sessionEntry: entry },
      });
      const history = SessionHistorySseState.fromSnapshot({
        target: { ...scope, sessionEntry: entry },
        snapshot,
      });
      const append = await history.prepareInlineMessage({
        message: response("worker-run", "Internal acknowledgement"),
        messageSeq: 2,
      });
      const database = openOpenClawStateDatabase();
      await closeOpenClawStateDatabaseByPathAsync(database.path);
      openOpenClawStateDatabase({ path: database.path });
      expect(append).toThrow(/state database read admission changed/u);
      expect(history.snapshot()).toBe(snapshot.history);
    });
  });

  it.each(["uncached-source", "cached-source", "cached-run", "projected-fast-path"])(
    "rejects prepared history after source authority changes (%s)",
    async (readKind) => {
      await withHistory(
        [
          ["worker-input", childInput("worker-run")],
          ["worker-answer", response("worker-run", "Internal acknowledgement")],
        ],
        async ({ scope }) => {
          const database = openOpenClawStateDatabase();
          const prepared = await readSessionHistoryPageInWorker({
            kind: "inline-visibility",
            params: {
              target: scope,
              lookup:
                readKind === "cached-run"
                  ? { kind: "run", runId: "worker-run", messageSeq: 2 }
                  : { kind: "session", sessionKey: childKey },
            },
          });
          const subagentCoordination = createPreparedSessionHistorySubagentProjection(
            prepared.subagentCoordination,
            prepared.assertCurrent,
          );
          if (readKind === "cached-source") {
            expect(subagentCoordination.isSubagentSession(childKey)).toBe(true);
          } else if (readKind === "cached-run") {
            expect(subagentCoordination.isSubagentRunMessage("worker-run", 2)).toBe(true);
          }
          await closeOpenClawStateDatabaseByPathAsync(database.path);
          openOpenClawStateDatabase({ path: database.path });
          const read = () =>
            readKind === "cached-run"
              ? subagentCoordination.isSubagentRunMessage("worker-run", 2)
              : readKind === "projected-fast-path"
                ? projectChatDisplayMessages(
                    [
                      {
                        ...childInput("worker-run"),
                        provenance: {
                          kind: "inter_session",
                          sourceTool: "sessions_send",
                          sourceRole: "subagent",
                        },
                      },
                    ],
                    { subagentCoordination },
                  )
                : subagentCoordination.isSubagentSession(childKey);
          expect(read).toThrow(/state database read admission changed/u);
        },
      );
    },
  );

  it.each(["parentSessionKey", "spawnedBy"] as const)(
    "reads ACP %s lineage from bound shared state and rejects stale bindings",
    async (parentField) => {
      const acpChild = "agent:main:acp:parent-owned";
      const staleChild = "agent:main:acp:stale-parent-owned";
      const interactivePeer = "agent:main:acp:interactive-peer";
      const keys = [acpChild, staleChild, interactivePeer];
      const messages = keys.flatMap<[string, Record<string, unknown>]>((key, index) => [
        [
          `acp-input-${index}`,
          {
            ...childInput(`acp-run-${index}`),
            provenance: {
              kind: "inter_session",
              sourceTool: "sessions_send",
              sourceSessionKey: key,
            },
          },
        ],
        [`acp-answer-${index}`, response(`acp-run-${index}`, "ACP coordination response")],
      ]);
      await withHistory(messages, async ({ scope, entry }) => {
        const stateDatabasePath = path.join(
          path.dirname(scope.storePath),
          "history-acp-state.sqlite",
        );
        const cfg = { session: { store: scope.storePath }, agents: { entries: { main: {} } } };
        for (const [index, key] of keys.entries()) {
          const source = { ...scope, sessionKey: key, sessionId: `acp-session-${index}` };
          await replaceSessionEntry(source, {
            sessionId: source.sessionId,
            lifecycleRevision: `acp-revision-${index}`,
            updatedAt: 1,
            spawnDepth: 0,
            ...(key === interactivePeer ? {} : { [parentField]: scope.sessionKey }),
          });
          await upsertAcpSessionMeta({
            sessionKey: key,
            agentId: "main",
            cfg,
            databasePath: stateDatabasePath,
            mutate: () => ({
              backend: "acpx",
              agent: "codex",
              runtimeSessionName: key,
              mode: "persistent",
              state: "idle",
              lastActivityAt: 2,
            }),
            now: () => 2,
          });
          const persisted = loadSessionEntryReadOnly(source);
          if (!persisted) {
            throw new Error("Expected persisted ACP source session");
          }
          expect(persisted).not.toHaveProperty("acp");
          if (key === staleChild) {
            await replaceSessionEntry(source, {
              ...persisted,
              sessionId: "successor-acp-session",
              lifecycleRevision: "successor-acp-revision",
            });
          }
        }
        const stateContext = captureOpenClawStateWorkerContext({ path: stateDatabasePath });
        const readers = createReadonlySessionHistoryReader({
          transcript: { ...scope, sessionFile: scope.sessionKey },
          database: { agentId: scope.agentId, path: scope.storePath },
          entryValidationKey: scope.sessionKey,
          stateDatabase: {
            path: stateContext.admission.databasePath,
            environment: stateContext.environment,
          },
        });
        const snapshot = await readSessionHistorySnapshotKernel(
          { target: { ...scope, sessionEntry: entry } },
          { readers, readOnly: true },
        );
        expect(snapshot.history.messages.map(readChatHistoryMessageId)).toEqual([
          "acp-input-1",
          "acp-answer-1",
          "acp-input-2",
          "acp-answer-2",
        ]);
      });
    },
  );

  it("hides attributed legacy worker inputs and their run chatter while preserving peer and completion outcomes", async () => {
    const messages: Array<[string, Record<string, unknown>]> = [
      ["question", { role: "user", content: "How is the release?" }],
      ["worker-input", childInput("worker-run")],
      ["worker-ack", response("worker-run", "Root accepted the unchanged checkpoint.")],
      [
        "worker-tool",
        {
          role: "toolResult",
          content: "Private coordination",
          __openclaw: { runId: "worker-run" },
        },
      ],
      ["worker-later", response("worker-run", "Nothing changed; no publication action was taken.")],
      [
        "removed-child-input",
        {
          ...childInput("removed-child-run"),
          provenance: {
            kind: "inter_session",
            sourceTool: "sessions_send",
            sourceSessionKey: "agent:main:subagent:removed-child",
          },
        },
      ],
      ["removed-child-answer", response("removed-child-run", "Removed child acknowledgement")],
      [
        "peer-input",
        {
          ...childInput("peer-run"),
          provenance: {
            kind: "inter_session",
            sourceTool: "sessions_send",
            sourceSessionKey: peerKey,
          },
        },
      ],
      ["peer-answer", response("peer-run", "Independent peer decision")],
      [
        "announce",
        {
          ...childInput("announce-run"),
          provenance: {
            kind: "inter_session",
            sourceTool: "subagent_announce",
            sourceSessionKey: childKey,
          },
        },
      ],
      [
        "completion",
        response("announce-run", "The regression is fixed and the focused proof passes."),
      ],
      [
        "unattributed-cli",
        {
          role: "user",
          content:
            "[Inter-session message] sourceTool=sessions_send\nCLI message without provenance",
        },
      ],
      ["human-answer", response("human-run", "Here are the remaining release blockers.")],
      [
        "missing-source",
        {
          ...childInput("missing-run"),
          provenance: {
            kind: "inter_session",
            sourceTool: "sessions_send",
            sourceSessionKey: "agent:main:dashboard:missing",
          },
        },
      ],
    ];
    await withHistory(messages, async ({ scope, entry, readers }) => {
      const expected = [
        "question",
        "peer-input",
        "peer-answer",
        "completion",
        "unattributed-cli",
        "human-answer",
        "missing-source",
      ];
      const options = { readers, readOnly: true };
      for (const limit of [undefined, 20]) {
        const page = await readSessionHistorySnapshotKernel(
          { target: { ...scope, sessionEntry: entry }, limit },
          options,
        );
        expect(page.history.messages.map(readChatHistoryMessageId)).toEqual(expected);
        expect(page.rawTranscriptSeq).toBe(messages.length);
      }
      const page = await readChatHistoryPageKernel(
        {
          entry,
          sessionId: scope.sessionId,
          storePath: scope.storePath,
          sessionAgentId: scope.agentId,
          canonicalKey: scope.sessionKey,
          max: 20,
          maxHistoryBytes: 100_000,
          effectiveMaxChars: 8000,
          provider: undefined,
          offset: 0,
          messageId: undefined,
        },
        options,
      );
      expect(page.messages.map(readChatHistoryMessageId)).toEqual(expected);
      const raw = await collectSessionTranscriptMessages(
        readers.readSessionMessagesWithSourceAsync,
        scope,
        {
          mode: "full",
          reason: "raw model transcript proof",
        },
      );
      expect(raw.map(readChatHistoryMessageId)).toEqual(messages.map(([id]) => id));
    });
  });

  it("resolves a hidden run across a delta cursor and reveals only the answer after a human steer", async () => {
    await withHistory(
      [
        ["question", { role: "user", content: "How is the release?" }],
        ["worker-input", childInput("worker-run")],
        ["worker-ack", response("worker-run", "Accepted checkpoint")],
      ],
      async ({ scope, entry, readers }) => {
        const snapshot = await readSessionHistorySnapshotKernel(
          { target: { ...scope, sessionEntry: entry } },
          { readers, readOnly: true },
        );
        const state = SessionHistorySseState.fromSnapshot({
          target: { ...scope, sessionEntry: entry },
          snapshot,
        });
        const initial = readTranscriptDisplayDelta(scope);
        if (initial.kind !== "page") {
          throw new Error("Expected initial transcript cursor");
        }
        const later = {
          ...response("worker-run", "Another internal acknowledgement"),
          stopReason: "error",
          errorMessage: "Internal coordination failed",
        };
        await appendTranscriptMessage(scope, { eventId: "later", now: 2, message: later });
        expect(
          (
            await state.prepareInlineMessage({ message: later, messageId: "later", messageSeq: 4 })
          )(),
        ).toBeNull();
        const delta = await readChatHistoryDelta({
          agentId: scope.agentId,
          scope,
          sessionKey: scope.sessionKey,
          sessionSnapshot: {},
          cursor: initial.cursor,
        });
        expect(delta).toMatchObject({ kind: "delta", messages: [] });
        if (delta.kind !== "delta") {
          throw new Error("Expected hidden delta to advance its cursor");
        }
        await appendTranscriptMessage(scope, {
          eventId: "human-steer",
          now: 3,
          message: {
            role: "user",
            content: "Give me the remaining blockers.",
            idempotencyKey: "human-steer:user",
            __openclaw: { steerTargetRunId: "worker-run" },
          },
        });
        await appendTranscriptMessage(scope, {
          eventId: "human-answer",
          now: 4,
          message: response("worker-run", "The release still needs final validation."),
        });
        const humanSteer = (
          await state.prepareInlineMessage({
            message: {
              role: "user",
              content: "Give me the remaining blockers.",
              __openclaw: { steerTargetRunId: "worker-run" },
            },
            messageId: "human-steer",
            messageSeq: 5,
          })
        )();
        const humanAnswer = (
          await state.prepareInlineMessage({
            message: response("worker-run", "The release still needs final validation."),
            messageId: "human-answer",
            messageSeq: 6,
          })
        )();
        expect(humanSteer?.messageSeq).toBe(5);
        expect(humanAnswer?.message).toMatchObject({
          content: "The release still needs final validation.",
          __openclaw: { seq: 6 },
        });
        const resumed = await readChatHistoryDelta({
          agentId: scope.agentId,
          scope,
          sessionKey: scope.sessionKey,
          sessionSnapshot: {},
          cursor: delta.deltaCursor,
        });
        expect(resumed).toMatchObject({
          kind: "delta",
          messages: [{ messageId: "human-steer" }, { messageId: "human-answer" }],
        });
        const freshReaders = createReadonlySessionHistoryReader({
          transcript: { ...scope, sessionFile: scope.sessionKey },
          database: { agentId: scope.agentId, path: scope.storePath },
          entryValidationKey: scope.sessionKey,
        });
        const page = await readSessionHistorySnapshotKernel(
          { target: { ...scope, sessionEntry: entry }, limit: 2 },
          { readers: freshReaders, readOnly: true },
        );
        expect(page.history.messages.map(readChatHistoryMessageId)).toEqual([
          "human-steer",
          "human-answer",
        ]);
      },
    );
  });
});
