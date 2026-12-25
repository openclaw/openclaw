import assert from "node:assert/strict";
import { serialize } from "node:v8";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  bindCodeModeSessionStore,
  createCodeModeSessionStoreAccess,
  disposeCodeModeSessionStore,
} from "../../agents/code-mode-session-store.js";
import { withSessionState } from "../../agents/sessions/session-manager-fixtures.test-support.js";
import { withSelectedTranscriptReader } from "../../agents/sessions/session-manager-reader.test-support.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import type { ToolSearchCatalogRef } from "../../agents/tool-search-types.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { createNestedToolActivity } from "../../sessions/nested-tool-activity.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import { readActiveTranscriptEntryAnchor } from "./session-accessor.sqlite-transcript-admitted-read.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import * as hydration from "./session-transcript-hydration.js";
import type {
  SessionTranscriptMaintenanceCheckpoint,
  SessionTranscriptMaintenanceFacts,
} from "./session-transcript-hydration.types.js";
import { readSessionTranscriptMaintenance } from "./session-transcript-maintenance-read.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { TranscriptReportNavigation } from "./session-transcript-report-policy.js";
import { messageEvent } from "./transcript-message.test-support.js";
import { createTranscriptPayloadUpdater, prepareTranscriptPayload } from "./transcript-payload.js";

const customType = "openclaw.code-mode-store";
const storeWrite = (value: unknown) => ({
  set: { key: value },
  delete: [],
  networkContent: { key: true },
});

function nestedActivity(id: string, scopeId = "attempt") {
  return messageEvent(
    id,
    null,
    createNestedToolActivity({
      runId: "run",
      scopeId,
      afterEntryId: null,
      startOrder: 0,
      toolCallId: id,
      toolName: "lookup",
      input: {},
      result: { content: [{ type: "text", text: "accepted evidence ".repeat(256) }] },
      isError: false,
      startedAt: 1,
      timestamp: 2,
    }),
  );
}

it("reads only nested activity candidates while preserving selected corruption failures", () =>
  withSessionState("nested-maintenance-selection", async ({ scope }) => {
    const first = nestedActivity("first");
    const last = nestedActivity("last");
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      first,
      messageEvent("unrelated", "first", {
        role: "toolResult",
        content: [{ type: "text", text: "unrelated body ".repeat(16 * 1024) }],
      }),
      nestedActivity("other-scope", "other"),
      last,
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const db = getSessionKysely(database.db);
    const read = () =>
      readSessionTranscriptMaintenance(database, scope, {
        operation: "nested-activity",
        scopeId: "attempt",
        firstEntryId: "first",
        lastEntryId: "last",
      }).events;
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["transcript"],
      (sql) => (/\btranscript_events\b/i.test(sql) ? "transcript" : null),
    );
    try {
      expect(read()).toEqual([first, last]);
      expect(reads.textBytes.transcript).toBeLessThan(32 * 1024);
      const corrupt = (seq: number) =>
        executeSqliteQuerySync(
          database.db,
          db
            .updateTable("transcript_events")
            .set({ event_zstd: Buffer.from([1, 2, 3]) })
            .where("session_id", "=", scope.sessionId)
            .where("seq", "=", seq)
            .where("event_json", "is", null)
            .returning("seq"),
        ).rows;
      expect(corrupt(2)).toEqual([{ seq: 2 }]);
      expect(read()).toEqual([first, last]);
      expect(corrupt(4)).toEqual([{ seq: 4 }]);
      expect(read).toThrow();
    } finally {
      reads.restore();
    }
  }));

it.each(["message", "type", "customType", "inline", "role"] as const)(
  "preserves nested evidence across %s envelopes",
  (kind) =>
    withSessionState(`nested-maintenance-${kind}`, async ({ scope }) => {
      const first = nestedActivity("first");
      const middle = nestedActivity("middle");
      const last = nestedActivity("last");
      await replaceTranscriptEvents(scope, [
        { type: "session", id: scope.sessionId, version: 3 },
        first,
        middle,
        last,
      ]);
      const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
      let raw = JSON.stringify(middle);
      if (kind === "message") {
        raw = raw.replace(
          '"message":',
          '"message":{"role":"user","customType":"other"},"message":',
        );
      } else if (kind === "type") {
        raw = raw.replace('"type":"message"', '"type":"custom","type":"message"');
      } else if (kind === "customType") {
        raw = raw.replace('"customType":', '"customType":"other","customType":');
      } else if (kind === "role") {
        raw = raw.replace('"role":"custom"', '"role":"user"');
      }
      const payload = prepareTranscriptPayload(database.db, raw);
      if (kind === "inline") {
        payload.event_json = raw;
        payload.event_zstd = null;
        payload.navigation_json = null;
      } else {
        expect(payload.event_json).toBeNull();
      }
      createTranscriptPayloadUpdater(database.db, scope.sessionId)({ ...payload, seq: 2 });
      const result = readSessionTranscriptMaintenance(database, scope, {
        operation: "nested-activity",
        scopeId: "attempt",
        firstEntryId: "first",
        lastEntryId: "last",
      });
      expect(result.events).toEqual([first, JSON.parse(raw), last]);
    }),
);

it("replays matching custom bodies and skips unrelated entries on the selected branch", () =>
  withSessionState("maintenance-custom-selection", async ({ scope }) => {
    const other = "unrelated";
    const body = "durable body ".repeat(1024);
    const entry = (id: string, parentId: string | null, type: string, value: string) => ({
      type: "custom",
      id,
      parentId,
      timestamp: "2026-01-01T00:00:00.000Z",
      customType: type,
      data: storeWrite(value),
    });
    const first = entry("first", null, customType, "first");
    const compressed = entry("compressed", "first", customType, body);
    const leaf = entry("last", "compressed", other, body);
    const escapedType = "plugin-\ud800";
    const escaped = entry("escaped", "first", escapedType, body);
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      first,
      compressed,
      leaf,
      escaped,
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const update = createTranscriptPayloadUpdater(database.db, scope.sessionId);
    const raw = JSON.stringify(compressed).replace(
      '"customType":',
      '"customType":"unrelated","customType":',
    );
    const payload = prepareTranscriptPayload(database.db, raw);
    expect(payload.event_zstd).not.toBeNull();
    update({ ...payload, seq: 2 });
    const unrelated = prepareTranscriptPayload(
      database.db,
      JSON.stringify(leaf).replace('"customType":', `"customType":"${customType}","customType":`),
    );
    expect(unrelated.event_zstd).not.toBeNull();
    update({ ...unrelated, event_zstd: Buffer.from([1, 2, 3]), seq: 3 });
    const read = (type: string, leafEntryId = leaf.id) =>
      readSessionTranscriptMaintenance(database, scope, {
        operation: "custom-branch",
        customType: type,
        leafEntryId,
      }).events;
    expect(read(customType)).toEqual([first, compressed]);
    expect(read(escapedType, escaped.id)).toEqual([escaped]);
    expect(() => read(other)).toThrow();
    const replay = () =>
      readSessionTranscriptMaintenance(database, scope, {
        operation: "code-mode-store",
        leafEntryId: leaf.id,
      }).store;
    expect(replay()?.writes.get(null)?.get("key")).toEqual({ value: body, networkContent: true });

    const legacyPayload = prepareTranscriptPayload(database.db, JSON.stringify(compressed));
    assert(legacyPayload.navigation_json);
    const legacy: unknown = JSON.parse(legacyPayload.navigation_json);
    assert(isRecord(legacy) && isRecord(legacy.navigation));
    delete legacy.navigation.customType;
    update({ ...legacyPayload, navigation_json: JSON.stringify(legacy), seq: 2 });
    expect(read(customType)).toEqual([first, compressed]);
    update({ ...payload, event_zstd: Buffer.from([1, 2, 3]), seq: 2 });
    expect(replay).toThrow();
  }));

function interveningMessages(parentId: string) {
  return Array.from({ length: 300 }, (_, index) =>
    messageEvent(
      `turn-${index}`,
      index === 0 ? parentId : `turn-${index - 1}`,
      makeUserMessage(`unrelated turn ${index}`, index + 1),
    ),
  );
}

it.each(["padded id", "malformed report"] as const)(
  "preserves exact Code Mode ancestry and validation for a message with a %s",
  (variant) =>
    withSessionState("maintenance-code-mode-message", async ({ scope }) => {
      const write = {
        type: "custom",
        id: "write",
        parentId: null,
        customType,
        data: storeWrite("original"),
      };
      const messages = interveningMessages(write.id);
      const final = messages.at(-1)!;
      const tip = messageEvent("tip", final.id, makeUserMessage("latest", 400));
      const previous = messageEvent(
        variant === "padded id" ? ` ${final.id} ` : final.id,
        final.parentId,
        makeUserMessage(variant === "padded id" ? "turn" : "compressible ".repeat(1024), 300),
      );
      await replaceTranscriptEvents(scope, [
        { type: "session", id: scope.sessionId, version: 3 },
        write,
        ...messages.slice(0, -1),
        previous,
        tip,
      ]);
      const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
      const read = () =>
        readSessionTranscriptMaintenance(database, scope, {
          operation: "code-mode-store",
          leafEntryId: tip.id,
        }).store;
      if (variant === "padded id") {
        expect(read()?.writes.size).toBe(0);
        return;
      }
      expect(read()?.writes.get("key")?.value).toBe("original");
      const payload = prepareTranscriptPayload(database.db, JSON.stringify(previous));
      assert(payload.event_zstd && payload.navigation_json);
      const metadata: unknown = JSON.parse(payload.navigation_json);
      assert(isRecord(metadata) && isRecord(metadata.report) && isRecord(metadata.report.entry));
      delete metadata.report.entry.id;
      createTranscriptPayloadUpdater(
        database.db,
        scope.sessionId,
      )({
        ...payload,
        navigation_json: JSON.stringify(metadata),
        seq: messages.length + 1,
      });
      expect(read).toThrow("Invalid compressed transcript report facts");
    }),
);

it("replays a linear Code Mode history without walking the entire branch again", () =>
  withSessionState("maintenance-code-mode-linear", async ({ scope }) => {
    const first = {
      type: "custom",
      id: "first",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      customType,
      data: storeWrite("before"),
    };
    const messages = interveningMessages(first.id);
    const last = {
      ...first,
      id: "last",
      parentId: messages.at(-1)!.id,
      message: { role: "user" },
      data: storeWrite("after ".repeat(1024)),
    };
    const other = { ...last, id: "other", parentId: last.id, customType: "other" };
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      first,
      ...messages,
      last,
      other,
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const read = (leafEntryId: string) =>
      readSessionTranscriptMaintenance(database, scope, {
        operation: "code-mode-store",
        leafEntryId,
      }).store;
    const update = createTranscriptPayloadUpdater(database.db, scope.sessionId);
    const corrupted = Buffer.from([1, 2, 3]);
    const unrelated = prepareTranscriptPayload(
      database.db,
      JSON.stringify(other).replace('"customType":', `"customType":"${customType}","customType":`),
    );
    assert(unrelated.event_zstd);
    update({ ...unrelated, event_zstd: corrupted, seq: messages.length + 3 });
    const walk = vi.spyOn(TranscriptReportNavigation.prototype, "customBranchSequences");
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["reports"],
      (sql) => (sql.includes("report_and_navigation_json") ? "reports" : null),
    );
    try {
      expect(read(other.id)).toEqual({
        writes: new Map([["key", { value: last.data.set.key, networkContent: true }]]),
        incremental: false,
      });
      expect(reads.rowCounts.reports).toBe(messages.length + 4);
      expect(walk).not.toHaveBeenCalled();
      expect(read(last.parentId)?.writes.get("key")?.value).toBe("before");
      expect(read("missing")).toBeUndefined();

      // The missing legacy hint cannot exclude this write. Its body must still decode.
      const payload = prepareTranscriptPayload(database.db, JSON.stringify(last));
      assert(payload.event_zstd && payload.navigation_json);
      const legacy: unknown = JSON.parse(payload.navigation_json);
      assert(isRecord(legacy) && isRecord(legacy.navigation));
      delete legacy.navigation.customType;
      const selected = {
        ...payload,
        navigation_json: JSON.stringify(legacy),
        seq: messages.length + 2,
      };
      update(selected);
      expect(read(other.id)?.writes.get("key")?.value).toBe(last.data.set.key);
      walk.mockClear();
      // A detached tip must not replay writes from its former ancestry.
      const tipSeq = messages.length + 3;
      update({
        ...prepareTranscriptPayload(database.db, JSON.stringify({ ...other, parentId: null })),
        seq: tipSeq,
      });
      reads.rowCounts.reports = 0;
      expect(read(other.id)?.writes.size).toBe(0);
      expect(walk).toHaveBeenCalledTimes(1);
      expect(reads.rowCounts.reports).toBe(messages.length + 4);
      // A late fork still needs the earlier write.
      const fork = { ...other, parentId: messages[10]!.id };
      update({ ...prepareTranscriptPayload(database.db, JSON.stringify(fork)), seq: tipSeq });
      expect(read(other.id)?.writes.get("key")?.value).toBe("before");
      // Adjacent parent links alone do not prove uniqueness. The last ID wins.
      const duplicate = { ...other, id: last.id };
      update({ ...prepareTranscriptPayload(database.db, JSON.stringify(duplicate)), seq: tipSeq });
      expect(read(duplicate.id)?.writes.size).toBe(0);
      update({ ...unrelated, event_zstd: corrupted, seq: tipSeq });
      update({ ...selected, event_zstd: corrupted });
      expect(() => read(other.id)).toThrow("Corrupt transcript body");
    } finally {
      walk.mockRestore();
      reads.restore();
    }
  }));

it("streams consecutive Code Mode bodies and folds each before decoding the next", () =>
  withSessionState("maintenance-code-mode-body-runs", async ({ scope }) => {
    const body = "durable Code Mode value ".repeat(512);
    const entry = (id: string, parentId: string | null, type: string = customType) => ({
      type: "custom",
      id,
      parentId,
      timestamp: "2026-01-01T00:00:00.000Z",
      customType: type,
      data: storeWrite(body + id),
    });
    const first = entry("first", null);
    const second = entry("second", first.id);
    const unrelated = entry("unrelated", second.id, "other");
    const isolated = entry("isolated", unrelated.id);
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      first,
      second,
      unrelated,
      isolated,
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const update = createTranscriptPayloadUpdater(database.db, scope.sessionId);
    const prepare = (event: unknown) => {
      const payload = prepareTranscriptPayload(database.db, JSON.stringify(event));
      expect(payload.event_json).toBeNull();
      return payload;
    };
    const corrupt = Buffer.from([1, 2, 3]);
    update({ ...prepare(unrelated), event_zstd: corrupt, seq: 3 });
    const replay = () =>
      readSessionTranscriptMaintenance(database, scope, {
        operation: "code-mode-store",
        leafEntryId: isolated.id,
      }).store;
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["bodies"],
      (sql) => (sql.includes("openclaw_transcript_payload_decode") ? "bodies" : null),
    );
    try {
      expect(replay()).toEqual({
        writes: new Map([
          [null, new Map([["key", { value: body + isolated.id, networkContent: true }]])],
        ]),
        incremental: false,
      });
      expect(reads.counts.bodies).toBe(2);
      expect(reads.rowCounts.bodies).toBe(3);

      update({ ...prepare(second), event_zstd: corrupt, seq: 2 });
      update({
        ...prepare({ ...first, data: { ...first.data, networkContent: { key: "invalid" } } }),
        seq: 1,
      });
      reads.counts.bodies = 0;
      reads.rowCounts.bodies = 0;
      expect(replay).toThrow("invalid content provenance");
      expect(reads.counts.bodies).toBe(1);
      expect(reads.rowCounts.bodies).toBe(1);

      // Node 24 can replay a failed SQLite decoder's error on the next statement reset.
      // Exercise that failure last, with the same corrupt second row and a valid first row.
      update({ ...prepare(first), seq: 1 });
      expect(replay).toThrow("Corrupt transcript body");
    } finally {
      reads.restore();
    }
  }));

function checkpoint(result: SessionTranscriptMaintenanceFacts, leafEntryId: string | null) {
  assert(result.version?.generation && result.version.rawSeq !== null);
  return {
    generation: result.version.generation,
    rawSeq: result.version.rawSeq,
    leafEntryId,
  } satisfies SessionTranscriptMaintenanceCheckpoint;
}

it("returns compact Code Mode replay across new turns instead of retransferring historical values", () =>
  withSessionState("maintenance-reply", async ({ scope }) => {
    const manager = await SessionManager.openAsync(scope);
    for (let index = 0; index < 16; index++) {
      await manager.appendCustomEntryAsync(
        customType,
        storeWrite(`${index}:` + "x".repeat(32 * 1024)),
      );
    }
    await manager.appendCustomEntryAsync(customType, storeWrite("kept"));
    const replyBytes: number[] = [];
    const prepare = hydration.prepareSessionTranscriptHydration;
    const observe = vi
      .spyOn(hydration, "prepareSessionTranscriptHydration")
      .mockImplementation((...args) => {
        const reader = prepare(...args);
        return {
          ...reader,
          async readMaintenance(request) {
            const result = await reader.readMaintenance(request);
            replyBytes.push(serialize(result).byteLength);
            return result;
          },
        };
      });
    const load = () =>
      withSelectedTranscriptReader(
        scope,
        async () => {
          const owner: ToolSearchCatalogRef = {
            current: {
              entries: [],
              counterScope: "maintenance",
              searchCount: 0,
              describeCount: 0,
              callCount: 0,
            },
          };
          bindCodeModeSessionStore(owner, manager);
          const cell = createCodeModeSessionStoreAccess(
            { catalogRef: owner, sessionId: scope.sessionId, runId: "maintenance" },
            new AbortController().signal,
          );
          try {
            return await cell.load("key");
          } finally {
            cell.close();
            owner.current = undefined;
            disposeCodeModeSessionStore(owner);
          }
        },
        true,
      );
    try {
      await expect(load()).resolves.toEqual({ value: "kept", networkContent: true });
      await manager.appendMessageAsync(makeUserMessage("Cron-style next turn", 1));
      await expect(load()).resolves.toEqual({ value: "kept", networkContent: true });
      await manager.appendCustomEntryAsync(customType, storeWrite("changed"));
      await expect(load()).resolves.toEqual({ value: "changed", networkContent: true });
      expect(replyBytes).toHaveLength(3);
      expect(Math.max(...replyBytes)).toBeLessThan(2048);
    } finally {
      observe.mockRestore();
    }
  }));

it("reads only append work and rejects later checkpoints across branches and admission fences", () =>
  withSessionState("maintenance-checkpoint", async ({ scope }) => {
    const manager = await SessionManager.openAsync(scope);
    for (let index = 0; index < 16; index++) {
      await manager.appendCustomEntryAsync(
        customType,
        storeWrite(`${index}:` + "x".repeat(32 * 1024)),
      );
    }
    const oldLeaf = await manager.appendCustomEntryAsync(
      customType,
      storeWrite("before admission"),
    );
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const read = (leafEntryId: string | null, previous?: SessionTranscriptMaintenanceCheckpoint) =>
      readSessionTranscriptMaintenance(database, scope, {
        operation: "code-mode-store",
        leafEntryId,
        checkpoint: previous,
      });
    const first = read(oldLeaf);
    expect(first.store?.writes.get(null)?.get("key")).toEqual({
      value: "before admission",
      networkContent: true,
    });
    const saved = checkpoint(first, oldLeaf);
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["transcript"],
      (sql) => (/\btranscript_events\b/i.test(sql) ? "transcript" : null),
    );
    try {
      expect(read(oldLeaf, saved).store).toEqual({ writes: new Map(), incremental: true });
      expect(reads.textBytes.transcript).toBeLessThan(512);
      const user = await manager.appendMessageAsync(makeUserMessage("Current request", 2));
      assert(user);
      reads.textBytes.transcript = 0;
      const afterMessage = read(user, saved);
      expect(afterMessage.store).toEqual({ writes: new Map(), incremental: true });
      expect(reads.textBytes.transcript).toBeLessThan(2048);
      const anchor = readActiveTranscriptEntryAnchor({ ...scope, entryId: user });
      assert(anchor);
      const futureLeaf = await manager.appendCustomEntryAsync(
        customType,
        storeWrite("after admission"),
      );
      const future = read(futureLeaf, checkpoint(afterMessage, user));
      expect(future.store).toEqual({
        writes: new Map([
          [null, new Map([["key", { value: "after admission", networkContent: true }]])],
        ]),
        incremental: true,
      });
      const fenced = runWithSessionTranscriptReadFence(
        { ...anchor, role: "user", logicalTurnId: "current" },
        () => read(oldLeaf, checkpoint(future, futureLeaf)),
      );
      expect(fenced.store).toEqual({
        writes: new Map([
          [null, new Map([["key", { value: "before admission", networkContent: true }]])],
        ]),
        incremental: false,
      });
      expect(fenced.version?.rawSeq).toBe(anchor.rawSeq - 1);
      expect(
        read(futureLeaf, checkpoint(fenced, oldLeaf)).store?.writes.get(null)?.get("key"),
      ).toEqual({
        value: "after admission",
        networkContent: true,
      });
      await manager.branchAsync(oldLeaf);
      const branchLeaf = await manager.appendCustomEntryAsync(customType, {
        set: { branch: "selected" },
        delete: [],
        networkContent: { branch: false },
      });
      const branch = read(branchLeaf, checkpoint(future, futureLeaf));
      expect(branch.store).toEqual({
        writes: new Map([
          [
            null,
            new Map([
              ["key", { value: "before admission", networkContent: true }],
              ["branch", { value: "selected", networkContent: false }],
            ]),
          ],
        ]),
        incremental: false,
      });
      for (let index = 0; index < 257; index++) {
        await manager.appendMessageAsync(makeUserMessage(`Unobserved turn ${index}`, index + 3));
      }
      const latestLeaf = await manager.appendCustomEntryAsync(
        customType,
        storeWrite("after long suffix"),
      );
      const exhausted = read(latestLeaf, checkpoint(branch, branchLeaf));
      expect(exhausted.store).toEqual({
        writes: new Map([
          [
            null,
            new Map([
              ["key", { value: "after long suffix", networkContent: true }],
              ["branch", { value: "selected", networkContent: false }],
            ]),
          ],
        ]),
        incremental: false,
      });
      await manager.appendLeafControlAsync({
        targetId: latestLeaf,
        appendParentId: oldLeaf,
        appendMode: "side",
      });
      expect(read(latestLeaf, checkpoint(exhausted, latestLeaf)).store).toEqual(exhausted.store);
    } finally {
      reads.restore();
    }
  }));
