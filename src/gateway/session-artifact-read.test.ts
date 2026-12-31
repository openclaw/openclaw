import { mkdir, symlink } from "node:fs/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { trackSqliteStatementExecutions } from "../../test/helpers/sqlite-statement-execution-counter.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  upsertSessionEntryCore,
  waitForSessionTranscriptProjection,
} from "../config/sessions/session-accessor.js";
import { readCurrentProjectionSnapshot } from "../config/sessions/session-accessor.sqlite-projection-read.js";
import { resolveSqliteTranscriptReadScope } from "../config/sessions/session-accessor.sqlite-read-scope.js";
import { toDatabaseOptions } from "../config/sessions/session-accessor.sqlite-scope-helpers.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../config/sessions/session-message-rewrite.js";
import { reconcileSessionTranscriptIndexInTransaction } from "../config/sessions/session-transcript-index.js";
import { prepareModelPromptProjection } from "../sessions/user-turn-transcript.message.js";
import { withFreshOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly-open.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  applyArtifactSummaryWorkerSync,
  prepareArtifactSummaryWorkerSeed,
  readArtifactSummariesSyncFromProjection,
  type SessionArtifactReadQuery,
} from "./session-artifact-read.js";
import { sessionFileAttachmentMessage } from "./session-file-attachment-message.js";

function readSummariesForKey(
  resolved: ReturnType<typeof resolveSqliteTranscriptReadScope>,
  sessionKey: string,
  options: {
    messageRole?: "assistant";
    includeAttachments?: boolean;
    runId?: string;
    provideAttachmentProjector?: boolean;
  } = {},
) {
  let eventRows = 0;
  const { provideAttachmentProjector, ...queryOptions } = options;
  const databaseOptions = toDatabaseOptions(resolved);
  const query: Extract<SessionArtifactReadQuery, { kind: "list" }> = {
    kind: "list",
    sessionKey,
    includeDownloadData: false,
    ...queryOptions,
  };
  const cacheScope = {
    databasePath: resolveOpenClawAgentSqlitePath(databaseOptions),
    agentId: resolved.agentId,
    sessionId: resolved.sessionId,
  };
  const preparedSeed = prepareArtifactSummaryWorkerSeed(cacheScope, query);
  const result = withOpenClawAgentDatabaseReadOnly((database) => {
    const snapshot = readCurrentProjectionSnapshot(database, resolved, (projection) => {
      const counter = trackSqliteStatementExecutions(
        requireNativeSqliteDatabase(database.db),
        ["events"],
        (sql) =>
          sql.includes('from "transcript_events"') || sql.includes('join "transcript_events"')
            ? "events"
            : null,
      );
      try {
        return readArtifactSummariesSyncFromProjection(
          projection,
          preparedSeed.workerQuery,
          preparedSeed.workerQuery.includeAttachments || provideAttachmentProjector
            ? sessionFileAttachmentMessage
            : undefined,
          preparedSeed.seed,
          preparedSeed.derivedFromFiles,
        );
      } finally {
        eventRows = counter.rowCounts.events;
        counter.restore();
      }
    });
    if (snapshot.kind !== "value") {
      throw new Error("Expected current transcript projection");
    }
    return snapshot.value;
  }, databaseOptions);
  if (!result.found) {
    throw new Error("Expected agent database");
  }
  const value = result.value.summarySync
    ? applyArtifactSummaryWorkerSync(
        cacheScope,
        query,
        result.value.result,
        result.value.summarySync,
        preparedSeed,
      )
    : result.value.result;
  return { value, eventRows, sync: result.value.summarySync?.sync };
}

it("incrementally scans appended messages and invalidates on branch switch or reset", () =>
  withOpenClawTestState(
    { scenario: "minimal", label: "artifact-summary-incremental" },
    async (state) => {
      const scope = {
        agentId: "main",
        sessionId: "artifact-inc-session",
        sessionKey: "agent:main:artifact-inc-session",
        storePath: state.statePath("artifacts.sqlite"),
      };
      await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      const seedEvents: Record<string, unknown>[] = [
        { type: "session", version: 3, id: scope.sessionId },
        {
          type: "model_change",
          id: "model-1",
          parentId: null,
          timestamp: new Date(1).toISOString(),
          provider: "openai",
          modelId: "gpt-5",
        },
      ];
      let parentId: string | null = "model-1";
      for (let i = 0; i < 40; i++) {
        const id = `msg-${i}`;
        seedEvents.push({
          type: "message",
          id,
          parentId,
          message:
            i === 10
              ? {
                  role: "assistant",
                  content: [{ type: "image", url: "https://example.com/first.png" }],
                }
              : { role: "user", content: `plain message ${i}` },
        });
        parentId = id;
      }
      await replaceTranscriptEvents(scope, seedEvents);
      await waitForSessionTranscriptProjection(scope);

      const resolved = resolveSqliteTranscriptReadScope(scope);
      const readSummaries = () => readSummariesForKey(resolved, scope.sessionKey);

      const first = readSummaries();
      expect(first.value.artifacts.map((artifact) => artifact.title)).toEqual(["image 1"]);
      expect(first.eventRows).toBeGreaterThanOrEqual(40);
      const firstSnapshot = [...first.value.artifacts];

      // Exact cache hit reads zero transcript_events rows.
      const repeat = readSummaries();
      expect(repeat.value.artifacts).toEqual(firstSnapshot);
      expect(repeat.eventRows).toBe(0);

      // Appending 2 messages only scans the newly appended suffix and preserves fallback numbering.
      await appendTranscriptMessage(scope, {
        eventId: "msg-40",
        parentId: "msg-39",
        message: { role: "user", content: "follow up" },
      });
      await appendTranscriptMessage(scope, {
        eventId: "msg-41",
        parentId: "msg-40",
        message: {
          role: "assistant",
          content: [{ type: "image", url: "https://example.com/second.png" }],
        },
      });
      await waitForSessionTranscriptProjection(scope);
      const appended = readSummaries();
      expect(appended.value.artifacts.map((artifact) => artifact.title)).toEqual([
        "image 1",
        "image 2",
      ]);
      expect(appended.eventRows).toBeLessThan(10);
      // Extending the cache must not mutate the previously returned array.
      expect(first.value.artifacts).toEqual(firstSnapshot);

      const reconcileProjection = () => {
        runOpenClawAgentWriteTransaction(
          (writer) => reconcileSessionTranscriptIndexInTransaction(writer.db, scope.sessionId),
          toDatabaseOptions(resolved),
        );
      };

      // Branch switch off msg-5 drops the artifacts from the old branch.
      await appendTranscriptMessage(scope, {
        eventId: "branch-1",
        parentId: "msg-5",
        message: {
          role: "assistant",
          content: [{ type: "file", title: "branch.txt", data: "aGk=" }],
        },
      });
      reconcileProjection();
      const branched = readSummaries();
      expect(branched.value.artifacts.map((artifact) => artifact.title)).toEqual(["branch.txt"]);

      // Reset clears prior visible artifacts.
      await appendTranscriptEvent(scope, {
        type: "reset",
        id: "reset-1",
        parentId: "branch-1",
        reason: "new",
        timestamp: new Date(1000).toISOString(),
      });
      await appendTranscriptMessage(scope, {
        eventId: "post-reset-1",
        parentId: "reset-1",
        message: {
          role: "assistant",
          content: [{ type: "file", title: "after-reset.txt", data: "b2s=" }],
        },
      });
      reconcileProjection();
      const afterReset = readSummaries();
      expect(afterReset.value.artifacts.map((artifact) => artifact.title)).toEqual([
        "after-reset.txt",
      ]);
    },
  ));

it("reuses the file list for assistant outputs without exposing attachments or renumbering", () =>
  withOpenClawTestState({ scenario: "minimal", label: "artifact-output-roles" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "artifact-output-session",
      sessionKey: "agent:main:outputs",
      storePath: state.statePath("artifacts.sqlite"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const resolved = resolveSqliteTranscriptReadScope(scope);
    const files = () =>
      readSummariesForKey(resolved, scope.sessionKey, { includeAttachments: true });
    const outputs = () =>
      readSummariesForKey(resolved, scope.sessionKey, { messageRole: "assistant" });
    const image = { type: "image", url: "https://example.com/file.png" };
    const append = (eventId: string, parentId: string | null, role: "user" | "assistant") =>
      appendTranscriptMessage(scope, {
        eventId,
        parentId,
        message: { role, content: [image, image] },
      });
    await append("in", null, "user");
    await append("out", "in", "assistant");
    await waitForSessionTranscriptProjection(scope);
    const first = files();
    expect(first.value.attachments?.messages.length).toBeGreaterThan(0);
    const filtered = outputs();
    expect(filtered.eventRows).toBe(0);
    expect(outputs().value).toEqual(filtered.value);
    expect(outputs().value).not.toBe(filtered.value);
    expect(filtered.value).toEqual({ kind: "list", artifacts: first.value.artifacts.slice(2) });
    expect(filtered.value.artifacts.map((row) => row.title)).toEqual(["image 3", "image 4"]);
    expect(
      readSummariesForKey(resolved, scope.sessionKey, { messageRole: "assistant", runId: "other" })
        .value.artifacts,
    ).toEqual([]);
    expect(
      readSummariesForKey(resolved, "other", { messageRole: "assistant" }).eventRows,
    ).toBeGreaterThan(0);

    await append("followup", "out", "user");
    await waitForSessionTranscriptProjection(scope);
    files();
    const refreshed = outputs();
    expect(refreshed).toEqual(filtered);
    expect(outputs().value).toEqual(refreshed.value);
    expect(outputs().value).not.toBe(refreshed.value);
    await append("answer", "followup", "assistant");
    await waitForSessionTranscriptProjection(scope);
    const extended = outputs();
    expect(extended.eventRows).toBeLessThan(4);
    expect(extended.value.artifacts.map((row) => row.title)).toEqual([
      "image 3",
      "image 4",
      "image 7",
      "image 8",
    ]);
    expect(filtered.value.artifacts).toHaveLength(2);
  }));

it("shares the summary byte budget across keys and keeps large lists cached within it", () =>
  withOpenClawTestState({ scenario: "minimal", label: "artifact-summary-bytes" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "large-artifacts",
      sessionKey: "agent:main:large-artifacts",
      storePath: state.statePath("artifacts.sqlite"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const resolved = resolveSqliteTranscriptReadScope(scope);
    const read = (key = scope.sessionKey) => readSummariesForKey(resolved, key);
    const title = "a".repeat(480 * 1024);
    const message = {
      role: "assistant",
      content: [{ type: "file", title, data: "b2s=" }],
    };
    await appendTranscriptMessage(scope, { eventId: "first", parentId: null, message });
    await waitForSessionTranscriptProjection(scope);
    const first = read();
    expect(first.value.artifacts[0]?.title).toBe(title);
    expect(first.eventRows).toBeGreaterThan(0);
    expect(read().eventRows).toBe(0);

    // Eighteen keys exceed 8 MiB but fit under the entry-count limit.
    for (let i = 1; i < 18; i++) {
      expect(read(scope.sessionKey + i).eventRows).toBeGreaterThan(0);
    }
    expect(read(scope.sessionKey + 17).eventRows).toBe(0);
    expect(read().eventRows).toBeGreaterThan(0);

    await appendTranscriptMessage(scope, { eventId: "second", parentId: "first", message });
    await waitForSessionTranscriptProjection(scope);
    const large = read();
    expect(large.value.artifacts).toHaveLength(2);
    expect(large.eventRows).toBeGreaterThan(0);
    const repeat = read();
    expect(repeat.eventRows).toBe(0);
    expect(repeat.value).toEqual(large.value);
    expect(repeat.value).not.toBe(large.value);

    let parentId = "second";
    for (let i = 0; i < 17; i++) {
      const eventId = `over-${i}`;
      await appendTranscriptMessage(scope, { eventId, parentId, message });
      parentId = eventId;
    }
    await waitForSessionTranscriptProjection(scope);
    const overBudget = read();
    expect(overBudget.value.artifacts).toHaveLength(19);
    expect(read().eventRows).toBeGreaterThan(0);
  }));

it("populates the file list in one pass when assistant outputs run first and retains more than 32 small sessions", () =>
  withOpenClawTestState(
    { scenario: "minimal", label: "artifact-assistant-first-and-capacity" },
    async (state) => {
      const scope = {
        agentId: "main",
        sessionId: "artifact-assistant-first",
        sessionKey: "agent:main:assistant-first",
        storePath: state.statePath("artifacts.sqlite"),
      };
      await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      const resolved = resolveSqliteTranscriptReadScope(scope);
      const image = { type: "image", url: "https://example.com/file.png" };
      await appendTranscriptMessage(scope, {
        eventId: "u1",
        parentId: null,
        message: { role: "user", content: [image] },
      });
      await appendTranscriptMessage(scope, {
        eventId: "a1",
        parentId: "u1",
        message: { role: "assistant", content: [image] },
      });
      await waitForSessionTranscriptProjection(scope);

      const outputs = readSummariesForKey(resolved, scope.sessionKey, {
        messageRole: "assistant",
        provideAttachmentProjector: true,
      });
      expect(outputs.eventRows).toBeGreaterThan(0);
      expect(outputs.value.artifacts.map((row) => row.title)).toEqual(["image 2"]);
      expect(outputs.value.attachments).toBeUndefined();

      const files = readSummariesForKey(resolved, scope.sessionKey, { includeAttachments: true });
      expect(files.eventRows).toBe(0);
      expect(files.value.artifacts.map((row) => row.title)).toEqual(["image 1", "image 2"]);
      expect(files.value.attachments?.messages.length).toBeGreaterThan(0);

      for (let i = 0; i < 40; i++) {
        readSummariesForKey(resolved, `${scope.sessionKey}:${i}`, { includeAttachments: true });
      }
      expect(
        readSummariesForKey(resolved, `${scope.sessionKey}:0`, { includeAttachments: true })
          .eventRows,
      ).toBe(0);
    },
  ));

it("scans once for oversized assistant-first lists and preserves the full summary when both views exceed 8 MiB together", () =>
  withOpenClawTestState(
    { scenario: "minimal", label: "artifact-assistant-budget" },
    async (state) => {
      const storePath = state.statePath("artifacts.sqlite");
      const title = "a".repeat(480 * 1024);
      const message = {
        role: "assistant",
        content: [{ type: "file", title, data: "b2s=" }],
      };

      // ~5 MiB file list + ~5 MiB assistant list exceed 8 MiB together; keep the full summary cached.
      const sharedScope = {
        agentId: "main",
        sessionId: "artifact-shared-budget",
        sessionKey: "agent:main:shared-budget",
        storePath,
      };
      await upsertSessionEntryCore(sharedScope, { sessionId: sharedScope.sessionId, updatedAt: 1 });
      let parentId: string | null = null;
      for (let i = 0; i < 10; i++) {
        const eventId = `m-${i}`;
        await appendTranscriptMessage(sharedScope, { eventId, parentId, message });
        parentId = eventId;
      }
      await waitForSessionTranscriptProjection(sharedScope);
      const sharedResolved = resolveSqliteTranscriptReadScope(sharedScope);

      const firstOutputs = readSummariesForKey(sharedResolved, sharedScope.sessionKey, {
        messageRole: "assistant",
        provideAttachmentProjector: true,
      });
      expect(firstOutputs.value.artifacts).toHaveLength(10);
      expect(firstOutputs.eventRows).toBe(10);

      const pairedFiles = readSummariesForKey(sharedResolved, sharedScope.sessionKey, {
        includeAttachments: true,
      });
      expect(pairedFiles.value.artifacts).toHaveLength(10);
      expect(pairedFiles.eventRows).toBe(0);

      const repeatOutputs = readSummariesForKey(sharedResolved, sharedScope.sessionKey, {
        messageRole: "assistant",
        provideAttachmentProjector: true,
      });
      expect(repeatOutputs.value).toEqual(firstOutputs.value);
      expect(repeatOutputs.value).not.toBe(firstOutputs.value);
      expect(repeatOutputs.eventRows).toBe(0);

      await appendTranscriptMessage(sharedScope, {
        eventId: "m-10",
        parentId,
        message: {
          role: "assistant",
          content: [{ type: "file", title: "small.txt", data: "b2s=" }],
        },
      });
      await waitForSessionTranscriptProjection(sharedScope);
      const extendedOutputs = readSummariesForKey(sharedResolved, sharedScope.sessionKey, {
        messageRole: "assistant",
        provideAttachmentProjector: true,
      });
      expect(extendedOutputs.value.artifacts).toHaveLength(11);
      expect(extendedOutputs.eventRows).toBe(2);

      // Keep the smaller assistant list when user files push the full summary past its budget.
      let previous = "m-10";
      for (let i = 0; i < 9; i++) {
        const eventId = `upload-${i}`;
        await appendTranscriptMessage(sharedScope, {
          eventId,
          parentId: previous,
          message: { ...message, role: "user" },
        });
        previous = eventId;
      }
      await waitForSessionTranscriptProjection(sharedScope);
      const assistants = () =>
        readSummariesForKey(sharedResolved, sharedScope.sessionKey, {
          messageRole: "assistant",
          provideAttachmentProjector: true,
        });
      expect(assistants().value).toEqual(extendedOutputs.value);
      // The next read stores just the assistant list under its own key.
      const retained = assistants();
      expect(retained.sync).toBe("full");
      expect(retained.value).toEqual(extendedOutputs.value);
      expect(assistants().eventRows).toBe(0);
      const submitted = await appendTranscriptMessage(sharedScope, {
        eventId: "submitted",
        parentId: previous,
        message: { role: "user", content: "note" },
      });
      await rewritePreparedTranscriptMessageAtAnchor(
        expectDefined(submitted?.anchor, "submitted message"),
        (current) => prepareModelPromptProjection(current, "note with extracted text"),
      );
      await waitForSessionTranscriptProjection(sharedScope);
      const refreshed = assistants();
      expect(refreshed.value).toEqual(extendedOutputs.value);
      expect(refreshed.sync).toBe("delta");
      // Validate the previous last message and read only the new message.
      expect(refreshed.eventRows).toBe(2);

      // >8 MiB full list cannot be retained; assistant-first still traverses only once.
      const oversizedScope = {
        agentId: "main",
        sessionId: "artifact-oversized-assistant",
        sessionKey: "agent:main:oversized-assistant",
        storePath,
      };
      await upsertSessionEntryCore(oversizedScope, {
        sessionId: oversizedScope.sessionId,
        updatedAt: 2,
      });
      let oversizedParent: string | null = null;
      for (let i = 0; i < 19; i++) {
        const eventId = `big-${i}`;
        await appendTranscriptMessage(oversizedScope, {
          eventId,
          parentId: oversizedParent,
          message,
        });
        oversizedParent = eventId;
      }
      await waitForSessionTranscriptProjection(oversizedScope);
      const oversizedResolved = resolveSqliteTranscriptReadScope(oversizedScope);
      const oversizedOutputs = readSummariesForKey(oversizedResolved, oversizedScope.sessionKey, {
        messageRole: "assistant",
        provideAttachmentProjector: true,
      });
      expect(oversizedOutputs.value.artifacts).toHaveLength(19);
      expect(oversizedOutputs.eventRows).toBe(19);
    },
  ));

it("keeps separate Files cursors through a shared database and a directory alias", () =>
  withOpenClawTestState(
    { scenario: "minimal", label: "artifact-shared-rewrite" },
    async (state) => {
      const directory = state.statePath("physical");
      await mkdir(directory);
      await symlink(directory, state.statePath("alias"), "junction");
      const storePath = state.statePath("physical", "shared.sqlite");
      openOpenClawAgentDatabase({ agentId: "main", path: storePath, env: state.env });
      const scope = {
        env: state.env,
        agentId: "secondary",
        sessionId: "shared-file-list",
        sessionKey: "agent:secondary:shared-files",
        storePath,
      };
      await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      await appendTranscriptMessage(scope, {
        eventId: "first",
        parentId: null,
        message: {
          role: "assistant",
          content: [{ type: "file", title: "first.txt", data: "b2s=" }],
        },
      });
      await appendTranscriptMessage(scope, {
        eventId: "second",
        parentId: "first",
        message: { role: "user", content: "earlier" },
      });
      await waitForSessionTranscriptProjection(scope);
      const resolved = resolveSqliteTranscriptReadScope(scope);
      const owner = resolveSqliteTranscriptReadScope({ ...scope, agentId: "main" });
      const alias = resolveSqliteTranscriptReadScope({
        ...scope,
        storePath: state.statePath("alias", "shared.sqlite"),
      });
      expect(resolved.agentId).toBe("secondary");
      expect(owner.agentId).toBe("main");
      expect(toDatabaseOptions(resolved).agentId).toBe(owner.agentId);
      const list = (target: typeof resolved) =>
        readSummariesForKey(target, scope.sessionKey, {
          includeAttachments: true,
          provideAttachmentProjector: true,
        });
      for (const target of [resolved, owner, alias]) {
        const cold = list(target);
        expect(cold.sync).toBe("full");
        expect(cold.value.artifacts.map((row) => row.title)).toEqual(["first.txt"]);
        expect(list(target).eventRows).toBe(0);
      }
      const submitted = await appendTranscriptMessage(scope, {
        eventId: "next",
        parentId: "second",
        message: { role: "user", content: "next" },
      });
      await rewritePreparedTranscriptMessageAtAnchor(
        expectDefined(submitted?.anchor, "submitted message"),
        (message) => prepareModelPromptProjection(message, "next with extracted text"),
      );
      await waitForSessionTranscriptProjection(scope);
      for (const target of [owner, resolved, alias]) {
        const refreshed = list(target);
        expect(refreshed.value.artifacts.map((row) => row.title)).toEqual(["first.txt"]);
        expect(refreshed.sync).toBe("delta");
        // Validate the previous last message and read only the new message.
        expect(refreshed.eventRows).toBe(2);
      }
    },
  ));

it("reuses main-process summary cache across cold worker connections for exact hits, deltas, and assistant views", () =>
  withOpenClawTestState(
    { scenario: "minimal", label: "artifact-cross-worker-sync" },
    async (state) => {
      const scope = {
        agentId: "main",
        sessionId: "artifact-cross-worker-session",
        sessionKey: "agent:main:cross-worker",
        storePath: state.statePath("artifacts.sqlite"),
      };
      await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      let parentId: string | null = null;
      for (let i = 0; i < 40; i++) {
        const eventId = `cw-${i}`;
        await appendTranscriptMessage(scope, {
          eventId,
          parentId,
          message:
            i === 10
              ? {
                  role: "user",
                  content: [{ type: "image", url: "https://example.com/user.png" }],
                }
              : i === 20
                ? {
                    role: "assistant",
                    content: [{ type: "image", url: "https://example.com/assistant.png" }],
                  }
                : { role: "user", content: `plain message ${i}` },
        });
        parentId = eventId;
      }
      await waitForSessionTranscriptProjection(scope);
      const resolved = resolveSqliteTranscriptReadScope(scope);
      const databaseOptions = toDatabaseOptions(resolved);
      const cacheScope = {
        databasePath: resolveOpenClawAgentSqlitePath(databaseOptions),
        agentId: resolved.agentId,
        sessionId: resolved.sessionId,
      };

      const readOnFreshWorker = (
        queryOptions: Omit<
          Extract<SessionArtifactReadQuery, { kind: "list" }>,
          "kind" | "sessionKey"
        >,
      ) => {
        const query: Extract<SessionArtifactReadQuery, { kind: "list" }> = {
          kind: "list",
          sessionKey: scope.sessionKey,
          includeDownloadData: false,
          ...queryOptions,
        };
        const preparedSeed = prepareArtifactSummaryWorkerSeed(cacheScope, query);
        let eventRows = 0;
        const dbResult = withFreshOpenClawAgentDatabaseReadOnly((database) => {
          const snapshot = readCurrentProjectionSnapshot(database, resolved, (projection) => {
            const counter = trackSqliteStatementExecutions(
              requireNativeSqliteDatabase(database.db),
              ["events"],
              (sql) =>
                sql.includes('from "transcript_events"') || sql.includes('join "transcript_events"')
                  ? "events"
                  : null,
            );
            try {
              return readArtifactSummariesSyncFromProjection(
                projection,
                preparedSeed.workerQuery,
                preparedSeed.workerQuery.includeAttachments
                  ? sessionFileAttachmentMessage
                  : undefined,
                preparedSeed.seed,
                preparedSeed.derivedFromFiles,
              );
            } finally {
              eventRows = counter.rowCounts.events;
              counter.restore();
            }
          });
          if (snapshot.kind !== "value") {
            throw new Error("Expected current transcript projection");
          }
          return snapshot.value;
        }, databaseOptions);
        if (!dbResult.found) {
          throw new Error("Expected agent database");
        }
        const synced = dbResult.value;
        const applied = synced.summarySync
          ? applyArtifactSummaryWorkerSync(
              cacheScope,
              query,
              synced.result,
              synced.summarySync,
              preparedSeed,
            )
          : synced.result;
        return {
          value: applied,
          sync: synced.summarySync,
          raw: synced.result,
          preparedSeed,
          eventRows,
        };
      };

      // Cold worker 1: assistant-first full scan populates the shared main-process files entry
      // without exposing user uploads, so cold worker 2 serves the unfiltered files view in 0 rows.
      const coldAssistantFirst = readOnFreshWorker({ messageRole: "assistant" });
      expect(coldAssistantFirst.sync?.sync).toBe("full");
      expect(coldAssistantFirst.eventRows).toBeGreaterThanOrEqual(40);
      expect(coldAssistantFirst.value.artifacts.map((a) => a.title)).toEqual(["image 2"]);
      expect(coldAssistantFirst.value.attachments).toBeUndefined();

      // Mutating returned results after full, unchanged, or delta sync must never corrupt cached entries.
      coldAssistantFirst.value.artifacts[0]!.title = "mutated-full";
      coldAssistantFirst.value.artifacts.push(coldAssistantFirst.value.artifacts[0]!);
      const afterFullMutation = readOnFreshWorker({ messageRole: "assistant" });
      expect(afterFullMutation.sync?.sync).toBe("unchanged");
      expect(afterFullMutation.value.artifacts.map((a) => a.title)).toEqual(["image 2"]);

      afterFullMutation.value.artifacts[0]!.title = "mutated-unchanged";
      const afterUnchangedMutation = readOnFreshWorker({ messageRole: "assistant" });
      expect(afterUnchangedMutation.value.artifacts.map((a) => a.title)).toEqual(["image 2"]);

      // Cold worker 2: unfiltered files view hits the shared entry populated by assistant-first in 0 rows.
      const first = readOnFreshWorker({ includeAttachments: true });
      expect(first.sync?.sync).toBe("unchanged");
      expect(first.eventRows).toBe(0);
      expect(first.value.artifacts.map((a) => a.title)).toEqual(["image 1", "image 2"]);

      // Cold worker 3 (brand new DB handle): unchanged hit reads 0 transcript_events rows.
      const repeat = readOnFreshWorker({ includeAttachments: true });
      expect(repeat.sync?.sync).toBe("unchanged");
      expect(repeat.eventRows).toBe(0);
      expect(repeat.value.artifacts).toEqual(first.value.artifacts);

      // Cold worker 3: assistant-only query derives from the shared main-process files entry in 0 rows.
      const assistantRepeat = readOnFreshWorker({ messageRole: "assistant" });
      expect(assistantRepeat.sync?.sync).toBe("unchanged");
      expect(assistantRepeat.eventRows).toBe(0);
      expect(assistantRepeat.value.artifacts.map((a) => a.title)).toEqual(["image 2"]);

      // Attaching a file records a different model prompt after the user message is saved.
      const submitted = await appendTranscriptMessage(scope, {
        eventId: "cw-40",
        parentId,
        message: {
          role: "user",
          content: "plain follow up",
          __openclaw: {
            media: [
              {
                url: "media://inbound/note.txt",
                fileName: "note.txt",
                kind: "file",
                contentType: "text/plain",
                origin: "file",
              },
            ],
          },
        },
      });
      await rewritePreparedTranscriptMessageAtAnchor(
        expectDefined(submitted?.anchor, "submitted message"),
        (message) => prepareModelPromptProjection(message, "plain follow up with extracted text"),
      );
      await appendTranscriptMessage(scope, {
        eventId: "cw-41",
        parentId: "cw-40",
        message: {
          role: "assistant",
          content: [{ type: "image", url: "https://example.com/third.png" }],
        },
      });
      await waitForSessionTranscriptProjection(scope);

      const deltaRead = readOnFreshWorker({ includeAttachments: true });
      expect(deltaRead.sync?.sync).toBe("delta");
      expect(deltaRead.eventRows).toBeLessThan(10);
      expect(deltaRead.value.artifacts.map((a) => a.title)).toEqual([
        "image 1",
        "image 2",
        "image 3",
      ]);
      expect(deltaRead.value.attachments?.messages).toContainEqual(
        expect.objectContaining({
          role: "user",
          __openclaw: expect.objectContaining({
            media: [expect.objectContaining({ fileName: "note.txt" })],
          }),
        }),
      );
      deltaRead.value.artifacts[0]!.title = "mutated-delta";
      const afterDeltaMutation = readOnFreshWorker({ includeAttachments: true });
      expect(afterDeltaMutation.sync?.sync).toBe("unchanged");
      expect(afterDeltaMutation.value.artifacts.map((a) => a.title)).toEqual([
        "image 1",
        "image 2",
        "image 3",
      ]);

      const assistantAfterFilesDelta = readOnFreshWorker({ messageRole: "assistant" });
      expect(assistantAfterFilesDelta.sync?.sync).toBe("unchanged");
      expect(assistantAfterFilesDelta.eventRows).toBe(0);
      expect(assistantAfterFilesDelta.value.artifacts.map((a) => a.title)).toEqual([
        "image 2",
        "image 3",
      ]);

      // Reverse order after append: assistant first scans only the appended suffix once and updates
      // the shared files entry, so the follow-up files query reads 0 rows and preserves attachments.
      await appendTranscriptMessage(scope, {
        eventId: "cw-41b",
        parentId: "cw-41",
        message: {
          role: "user",
          content: [{ type: "image", url: "https://example.com/user-fourth.png" }],
        },
      });
      await appendTranscriptMessage(scope, {
        eventId: "cw-41c",
        parentId: "cw-41b",
        message: {
          role: "assistant",
          content: [{ type: "image", url: "https://example.com/assistant-fifth.png" }],
        },
      });
      await waitForSessionTranscriptProjection(scope);

      const assistantDelta = readOnFreshWorker({ messageRole: "assistant" });
      expect(assistantDelta.sync?.sync).toBe("delta");
      expect(assistantDelta.eventRows).toBeLessThan(10);
      expect(assistantDelta.value.artifacts.map((a) => a.title)).toEqual([
        "image 2",
        "image 3",
        "image 5",
      ]);

      const filesAfterAssistantDelta = readOnFreshWorker({ includeAttachments: true });
      expect(filesAfterAssistantDelta.sync?.sync).toBe("unchanged");
      expect(filesAfterAssistantDelta.eventRows).toBe(0);
      expect(filesAfterAssistantDelta.value.artifacts.map((a) => a.title)).toEqual([
        "image 1",
        "image 2",
        "image 3",
        "image 4",
        "image 5",
      ]);

      // Re-applying a concurrent delta seeded from the same base revision never duplicates items.
      const reapplied = applyArtifactSummaryWorkerSync(
        cacheScope,
        {
          kind: "list",
          sessionKey: scope.sessionKey,
          includeDownloadData: false,
          includeAttachments: true,
        },
        deltaRead.raw,
        deltaRead.sync!,
        deltaRead.preparedSeed,
      );
      expect(reapplied.artifacts.map((a) => a.title)).toEqual(["image 1", "image 2", "image 3"]);

      // Whitespace- and JSON-escaped-whitespace-padded artifact block types remain visible through the prefilter.
      const last = await appendTranscriptMessage(scope, {
        eventId: "cw-42",
        parentId: "cw-41c",
        message: {
          role: "assistant",
          content: [{ type: "\tfile\t", title: "padded.txt" }],
        },
      });
      await waitForSessionTranscriptProjection(scope);
      const padded = readOnFreshWorker({ includeAttachments: true });
      expect(padded.sync?.sync).toBe("delta");
      expect(padded.value.artifacts.map((a) => a.title)).toEqual([
        "image 1",
        "image 2",
        "image 3",
        "image 4",
        "image 5",
        "padded.txt",
      ]);

      // Non-cacheable reads (e.g. uncommitted writes) with assistantFallback must still return
      // assistant-only results without leaking user uploads or attachments.
      const nonCacheableAssistant = runOpenClawAgentWriteTransaction((database) => {
        database.db
          .prepare("UPDATE transcript_events SET seq = seq WHERE session_id = ? AND seq = 1")
          .run(scope.sessionId);
        const snapshot = readCurrentProjectionSnapshot(database, resolved, (projection) =>
          readArtifactSummariesSyncFromProjection(
            projection,
            {
              kind: "list",
              sessionKey: scope.sessionKey,
              includeDownloadData: false,
              includeAttachments: true,
            },
            sessionFileAttachmentMessage,
            undefined,
            true,
          ),
        );
        if (snapshot.kind !== "value") {
          throw new Error("Expected current transcript projection");
        }
        return snapshot.value;
      }, databaseOptions);
      expect(nonCacheableAssistant.summarySync).toBeUndefined();
      expect(nonCacheableAssistant.result.attachments).toBeUndefined();
      expect(nonCacheableAssistant.result.artifacts.map((a) => a.title)).toEqual([
        "image 2",
        "image 3",
        "image 5",
        "padded.txt",
      ]);

      // An edit at the last cached sequence keeps the event ID but changes the list.
      await rewritePreparedTranscriptMessageAtAnchor(
        expectDefined(last?.anchor, "listed message"),
        (message) =>
          Object.assign({}, message, { content: [{ type: "file", title: "edited.txt" }] }),
      );
      const edited = readOnFreshWorker({ includeAttachments: true });
      expect(edited.sync?.sync).toBe("full");
      expect(edited.value.artifacts.at(-1)?.title).toBe("edited.txt");

      // Branch switch invalidates the main-process cursor and triggers a clean full rescan.
      await appendTranscriptMessage(scope, {
        eventId: "cw-branch",
        parentId: "cw-5",
        message: {
          role: "assistant",
          content: [{ type: "file", title: "branched.txt", data: "b2s=" }],
        },
      });
      runOpenClawAgentWriteTransaction(
        (writer) => reconcileSessionTranscriptIndexInTransaction(writer.db, scope.sessionId),
        databaseOptions,
      );
      const branched = readOnFreshWorker({ includeAttachments: true });
      expect(branched.sync?.sync).toBe("full");
      expect(branched.value.artifacts.map((a) => a.title)).toEqual(["branched.txt"]);
    },
  ));
