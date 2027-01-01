import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { createSubagentRunRecord } from "../../agents/subagent-test-fixtures.test-helpers.js";
import { readSubagentRunAnnounceResultUsing } from "../../agents/subagents/announce/subagent-announce-result.js";
import { readSessionMessageByIdAsync } from "../../gateway/session-transcript-readers.js";
import { listDirectoryTreeStrict } from "../../infra/directory-walk.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { captureRuntimeConfigAsyncReader } from "../io.runtime.js";
import {
  appendTranscriptMessage,
  createSessionEntryWithTranscript,
  replaceSessionEntry,
} from "./session-accessor.js";
import { findSessionTranscriptArchiveEventReadOnly } from "./session-accessor.sqlite-history.js";
import { historyActivity } from "./session-accessor.sqlite-history.test-support.js";
import { seedUnindexedTranscriptForTest } from "./session-accessor.sqlite-import.test-support.js";
import { resolveSqliteScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import { resolveSessionColdArchivePath } from "./session-cold-storage-codec.js";
import { findSessionTranscriptEventInWorker } from "./session-cold-storage-read.worker.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { runSessionColdStorageMaintenance } from "./session-cold-storage.js";
import { maintenanceConfig } from "./session-cold-storage.test-support.js";
import type { SessionTranscriptEventMatch } from "./session-history-read.types.js";
import { readLatestTranscriptAssistantTextAsync } from "./session-transcript-assistant-read.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import { loadSessionTranscriptEvents } from "./session-transcript-events.js";
import { findTranscriptEvent } from "./session-transcript-match.js";
import { hasSessionTranscriptMessage } from "./session-transcript-message-presence.js";
import { SessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import {
  startSessionTranscriptIndexReconcile,
  waitForSessionTranscriptIndexReconcile,
} from "./session-transcript-reconcile.js";
import { createExactAssistantMessage } from "./transcript-message.test-support.js";

afterEach(() => memorySessionActorOwners.reset());

function assistant(id: string, runId: string, message: Record<string, unknown> = {}) {
  return {
    type: "message",
    id,
    message: {
      role: "assistant",
      stopReason: "stop",
      content: `Complete answer ${id}`,
      __openclaw: { runId },
      ...message,
    },
  };
}

function transcriptScope(state: OpenClawTestState, sessionId: string, incognito = false) {
  return {
    agentId: "main",
    env: state.env,
    sessionId,
    sessionKey: incognito
      ? "agent:main:dashboard:incognito-matching"
      : `agent:main:subagent:${sessionId}`,
    storePath: incognito
      ? resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env: state.env })
      : path.join(state.stateDir, "transcript.sqlite"),
  };
}

const canvasDetails = (id: string) => ({
  kind: "canvas",
  view: { id },
  presentation: { target: "assistant_message" },
});
const expectMatch = async (
  scope: Parameters<typeof findTranscriptEvent>[0],
  match: SessionTranscriptEventMatch,
  event?: unknown,
) => expect(await findTranscriptEvent(scope, match)).toEqual(event ? { event } : undefined);

it("keeps incognito matching and raw reads in their memory owner without creating disk state", () =>
  withOpenClawTestState({ label: "transcript-incognito-matching" }, async (state) => {
    const scope = transcriptScope(state, "private-answer", true);
    const expectNoArchiveOrDisk = async () => {
      await expect(
        findSessionTranscriptArchiveEventReadOnly(scope, "private-run"),
      ).resolves.toBeUndefined();
      expect(await listDirectoryTreeStrict(state.stateDir)).toEqual([]);
    };
    await expectMatch(scope, { kind: "latest" });
    const answer = assistant("private-final", "private-run", {
      content: "private complete answer",
    });
    const unrelated = assistant("other-final", "other-run", { content: "other run" });
    await createSessionEntryWithTranscript(scope, () => ({
      ok: true,
      entry: { incognito: true, sessionId: scope.sessionId, updatedAt: 1 },
      transcriptEvents: [answer, unrelated],
    }));

    await expectMatch(scope, { kind: "visible-final", runId: "private-run" }, answer);
    await expectMatch(scope, { kind: "latest" }, unrelated);
    await expect(loadSessionTranscriptEvents(scope)).resolves.toEqual([answer, unrelated]);
    await expectNoArchiveOrDisk();

    memorySessionActorOwners.closeDatabase({ agentId: scope.agentId, path: scope.storePath });
    await expectMatch(scope, { kind: "latest" });
    await expect(loadSessionTranscriptEvents(scope)).resolves.toEqual([]);
    await expectNoArchiveOrDisk();
  }));

it("finds an ACP request only on the current branch and refuses to guess without an index", () =>
  withOpenClawTestState({ label: "transcript-acp-request" }, async (state) => {
    const scope = transcriptScope(state, "acp-request");
    const { sessionId } = scope;
    const row = (id: string, parentId: string | null, message: Record<string, unknown>) => ({
      type: "message",
      id,
      parentId,
      timestamp: new Date(1).toISOString(),
      message: { content: id, timestamp: 1, ...message },
    });
    const prompt = row("prompt", null, { role: "user" });
    const reply = row("reply", "prompt", {
      role: "assistant",
      idempotencyKey: "prompt:acp:one:acp:assistant",
    });
    const events = [
      {
        type: "session",
        id: sessionId,
        version: 3,
        timestamp: new Date(1).toISOString(),
        cwd: "/",
      },
      prompt,
      reply,
      row("abandoned", "reply", { role: "user" }),
      row("abandoned-reply", "abandoned", {
        role: "assistant",
        idempotencyKey: "abandoned:acp:two:acp:assistant",
      }),
      row("current", "reply", { role: "user" }),
    ];
    await createSessionEntryWithTranscript(scope, () => ({
      ok: true,
      entry: { sessionId, updatedAt: 1 },
      transcriptEvents: events,
    }));
    const database = toDatabaseOptions(resolveSqliteScope(scope));
    startSessionTranscriptIndexReconcile({ ...database, preferredSessionId: sessionId });
    await waitForSessionTranscriptIndexReconcile(database);
    const find = (requestId?: string) => ({ kind: "acp-request", requestId }) as const;
    await expectMatch(scope, find("prompt:acp:one"), reply);
    await expectMatch(scope, find("prompt:acp:interrupted"), prompt);
    await expectMatch(scope, find("prompt"), prompt);
    await expectMatch(scope, find(), reply);
    await expectMatch(scope, find("abandoned:acp:two"));

    // A retry saves its prompt under the same key, so the prompt keeps its place before the reply.
    const retried = transcriptScope(state, "acp-request-retried");
    await createSessionEntryWithTranscript(retried, () => ({
      ok: true,
      entry: { sessionId: retried.sessionId, updatedAt: 1 },
      transcriptEvents: [{ ...events[0], id: retried.sessionId }],
    }));
    const userInput = {
      role: "user" as const,
      content: "ask",
      timestamp: 1,
      idempotencyKey: "run:user",
    };
    const saved = await appendTranscriptMessage(retried, { message: userInput });
    const requestId = `${saved?.messageId}:acp:one`;
    const answer = await appendTranscriptMessage(retried, {
      message: {
        ...createExactAssistantMessage({ text: "answer" }),
        idempotencyKey: `${requestId}:acp:assistant`,
      },
    });
    const again = await appendTranscriptMessage(retried, { message: userInput });
    expect(again?.messageId).toBe(saved?.messageId);
    expect(await findTranscriptEvent(retried, find(requestId))).toMatchObject({
      event: { id: answer?.messageId },
    });
    await expectMatch(scope, find("missing:acp:three"));

    const stale = transcriptScope(state, "acp-request-stale");
    await seedUnindexedTranscriptForTest({
      ...stale,
      entry: { sessionId: stale.sessionId, updatedAt: 1 },
      events: events.map((event, seq) => ({
        session_id: stale.sessionId,
        seq,
        created_at: seq + 1,
        event_json: JSON.stringify(seq === 0 ? { ...event, id: stale.sessionId } : event),
      })),
    });
    await expect(findTranscriptEvent(stale, find("prompt:acp:one"))).rejects.toThrow(
      SessionTranscriptProjectionUnavailableError,
    );
  }));

it("recovers the exact complete child answer without preventing host event progress", () =>
  withOpenClawTestState({ label: "transcript-responsiveness" }, async (state) => {
    const target = transcriptScope(state, "synthetic-child");
    const { sessionId, sessionKey } = target;
    const fullAnswer = "Full final answer " + "complete ".repeat(1024) + "required-tail";
    const events = [
      { type: "session", id: sessionId, version: 3 },
      assistant("earlier", "completed-run", { content: "earlier commentary" }),
      assistant("answer", "completed-run", { content: fullAnswer }),
      ...Array.from({ length: 512 }, (_, index) => ({
        type: "message",
        id: `tool-${index}`,
        message: { role: "toolResult", content: "x".repeat(64 * 1024) },
      })),
      assistant("latest", "latest-run", { content: "newest unrelated answer" }),
    ];
    await seedUnindexedTranscriptForTest({
      ...target,
      entry: { sessionId, updatedAt: 1 },
      events: events.map((event, seq) => ({
        session_id: sessionId,
        seq,
        created_at: seq + 1,
        event_json: JSON.stringify(event),
      })),
    });
    const read = async (runId: string) => {
      const child = createSubagentRunRecord({
        runId,
        createdAt: 1,
        childSessionKey: sessionKey,
        execution: {
          status: "terminal",
          outcome: { status: "ok" },
          transcriptTarget: target,
        },
        completion: {
          required: true,
          terminalReply: { disposition: "visible", text: "bounded evidence" },
        },
      });
      let hostEventObserved = false;
      const hostEvent = yieldToEventLoop().then(() => {
        hostEventObserved = true;
      });
      try {
        const prepared = await readSubagentRunAnnounceResultUsing(child, {
          readSubagentRun: () => child,
          getRuntimeConfig: () => ({}),
          readSubagentSessionEntry: () => {
            throw new Error("Unexpected session fallback");
          },
          resolveSessionStorePathCore: () => {
            throw new Error("Unexpected store fallback");
          },
          findTranscriptEvent: (scope, match) =>
            findTranscriptEvent({ ...scope, env: state.env }, match),
          findSessionTranscriptArchiveEventReadOnly,
        });
        return { prepared, hostProgressBeforeResult: hostEventObserved };
      } finally {
        await hostEvent;
      }
    };
    const latest = await read("latest-run");
    expect(latest.prepared.text).toBe("newest unrelated answer");
    const hostSql = observeHostDataSql();
    const old = await read("completed-run").finally(() => hostSql.restore());
    expect(hostSql.queries).toEqual([]);
    expect(old).toMatchObject({ prepared: { text: fullAnswer }, hostProgressBeforeResult: true });
    expect(old.prepared.isCurrent()).toBe(true);
  }));

it("selects the child answer over a later same-run model fallback notice", () =>
  withOpenClawTestState({ label: "transcript-fallback-notice" }, async (state) => {
    const scope = transcriptScope(state, "fallback-child");
    const runId = "fallback-run";
    const answer = assistant("answer", runId, { __openclaw: { runId, runTerminal: true } });
    const notice = assistant("notice", runId, {
      content: "Selected model fixture/a restored (was fixture/b).",
      provider: "openclaw",
      model: "delivery-mirror",
      openclawDeliveryMirror: {
        kind: "model-fallback",
        phase: "restored",
        runId,
        fromModel: "fixture/b",
        toModel: "fixture/a",
      },
    });
    await createSessionEntryWithTranscript(scope, () => ({
      ok: true,
      entry: { sessionId: scope.sessionId, updatedAt: 1 },
      transcriptEvents: [answer, notice],
    }));

    await expectMatch(scope, { kind: "visible-final", runId }, answer);
    await expect(loadSessionTranscriptEvents(scope)).resolves.toEqual([answer, notice]);
  }));

it("keeps match filters and active anchors authoritative across worker payload encodings", () =>
  withOpenClawTestState({ label: "transcript-match-encodings" }, async (state) => {
    await captureRuntimeConfigAsyncReader()();
    for (const compressed of [false, true]) {
      const sessionId = compressed ? "compressed-matches" : "identity-matches";
      const scope = transcriptScope(state, sessionId);
      const encodedAssistant = (...args: Parameters<typeof assistant>) => ({
        ...assistant(...args),
        parentId: null,
        padding: compressed ? "compressible payload ".repeat(256) : "",
      });
      const answer = encodedAssistant("answer", "completed-run", { display: true });
      const progressRows: Array<[string, Record<string, unknown>]> = [
        ["interim-run", { content: "NO_REPLY", endTurn: false }],
        ["commentary-run", { content: "NO_REPLY", phase: "commentary" }],
        ["async-run", { content: "NO_REPLY", openclawAsyncDelivery: { itemId: "async-item" } }],
        [
          "segment-run",
          { content: "NO_REPLY", openclawStreamFallback: { source: "segment", itemId: "segment" } },
        ],
      ];
      const priorAnswerCases = progressRows.map(([runId, message]) => ({
        runId,
        prior: encodedAssistant(`${runId}-answer`, runId),
        later: encodedAssistant(`${runId}-later`, runId, message),
      }));
      const mediaReply = encodedAssistant("media-reply", "media-run", {
        content: "NO_REPLY",
        __openclaw: { runId: "media-run", media: [{ path: "/tmp/result.png" }] },
      });
      const deliveredMediaReply = encodedAssistant("delivered-media", "delivered-media-run", {
        content: "NO_REPLY",
        openclawDelivery: { mediaUrls: ["/tmp/result.png"] },
      });
      const unkeyedFallback = encodedAssistant("unkeyed-fallback", "unkeyed-run", {
        openclawStreamFallback: { source: "segment" },
      });
      const currentFallback = encodedAssistant("current-fallback", "current-run", {
        openclawStreamFallback: { source: "current", itemId: "current" },
      });
      const sourceRows = ["system", null].map((role) =>
        encodedAssistant(`source-${role}`, "source-rows-run", {
          role,
          idempotencyKey: `source-${role}`,
        }),
      );
      const finalMirror = encodedAssistant("final-source-reply", "mirror-run", {
        openclawDeliveryMirror: {
          kind: "message-tool-source-reply",
          sourceTurnId: "source-turn",
          final: true,
        },
      });
      const keyed = (id: string, extra: Record<string, unknown> = {}) =>
        encodedAssistant(id, "delivery-run", { idempotencyKey: "shared-key", ...extra });
      const deliveryMirror = keyed("delivery-mirror", {
        provider: "openclaw",
        model: "delivery-mirror",
      });
      const ordinary = keyed("ordinary");
      const user = encodedAssistant("user", "other-run", {
        role: "user",
        idempotencyKey: "shared-key",
      });
      const widget = encodedAssistant("widget", "widget-run", {
        role: "toolResult",
        toolName: "show_widget",
        isError: false,
        details: canvasDetails("cv_saved"),
      });
      const nestedWidget = {
        ...encodedAssistant(
          "nested-widget",
          "widget-run",
          historyActivity({
            runId: "widget-run",
            scopeId: "widget-scope",
            afterEntryId: "widget",
            startOrder: 0,
            toolCallId: "nested-call",
            toolName: "show_widget",
            result: { content: [], details: canvasDetails("cv_nested") },
          }),
        ),
        parentId: "widget",
      };
      const active = { ...encodedAssistant("active", "branch-run"), parentId: "nested-widget" };
      const inactive = encodedAssistant("inactive", "branch-run");
      const leaf = { type: "leaf", id: "leaf", parentId: "inactive", targetId: "active" };
      const events = [
        { type: "session", id: sessionId, version: 3 },
        answer,
        ...priorAnswerCases.flatMap(({ prior, later }) => [prior, later]),
        mediaReply,
        deliveredMediaReply,
        unkeyedFallback,
        currentFallback,
        ...sourceRows,
        encodedAssistant("unsent", "silent-run"),
        encodedAssistant("silent-final", "silent-run", {
          content: [
            { type: "thinking", text: "internal" },
            { type: "text", text: "NO_REPLY" },
          ],
        }),
        encodedAssistant("split-unsent", "split-silent-run"),
        encodedAssistant("split-silent-final", "split-silent-run", {
          openclawSplitAnswer: true,
          content: [
            {
              type: "text",
              text: "I checked.",
              textSignature: JSON.stringify({ v: 1, id: "msg_note", phase: "commentary" }),
            },
            { type: "text", text: "NO_REPLY" },
          ],
        }),
        encodedAssistant("silent", "completed-run", { content: "NO_REPLY" }),
        encodedAssistant("tool-use", "completed-run", { stopReason: "toolUse" }),
        encodedAssistant("tool-call", "completed-run", {
          content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
        }),
        encodedAssistant("empty", "completed-run", { content: " " }),
        encodedAssistant("nonfinal-source-reply", "completed-run", {
          openclawDeliveryMirror: { kind: "message-tool-source-reply", final: false },
        }),
        finalMirror,
        encodedAssistant("mirror-silent", "mirror-run", { content: "NO_REPLY" }),
        deliveryMirror,
        ordinary,
        user,
        widget,
        nestedWidget,
        active,
        inactive,
        leaf,
      ];
      await replaceTranscriptEvents(scope, events);
      await expect(readSessionMessageByIdAsync(scope, "active")).resolves.toMatchObject({
        found: true,
      });
      const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope)));
      expect(
        database.db
          .prepare(
            "SELECT count(*) AS count FROM transcript_events WHERE session_id = ? AND event_zstd IS NOT NULL",
          )
          .get(sessionId),
      ).toEqual({ count: compressed ? events.length - 2 : 0 });
      const cases: Array<[SessionTranscriptEventMatch, unknown?]> = [
        [{ kind: "visible-final", runId: "completed-run" }, answer],
        [{ kind: "visible-final", runId: "mirror-run" }, finalMirror],
        [{ kind: "visible-final", runId: "absent-run" }],
        [{ kind: "visible-final", runId: "silent-run" }],
        [{ kind: "visible-final", runId: "split-silent-run" }],
        ...priorAnswerCases.map(({ runId, prior }): [SessionTranscriptEventMatch, unknown] => [
          { kind: "visible-final", runId },
          prior,
        ]),
        [{ kind: "visible-final", runId: "unkeyed-run" }, unkeyedFallback],
        [{ kind: "visible-final", runId: "current-run" }, currentFallback],
        [{ kind: "visible-final", runId: "media-run" }, mediaReply],
        [{ kind: "visible-final", runId: "delivered-media-run" }, deliveredMediaReply],
        [{ kind: "visible-final", runId: "source-rows-run" }],
        [{ kind: "visible-final", runId: "widget-run" }],
        ...sourceRows.map((event): [SessionTranscriptEventMatch, unknown] => [
          { kind: "idempotency", key: event.id },
          event,
        ]),
        [{ kind: "idempotency", key: "shared-key" }, user],
        [{ kind: "idempotency", key: "shared-key", assistant: true }, ordinary],
        [{ kind: "idempotency", key: "shared-key", runId: "delivery-run" }, ordinary],
        [{ kind: "idempotency", key: "shared-key", deliveryMirror: true }, deliveryMirror],
        [{ kind: "idempotency", key: "absent-key" }],
        [{ kind: "visible-final", runId: "branch-run" }, inactive],
        [{ kind: "active-assistant", runId: "branch-run" }, active],
        [{ kind: "canvas-widget", docId: "cv_saved" }, widget],
        [{ kind: "canvas-widget", docId: "cv_nested" }, nestedWidget],
        [{ kind: "latest" }, leaf],
      ];
      const hostSql = observeHostDataSql();
      try {
        for (const [match, event] of cases) {
          await expectMatch(scope, match, event);
        }
        expect(hostSql.queries).toEqual([]);
      } finally {
        hostSql.restore();
      }
      const latest = await readLatestTranscriptAssistantTextAsync(scope);
      await replaceSessionEntry(scope, { sessionId, updatedAt: 1 });
      runOpenClawAgentWriteTransaction(
        ({ db }) => {
          db.prepare(
            "UPDATE session_windows SET updated_at = 1, transcript_updated_at = 1 WHERE session_id = ?",
          ).run(sessionId);
        },
        { agentId: scope.agentId, path: scope.storePath },
      );
      await expect(
        runSessionColdStorageMaintenance({ config: maintenanceConfig(scope.storePath) }),
      ).resolves.toMatchObject({ archivedTranscripts: 1 });
      const archive = readSessionColdTranscript(database.db, sessionId);
      expect(archive).toBeDefined();
      for (let attempt = 0; attempt < 2; attempt++) {
        for (const [match, event] of cases) {
          await expectMatch(scope, match, event);
        }
        await expect(hasSessionTranscriptMessage(scope)).resolves.toBe(true);
        await expect(readLatestTranscriptAssistantTextAsync(scope)).resolves.toEqual(latest);
        expect(readSessionColdTranscript(database.db, sessionId)).toEqual(archive);
      }
    }
  }));

it("stops cold matches after verifying the matching archive chunk", () =>
  withOpenClawTestState({ label: "cold-match-early-stop" }, async (state) => {
    await captureRuntimeConfigAsyncReader()();
    const sessionId = "large-cold-match";
    const scope = transcriptScope(state, sessionId);
    const options = { agentId: scope.agentId, env: state.env, path: scope.storePath };
    const database = openOpenClawAgentDatabase(options);
    const largeContent = "archive payload ".repeat(70_000);
    const answer = assistant("cold-answer", "cold-run", { content: "selected answer" });
    const events = [
      { type: "session", id: sessionId, version: 3 },
      ...Array.from({ length: 18 }, (_, index) => ({
        type: "message",
        id: "large-tool-" + index,
        parentId: null,
        timestamp: new Date(index + 2).toISOString(),
        message: { role: "toolResult", content: largeContent },
      })),
      answer,
    ];
    await createSessionEntryWithTranscript(scope, () => ({
      ok: true,
      entry: { sessionId, updatedAt: 1 },
      transcriptEvents: events,
    }));
    await expect(readSessionMessageByIdAsync(scope, "cold-answer")).resolves.toMatchObject({
      found: true,
    });
    const expectedLatest = await readLatestTranscriptAssistantTextAsync(scope);
    await replaceSessionEntry(scope, { sessionId, updatedAt: 1 });
    runOpenClawAgentWriteTransaction(({ db }) => {
      db.prepare(
        "UPDATE session_windows SET updated_at = 1, transcript_updated_at = 1 WHERE session_id = ?",
      ).run(sessionId);
    }, options);
    await expect(
      runSessionColdStorageMaintenance({ config: maintenanceConfig(scope.storePath) }),
    ).resolves.toMatchObject({ archivedTranscripts: 1 });
    const chunks = database.db
      .prepare(
        "SELECT archive_name FROM session_transcript_cold_archive_chunks WHERE session_id = ? ORDER BY chunk_index",
      )
      .all(sessionId) as Array<{ archive_name: string }>;
    expect(chunks.length).toBeGreaterThan(1);
    const answerSeq = database.db
      .prepare("SELECT seq FROM transcript_event_identities WHERE session_id = ? AND event_id = ?")
      .get(sessionId, "cold-answer") as { seq: number } | undefined;
    expect(answerSeq).toBeDefined();
    expect(
      database.db
        .prepare(
          "SELECT event_json, event_zstd FROM transcript_events WHERE session_id = ? AND seq = ?",
        )
        .get(sessionId, answerSeq!.seq),
    ).toEqual({ event_json: null, event_zstd: null });

    const activeRow = database.db
      .prepare(
        "SELECT event_seq, context_eligible FROM session_transcript_active_events WHERE session_id = ? AND event_seq != ? AND context_eligible IS NOT NULL ORDER BY active_position LIMIT 1",
      )
      .get(sessionId, answerSeq!.seq) as
      | { event_seq: number; context_eligible: number | null }
      | undefined;
    expect(activeRow).toBeDefined();
    expect(activeRow?.context_eligible).not.toBeNull();
    runOpenClawAgentWriteTransaction(({ db }) => {
      db.prepare(
        "UPDATE session_transcript_active_events SET context_eligible = NULL WHERE session_id = ? AND event_seq = ?",
      ).run(sessionId, activeRow!.event_seq);
    }, options);
    const workerDatabase = {
      db: openNodeSqliteDatabase(database.path, { readOnly: true }),
      path: database.path,
    };
    await fs.writeFile(
      resolveSessionColdArchivePath(database.path, chunks[0]!.archive_name),
      Buffer.from("corrupt older archive chunk"),
    );
    let staleError: unknown;
    try {
      findSessionTranscriptEventInWorker(workerDatabase, {
        target: { agentId: scope.agentId, sessionId, sessionKey: scope.sessionKey },
        match: { kind: "active-assistant", runId: "missing-cold-run" },
      });
    } catch (error) {
      staleError = error;
    } finally {
      workerDatabase.db.close();
    }
    runOpenClawAgentWriteTransaction(({ db }) => {
      db.prepare(
        "UPDATE session_transcript_active_events SET context_eligible = ? WHERE session_id = ? AND event_seq = ?",
      ).run(activeRow!.context_eligible, sessionId, activeRow!.event_seq);
    }, options);

    await expectMatch(scope, { kind: "visible-final", runId: "cold-run" }, answer);
    await expectMatch(scope, { kind: "active-assistant", runId: "cold-run" }, answer);
    await expect(hasSessionTranscriptMessage(scope)).resolves.toBe(true);
    await expect(readLatestTranscriptAssistantTextAsync(scope)).resolves.toEqual(expectedLatest);
    expect(staleError).toBeInstanceOf(SessionTranscriptColdError);
  }));
