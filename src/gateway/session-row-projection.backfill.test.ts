import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { notifyPreparedModelRuntimePublication } from "../agents/prepared-model-runtime.publication-events.js";
import { noteSessionTranscriptHealth } from "../commands/doctor-session-transcripts.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import {
  loadSessionEntry,
  persistSessionTranscriptTurn,
  replaceSessionEntrySync,
  resetSessionEntryLifecycle,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import {
  resolveSqliteTranscriptReadScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import { derivePersistedSessionLifecyclePatch } from "../config/sessions/session-run-lifecycle-projection.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  emitSessionIdentityMutation,
  emitSessionLifecycleEvent,
} from "../sessions/session-lifecycle-events.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { createDeferredCore } from "../shared/deferred.js";
import { readOpenClawAgentDatabaseIdentity } from "../state/openclaw-agent-db-identity.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { getUserPreferences, setUserPreferences } from "../state/user-preferences.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  identifiedClient,
  listSessions,
  requestContext,
} from "./server-methods/sessions-read-cache.test-support.js";
import { createPreparedGatewayModelCatalog } from "./server-model-catalog-view.js";
import {
  clearStoredSessionRowTranscriptForTest,
  observeSessionRowBackfill,
} from "./session-row-backfill.test-support.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import {
  seedRow,
  watchRowFacts,
  createTestProjection,
  holdForeground,
} from "./session-row-projection.read-fixture.test-support.js";
import {
  appendProjectionMessages as appendTranscript,
  seedProjectionRow as seedTranscriptRow,
} from "./session-row-projection.test-support.js";
import { terminalAssistantMessage } from "./session-row-terminal-message.test-support.js";
import * as transcriptBackfill from "./session-row-transcript-backfill.js";
import { applyGatewaySessionRowMode } from "./session-utils-display.js";
import { listProjectedSessions } from "./session-utils-list.js";

afterEach(() => vi.restoreAllMocks());

type TranscriptMessage = Parameters<
  typeof persistSessionTranscriptTurn
>[1]["messages"][number]["message"];

const cfg = { agents: { entries: { main: {} } } };
const display = { includeDerivedTitles: true, includeLastMessage: true };

it.for(["native", "worker"] as const)(
  "publishes empty and saved history facts from the transcript owner (%s)",
  async (writer, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot(cfg);
      const target = { agentId: "main", sessionKey: "agent:main:empty", sessionId: "empty" };
      const query = { agentId: target.agentId, key: target.sessionKey };
      const entry = { sessionId: target.sessionId, updatedAt: 1 };
      if (writer === "worker") {
        await upsertSessionEntryCore(target, entry);
      } else {
        replaceSessionEntrySync(target, entry);
      }
      const empty = observeSessionRowBackfill([target.sessionKey]);
      using foreground = holdForeground();
      const backfill = vi.spyOn(transcriptBackfill, "backfillSessionRowTranscriptFields");
      using projection = await createTestProjection({ cfg });
      await projection.ensureMaterialized();
      projection.describe(query);
      // An empty window is authoritative on the first read, not an optional enrichment.
      expect(projection.snapshot(query).row?.hasMessages).toBe(false);
      foreground();
      await withinTest(empty, signal);
      expect(backfill).not.toHaveBeenCalled();
      expect(projection.snapshot(query).row?.hasMessages).toBe(false);
      const saved = observeSessionRowBackfill([target.sessionKey], projection);
      await appendTranscript(target, { role: "user", content: "First saved message" });
      await projection.ensureMaterialized();
      await withinTest(saved, signal);
      expect(projection.snapshot(query).row?.hasMessages).toBe(true);
      for (const mode of ["sidebar", "dashboard", "compact"] as const) {
        const row = { ...expectDefined(projection.snapshot(query).row, "saved session row") };
        applyGatewaySessionRowMode(row, mode);
        expect(row.hasMessages).toBe(true);
      }
      replaceSessionEntrySync(target, { sessionId: "replacement-empty", updatedAt: 2 });
      await projection.ensureMaterialized();
      expect(projection.snapshot(query).row?.hasMessages).toBe(false);
    });
  },
);

async function withStreamingProjection(
  run: (fixture: {
    projection: Awaited<ReturnType<typeof createTestProjection>>;
    target: { agentId: string; sessionKey: string; sessionId: string };
    query: { agentId: string; key: string };
    append: (content: string) => Promise<void>;
    release: () => void;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const target = { agentId: "main", sessionKey: "agent:main:stream", sessionId: "stream" };
    for (const [name, parent] of [["parent"], ["stream", "parent"], ["child", "stream"]] as const) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: `agent:main:${name}` },
        {
          sessionId: name,
          updatedAt: 1,
          displayName: name,
          ...(parent ? { parentSessionKey: `agent:main:${parent}` } : {}),
        },
      );
    }
    // Hold optional backfill at its real foreground gate to count invalidation work separately.
    using release = holdForeground();
    using projection = await createTestProjection({ cfg });
    try {
      await projection.ensureMaterialized();
      for (const name of ["parent", "stream", "child"]) {
        projection.describe({ agentId: "main", key: `agent:main:${name}` });
      }
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await run({
        projection,
        target,
        query: { agentId: "main", key: target.sessionKey },
        async append(content) {
          await appendTranscript(target, { role: "assistant", content });
          await projection.ensureMaterialized();
        },
        release,
      });
    } finally {
      projection.dispose();
      release();
      vi.useRealTimers();
    }
  });
}

it("refreshes streaming previews without rematerializing unchanged rows", async () => {
  await withStreamingProjection(async ({ projection, query, append, release }) => {
    const reads: string[] = [];
    const backfill = vi.spyOn(transcriptBackfill, "backfillSessionRowTranscriptFields");
    watchRowFacts((owner) => (input) => {
      reads.push(...input.sessionKeys);
      return owner.readRowFacts(input);
    });
    const before = projection.materializedCount;
    await append("Update 1");
    for (let index = 2; index <= 10; index++) {
      await append(`Update ${index}`);
    }
    for (const elapsed of [999, 1]) {
      await vi.advanceTimersByTimeAsync(elapsed);
      await projection.ensureMaterialized();
    }
    await append("Update 11");
    await vi.advanceTimersByTimeAsync(1_000);
    await projection.ensureMaterialized();
    await vi.advanceTimersByTimeAsync(1_000);
    // The counter only increases: this guards every preceding append and timer checkpoint.
    expect(projection.materializedCount - before).toBe(0);
    expect(reads).toEqual([]);
    expect(projection.snapshot(query, { includeLastMessage: true }).row).toMatchObject({
      lastMessagePreview: "Update 11",
    });
    release();
    vi.useRealTimers();
    await nextTurn();
    expect(backfill.mock.calls.filter(([params]) => params.sessionKey === query.key)).toEqual([]);
  });
});

it("reuses batch transcript facts across row-owner restarts", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const { target, query } = seedTranscriptRow("batch");
    const backfill = vi.spyOn(transcriptBackfill, "backfillSessionRowTranscriptFields");
    for (const content of ["First batch", "Second batch"]) {
      await appendTranscript(
        target,
        { role: "user", content: "New request" },
        { role: "assistant", content },
      );
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      await projection.ensureMaterialized();
      expect(projection.snapshot(query, { includeLastMessage: true }).row?.lastMessagePreview).toBe(
        content,
      );
      await nextTurn();
      expect(backfill).not.toHaveBeenCalled();
    }
  });
});

it("enriches a pre-assistant preview cache without changing settings or transcript rows", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const { target, query } = seedTranscriptRow("older-preview-cache", {
      displayName: "Existing session setting",
    });
    await appendTranscript(
      target,
      { role: "user", content: "Existing question", timestamp: 100 },
      {
        role: "assistant",
        content: "| Color | Hex |\n| --- | --- |\n| Blue | #0000ff |",
        timestamp: 200,
      },
    );
    expect(setUserPreferences("existing-profile", { "ui.themeMode": "dark" }).ok).toBe(true);
    const settings = getUserPreferences("existing-profile");
    const entry = loadSessionEntry(target);
    expect(settings).toEqual({ "ui.themeMode": "dark" });
    expect(entry?.displayName).toBe("Existing session setting");
    const database = openOpenClawAgentDatabase(
      toDatabaseOptions(resolveSqliteTranscriptReadScope(target)),
    ).db;
    const readTranscript = () =>
      database
        .prepare(
          "SELECT seq, event_json, event_zstd FROM transcript_events WHERE session_id = ? ORDER BY seq",
        )
        .all(target.sessionId);
    const transcriptRows = readTranscript();
    const readCache = () =>
      database
        .prepare("SELECT row_transcript_json FROM session_windows WHERE session_id = ?")
        .get(target.sessionId)?.row_transcript_json as string | undefined;
    const preview = {
      lastMessagePreview: "Color Hex Blue #0000ff",
      lastAssistantMessage: { text: "Color Hex Blue #0000ff", timestamp: 200 },
    };
    const stored = JSON.parse(readCache() ?? "null") as Record<string, unknown>;
    expect(stored).toMatchObject(preview);
    delete stored.lastAssistantMessage;
    database
      .prepare("UPDATE session_windows SET row_transcript_json = ? WHERE session_id = ?")
      .run(JSON.stringify(stored), target.sessionId);
    expect(JSON.parse(readCache() ?? "null")).not.toHaveProperty("lastAssistantMessage");

    const enriched = observeSessionRowBackfill([target.sessionKey], undefined, (row) =>
      row.lastAssistantMessage?.text === "Color Hex Blue #0000ff" ? row.key : "",
    );
    {
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      await projection.ensureMaterialized();
      projection.describe(query);
      await withinTest(enriched, signal);
      expect(projection.snapshot(query, { includeLastMessage: true }).row).toMatchObject({
        displayName: "Existing session setting",
        ...preview,
      });
    }
    // The page's read is read-only: the legacy cache stays as written until the next append.
    expect(JSON.parse(readCache() ?? "null")).not.toHaveProperty("lastAssistantMessage");
    expect(loadSessionEntry(target)).toEqual(entry);
    expect(getUserPreferences("existing-profile")).toEqual(settings);
    expect(readTranscript()).toEqual(transcriptRows);

    // Roster selection acquires the cached facts first; the display read still owes the reply.
    using reopened = await createTestProjection({ cfg, modelCatalog: [] });
    await reopened.prepareSelection({ metadataOnly: false });
    const listed = await listProjectedSessions({
      projection: reopened,
      opts: { includeLastMessage: true },
    });
    expect(listed.sessions.find((row) => row.key === target.sessionKey)).toMatchObject(preview);
  });
});

it.for([false, true])(
  "reads an unknown assistant fact with the row and retains it across user appends (assistant: %s)",
  async (hasAssistant, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot(cfg);
      const { target, query } = seedTranscriptRow("cold-preview");
      await appendTranscript(target, {
        role: hasAssistant ? "assistant" : "user",
        content: "Cold message",
        timestamp: 100,
      });
      clearStoredSessionRowTranscriptForTest(target);
      const backfill = vi.spyOn(transcriptBackfill, "backfillSessionRowTranscriptFields");
      using release = holdForeground();
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      await projection.ensureMaterialized();
      const published = observeSessionRowBackfill([target.sessionKey], projection, (row) =>
        row.lastMessagePreview === "Cold message" ? row.key : "",
      );
      projection.describe(query);
      release();
      await withinTest(published, signal);
      await appendTranscript(
        target,
        { role: "user", content: "First followup" },
        { role: "user", content: "Second followup" },
      );
      await projection.ensureMaterialized();
      expect(projection.snapshot(query, { includeLastMessage: true }).row?.lastMessagePreview).toBe(
        "Second followup",
      );
      expect(
        projection.snapshot(query, { includeLastMessage: true }).row?.lastAssistantMessage,
      ).toEqual(hasAssistant ? { text: "Cold message", timestamp: 100 } : undefined);
      await nextTurn();
      expect(backfill).not.toHaveBeenCalled();
    });
  },
);

it("keeps the latest visible assistant preview across user followups and clears replaced sessions", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const { target, query } = seedTranscriptRow("assistant-preview");
    await appendTranscript(
      target,
      { role: "assistant", content: "**Ready** to review", timestamp: 100 },
      { role: "assistant", content: "Hidden answer", display: false, timestamp: 200 },
      { role: "assistant", content: "NO_REPLY", timestamp: 300 },
      { role: "toolResult", content: "Tool result", timestamp: 400 },
      { role: "user", content: "Next question", timestamp: 500 },
    );
    for (let pass = 0; pass < 2; pass++) {
      const published = observeSessionRowBackfill([target.sessionKey], undefined, (row) =>
        row.lastAssistantMessage?.text === "Ready to review" ? row.key : "",
      );
      const projection = await createTestProjection({ cfg, modelCatalog: [] });
      try {
        await projection.ensureMaterialized();
        projection.describe(query);
        await withinTest(published, signal);
        expect(projection.snapshot(query, { includeLastMessage: true }).row).toMatchObject({
          lastMessagePreview: "Next question",
          lastAssistantMessage: { text: "Ready to review", timestamp: 100 },
        });
        expect(projection.snapshot(query, {}).row?.lastAssistantMessage).toBeUndefined();
        if (pass === 1) {
          const appended = observeSessionRowBackfill([target.sessionKey], undefined, (row) =>
            row.lastAssistantMessage?.text === "Latest answer" ? row.key : "",
          );
          await appendTranscript(target, {
            role: "assistant",
            content: "Latest answer",
            timestamp: 600,
          });
          await withinTest(appended, signal);
          expect(
            projection.snapshot(query, { includeLastMessage: true }).row?.lastAssistantMessage,
          ).toEqual({
            text: "Latest answer",
            timestamp: 600,
          });
          const backfill = vi.spyOn(transcriptBackfill, "backfillSessionRowTranscriptFields");
          const appendAndExpect = async (
            lastMessagePreview: string,
            lastAssistantMessage: { text: string; timestamp: number },
            ...messages: TranscriptMessage[]
          ) => {
            const updated = observeSessionRowBackfill([target.sessionKey], undefined, (row) =>
              row.lastMessagePreview === lastMessagePreview &&
              row.lastAssistantMessage?.text === lastAssistantMessage.text
                ? row.key
                : "",
            );
            await appendTranscript(target, ...messages);
            await withinTest(updated, signal);
            const row = projection.snapshot(query, { includeLastMessage: true }).row;
            expect(row?.lastMessagePreview).toBe(lastMessagePreview);
            expect(row?.lastAssistantMessage).toEqual(lastAssistantMessage);
            await nextTurn();
            expect(backfill).not.toHaveBeenCalled();
          };
          await appendAndExpect(
            "One more question",
            { text: "Latest answer", timestamp: 600 },
            { role: "user", content: "One more question", timestamp: 700 },
          );
          await appendAndExpect(
            "Batched followup",
            { text: "Batched answer", timestamp: 800 },
            { role: "assistant", content: "Batched answer", timestamp: 800 },
            { role: "user", content: "Batched followup", timestamp: 900 },
          );
          replaceSessionEntrySync(target, { sessionId: "replacement", updatedAt: 2 });
          const replacement = await withReadySessionRows(
            projection,
            () => [query],
            () => projection.snapshot(query, { includeLastMessage: true }).row,
          );
          expect(replacement?.lastAssistantMessage).toBeUndefined();
        }
      } finally {
        projection.dispose();
      }
    }
  });
});

it("refreshes committed metadata and lifecycle marks during a transcript window", async () => {
  await withStreamingProjection(async ({ projection, target, query, append }) => {
    await append("Leading update");
    const before = projection.materializedCount;
    await append("Pending update");
    expect(projection.materializedCount).toBe(before);
    const reads: string[] = [];
    const captured = createDeferredCore();
    const resume = createDeferredCore();
    let pause = false;
    watchRowFacts((owner) => async (input) => {
      reads.push(...input.sessionKeys);
      const result = await owner.readRowFacts(input);
      if (pause) {
        pause = false;
        captured.resolve();
        await resume.promise;
      }
      return result;
    });
    sessionChanges.emit({ all: true, scope: "catalog" });
    await projection.ensureMaterialized();
    expect(reads).toEqual([]);
    reads.length = 0;
    pause = true;
    sessionChanges.emit({ all: true, scope: "catalog", factsInvalidated: true });
    const refreshing = projection.ensureMaterialized();
    try {
      await captured.promise;
      await appendTranscript(target, { role: "assistant", content: "Update during renewal" });
    } finally {
      resume.resolve();
      await refreshing;
    }
    expect(reads.filter((key) => key === target.sessionKey)).toHaveLength(2);
    expect(reads.filter((key) => key !== target.sessionKey)).toHaveLength(2);
    replaceSessionEntrySync(target, {
      sessionId: target.sessionId,
      updatedAt: 2,
      displayName: "Renamed immediately",
      parentSessionKey: "agent:main:parent",
    });
    const renamed = await withReadySessionRows(
      projection,
      () => [query],
      () => projection.snapshot(query).row,
    );
    expect(renamed?.displayName).toBe("Renamed immediately");
    await projection.ensureMaterialized();
    const afterMetadata = projection.materializedCount;
    emitSessionLifecycleEvent({ ...target, reason: "updated" });
    await projection.ensureMaterialized();
    expect(projection.materializedCount).toBeGreaterThan(afterMetadata);
  });
});

it.each(["disposal", "replacement"] as const)(
  "cancels a pending trailing transcript refresh on %s",
  async (change) => {
    await withStreamingProjection(async ({ projection, target, query, append }) => {
      const timers = vi.spyOn(globalThis, "setTimeout");
      const canceled = vi.spyOn(globalThis, "clearTimeout");
      const published = vi.fn();
      projection.onFactsChange(published);
      await append("Leading update");
      const before = projection.materializedCount;
      await append("Pending update");
      expect(projection.materializedCount).toBe(before);
      const trailingTimer =
        timers.mock.results[timers.mock.calls.findIndex(([, delay]) => delay === 1_000)]?.value;
      expect(trailingTimer).toBeDefined();
      if (change === "disposal") {
        projection.dispose();
      } else {
        replaceSessionEntrySync(target, {
          sessionId: "replacement",
          updatedAt: 2,
          displayName: "Replacement",
          parentSessionKey: "agent:main:parent",
        });
        await projection.ensureMaterialized();
        expect(projection.snapshot(query).row?.sessionId).toBe("replacement");
      }
      expect(canceled).toHaveBeenCalledWith(trailingTimer);
      published.mockClear();
      const settled = projection.materializedCount;
      await vi.advanceTimersByTimeAsync(1_000);
      await projection.ensureMaterialized();
      expect(published).not.toHaveBeenCalled();
      expect(projection.materializedCount).toBe(settled);
      if (change === "disposal") {
        expect(settled).toBe(before);
        expect(projection.selectEntries()).toEqual([]);
      } else {
        await persistSessionTranscriptTurn(
          { ...target, sessionId: "replacement" },
          { messages: [{ message: { role: "assistant", content: "New session" } }] },
        );
        await projection.ensureMaterialized();
        expect(projection.materializedCount - settled).toBe(0);
        expect(projection.snapshot(query, { includeLastMessage: true }).row).toMatchObject({
          sessionId: "replacement",
          lastMessagePreview: "New session",
        });
      }
    });
  },
);

it("shows the first task after a failed title without promoting transcript text to a saved name", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const { target, query } = seedTranscriptRow("fallback-title");
    await appendTranscript(
      target,
      { role: "user", content: "Compare the release checklist" },
      { role: "assistant", content: "Here is the checklist." },
    );
    await upsertSessionEntryCore(target, { titleFallbackReady: true });
    const pending = createTestProjection({ cfg });
    const published = observeSessionRowBackfill([target.sessionKey], pending, (row) =>
      row.fallbackTitle === "Compare the release checklist" ? row.key : "",
    );
    using projection = await pending;
    await projection.ensureMaterialized();
    projection.describe(query);
    await withinTest(published, signal);
    expect(projection.snapshot(query, display).row?.derivedTitle).toBe(
      "Compare the release checklist",
    );
    expect(loadSessionEntry(target)?.displayName).toBeUndefined();
    expect(
      projection.snapshot(query, { includeDerivedTitles: false }).row?.derivedTitle,
    ).toBeUndefined();
  });
});

it("retires a fallback title when session identity is invalidated before metadata arrives", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ root }) => {
    const storePath = path.join(root, "reset-fallback-title.sqlite");
    const config = { ...cfg, session: { store: storePath } };
    setRuntimeConfigSnapshot(config);
    const { target, query } = seedTranscriptRow(
      "reset-fallback-title",
      { titleFallbackReady: true },
      "main",
      storePath,
    );
    await appendTranscript(target, { role: "user", content: "Review the old release" });
    const pending = createTestProjection({ cfg: config });
    const oldTitle = observeSessionRowBackfill([target.sessionKey], pending, (row) =>
      row.fallbackTitle === "Review the old release" ? row.key : "",
    );
    using projection = await pending;
    await projection.ensureMaterialized();
    projection.describe(query);
    await withinTest(oldTitle, signal);
    expect(projection.snapshot(query, display).row?.derivedTitle).toBe("Review the old release");

    const replacement = { ...target, sessionId: "replacement-fallback" };
    const original = expectDefined(projection.capture(query), "original session row");
    const database = openOpenClawAgentDatabase(
      toDatabaseOptions(resolveSqliteTranscriptReadScope(target)),
    );
    // Exercise the identity-only publication, not the ordinary full-row update.
    emitSessionIdentityMutation({
      kind: "reset",
      agentId: target.agentId,
      databaseIdentity: readOpenClawAgentDatabaseIdentity(database).identity,
      previous: { sessionId: target.sessionId, sessionKeys: [target.sessionKey] },
      current: { sessionId: replacement.sessionId, sessionKeys: [target.sessionKey] },
    });
    const renewed = expectDefined(projection.capture(query), "renewed session row");
    expect(renewed.generation).not.toBe(original.generation);
    expect(renewed.fallbackTitle).toBeUndefined();

    const newTitle = observeSessionRowBackfill([target.sessionKey], projection, (row) =>
      row.fallbackTitle === "Plan the new release" ? row.key : "",
    );
    await resetSessionEntryLifecycle({
      agentId: target.agentId,
      storePath,
      target: { canonicalKey: target.sessionKey, storeKeys: [target.sessionKey] },
      buildNextEntry: () => ({ sessionId: replacement.sessionId, updatedAt: 2 }),
    });
    await appendTranscript(replacement, { role: "user", content: "Plan the new release" });
    await upsertSessionEntryCore(replacement, { titleFallbackReady: true });
    await projection.ensureMaterialized();
    expect(projection.snapshot(query, display).row?.sessionId).toBe(replacement.sessionId);
    await withinTest(newTitle, signal);
    expect(projection.snapshot(query, display).row?.derivedTitle).toBe("Plan the new release");
  });
});

it("eventually fills legacy titles and previews without waiting during startup or changing activity", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const { target, query } = seedTranscriptRow("legacy");
    await appendTranscript(
      target,
      { role: "user", content: "Investigate the slow session query" },
      { role: "assistant", content: "The query is now bounded." },
    );
    clearStoredSessionRowTranscriptForTest(target);
    const before = loadSessionEntry(target);
    using release = holdForeground();
    using projection = await createTestProjection({ cfg });
    const backfilled = observeSessionRowBackfill([target.sessionKey], projection);
    await projection.ensureMaterialized();
    projection.describe(query);
    expect(loadSessionEntry(target)?.displayName).toBeUndefined();
    release();
    await withinTest(backfilled, signal);
    expect(projection.snapshot(query, display).row).toMatchObject({
      lastMessagePreview: "The query is now bounded.",
    });
    expect(loadSessionEntry(target)).toEqual(before);
    expect(
      projection.snapshot(query, { includeDerivedTitles: true }).row?.derivedTitle,
    ).toBeUndefined();
    projection.dispose();
    await nextTurn();
    await noteSessionTranscriptHealth({
      cfg,
      shouldRepair: false,
      postSessionPluginMigrationPlanBound: true,
    });
    expect(loadSessionEntry(target)).toEqual(before);
    const expected = { ...before, displayName: "Investigate the slow session query" };
    for (let pass = 0; pass < 2; pass++) {
      await noteSessionTranscriptHealth({
        cfg,
        shouldRepair: true,
        postSessionPluginMigrationPlanBound: true,
      });
      expect(loadSessionEntry(target)).toEqual(expected);
    }
    using repairedProjection = await createTestProjection({ cfg });

    expect(repairedProjection.snapshot(query, display).row).toMatchObject({
      derivedTitle: "Investigate the slow session query",
      lastMessagePreview: "The query is now bounded.",
    });
    replaceSessionEntrySync(target, { sessionId: "replacement", updatedAt: 2 });
    const replacement = await withReadySessionRows(
      repairedProjection,
      () => [query],
      () => repairedProjection.snapshot(query, { includeLastMessage: true }).row,
    );
    expect(replacement).toMatchObject({
      sessionId: "replacement",
    });
    expect(replacement?.lastMessagePreview).toBeUndefined();
  });
});

it.each([false, true])(
  "serves session lists during renewal with modelFactsChanged=%s",
  async (modelFactsChanged) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot(cfg);
      const query = { agentId: "main", key: "agent:main:catalog" };
      seedRow(query.key, {
        sessionId: "catalog",
        updatedAt: 1,
        providerOverride: "unit-test",
        modelOverride: "fixture",
        visibility: "shared",
      });
      const initial = [
        {
          id: "fixture",
          name: "Fixture",
          provider: "unit-test",
          contextWindow: 8192,
          contextTokens: 8192,
        },
      ];
      const replacement = createDeferredCore<typeof initial>();
      const getModelCatalog = vi.fn().mockResolvedValue(initial);
      using _ = holdForeground();
      using projection = await createTestProjection({ cfg, getModelCatalog });
      const context = bindSessionRowProjection(requestContext(cfg), () => projection);
      const client = identifiedClient("owner@example.com");
      const list = () => listSessions({ context, client, request: {} });
      try {
        await projection.ensureMaterialized();
        await list();
        const before = projection.materializedCount;
        getModelCatalog.mockReturnValue(replacement.promise);
        notifyPreparedModelRuntimePublication({ phase: "catalog-published", modelFactsChanged });
        expect(projection.dirtyRowCount).toBe(0);
        const response = vi.fn();
        const pendingList = list().then(response);
        // The actual RPC must reply before the deferred catalog is released.
        await vi.waitFor(() => expect(response).toHaveBeenCalledOnce());
        await pendingList;
        expect(response.mock.calls[0]![0].sessions).toMatchObject([
          { key: query.key, contextTokens: 8192 },
        ]);
        expect(projection.snapshot(query).row?.contextTokens).toBe(8192);
        expect(getModelCatalog).toHaveBeenCalledTimes(modelFactsChanged ? 2 : 1);
        if (modelFactsChanged) {
          const next = [{ ...initial[0]!, contextWindow: 16384, contextTokens: 16384 }];
          replacement.resolve(next);
          await replacement.promise;
          expect(projection.state.modelCatalog).toBe(next);
          expect(projection.dirtyRowCount).toBe(1);
          expect((await list()).sessions).toMatchObject([{ key: query.key, contextTokens: 16384 }]);
          expect(projection.snapshot(query).row?.contextTokens).toBe(16384);
        } else {
          expect(projection.materializedCount).toBe(before);
        }
      } finally {
        replacement.resolve(initial);
      }
    });
  },
);

it("updates one agent's catalog without rematerializing another agent's session", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const multiAgentConfig = { agents: { entries: { main: {}, other: {} } } };
    setRuntimeConfigSnapshot(multiAgentConfig);
    const queries = [
      { agentId: "main", key: "agent:main:catalog-owner" },
      { agentId: "other", key: "agent:other:catalog-owner" },
    ] as const;
    for (const query of queries) {
      seedRow(query, {
        sessionId: `${query.agentId}-catalog-owner`,
        updatedAt: 1,
        providerOverride: "unit-test",
        modelOverride: "fixture",
      });
    }
    const pluginRegistry = createEmptyPluginRegistry();
    const metadataSnapshot = createPluginMetadataSnapshotFixture();
    const catalog = (contextTokens: number) =>
      createPreparedGatewayModelCatalog({
        entries: [{ provider: "unit-test", id: "fixture", name: "Fixture", contextTokens }],
        pluginRegistry,
        metadataSnapshot,
      });
    let catalogs = new Map([
      ["main", catalog(8_192)],
      ["other", catalog(8_192)],
    ]);
    using _ = holdForeground();
    using projection = await createTestProjection({
      cfg: multiAgentConfig,
      getModelCatalog: async () => catalogs,
    });

    await projection.ensureMaterialized();
    const [changed, unchanged] = queries;
    const retained = projection.describe(unchanged)?.materialized;
    expect(retained).toBeDefined();
    expect(projection.snapshot(changed).row?.contextTokens).toBe(8_192);
    const before = projection.materializedCount;
    catalogs = new Map([
      ["main", catalog(16_384)],
      ["other", catalog(8_192)],
    ]);
    notifyPreparedModelRuntimePublication({
      phase: "catalog-published",
      modelFactsChanged: true,
    });
    await projection.ensureMaterialized();
    expect(projection.snapshot(changed).row?.contextTokens).toBe(16_384);
    expect(projection.snapshot(unchanged).row?.contextTokens).toBe(8_192);
    expect(projection.describe(unchanged)?.materialized).toBe(retained);
    expect(projection.materializedCount - before).toBe(1);
  });
});

it("waits for the first catalog before admitting session reads", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const catalog = createDeferredCore<[]>();
    const admitted = vi.fn();
    const startup = createTestProjection({ cfg, getModelCatalog: () => catalog.promise });
    void startup.then(admitted);
    try {
      await nextTurn();
      expect(admitted).not.toHaveBeenCalled();
      catalog.resolve([]);
      const projection = await startup;
      expect(projection.state.modelCatalog).toEqual([]);
    } finally {
      catalog.resolve([]);
      (await startup).dispose();
    }
  });
});

it("does not adopt a background catalog after disposal", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const initial: [] = [];
    const current = createDeferredCore<[]>();
    const getModelCatalog = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(current.promise);
    using projection = await createTestProjection({ cfg, getModelCatalog });
    try {
      sessionChanges.emit({ all: true, scope: "catalog" });
      await nextTurn();
      projection.dispose();
      current.resolve([]);
      await nextTurn();
      expect(projection.state.modelCatalog).toBe(initial);
      expect(projection.selectEntries()).toEqual([]);
    } finally {
      current.resolve([]);
    }
  });
});

it("backfills terminal fallback models and clears previews when the newest message cannot fit", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const { target, query } = seedTranscriptRow("fallback", {
      ...derivePersistedSessionLifecyclePatch({
        event: { runId: "execution", clientRunId: " terminal-run ", ts: 1, data: { phase: "end" } },
        currentLifecycleGeneration: "test",
      }),
      displayName: "Existing title",
      providerOverride: "unit-test",
      modelOverride: "selected",
      fallbackNotice: {
        kind: "active" as const,
        selectedModel: "unit-test/selected",
        activeModel: "unit-test/fallback",
      },
    });
    await appendTranscript(target, terminalAssistantMessage("Finished", "fallback"));
    const initial = observeSessionRowBackfill([target.sessionKey]);
    const backfill = vi.spyOn(transcriptBackfill, "backfillSessionRowTranscriptFields");
    using projection = await createTestProjection({ cfg });
    await projection.ensureMaterialized();
    projection.describe(query);

    const expected = {
      activeModelProvider: "unit-test",
      activeModel: "fallback",
      lastMessagePreview: "Finished",
    };
    await withinTest(initial, signal);
    expect(projection.snapshot(query, { includeLastMessage: true }).row).toMatchObject(expected);
    expect(backfill).not.toHaveBeenCalled();
    for (const changed of [{ model: "selected" }, { modelProvider: "recorded-provider" }]) {
      const published = observeSessionRowBackfill([target.sessionKey]);
      replaceSessionEntrySync(target, { ...loadSessionEntry(target)!, ...changed });
      await projection.ensureMaterialized();
      await nextTurn();
      expect(backfill).not.toHaveBeenCalled();
      await withinTest(published, signal);
      expect(projection.snapshot(query, { includeLastMessage: true }).row).toMatchObject(expected);
    }
    const retained = projection.describe(query)!.materialized;
    expect(retained.row.lastMessagePreview).toBe("Finished");
    const appended = observeSessionRowBackfill([target.sessionKey]);
    await appendTranscript(target, { role: "assistant", content: "x".repeat(70 * 1024) });
    await withinTest(appended, signal);
    expect(projection.describe(query)!.materialized.row).not.toHaveProperty("lastMessagePreview");
    expect(retained.row.lastMessagePreview).toBe("Finished");
    const cleared = projection.snapshot(query, { includeLastMessage: true }).row;
    expect(cleared?.activeModel).toBeUndefined();
    expect(cleared).not.toHaveProperty("lastMessagePreview");
    expect(cleared).not.toHaveProperty("lastAssistantMessage");
  });
});

it("adopts a newer catalog publication that arrives during projection renewal", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const key = "agent:main:catalog-overlap";
    seedRow(key, {
      sessionId: "catalog-overlap",
      updatedAt: 1,
      providerOverride: "unit-test",
      modelOverride: "fixture",
      visibility: "shared",
    });
    const catalog = (contextTokens: number) => [
      {
        id: "fixture",
        name: "Fixture",
        provider: "unit-test",
        contextWindow: contextTokens,
        contextTokens,
      },
    ];
    let published = catalog(8_192);
    const read = vi.fn(async () => published);
    const captured = createDeferredCore();
    const release = createDeferredCore();
    const publish = (contextTokens: number) => {
      published = catalog(contextTokens);
      notifyPreparedModelRuntimePublication({
        phase: "catalog-published",
        modelFactsChanged: true,
      });
    };
    using _ = holdForeground();
    using projection = await createTestProjection({ cfg, getModelCatalog: read });
    const context = bindSessionRowProjection(requestContext(cfg), () => projection);
    const client = identifiedClient("owner@example.com");
    const list = () => listSessions({ context, client, request: {} });
    expect((await list()).sessions).toMatchObject([{ key, contextTokens: 8_192 }]);
    read.mockImplementationOnce(async () => {
      const snapshot = published;
      captured.resolve();
      await release.promise;
      return snapshot;
    });
    let materializing: Promise<void> | undefined;
    try {
      publish(16_384);
      materializing = projection.ensureMaterialized();
      await withinTest(captured.promise, signal);
      publish(32_768);
    } finally {
      release.resolve();
      await materializing;
    }
    expect((await list()).sessions).toMatchObject([{ key, contextTokens: 32_768 }]);
  });
});
