import { copyFileSync, readFileSync, renameSync } from "node:fs";
import { symlink } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it as baseIt, onTestFinished, vi } from "vitest";
import { expectBytesEqual } from "../../../test/helpers/file-snapshots.js";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { persistAccessProgramFallbackNotice } from "../../agents/access-program-notice.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import * as admissionTurn from "../../infra/sqlite-database-admission-turn.js";
import { admitSqliteSchema } from "../../infra/sqlite-schema-facts.js";
import { readDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import type { AssistantMessage } from "../../llm/types.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import { resetSecretRedactionRegistryForTest } from "../../logging/secret-redaction-registry.test-support.js";
import { onInternalSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { ACCESS_PROGRAM_FALLBACK_CUSTOM_TYPE } from "../../shared/access-program-notice.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  appendSessionTranscriptReport,
  loadSessionEntry,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import { retainPreparedSessionEntryPredicate } from "./session-accessor.sqlite-entry-cache-publication-state.js";
import { getSessionKysely, resolveSqliteTranscriptScope } from "./session-accessor.sqlite-scope.js";
import {
  appendAbortedSessionTranscriptPartial,
  readLatestSessionTranscriptReport,
} from "./session-accessor.sqlite-transcript-reports.js";
import { prepareTranscriptReportSelection } from "./session-accessor.sqlite-transcript-reports.kernel.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { createRetainedSkillsSnapshotFixture } from "./session-skills-snapshot.test-support.js";
import { readSessionTranscriptAnchorsAsync } from "./session-transcript-anchor-read.js";
import * as reportReader from "./session-transcript-report-read.js";
import { readTranscriptReportEvent } from "./session-transcript-report-read.js";
import { messageEvent } from "./transcript-message.test-support.js";
import {
  createTranscriptEventInserter,
  createTranscriptPayloadUpdater,
  prepareTranscriptPayload,
} from "./transcript-payload.js";
import { appendSharedFork } from "./transcript-v2-fork.test-support.js";
import { withSessionTranscriptWriteAssertion } from "./transcript-write-context.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "./types.js";
import { CURRENT_SESSION_VERSION } from "./version.js";

afterEach(() => {
  resetSecretRedactionRegistryForTest();
});

const body = "synthetic report content ".repeat(400);
const scope = { agentId: "main", sessionKey: "agent:main:reports", sessionId: "reports" };
const assistant = {
  ...makeAgentAssistantMessage({
    content: [{ type: "text", text: body }],
    model: "synthetic",
    timestamp: 1,
  }),
  responseId: "response",
};
const selected = { customType: "status", content: body, details: { selected: true } };
const header = { type: "session", id: scope.sessionId, version: CURRENT_SESSION_VERSION };

const statusReport = (content: string) => ({ customType: "status", content, display: true });
const agentDatabase = () => openOpenClawAgentDatabase({ agentId: scope.agentId });
const nativeDatabase = () => requireNativeSqliteDatabase(agentDatabase().db);
const row = (db: DatabaseSync, sql: string) => db.prepare(sql).get(scope.sessionId);
const textContent = (text: string, textSignature?: string) => [
  {
    type: "text" as const,
    text,
    ...(textSignature ? { textSignature } : {}),
  },
];
const partition = (
  name: string,
  message: Partial<AssistantMessage> & Record<string, unknown> = {},
  skipped = false,
) => ({ name, message, skipped });
const insertEvent = (db: DatabaseSync, seq: number, event: unknown) =>
  createTranscriptEventInserter(
    db,
    scope.sessionId,
  )({
    seq,
    eventJson: JSON.stringify(event),
    createdAt: 1,
  });
const abortPartial = (
  runId: string,
  overrides: Partial<Parameters<typeof appendAbortedSessionTranscriptPartial>[1]> = {},
) =>
  appendAbortedSessionTranscriptPartial(scope, {
    runId,
    message: { ...assistant, idempotencyKey: `${runId}:assistant` },
    expectedLifecycleRevision: "current-lifecycle",
    ...overrides,
  });

const it = baseIt.extend<{ state: OpenClawTestState }>({
  state: [
    async ({ task: _task }, use) =>
      withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        setRuntimeConfigSnapshot({});
        await use(state);
      }),
    { auto: true },
  ],
});
const custom = (
  selectReport: Extract<
    Parameters<typeof appendSessionTranscriptReport>[1],
    { kind: "custom" }
  >["selectReport"],
) => ({ kind: "custom", customTypes: ["status"], selectReport }) as const;
async function blockWriter() {
  const release = createDeferredCore();
  const admitted = createDeferredCore();
  const blocker = runOpenClawAgentWriteAdmission({ agentId: scope.agentId }, async () => {
    admitted.resolve();
    await release.promise;
  });
  await admitted.promise;
  return { release, blocker };
}

async function seedEvents(events: unknown[]) {
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  await replaceTranscriptEvents(scope, [header, ...events]);
  return nativeDatabase();
}
async function seedReports() {
  return seedEvents([
    messageEvent("root", null, { role: "user", content: body }),
    { type: "custom_message", id: "old", parentId: "root", ...statusReport(body) },
    { type: "custom_message", id: "selected", parentId: "old", ...selected, display: true },
    messageEvent("assistant", "selected", { ...assistant, __openclaw: { runId: "run" } }),
    messageEvent("tail", "assistant", { role: "user", content: body }),
  ]);
}

function transcriptSnapshot(db: DatabaseSync) {
  return {
    events: db
      .prepare("SELECT * FROM transcript_events WHERE session_id = ? ORDER BY seq")
      .all(scope.sessionId),
    watermark: row(db, "SELECT * FROM transcript_rewrite_watermarks WHERE session_id = ?"),
  };
}

const expectReport = async (report: Parameters<typeof appendSessionTranscriptReport>[1]) =>
  expect(appendSessionTranscriptReport(scope, report)).resolves.toMatchObject({ ok: true });
const expectAssistant = (message: AssistantMessage & { responseId: string }) =>
  expectReport({ kind: "assistant", message });

it("records an Access fallback once outside model context and fences a replaced owner", async () => {
  await seedEvents([messageEvent("root", null, { role: "user", content: "Reply once." })]);
  const entry = loadSessionEntry(scope)!;
  const params = {
    scope: {
      ...scope,
      expectedOwner: {
        lifecycleRevision: entry.lifecycleRevision,
        activeWriterRunId: entry.activeWriterRunId,
      },
    },
    fallback: { previous: "daybreak_blue", program: "standard" } as const,
    noticeKey: "run:first",
  };
  await expect(persistAccessProgramFallbackNotice(params)).resolves.toBe(true);
  await expect(persistAccessProgramFallbackNotice(params)).resolves.toBe(true);
  const notices = async () =>
    (await loadTranscriptEvents(scope)).filter(
      (event) => asOptionalRecord(event)?.customType === ACCESS_PROGRAM_FALLBACK_CUSTOM_TYPE,
    );
  expect(await notices()).toEqual([
    expect.objectContaining({
      type: "custom_message",
      customType: ACCESS_PROGRAM_FALLBACK_CUSTOM_TYPE,
      content: "Access level `blue` not available on this model, falling back to `standard`.",
      display: true,
      excludeFromContext: true,
    }),
  ]);
  expect(
    (await readSessionTranscriptAnchorsAsync(scope, { entryIds: [], activePathEntryId: "root" }))
      .onActivePath,
  ).toBe(true);
  await upsertSessionEntryCore(scope, { lifecycleRevision: "replacement" });
  await expect(
    persistAccessProgramFallbackNotice({ ...params, noticeKey: "run:second" }),
  ).resolves.toBe(false);
  expect(await notices()).toHaveLength(1);
});

describe("SQLite report payload selection", () => {
  it("reads the active report without waiting for the physical writer and rejects a replaced lifecycle", async ({
    signal,
  }) => {
    const db = await seedReports();
    const before = transcriptSnapshot(db);
    const entry = loadSessionEntry(scope);
    if (!entry) {
      throw new Error("Missing seeded session");
    }
    const target = {
      ...scope,
      expectedOwner: {
        lifecycleRevision: entry.lifecycleRevision,
        activeWriterRunId: entry.activeWriterRunId,
      },
    };
    const { release, blocker } = await blockWriter();
    try {
      expect(
        await withinTest(readLatestSessionTranscriptReport(target, ["status"]), signal),
      ).toMatchObject({
        ok: true,
        value: selected,
      });
      expect(
        await withinTest(readLatestSessionTranscriptReport(target, ["absent"]), signal),
      ).toEqual({
        ok: true,
        value: undefined,
      });
      expect(transcriptSnapshot(db)).toEqual(before);
    } finally {
      release.resolve();
      await blocker;
    }
    await upsertSessionEntryCore(scope, { lifecycleRevision: "replacement" });
    expect(await readLatestSessionTranscriptReport(target, ["status"])).toMatchObject({
      ok: false,
      error: { code: "session-rebound" },
    });
    const storePath = agentDatabase().path;
    await withSessionTranscriptWriteAssertion(
      { ...scope, storePath, expectedOwner: { lifecycleRevision: "replacement" } },
      () => {},
      async () => {
        await expect(
          readLatestSessionTranscriptReport({ ...target, storePath }, ["status"]),
        ).rejects.toThrow("writer claim changed");
      },
    );
    expect(transcriptSnapshot(db)).toEqual(before);
  });

  it("checks the active branch when another branch has a matching report", async () => {
    const db = await seedEvents([
      messageEvent("root", null, { role: "user", content: "start" }),
      { type: "custom_message", id: "off-branch", parentId: "root", ...statusReport("other") },
      messageEvent("tail", "root", { role: "user", content: "active" }),
    ]);
    expect(await readLatestSessionTranscriptReport(scope, ["status"])).toEqual({
      ok: true,
      value: undefined,
    });
    db.prepare(
      "UPDATE transcript_events SET event_json = '{' WHERE session_id = ? AND seq = 1",
    ).run(scope.sessionId);
    expect(await readLatestSessionTranscriptReport(scope, ["absent"])).toEqual({
      ok: true,
      value: undefined,
    });
    const selectReport = vi.fn(() => statusReport("yield"));
    await expect(appendSessionTranscriptReport(scope, custom(selectReport))).rejects.toThrow(
      SyntaxError,
    );
    expect(selectReport).not.toHaveBeenCalled();
  });

  it("does not match a report before a message whose parent is missing", async () => {
    await seedEvents([
      { type: "custom_message", id: "report", parentId: null, ...statusReport("saved") },
      messageEvent("tail", "missing", { role: "user", content: "after the gap" }),
    ]);
    const selectReport = vi.fn(() => undefined);
    await expectReport(custom(selectReport));
    expect(selectReport).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  function prepareReport(customTypes: string[] = [], customRunId?: string, target = scope) {
    const database = agentDatabase();
    const resolved = resolveSqliteTranscriptScope(target);
    const counter = trackSqliteStatementExecutions(nativeDatabase(), ["events"], (sql) =>
      sql.includes('"transcript_events"') ? "events" : null,
    );
    try {
      const result = prepareTranscriptReportSelection(database, resolved, {
        kind: "custom",
        customTypes,
        customRunId,
      });
      return { ...result, eventRows: counter.rowCounts.events };
    } finally {
      counter.restore();
    }
  }

  it("finds a report that a shared fork inherited", async () => {
    setRuntimeConfigSnapshot({ session: { transcriptStorage: "v2" } });
    await seedReports();
    const fork = { ...scope, sessionKey: "agent:main:reports-fork", sessionId: "reports-fork" };
    await upsertSessionEntryCore(fork, { sessionId: fork.sessionId, updatedAt: 1 });
    appendSharedFork(
      agentDatabase(),
      scope.sessionId,
      resolveSqliteTranscriptScope(fork),
      { ...header, id: fork.sessionId },
      5,
    );
    expect(prepareReport(["status"], undefined, fork)).toMatchObject({
      appendParentId: "tail",
      latest: selected,
    });
    for (const runId of ["first", "second"]) {
      const selectReport = vi.fn(() => ({ ...statusReport(runId), details: { runId } }));
      await expect(
        appendSessionTranscriptReport(fork, { ...custom(selectReport), customRunId: runId }),
      ).resolves.toMatchObject({ ok: true });
      expect(selectReport).toHaveBeenCalledExactlyOnceWith(undefined);
    }
    expect(prepareReport(["status"], "first", fork).latest).toMatchObject({ content: "first" });
  });

  it("finds a saved report and its append parent in a compacted chat without reading messages", async () => {
    const message = (index: number, parentId: string | null) =>
      messageEvent(`row-${index}`, parentId, { role: "user", content: body });
    const saved = { ...statusReport(body), details: { runId: "saved" } };
    await seedEvents([
      ...Array.from({ length: 20 }, (_, index) =>
        message(index, index ? `row-${index - 1}` : null),
      ),
      { type: "custom_message", id: "report", parentId: "row-19", ...saved },
      {
        type: "compaction",
        id: "summary",
        parentId: "report",
        firstKeptEntryId: "report",
        summary: "summary",
        tokensBefore: 1,
      },
      message(20, "summary"),
    ]);
    const prepared = { appendParentId: "row-20", suppressed: false, latest: undefined };
    expect(prepareReport()).toEqual({ ...prepared, eventRows: 1 });
    expect(prepareReport(["status"], "new")).toEqual({ ...prepared, eventRows: 3 });
    expect(prepareReport(["status"], "saved")).toEqual({
      ...prepared,
      latest: { customType: "status", content: body, details: { runId: "saved" } },
      eventRows: 3,
    });
    nativeDatabase()
      .prepare(
        "UPDATE transcript_event_identities SET event_type = NULL WHERE session_id = ? AND event_id = 'report'",
      )
      .run(scope.sessionId);
    expect(prepareReport(["status"], "saved").latest).toMatchObject({ content: body });
    const selectReport = vi.fn(() => statusReport("next"));
    await expectReport({ ...custom(selectReport), customRunId: "new" });
    expect(selectReport).toHaveBeenCalledExactlyOnceWith(undefined);
    expect((await loadTranscriptEvents(scope)).at(-1)).toMatchObject({
      type: "custom_message",
      parentId: "row-20",
      content: "next",
    });
  });

  it("checks a new run ID without rereading saved reports once they are indexed", async () => {
    const pairs = 40;
    const events: unknown[] = [messageEvent("root", null, { role: "user", content: body })];
    for (let index = 0; index < pairs; index += 1) {
      const parentId = index ? `notice-${index - 1}` : "root";
      const details = { runId: `run-${index}` };
      events.push(
        {
          type: "custom_message",
          id: `result-${index}`,
          parentId,
          ...selected,
          customType: "status-result",
          display: false,
          details,
        },
        {
          type: "custom_message",
          id: `notice-${index}`,
          parentId: `result-${index}`,
          ...statusReport("done"),
          details,
        },
      );
    }
    await seedEvents(events);
    const lookup = (customRunId: string, customType = "status") => {
      const database = agentDatabase();
      const { generation } = readTranscriptContextVersionInTransaction(database, scope.sessionId);
      const counter = trackSqliteStatementExecutions(nativeDatabase(), ["events"], (sql) =>
        sql.includes('"transcript_events"') ? "events" : null,
      );
      try {
        const { latest } = prepareTranscriptReportSelection(
          database,
          resolveSqliteTranscriptScope(scope),
          { kind: "custom", customTypes: [customType], customRunId },
          generation,
        );
        return { latest, eventRows: counter.rowCounts.events };
      } finally {
        counter.restore();
      }
    };
    const save = (customRunId: string) =>
      expectReport({
        kind: "custom",
        customTypes: ["status"],
        customRunId,
        selectReport: (latest) =>
          latest ? undefined : { ...statusReport("next"), details: { runId: customRunId } },
      });
    await save("first");
    await save("second");
    expect(lookup("third")).toEqual({ latest: undefined, eventRows: 2 });
    expect(lookup("run-3")).toMatchObject({
      latest: { customType: "status", content: "done", details: { runId: "run-3" } },
    });
    expect(lookup("run-3").eventRows).toBeLessThanOrEqual(4);
    expect(lookup("run-3", "status-result")).toMatchObject({
      latest: { customType: "status-result", content: body, details: { runId: "run-3" } },
    });
    await save("run-3");
    expect(
      (await loadTranscriptEvents(scope)).filter(
        (event) => asOptionalRecord(asOptionalRecord(event)?.details)?.runId === "run-3",
      ),
    ).toHaveLength(2);
    await replaceTranscriptEvents(scope, [
      header,
      messageEvent("root", null, { role: "user", content: body }),
      {
        type: "custom_message",
        id: "rewritten",
        parentId: "root",
        ...selected,
        display: false,
        details: { runId: "third" },
      },
    ]);
    expect(lookup("third").latest).toMatchObject({ details: { runId: "third" } });
  });

  it("saves a new run when an older compressed report of another type is unreadable", async () => {
    const db = await seedEvents([
      messageEvent("root", null, { role: "user", content: body }),
      {
        type: "custom_message",
        id: "old-notice",
        parentId: "root",
        customType: "other-notice",
        content: body,
        display: true,
        details: { runId: "old" },
      },
    ]);
    const damaged = db
      .prepare(
        "UPDATE transcript_events SET event_zstd = x'010203' WHERE session_id = ? AND seq = 2 AND event_zstd IS NOT NULL",
      )
      .run(scope.sessionId);
    expect(damaged.changes).toBe(1);
    const selectReport = vi.fn(() => ({ ...statusReport("next"), details: { runId: "new" } }));
    await expectReport({ ...custom(selectReport), customRunId: "new" });
    expect(selectReport).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(
      db
        .prepare(
          "SELECT (SELECT count(*) FROM transcript_report_runs) + (SELECT count(*) FROM transcript_report_run_coverage) AS count",
        )
        .get(),
    ).toEqual({ count: 0 });
  });

  it("records saved report run IDs when a new run ID is first checked", async () => {
    const db = await seedEvents([
      messageEvent("root", null, { role: "user", content: body }),
      {
        type: "custom_message",
        id: "saved",
        parentId: "root",
        ...statusReport("done"),
        details: { runId: "saved" },
      },
    ]);
    expect(db.prepare("SELECT count(*) AS count FROM transcript_report_runs").get()).toEqual({
      count: 0,
    });
    const selectReport = vi.fn(() => ({ ...statusReport("next"), details: { runId: "new" } }));
    await expectReport({ ...custom(selectReport), customRunId: "new" });
    expect(selectReport).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(db.prepare("SELECT seq, run_id FROM transcript_report_runs ORDER BY seq").all()).toEqual(
      [{ seq: 2, run_id: "saved" }],
    );
    expect(db.prepare("SELECT seq FROM transcript_report_run_coverage").all()).toEqual([
      { seq: 2 },
    ]);
    db.prepare("DELETE FROM transcript_events WHERE session_id = ? AND seq = 2").run(
      scope.sessionId,
    );
    expect(
      db
        .prepare(
          "SELECT (SELECT count(*) FROM transcript_report_runs) + (SELECT count(*) FROM transcript_report_run_coverage) AS count",
        )
        .get(),
    ).toEqual({ count: 0 });
  });

  it("keeps an opaque message link as the yield parent without replaying compressed history", async () => {
    await seedEvents([
      messageEvent("root", null, { role: "user", content: body }),
      messageEvent("other", "root", { role: "user", content: body }),
      messageEvent("opaque", "other", { role: "assistant", content: null }),
    ]);
    expect(prepareReport()).toEqual({
      appendParentId: "opaque",
      suppressed: false,
      latest: undefined,
      eventRows: 1,
    });
  });

  it("uses the first stored header even when a later header is obsolete", async () => {
    await seedEvents([
      { ...header, version: 1 },
      messageEvent("latest", null, { role: "user", content: "ok" }),
    ]);
    expect(prepareReport().appendParentId).toBe("latest");
  });

  it.each([
    [undefined, "root"],
    ["other", "other"],
  ])("appends after a leaf with append parent %s", async (appendParentId, expected) => {
    await seedEvents([
      messageEvent("root", null, { role: "user", content: body }),
      messageEvent("other", "root", { role: "user", content: body }),
      { type: "leaf", id: "switch", parentId: "other", targetId: "root", appendParentId },
    ]);
    expect(prepareReport()).toEqual({
      appendParentId: expected,
      suppressed: false,
      latest: undefined,
      eventRows: 1,
    });
    expect(
      await appendSessionTranscriptReport(scope, {
        ...custom(() => statusReport("yield")),
        customTypes: [],
      }),
    ).toMatchObject({ ok: true });
    expect((await loadTranscriptEvents(scope)).at(-1)).toMatchObject({ parentId: expected });
  });

  it("reads only the requested report type when a retry finds its saved run before indexing", async () => {
    const events: Record<string, unknown>[] = [];
    for (let index = 0; index < 6; index += 1) {
      for (const customType of ["status-result", "status"]) {
        events.push({
          type: "custom_message",
          id: `${customType}-${index}`,
          parentId: (events.at(-1)?.id as string | undefined) ?? null,
          customType,
          content: body,
          display: true,
          details: { runId: `run-${index}` },
        });
      }
    }
    const db = await seedEvents(events);
    const compressed = transcriptSnapshot(db)
      .events.filter((event) => event.event_zstd !== null)
      .map((event) => Number(event.seq))
      .toSorted((left, right) => left - right);
    expect(compressed).toHaveLength(12);
    const statusSeqs = compressed.filter((_, index) => index % 2 === 1);
    const database = agentDatabase();
    const { generation } = readTranscriptContextVersionInTransaction(database, scope.sessionId);
    const record = vi.fn();
    using read = vi.spyOn(reportReader, "readTranscriptReportEvent");
    const { latest } = prepareTranscriptReportSelection(
      database,
      resolveSqliteTranscriptScope(scope),
      { kind: "custom", customTypes: ["status"], customRunId: "run-0" },
      generation,
      record,
    );
    expect(latest?.details).toEqual({ runId: "run-0" });
    expect(record).not.toHaveBeenCalled();
    expect(new Set(read.mock.calls.map((call) => call[2]))).toEqual(new Set(statusSeqs));
  });

  it("finds an indexed run without reading newer reports of other types", async () => {
    const db = await seedEvents([
      messageEvent("root", null, { role: "user", content: body }),
      {
        type: "custom_message",
        id: "saved",
        parentId: "root",
        customType: "status",
        content: body,
        display: true,
        details: { runId: "saved" },
      },
    ]);
    await expectReport({
      kind: "custom",
      customTypes: ["status"],
      customRunId: "fill",
      selectReport: (latest) =>
        latest ? undefined : { ...statusReport("next"), details: { runId: "fill" } },
    });
    const covered = (
      db.prepare("SELECT seq FROM transcript_report_run_coverage").get() as { seq: number }
    ).seq;
    for (let index = 0; index < 3; index += 1) {
      await expectReport({
        kind: "custom",
        customTypes: [],
        selectReport: () => ({ customType: "status-marker", content: body, display: false }),
      });
    }
    const markers = transcriptSnapshot(db)
      .events.map((event) => Number(event.seq))
      .filter((seq) => seq > covered);
    expect(markers.length).toBeGreaterThanOrEqual(3);
    const database = agentDatabase();
    const { generation } = readTranscriptContextVersionInTransaction(database, scope.sessionId);
    const record = vi.fn();
    using read = vi.spyOn(reportReader, "readTranscriptReportEvent");
    const { latest } = prepareTranscriptReportSelection(
      database,
      resolveSqliteTranscriptScope(scope),
      { kind: "custom", customTypes: ["status"], customRunId: "saved" },
      generation,
      record,
    );
    expect(latest?.details).toEqual({ runId: "saved" });
    expect(record).not.toHaveBeenCalled();
    expect(read.mock.calls.map((call) => call[2]).filter((seq) => markers.includes(seq))).toEqual(
      [],
    );
  });

  it("reuses compressed report identities only until the transcript is rewritten", async () => {
    const reports = (first: string) =>
      [first, "other"].map((runId, index) => ({
        type: "custom_message",
        id: "report-" + index,
        parentId: index ? "report-0" : null,
        customType: "status",
        content: body,
        display: true,
        details: { runId },
      }));
    const db = await seedEvents(reports("first"));
    expect(transcriptSnapshot(db).events.filter((event) => event.event_zstd !== null)).toHaveLength(
      2,
    );
    const select = (customRunId: string) => {
      const database = agentDatabase();
      const version = readTranscriptContextVersionInTransaction(database, scope.sessionId);
      return prepareTranscriptReportSelection(
        database,
        resolveSqliteTranscriptScope(scope),
        {
          kind: "custom",
          customTypes: ["status"],
          customRunId,
        },
        version.generation,
      ).latest;
    };
    using read = vi.spyOn(reportReader, "readTranscriptReportEvent");
    expect(select("new")).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
    read.mockClear();
    expect(select("next")).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(select("first")?.details).toEqual({ runId: "first" });
    expect(read).toHaveBeenCalledOnce();
    await replaceTranscriptEvents(scope, [header, ...reports("replacement")]);
    expect(select("replacement")?.details).toEqual({ runId: "replacement" });
    expect(select("first")).toBeUndefined();
  });

  it("reuses the compiled payload read across sessions and sequences", async () => {
    const db = await seedReports();
    using compile = vi.spyOn(getSessionKysely(db).getExecutor(), "compileQuery");
    const read = (sessionId: string, seq: number) =>
      readTranscriptReportEvent({ db }, sessionId, seq);
    expect(read(scope.sessionId, 1)?.id).toBe("root");
    expect(read("another-session", 1)).toBeUndefined();
    expect(read(scope.sessionId, 2)?.id).toBe("old");
    expect(read(scope.sessionId, 99)).toBeUndefined();
    expect(read(scope.sessionId, 0)?.id).toBe(scope.sessionId);
    expect(compile.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("reserves report identity, environment, and queue order", async ({ state }) => {
    await seedReports();
    const options = { agentId: scope.agentId };
    const { release, blocker } = await blockWriter();
    const order: string[] = [];
    const target = { ...scope, env: { OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR } };
    const report = appendSessionTranscriptReport(target, {
      kind: "custom",
      customTypes: ["status"],
      selectReport: () => {
        order.push("report");
        return statusReport("queued report");
      },
    });
    target.sessionId = "successor";
    target.env.OPENCLAW_STATE_DIR = state.path("successor-state");
    const later = runOpenClawAgentWriteAdmission(options, () => {
      order.push("later write");
    });
    release.resolve();
    await Promise.all([blocker, report, later]);
    expect(order).toEqual(["report", "later write"]);
    expect((await loadTranscriptEvents(scope)).at(-1)).toMatchObject({
      type: "custom_message",
      content: "queued report",
    });
  });

  it("rejects byte-identical file replacement while queued", async ({ state }) => {
    const db = await seedReports();
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const { path: databasePath } = agentDatabase();
    await closeOpenClawAgentDatabaseByPathAsync(databasePath);
    const replacement = state.path("same-report.sqlite");
    const retired = state.path("retired-report.sqlite");
    copyFileSync(databasePath, replacement);
    const { release, blocker } = await blockWriter();
    const selectReport = vi.fn(() => statusReport("stale"));
    const queued = createDeferredCore();
    const enqueue = admissionTurn.runWithSqliteDatabaseAdmissionTurn;
    const queueSpy = vi
      .spyOn(admissionTurn, "runWithSqliteDatabaseAdmissionTurn")
      .mockImplementation((...args) => {
        const result = enqueue(...args);
        queued.resolve();
        return result;
      });
    const report = appendSessionTranscriptReport(scope, custom(selectReport));
    const rejected = expect(report).rejects.toThrow(/target changed|identity|physical file/i);
    try {
      await awaitGateBeforeSettlement(queued.promise, report, "Report settled before queueing");
      const lookup = readLatestSessionTranscriptReport(scope, ["status"]);
      const staleRead = expect(lookup).rejects.toThrow(/target changed|identity|physical file/i);
      renameSync(databasePath, retired);
      renameSync(replacement, databasePath);
      release.resolve();
      await Promise.all([blocker, rejected, staleRead]);
      expect(selectReport).not.toHaveBeenCalled();
      expectBytesEqual(readFileSync(databasePath), readFileSync(retired), "replacement database");
    } finally {
      queueSpy.mockRestore();
      release.resolve();
      await Promise.allSettled([blocker, report]);
    }
  });

  it("rejects redirection to another store with the same key", async ({ state }) => {
    const requested = { ...scope, storePath: state.path("requested.sqlite") };
    const other = { ...scope, storePath: state.path("other.sqlite") };
    for (const target of [requested, other]) {
      await upsertSessionEntryCore(target, { sessionId: scope.sessionId, updatedAt: 1 });
      await replaceTranscriptEvents(target, [header]);
    }
    const before = await Promise.all(
      [requested, other].map((target) => loadTranscriptEvents(target)),
    );
    const identity = readDatabasePathIdentitySync(other.storePath);
    if (!identity.key.startsWith("file:")) {
      throw new Error("The second session store must exist");
    }
    await expect(
      appendSessionTranscriptReport(
        requested,
        custom(() => statusReport("must stay in requested store")),
        {
          sessionEntryCurrent: {
            source: {
              agentId: scope.agentId,
              path: other.storePath,
              databaseIdentity: identity.key.slice("file:".length),
              databaseBirthtime: identity.birthtime,
              sessionKey: scope.sessionKey,
            },
            assertCurrent: (entry) => {
              if (entry?.sessionId !== scope.sessionId) {
                throw new Error("Session changed");
              }
            },
          },
        },
      ),
    ).rejects.toThrow("Transcript report target differs from its session source restriction");
    expect(
      await Promise.all([requested, other].map((target) => loadTranscriptEvents(target))),
    ).toEqual(before);
  });

  it("preserves retained workspace snapshots through fallback publication", async () => {
    await seedEvents([]);
    await upsertSessionEntryCore(scope, {
      lifecycleRevision: "current-lifecycle",
      skillsSnapshot: createRetainedSkillsSnapshotFixture(),
    });
    const retained = retainPreparedSessionEntryPredicate({
      databaseIdentity: readDatabasePathIdentitySync(agentDatabase().path).key,
      sessionKey: scope.sessionKey,
      entry: loadSessionEntry(scope),
      projection: ["skillsSnapshot"],
      matches: (before, after) =>
        before?.sessionId === after?.sessionId &&
        before?.lifecycleRevision === after?.lifecycleRevision &&
        isDeepStrictEqual(
          before?.skillsSnapshot?.librarySelections,
          after?.skillsSnapshot?.librarySelections,
        ),
    });
    onTestFinished(() => retained.release());
    expect(retained.isCurrent()).toBe(true);
    await expect(abortPartial("retained-workspace")).resolves.toMatchObject({
      ok: true,
      value: { skipped: false, append: { appended: true } },
    });
    expect(retained.isCurrent()).toBe(true);
    await upsertSessionEntryCore(scope, {
      skillsSnapshot: { prompt: "", skills: [], librarySelections: [] },
    });
    expect(retained.isCurrent()).toBe(false);
  });

  it("fences abort fallbacks and preserves authoritative answers", async () => {
    const db = await seedReports();
    const usage = {
      inputTokens: 2_605,
      outputTokens: 19,
      cacheRead: 12,
      cacheWrite: 3,
      totalTokens: 2_624,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      estimatedCostUsd: 0.25,
    };
    await upsertSessionEntryCore(scope, {
      sessionId: scope.sessionId,
      lifecycleRevision: "current-lifecycle",
      ...usage,
      totalTokensFresh: true,
      updatedAt: 1,
    });
    const partial = {
      runId: "stopped-run",
      message: {
        ...assistant,
        usage: { ...assistant.usage, usageReport: { state: "unavailable" as const } },
        idempotencyKey: "stopped-run:assistant",
      },
    };
    const before = transcriptSnapshot(db);
    const onUpdate = vi.fn();
    onTestFinished(onInternalSessionTranscriptUpdate(onUpdate));
    for (const expectedLifecycleRevision of [null, "previous-lifecycle"]) {
      await expect(
        abortPartial(partial.runId, { ...partial, expectedLifecycleRevision }),
      ).rejects.toThrow("session writer claim changed before transcript persistence");
      expect(transcriptSnapshot(db)).toEqual(before);
      expect(onUpdate).not.toHaveBeenCalled();
    }
    const result = await abortPartial(partial.runId, partial);
    if (!result.ok || result.value.skipped) {
      throw new Error("Expected a committed fallback receipt");
    }
    expect(result.value).toMatchObject({
      lifecycleRevision: "current-lifecycle",
      append: { appended: true },
    });
    const saved = loadSessionEntry(scope);
    expect(saved).toMatchObject({
      usageReport: { state: "unavailable" },
      totalTokensFresh: false,
    });
    for (const field of Object.keys(usage)) {
      expect(saved).not.toHaveProperty(field);
    }
    expect(onUpdate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...scope,
        runId: partial.runId,
        target: expect.objectContaining(scope),
        lifecycleRevision: result.value.lifecycleRevision,
        messageSeq: result.value.messageSeq,
        message: result.value.append.message,
        messageId: result.value.append.messageId,
      }),
    );
    onUpdate.mockClear();
    await expect(abortPartial(partial.runId, partial)).resolves.toMatchObject({ ok: true });
    expect(onUpdate).not.toHaveBeenCalled();
    const events = await loadTranscriptEvents(scope);
    expect(events).toHaveLength(7);
    expect(events.at(-1)).toMatchObject({
      type: "message",
      parentId: "tail",
      message: { idempotencyKey: "stopped-run:assistant", __openclaw: { runId: "stopped-run" } },
    });

    const partitions = [
      partition("success", { content: textContent("Final answer") }, true),
      partition("error-partial", { stopReason: "error" }, true),
      partition("empty-success", { content: [] }),
      partition("empty-error", { content: [], stopReason: "error", errorMessage: "Failure" }),
      partition("commentary", {
        content: textContent(body, JSON.stringify({ v: 1, id: "commentary", phase: "commentary" })),
      }),
      partition("media-only", {
        content: [],
        openclawDisplayContent: [{ type: "image", mimeType: "image/png", data: "synthetic" }],
      }),
      partition("nonterminal"),
      partition("same-text-other-run"),
    ];
    for (const { name, skipped, message } of partitions) {
      const runId = `stopped-${name}`;
      const nativeMessage = {
        ...assistant,
        ...message,
        responseId: `response-${name}`,
        idempotencyKey: `native-${name}:assistant`,
        __openclaw: {
          runId: name === "same-text-other-run" ? `other-${runId}` : runId,
          mirrorOrigin: "codex-app-server",
          ...(name !== "nonterminal" ? { runTerminal: true } : {}),
        },
      };
      await expectAssistant(nativeMessage);
      const committed = transcriptSnapshot(db);
      onUpdate.mockClear();
      const settled = await abortPartial(runId);
      expect(settled, name).toMatchObject({
        ok: true,
        value: skipped
          ? { skipped: true }
          : { skipped: false, append: { appended: true, message: { __openclaw: { runId } } } },
      });
      const after = transcriptSnapshot(db);
      expect(onUpdate, name).toHaveBeenCalledTimes(skipped ? 0 : 1);
      if (skipped) {
        expect(after, name).toEqual(committed);
      } else {
        expect(after.events, name).toHaveLength(committed.events.length + 1);
        expect(after.events.slice(0, -1), name).toEqual(committed.events);
      }
    }
    await upsertSessionEntryCore(scope, {
      sessionId: scope.sessionId,
      lifecycleRevision: "current-lifecycle",
      activeWriterRunId: "successor-run",
      updatedAt: 1,
    });
    onUpdate.mockClear();
    const beforeSuccessorFallback = transcriptSnapshot(db);
    for (const previousWriterRunId of [undefined, "older-run"]) {
      await expect(
        abortPartial("superseded-without-answer", { previousWriterRunId }),
      ).rejects.toThrow("session writer claim changed before transcript persistence");
    }
    await expect(abortPartial("stopped-success")).resolves.toEqual({
      ok: true,
      value: { skipped: true },
    });
    expect(transcriptSnapshot(db)).toEqual(beforeSuccessorFallback);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it.each(["custom", "response"] as const)(
    "keeps %s reporting independent of unselected compressed bodies",
    async (kind) => {
      const db = await seedReports();
      const changed = db
        .prepare(
          "UPDATE transcript_events SET event_zstd = x'010203' WHERE session_id = ? AND event_zstd IS NOT NULL AND seq != 3 AND seq != ?",
        )
        .run(scope.sessionId, -1);
      expect(changed.changes).toBe(4);
      const before = transcriptSnapshot(db);
      const selectReport = vi.fn(() => undefined);
      const report: Parameters<typeof appendSessionTranscriptReport>[1] =
        kind === "response" ? { kind: "assistant", message: assistant } : custom(selectReport);
      await expect(appendSessionTranscriptReport(scope, report)).resolves.toMatchObject({
        ok: true,
      });
      expect(transcriptSnapshot(db)).toEqual(before);
      if (kind === "custom") {
        expect(selectReport).toHaveBeenCalledExactlyOnceWith(selected);
      } else {
        expect(selectReport).not.toHaveBeenCalled();
      }
    },
  );

  it("reselects an alias after a competing branch commit", async ({ state }) => {
    await seedReports();
    const { path: databasePath } = agentDatabase();
    const alias = state.path("report-alias");
    await symlink(path.dirname(databasePath), alias, "junction");
    const aliasedScope = { ...scope, storePath: path.join(alias, path.basename(databasePath)) };
    const competitor = {
      customType: "status",
      content: "concurrent report",
      details: { revision: 2 },
    };
    {
      using other = openNodeSqliteDatabase(databasePath);
      admitSqliteSchema(other);
      const selectReport = vi.fn((latest: { content: unknown } | undefined) => {
        if (selectReport.mock.calls.length === 1) {
          insertEvent(other, 6, {
            type: "custom_message",
            id: "competitor",
            parentId: "tail",
            ...competitor,
            display: true,
          });
        }
        return statusReport(String(latest?.content));
      });
      await expect(
        appendSessionTranscriptReport(aliasedScope, custom(selectReport)),
      ).resolves.toEqual({ ok: true, value: undefined });
    }
    const events = await loadTranscriptEvents(scope);
    expect(events).toHaveLength(8);
    expect(events[7]).toMatchObject({
      type: "custom_message",
      parentId: "competitor",
      content: competitor.content,
    });
  });

  it("serializes reports before worker transfer", async () => {
    await seedReports();
    const serializedKeys: string[] = [];
    const serializable = <T extends object>(value: T) => ({
      ...value,
      toJSON(key: string) {
        serializedKeys.push(key);
        return { ...this, toJSON: undefined };
      },
    });
    await expect(
      appendSessionTranscriptReport(
        scope,
        custom(() =>
          serializable({
            ...statusReport("serialized report"),
            details: serializable({ nested: serializable({ revision: 3 }), omitted: undefined }),
          }),
        ),
      ),
    ).resolves.toEqual({ ok: true, value: undefined });
    expect(serializedKeys).toEqual(["", "details", "nested"]);
    const events = await loadTranscriptEvents(scope);
    expect(events.at(-1)).toMatchObject({
      type: "custom_message",
      parentId: "tail",
      content: "serialized report",
      details: { nested: { revision: 3 } },
    });
    expect(JSON.stringify(events.at(-1))).not.toContain("omitted");
  });

  it.each(["compressed facts", "later header"] as const)(
    "refuses malformed %s before selecting or appending a report",
    async (kind) => {
      const db = await seedReports();
      const selectReport = vi.fn(() =>
        kind === "compressed facts" ? { ...selected, display: true } : undefined,
      );
      const report = {
        ...custom(selectReport),
        ...(kind === "compressed facts" ? { customRunId: "new" } : {}),
      };
      if (kind === "compressed facts") {
        db.prepare(`UPDATE transcript_events SET navigation_json = json_set(navigation_json, '$.report', json(?))
            WHERE session_id = ? AND seq = 2`).run(
          JSON.stringify({
            kind: "canonical",
            hasParentId: true,
            entry: { id: "old", parentId: "root", type: "custom_message" },
          }),
          scope.sessionId,
        );
      } else {
        insertEvent(db, 6, { type: "session", id: "later", version: 1 });
        await expect(appendSessionTranscriptReport(scope, report)).resolves.toMatchObject({
          ok: true,
        });
        expect(selectReport).toHaveBeenCalledExactlyOnceWith(selected);
        db.prepare(
          "UPDATE transcript_events SET event_json = '{' WHERE session_id = ? AND seq = 6",
        ).run(scope.sessionId);
        selectReport.mockClear();
      }
      const before = transcriptSnapshot(db);
      await expect(readLatestSessionTranscriptReport(scope, ["absent"])).rejects.toThrow(
        kind === "compressed facts" ? "Invalid compressed transcript report facts" : SyntaxError,
      );
      await expect(appendSessionTranscriptReport(scope, report)).rejects.toThrow(
        kind === "compressed facts" ? "Invalid compressed transcript report facts" : SyntaxError,
      );
      expect(selectReport).not.toHaveBeenCalled();
      expect(transcriptSnapshot(db)).toEqual(before);
    },
  );

  it("does not suppress responses for unreadable assistants", async () => {
    const unreadable = {
      type: "message",
      id: "unreadable",
      parentId: null,
      message: { role: "assistant", content: null, responseId: assistant.responseId },
      padding: body,
    };
    const db = await seedEvents([unreadable]);
    expect(
      row(
        db,
        "SELECT event_json IS NULL AS encoded FROM transcript_events WHERE session_id = ? AND seq = 1",
      ),
    ).toEqual({ encoded: 1 });
    const secret = "synthetic-report-redaction-registered-value";
    registerSecretValueForRedaction(secret);
    const reportMessage = {
      ...assistant,
      content: [{ type: "text" as const, text: `${body}${secret}` }],
    };
    await expectAssistant(reportMessage);
    const events = await loadTranscriptEvents(scope);
    expect(events).toHaveLength(3);
    expect(events[1]).toEqual(unreadable);
    expect(events[2]).toMatchObject({
      type: "message",
      parentId: "unreadable",
      message: {
        responseId: assistant.responseId,
        content: [{ type: "text", text: `${body}${secret}` }],
      },
    });
  });

  it("suppresses by the last original duplicate member", async () => {
    const raw = `{"type":"message","id":"duplicate","parentId":null,
        "message":{"role":"assistant","content":${JSON.stringify(body)},"responseId":"first"},
        "message":{"role":"assistant","content":${JSON.stringify(body)},"responseId":"discarded","responseId":"last"}}`;
    const db = await seedEvents([JSON.parse(raw)]);
    const payload = prepareTranscriptPayload(db, raw);
    expect(payload.event_zstd).not.toBeNull();
    createTranscriptPayloadUpdater(db, scope.sessionId)({ ...payload, seq: 1 });
    const before = transcriptSnapshot(db);
    await expectAssistant({ ...assistant, responseId: "last" });
    expect(transcriptSnapshot(db)).toEqual(before);
    await expectAssistant({ ...assistant, responseId: "first" });
    const events = await loadTranscriptEvents(scope);
    expect(events).toHaveLength(3);
    expect(events[1]).toEqual(JSON.parse(raw));
    expect(events[2]).toMatchObject({
      type: "message",
      parentId: "duplicate",
      message: { responseId: "first" },
    });
    expect(transcriptSnapshot(db).events[1]).toEqual(before.events[1]);
  });
});
