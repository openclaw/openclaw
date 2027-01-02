import fs from "node:fs";
import zlib from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../config/io.runtime.js";
import {
  appendTranscriptMessage,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import * as projection from "../config/sessions/session-accessor.sqlite-active-projection.js";
import * as archiveWorkers from "../config/sessions/session-accessor.sqlite-archive.js";
import { readSessionColdTranscript } from "../config/sessions/session-cold-storage-state.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "../config/sessions/session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  maintenanceConfig,
} from "../config/sessions/session-cold-storage.test-support.js";
import {
  resolveIncognitoOpenClawAgentSqlitePath,
  resolveOpenClawAgentSqlitePath,
} from "../state/openclaw-agent-db.paths.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import {
  readSessionMessageByIdAsync,
  readSessionMessageCountAsync,
  readSessionMessagesByIdsAsync,
  readSessionMessagesMatchingIdAsync,
} from "./session-transcript-readers.js";

afterEach(() => vi.restoreAllMocks());

const withHistoryState = (run: (state: OpenClawTestState) => Promise<void>) =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    await captureRuntimeConfigAsyncReader()();
    await run(state);
  });

it("keeps empty and reset-archive lookup results without creating a missing database", () =>
  withHistoryState(async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "missing-lookup",
      sessionKey: "agent:main:missing-lookup",
      storePath: state.statePath("missing.sqlite"),
    };
    const archived = (
      id: string,
      options: Parameters<typeof readSessionMessageByIdAsync>[2] = {},
    ) => readSessionMessageByIdAsync(scope, id, { ...options, allowResetArchiveFallback: true });
    expect(await readSessionMessageCountAsync(scope)).toBe(0);
    const absent = { found: false, oversized: false };
    expect(await readSessionMessageByIdAsync(scope, "archived")).toEqual(absent);
    fs.writeFileSync(
      state.statePath(`${scope.sessionId}.jsonl.reset.2026-09-23T00-00-00.000Z`),
      [
        { type: "session", version: 3, id: scope.sessionId },
        ...[
          { id: "archived", message: { role: "user", content: "Retained reset message" } },
          {
            id: "archived-announce",
            message: {
              role: "user",
              timestamp: 1000,
              content: "Archived completion",
              provenance: { kind: "inter_session", sourceTool: "subagent_announce" },
            },
          },
          {
            id: "archived-pair",
            timestamp: 1000,
            message: { role: "assistant", content: "x".repeat(256 * 1024) },
          },
        ].map((event, index, events) =>
          Object.assign({ type: "message", parentId: events[index - 1]?.id ?? null }, event),
        ),
      ]
        .map((event) => JSON.stringify(event))
        .join("\n") + "\n",
    );
    expect(await archived("archived")).toMatchObject({
      found: true,
      message: { content: "Retained reset message" },
    });
    expect(await archived("archived", { currentOnly: true, maxBytes: 1024 })).toEqual(absent);
    expect(
      await readSessionMessagesByIdsAsync(scope, {
        messageIds: ["archived-announce", "archived", "archived-pair", "missing"],
        options: { allowResetArchiveFallback: true, historyVisibility: { sessionStartedAt: 2000 } },
        replyPreview: {},
      }),
    ).toMatchObject([
      { found: false, historyHidden: true },
      { found: true, message: { content: "Retained reset message" } },
      { found: false, historyHidden: true },
      absent,
    ]);
    expect(
      await archived("archived-pair", { historyVisibility: { sessionStartedAt: 2000 } }),
    ).toEqual({ ...absent, historyHidden: true });
    expect(
      await archived("archived-pair", { historyVisibility: { sessionStartedAt: 500 } }),
    ).toEqual({ found: true, oversized: true, seq: 3 });
    for (const sessionStartedAt of [500, 2000]) {
      const options = { allowResetArchiveFallback: true, historyVisibility: { sessionStartedAt } };
      const messageIds = ["archived-pair", "missing", "archived", "archived-announce"];
      const expected = await Promise.all(messageIds.map((id) => archived(id, options)));
      expect(await readSessionMessagesByIdsAsync(scope, { messageIds, options })).toEqual(expected);
    }
    expect(await readSessionMessageCountAsync(scope)).toBe(0);
    expect(fs.existsSync(scope.storePath)).toBe(false);

    fs.writeFileSync(scope.storePath, "unreadable database");
    await expect(readSessionMessageCountAsync(scope)).rejects.toThrow();
    await expect(readSessionMessageByIdAsync(scope, "archived")).rejects.toThrow();
    expect(fs.readFileSync(scope.storePath, "utf8")).toBe("unreadable database");
  }));

it("returns bounded previews across large original payloads before worker transfer", () =>
  withHistoryState(async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "large-replies",
      sessionKey: "agent:main:large-replies",
      storePath: resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env }),
    };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const ids = ["a", "b", "c"];
    for (const [index, id] of ids.entries()) {
      await appendTranscriptMessage(scope, {
        eventId: id,
        parentId: ids[index - 1] ?? null,
        message: { role: "assistant", content: id.repeat(2 * 1024 * 1024) },
      });
    }
    const messageIds = ids.toReversed();
    const previews = await readSessionMessagesByIdsAsync(scope, {
      messageIds,
      options: { historyVisibility: {} },
      replyPreview: {},
    });
    expect(previews).toMatchObject(
      messageIds.map((id) => ({
        found: true,
        oversized: false,
        message: { content: `${id.repeat(500)}\n...(truncated)...`, __openclaw: { id } },
      })),
    );
    for (const result of previews) {
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(8192);
    }
  }));

it("reads process-held incognito history by its key or explicit sentinel path", () =>
  withHistoryState(async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "incognito-lookup",
      sessionKey: "agent:main:dashboard:incognito-lookup",
      storePath: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env: state.env }),
    };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1, incognito: true });
    await appendTranscriptMessage(scope, {
      eventId: "private",
      parentId: null,
      message: { role: "user", content: "Private history" },
    });
    for (const sessionKey of [scope.sessionKey, undefined]) {
      const target = { ...scope, sessionKey };
      expect(await readSessionMessagesMatchingIdAsync(target, "private")).toMatchObject([
        { content: "Private history" },
      ]);
      expect(await readSessionMessageCountAsync(target)).toBe(1);
      expect(await readSessionMessageByIdAsync(target, "private")).toMatchObject({
        found: true,
        oversized: false,
        seq: 1,
        message: { content: "Private history" },
      });
    }
  }));

it("reads cold lookup bytes without restoring and validates selected payloads off the caller thread", () =>
  withHistoryState(async (state) => {
    const fixture = await createSessionColdStorageFixture(
      resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env }),
    );
    const read = () => readSessionMessagesMatchingIdAsync(fixture.scope, "history-assistant");
    const expected = await read();
    expect(expected).toMatchObject([{ content: [{ text: "Preserved response" }] }]);
    expect(
      await runSessionColdStorageMaintenance({
        config: maintenanceConfig(fixture.scope.storePath),
      }),
    ).toMatchObject({ archivedTranscripts: 1 });
    const archive = readSessionColdTranscript(fixture.database(), fixture.scope.sessionId);
    expect(archive).toBeDefined();
    const restore = vi.spyOn(archiveWorkers, "runSqliteTranscriptArchiveWorkerOperation");
    const decode = vi.spyOn(zlib, "zstdDecompressSync");
    const snapshot = vi.spyOn(projection, "withCurrentProjectionSnapshot");
    expect(await read()).toEqual(expected);
    expect(await read()).toEqual(expected);
    expect(restore).not.toHaveBeenCalled();
    expect(readSessionColdTranscript(fixture.database(), fixture.scope.sessionId)).toEqual(archive);
    expect(decode).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();

    await restoreSessionColdTranscript(fixture.scope);
    expect(fixture.snapshot()).toEqual(fixture.original);

    fixture
      .database()
      .prepare(
        `UPDATE transcript_events
         SET event_json = ?, event_zstd = NULL, event_utf8_bytes = NULL, navigation_json = NULL
         WHERE session_id = ? AND seq = (
           SELECT seq FROM transcript_event_identities WHERE session_id = ? AND event_id = ?
         )`,
      )
      .run("{malformed", fixture.scope.sessionId, fixture.scope.sessionId, "history-assistant");
    await expect(read()).rejects.toThrow();
  }));
