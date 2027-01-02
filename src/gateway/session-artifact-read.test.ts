import { createHash } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { createAdmittedHostCapabilityTestFixture } from "../agents/harness/host-capability.test-support.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  readActiveTranscriptEntryAnchor,
  upsertSessionEntryCore,
  waitForSessionTranscriptProjection,
} from "../config/sessions/session-accessor.js";
import { readCurrentProjectionSnapshot } from "../config/sessions/session-accessor.sqlite-projection-read.js";
import { resolveSqliteTranscriptReadScope } from "../config/sessions/session-accessor.sqlite-read-scope.js";
import { toDatabaseOptions } from "../config/sessions/session-accessor.sqlite-scope-helpers.js";
import { replaceTranscriptSuffixEventsSync } from "../config/sessions/session-accessor.sqlite-transcript-suffix-write.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../config/sessions/session-message-rewrite.js";
import { reconcileSessionTranscriptIndexInTransaction } from "../config/sessions/session-transcript-index.js";
import {
  buildRunUserTurnIdempotencyKey,
  createUserTurnTranscriptRecorder,
} from "../sessions/user-turn-transcript.js";
import { resetGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { withFreshOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly-open.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  applyArtifactSummaryWorkerSync,
  prepareArtifactSummaryWorkerSeed,
  readArtifactSummariesSyncFromProjection,
  selectSessionArtifacts,
  type SessionArtifactReadQuery,
} from "./session-artifact-read.js";
import { sessionFileAttachmentMessage } from "./session-file-attachment-message.js";
import { messageEvent } from "./session-history-events.test-support.js";
import {
  readSessionMessagesPageWithStatsAsync,
  visitSessionMessagesAsync,
} from "./session-transcript-native.test-support.js";

function fullScan(
  scope: Parameters<typeof selectSessionArtifacts>[0] & { sessionKey: string },
  options: { includeAttachments?: boolean; messageRole?: "assistant"; runId?: string } = {},
) {
  return selectSessionArtifacts(
    scope,
    { kind: "list", sessionKey: scope.sessionKey, includeDownloadData: false, ...options },
    { visitSessionMessagesAsync, readSessionMessagesPageWithStatsAsync },
  );
}

function readSummariesForKey(
  resolved: ReturnType<typeof resolveSqliteTranscriptReadScope>,
  sessionKey: string,
  options: {
    messageRole?: "assistant";
    includeAttachments?: boolean;
    runId?: string;
  } = {},
) {
  let eventRows = 0;
  const databaseOptions = toDatabaseOptions(resolved);
  const query: Extract<SessionArtifactReadQuery, { kind: "list" }> = {
    kind: "list",
    sessionKey,
    includeDownloadData: false,
    ...options,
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
          preparedSeed.workerQuery.includeAttachments ? sessionFileAttachmentMessage : undefined,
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
  return { value, eventRows };
}

const REWRITE_HISTORY = 60;
const lastListed = `h${REWRITE_HISTORY - 1}`;
const fileMessage = { role: "assistant", content: [{ type: "file" }] };

async function prepareListedHistory(storePath: string) {
  const runId = "rewrite-run";
  const scope = {
    agentId: "main",
    sessionId: "rewritten",
    sessionKey: "agent:main:rewritten",
    storePath,
    expectedLifecycleRevision: "initial",
    expectedWriterRunId: runId,
  };
  await upsertSessionEntryCore(scope, {
    sessionId: scope.sessionId,
    updatedAt: 1,
    lifecycleRevision: "initial",
    activeWriterRunId: runId,
  });
  const append = async (
    eventId: string,
    parentId: string | null,
    message: Record<string, unknown>,
  ) => {
    expectDefined(await appendTranscriptMessage(scope, { eventId, parentId, message }), eventId);
  };
  await replaceTranscriptEvents(scope, [
    { type: "session", version: 3, id: scope.sessionId },
    ...Array.from({ length: REWRITE_HISTORY }, (_, index) =>
      messageEvent(
        `h${index}`,
        {
          role: index % 2 ? "assistant" : "user",
          content: index % 10 ? `plain ${index}` : [{ type: "file" }],
        },
        index ? `h${index - 1}` : null,
      ),
    ),
  ]);
  const resolved = resolveSqliteTranscriptReadScope(scope);
  const list = async () => {
    await waitForSessionTranscriptProjection(scope);
    const files = { includeAttachments: true };
    const outputs = { messageRole: "assistant" as const };
    const listed = readSummariesForKey(resolved, scope.sessionKey, files);
    expect(listed.value).toEqual(await fullScan(scope, files));
    expect(readSummariesForKey(resolved, scope.sessionKey, outputs).value).toEqual(
      await fullScan(scope, outputs),
    );
    return listed.eventRows;
  };
  const annotatePrompt = async () => {
    const recorder = createUserTurnTranscriptRecorder({
      input: {
        text: "prompt",
        timestamp: 1,
        idempotencyKey: buildRunUserTurnIdempotencyKey(runId),
      },
      target: { ...scope, sessionEntry: loadSessionEntry(scope), config: {} },
    });
    await recorder.persistApproved();
    const host = await createAdmittedHostCapabilityTestFixture({
      ...scope,
      sessionTarget: scope,
      runId,
      config: {},
      userTurnTranscriptRecorder: recorder,
      abortSignal: new AbortController().signal,
    });
    try {
      const upstreamUserText = "native prompt";
      const annotate = expectDefined(host.hostCapabilities.annotateCurrentUserTurn, "annotation");
      await annotate({
        mirrorIdentity: "native-turn:prompt",
        mirrorOrigin: "codex-app-server",
        upstreamUserText,
        mirrorSourceFingerprint: createHash("sha256")
          .update(JSON.stringify({ role: "user", content: "prompt", upstreamUserText }))
          .digest("hex")
          .slice(0, 32),
      });
    } finally {
      host.closeHost();
      host.closeAdmission();
    }
    return expectDefined(recorder.getAdmissionReceipt(), "admission").entryId;
  };
  const rewrite = async (entryId: string) => {
    await waitForSessionTranscriptProjection(scope);
    const anchor = expectDefined(readActiveTranscriptEntryAnchor({ ...scope, entryId }), entryId);
    const rewritten = await rewritePreparedTranscriptMessageAtAnchor(anchor, (message) => ({
      ...(isRecord(message) ? message : {}),
      content: [{ type: "file" }, { type: "file" }],
    }));
    expectDefined(rewritten, entryId);
  };
  const replaceSuffix = async (from: string, events: Record<string, unknown>[]) => {
    const current = await loadTranscriptEvents(scope);
    const start = current.findIndex((event) => isRecord(event) && event.id === from);
    expect(start).toBeGreaterThan(0);
    const next = [...current.slice(0, start), ...events];
    expect(replaceTranscriptSuffixEventsSync(scope, current, next)).toBe(true);
  };
  const appendBoundary = async (event: Record<string, unknown> & { type: string }) => {
    await appendTranscriptEvent(scope, { timestamp: new Date(1).toISOString(), ...event });
  };
  const reconcile = () =>
    runOpenClawAgentWriteTransaction(
      (writer) => reconcileSessionTranscriptIndexInTransaction(writer.db, scope.sessionId),
      toDatabaseOptions(resolved),
    );
  return { append, annotatePrompt, appendBoundary, list, reconcile, replaceSuffix, rewrite };
}

type ListedHistory = Awaited<ReturnType<typeof prepareListedHistory>>;

const withListedHistory = (run: (history: ListedHistory) => Promise<void>) =>
  withOpenClawTestState({ scenario: "minimal", label: "artifact-rewrite" }, async (state) => {
    const history = await prepareListedHistory(state.statePath("artifacts.sqlite"));
    expect(await history.list()).toBeGreaterThanOrEqual(REWRITE_HISTORY);
    expect(await history.list()).toBe(0);
    await run(history);
  });

it("reads only the new rows after a finished turn annotates its prompt", () =>
  withListedHistory(async ({ annotatePrompt, append, list, rewrite }) => {
    const prompt = await annotatePrompt();
    await append("answer", prompt, fileMessage);
    expect(await list()).toBeLessThan(10);

    await append("next-prompt", "answer", { role: "user", content: "next" });
    await rewrite("next-prompt");
    await append("next-answer", "next-prompt", fileMessage);
    await rewrite("next-answer");
    expect(await list()).toBeLessThan(10);
  }));

it("keeps extending the list after the change listeners are reset by a restart", () =>
  withListedHistory(async ({ append, list, rewrite }) => {
    await resetGlobalSingletonLifecycleState(Symbol.for("openclaw.sessionRowFactChanges"));
    await append("prompt", lastListed, { role: "user", content: "next" });
    await list();
    await append("answer", "prompt", fileMessage);
    await rewrite("answer");
    expect(await list()).toBeLessThan(10);
  }));

it("reads only the new rows after trailing entries added since the last list are removed", () =>
  withListedHistory(async ({ append, list, replaceSuffix }) => {
    await append("prompt", lastListed, { role: "user", content: "next" });
    await append("aborted", "prompt", fileMessage);
    await replaceSuffix("aborted", []);
    expect(await list()).toBeLessThan(10);
  }));

it.each<{ when: string; change: (history: ListedHistory) => Promise<void> }>([
  { when: "an older message is rewritten", change: ({ rewrite }) => rewrite("h30") },
  { when: "the last listed message is rewritten", change: ({ rewrite }) => rewrite(lastListed) },
  {
    when: "an older rewrite falls between two newer ones",
    change: async ({ append, rewrite }) => {
      await append("new", lastListed, fileMessage);
      await rewrite("new");
      await rewrite("h30");
      await rewrite("new");
    },
  },
  {
    when: "listed messages are replaced",
    change: ({ replaceSuffix }) =>
      replaceSuffix("h50", [messageEvent("replacement", fileMessage, "h49")]),
  },
  {
    when: "an earlier branch grows past the listed one after a rewrite",
    change: async ({ append, reconcile, rewrite }) => {
      await append("new", lastListed, fileMessage);
      await rewrite("new");
      for (let index = 0; index < 45; index++) {
        await append(`branch-${index}`, index ? `branch-${index - 1}` : "h20", fileMessage);
      }
      reconcile();
    },
  },
])("rescans the whole chat when $when", ({ change }) =>
  withListedHistory(async (history) => {
    await change(history);
    expect(await history.list()).toBeGreaterThanOrEqual(50);
  }),
);

it.each(["reset", "compaction"])("matches a full scan when a %s follows a rewrite", (type) =>
  withListedHistory(async ({ append, appendBoundary, list, rewrite }) => {
    await append("new", lastListed, fileMessage);
    await rewrite("new");
    await appendBoundary({
      type,
      id: "boundary",
      parentId: "new",
      firstKeptEntryId: "h55",
      ...(type === "reset" ? { reason: "new" } : { summary: "summary", tokensBefore: 100 }),
    });
    await append("after", "boundary", fileMessage);
    await list();
    await rewrite("after");
    await list();
  }),
);

it("hydrates only sparse candidates on a cold Files scan and none on an unchanged read", () =>
  withOpenClawTestState({ scenario: "minimal", label: "sparse-summary" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "sparse",
      sessionKey: "agent:main:sparse",
      storePath: state.statePath("artifacts.sqlite"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const messages = Array.from({ length: 2000 }, (_, index) =>
      messageEvent(
        `sparse-${index}`,
        {
          role: "assistant",
          content: [
            index % 400 === 200
              ? { type: "image", url: `https://example.org/${index}.png` }
              : { type: "text", text: `plain message ${index}` },
          ],
        },
        index ? `sparse-${index - 1}` : null,
      ),
    );
    await replaceTranscriptEvents(scope, [
      { type: "session", version: 3, id: scope.sessionId },
      ...messages,
    ]);
    await waitForSessionTranscriptProjection(scope);
    const resolved = resolveSqliteTranscriptReadScope(scope);
    const options = { includeAttachments: true };
    const parse = vi.spyOn(JSON, "parse");
    const count = () =>
      parse.mock.calls.filter(([text]) => text.includes('"sparse-') && text.includes('"content"'))
        .length;
    try {
      const reference = await fullScan(scope, options);
      const baseline = count();
      expect(baseline).toBeGreaterThanOrEqual(messages.length);
      parse.mockClear();
      const cold = readSummariesForKey(resolved, scope.sessionKey, options).value;
      const coldCount = count();
      expect(cold.artifacts.map((row) => row.messageSeq)).toEqual([201, 601, 1001, 1401, 1801]);
      expect(JSON.stringify(cold)).toBe(JSON.stringify(reference));
      expect(coldCount).toBeGreaterThanOrEqual(5);
      expect(coldCount).toBeLessThan(messages.length / 50);
      parse.mockClear();
      const warm = readSummariesForKey(resolved, scope.sessionKey, options).value;
      expect(count()).toBe(0);
      expect(JSON.stringify(warm)).toBe(JSON.stringify(reference));
    } finally {
      parse.mockRestore();
    }
  }));

it("matches a full scan for attachment syntax, block payloads, filtered runs and compaction", () =>
  withOpenClawTestState({ scenario: "minimal", label: "summary-parity" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "parity",
      sessionKey: "agent:main:parity",
      storePath: state.statePath("artifacts.sqlite"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const url = "https://example.org/a.png";
    const blocks = [
      { type: "\tFiLe\n" },
      { type: "INPUT_VIDEO" },
      { type: "input_audio" },
      { data: "YQ==" },
      { source: { data: "YQ==" } },
      { openUrl: url },
      { audio_url: url },
      { image_url: { url } },
      { url: "data:image/png;base64,YQ==" },
      { type: "attachment", attachment: { kind: "file", label: "doc", url } },
      { type: "attachment_error", attachment: { kind: "file", label: "missing" } },
    ];
    const messages = [
      { role: "user", content: `![alt](${url})` },
      { role: "assistant", content: [{ type: "text", text: `MEDIA:${url}` }] },
      { role: "user", content: [], __openclaw: { media: [{ url, kind: "image" }] } },
      { role: "toolResult", content: [{ type: "image", data: "YQ==" }], runId: "r" },
      ...blocks.map((block) => ({ role: "assistant", content: [block], runId: "r" })),
      {
        role: "assistant",
        content: "plain",
        openclawDisplayContent: [
          {
            type: "image",
            artifactId: "artifact_managed_image_12345678-1234-4234-8234-123456789abc",
          },
        ],
      },
      { role: "assistant", content: [{ type: "file", data: "YWFh".repeat(4096) }] },
      { role: "user", content: "plain" },
    ];
    await replaceTranscriptEvents(scope, [
      { type: "session", version: 3, id: scope.sessionId },
      ...messages.map((message, i) => messageEvent(`m${i}`, message, i ? `m${i - 1}` : null)),
    ]);
    await waitForSessionTranscriptProjection(scope);
    const resolved = resolveSqliteTranscriptReadScope(scope);
    const compressed = withOpenClawAgentDatabaseReadOnly(
      (database) =>
        database.db
          .prepare(
            "SELECT seq FROM transcript_events WHERE session_id = ? AND event_zstd IS NOT NULL",
          )
          .get(scope.sessionId),
      toDatabaseOptions(resolved),
    );
    expect(compressed.found && compressed.value).toBeTruthy();
    const compare = async () => {
      for (const options of [
        { includeAttachments: true },
        { messageRole: "assistant" },
        { messageRole: "assistant", runId: "r", includeAttachments: true },
        { runId: "r" },
      ] as const) {
        const expected = await fullScan(scope, options);
        const actual = readSummariesForKey(resolved, scope.sessionKey, options).value;
        expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
      }
    };
    await compare();
    await appendTranscriptEvent(scope, {
      type: "compaction",
      id: "boundary",
      parentId: `m${messages.length - 1}`,
      timestamp: new Date(1).toISOString(),
      summary: "summary",
      firstKeptEntryId: "m3",
      tokensBefore: 100,
    });
    await appendTranscriptMessage(scope, {
      eventId: "after",
      parentId: "boundary",
      message: { role: "assistant", content: [{ type: "file" }], runId: "r" },
    });
    await waitForSessionTranscriptProjection(scope);
    await compare();
  }));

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
      const files = readSummariesForKey(resolved, scope.sessionKey, { includeAttachments: true });
      expect(JSON.stringify(files.value)).toBe(
        JSON.stringify(await fullScan(scope, { includeAttachments: true })),
      );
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
      });
      expect(extendedOutputs.value.artifacts).toHaveLength(11);
      expect(extendedOutputs.eventRows).toBe(2);
      const extendedFiles = readSummariesForKey(sharedResolved, sharedScope.sessionKey, {
        includeAttachments: true,
      });
      expect(extendedFiles.value.artifacts).toHaveLength(11);
      expect(extendedFiles.value.artifacts.at(-1)?.title).toBe("small.txt");
      expect(extendedFiles.eventRows).toBe(0);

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
      });
      expect(oversizedOutputs.value.artifacts).toHaveLength(19);
      expect(oversizedOutputs.eventRows).toBe(19);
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

      const first = readOnFreshWorker({ includeAttachments: true });
      expect(first.sync?.sync).toBe("unchanged");
      expect(first.eventRows).toBe(0);
      expect(first.value.attachments?.messages.length).toBeGreaterThan(0);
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

      // Append 2 messages; cold worker 4 scans only the appended suffix via delta sync for files,
      // and cold worker 5 serves the paired assistant view from the refreshed shared entry in 0 rows.
      await appendTranscriptMessage(scope, {
        eventId: "cw-40",
        parentId,
        message: { role: "user", content: "plain follow up" },
      });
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
      expect(JSON.stringify(filesAfterAssistantDelta.value)).toBe(
        JSON.stringify(await fullScan(scope, { includeAttachments: true })),
      );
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
      await appendTranscriptMessage(scope, {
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
