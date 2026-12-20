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
import { reconcileSessionTranscriptIndexInTransaction } from "../config/sessions/session-transcript-index.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { readArtifactSummariesFromProjection } from "./session-artifact-read.js";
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
        return readArtifactSummariesFromProjection(
          projection,
          { kind: "list", sessionKey, ...queryOptions },
          options.includeAttachments || provideAttachmentProjector
            ? sessionFileAttachmentMessage
            : undefined,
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
  }, toDatabaseOptions(resolved));
  if (!result.found) {
    throw new Error("Expected agent database");
  }
  return { value: result.value, eventRows };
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
    expect(outputs().value).toBe(filtered.value);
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
    expect(outputs().value).toBe(refreshed.value);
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
    expect(repeat.value).toBe(large.value);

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
      expect(repeatOutputs.value).toBe(firstOutputs.value);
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
