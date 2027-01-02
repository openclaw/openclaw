import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { captureMethodCall } from "../../../test/helpers/capture-method-call.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { makeUserMessage as userMessage } from "../../../test/helpers/user-message.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  forkSessionFromParentTranscript,
  loadSessionEntry,
  loadTranscriptEvents,
  resolveSessionTranscriptDatabasePath,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import * as coldStorage from "../../config/sessions/session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  maintenanceConfig,
} from "../../config/sessions/session-cold-storage.test-support.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../../config/sessions/session-message-rewrite.js";
import * as transcriptHydration from "../../config/sessions/session-transcript-hydration.js";
import { markSessionTranscriptIndexDirtyInTransaction } from "../../config/sessions/session-transcript-index.js";
import { waitForSessionTranscriptProjection } from "../../config/sessions/session-transcript-reconcile.js";
import { onSessionIdentityMutation } from "../../sessions/session-lifecycle-events.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { holdsOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { withRestoredMocks } from "../../test-utils/vitest-spies.js";
import { isRecordedModelFallbackStop } from "../model-fallback-stop.js";
import { customData, opaqueEntry, sessionScope } from "./session-manager-fixtures.test-support.js";
import * as metadataRuntime from "./session-manager-metadata-runtime.js";
import { keepPendingResults, sessionManagerReplayFrom } from "./session-manager-view-types.js";
import { withSessionManagerRewrite } from "./session-manager-write-admission.js";
import { SessionManager } from "./session-manager.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    clearRuntimeConfigSnapshot();
    for (const dir of tempDirs.dirs) {
      await closeOpenClawAgentDatabasesAsync(dir);
    }
    cleanup();
  }),
);

async function openSession(lifecycleRevision?: string) {
  const scope = {
    ...sessionScope(
      path.join(tempDirs.make("session-maintenance-"), "sessions.json"),
      "maintenance",
    ),
    ...(lifecycleRevision ? { expectedLifecycleRevision: lifecycleRevision } : {}),
  };
  await upsertSessionEntryCore(scope, {
    sessionId: scope.sessionId,
    updatedAt: 1,
    lifecycleRevision,
  });
  return { scope, manager: await SessionManager.openAsync(scope) };
}

async function appendUser(manager: SessionManager, text: string): Promise<string> {
  return (await manager.appendMessageWithTranscriptAnchorAsync(userMessage(text, 1))).entryId;
}

async function prepareUserRewrite(manager: SessionManager, text = "replacement") {
  const rewrite = await manager.prepareTranscriptRewriteAsync();
  await rewrite.sessionManager.resetLeafAsync();
  const replacementId = await appendUser(rewrite.sessionManager, text);
  return { ...rewrite, replacementId };
}

function afterWorkerCommand(type: string, after: () => void | Promise<void>) {
  const original = metadataRuntime.withSessionMetadataWorker;
  const intercept: typeof original = (options, database, assertCurrent, operation, controls) =>
    original(
      options,
      database,
      assertCurrent,
      (worker) =>
        operation({
          execute: async (command, commandOptions) => {
            const result = await worker.execute(command, commandOptions);
            if (command.type === type) {
              await after();
            }
            return result;
          },
        }),
      controls,
    );
  return vi.spyOn(metadataRuntime, "withSessionMetadataWorker").mockImplementation(intercept);
}

/** Commits a custom message through a second manager, leaving the tested view stale. */
async function appendLateNotice(
  scope: Awaited<ReturnType<typeof openSession>>["scope"],
  writer?: SessionManager,
) {
  const manager = writer ?? (await SessionManager.openAsync(scope));
  const id = await manager.appendMessageAsync({
    role: "custom",
    customType: "openclaw:shell-approval-outcome",
    content: "done",
    display: false,
    timestamp: 2,
  });
  assert(id, "Missing late notice ID");
  return id;
}

function afterMaintenanceRead(
  matches: (operation: string) => boolean,
  after: () => void | Promise<void>,
) {
  const prepareHydration = transcriptHydration.prepareSessionTranscriptHydration;
  let pending = true;
  return vi
    .spyOn(transcriptHydration, "prepareSessionTranscriptHydration")
    .mockImplementation((...args) => {
      const prepared = prepareHydration(...args);
      return {
        ...prepared,
        readMaintenance: async (request) => {
          const facts = await prepared.readMaintenance(request);
          if (pending && matches(request.operation)) {
            pending = false;
            await after();
          }
          return facts;
        },
      };
    });
}

it("shares admitted immutable payloads and opaque aliases when preparing and publishing a rewrite", async () => {
  const manager = SessionManager.fromEntries([
    { type: "session", version: 4, id: "aliases", cwd: "/synthetic" },
    { type: "opaque", id: "opaque", parentId: null },
  ]);
  const id = await manager.appendCustomEntryAsync("large-tool-output", {
    chunks: Array.from({ length: 1024 }, () => ({ text: "x".repeat(1024) })),
    child: { text: "original" },
  });
  const data = customData(manager, id);
  opaqueEntry(manager).alias = data.child;
  const original = manager.getEntry(id);
  const rewrite = await manager.prepareTranscriptRewriteAsync();
  expect(rewrite.sessionManager.getEntry(id)).not.toBe(original);
  expect(customData(rewrite.sessionManager, id)).toBe(data);
  expect(opaqueEntry(rewrite.sessionManager).alias).toBe(data.child);
  expect(Object.isFrozen(data)).toBe(true);
  expect(Reflect.set(data, "chunks", [])).toBe(false);
  const replacementId = await appendUser(rewrite.sessionManager, "replacement");
  expect(manager.getEntry(replacementId)).toBeUndefined();
  await rewrite.commit(new Map());
  expect(customData(manager, id)).toBe(data);
  expect(manager.getEntry(replacementId)).toMatchObject({
    appendMode: "side",
    message: { content: "replacement" },
  });
  await appendUser(rewrite.sessionManager, "later");
  expect(manager.getBranch()).toHaveLength(2);
});

it.each([false, true])("isolates rewrite payloads with opaque SDK data: %s", async (opaque) => {
  const shared = { text: "original" };
  const buffer = new ArrayBuffer(3);
  const manager = SessionManager.fromEntries([
    { type: "session", version: 4, id: "snapshot", cwd: "/synthetic" },
    { type: "custom", id: "data", parentId: null, customType: "fixture", data: shared },
    {
      type: "opaque",
      id: "opaque",
      shared,
      ...(opaque ? { buffer, bytes: new Uint8Array(buffer) } : {}),
    },
  ]);
  const rewrite = await manager.prepareTranscriptRewriteAsync();
  const entry = rewrite.sessionManager.getEntry("data");
  const data = customData(rewrite.sessionManager, "data");
  const record = opaqueEntry(rewrite.sessionManager);
  expect(record.shared).toBe(data);
  if (opaque) {
    assert(record.bytes instanceof Uint8Array, "Missing opaque bytes");
    expect(record.bytes.buffer).toBe(record.buffer);
    expect(record.buffer).not.toBe(buffer);
  }
  data.text = "prepared";
  expect(manager.getEntry("data")).toMatchObject({ data: { text: "original" } });
  await rewrite.commit(new Map());
  const committed = manager.getEntry("data");
  expect(committed).toMatchObject({ data: { text: "prepared" } });
  expect(committed).not.toBe(entry);
  data.text = "later";
  expect(committed).toMatchObject({ data: { text: "prepared" } });
});

it("settles queued suffix removals in order and rebuilds the pending branch projection", async () => {
  const { scope, manager } = await openSession();
  const retained = await appendUser(manager, "keep");
  const removed = await manager.appendCustomEntryAsync("temporary", { bytes: "exact" });
  runOpenClawAgentWriteTransaction(
    (database) => markSessionTranscriptIndexDirtyInTransaction(database.db, scope.sessionId),
    { agentId: scope.agentId, path: resolveSessionTranscriptDatabasePath(scope) },
  );
  vi.spyOn(manager, "removeTrailingEntries").mockImplementation(() => {
    throw new Error("sync compatibility adapter used");
  });
  const first = manager.removeTrailingEntriesAsync((entry) => entry.id === removed);
  const second = manager.removeTrailingEntriesAsync((entry) => entry.id === removed);
  expect(await Promise.all([first, second])).toEqual([1, 0]);
  expect(manager.getLeafId()).toBe(retained);
  await waitForSessionTranscriptProjection(scope);
  expect(
    SessionManager.openBounded(scope, { maxEvents: 10, maxBytes: 64_000 }).buildSessionContext(),
  ).toEqual(manager.buildSessionContext());
  const reopened = await SessionManager.openAsync(scope);
  expect(reopened.getBranch()).toEqual(manager.getBranch());
  expect(reopened.getLeafId()).toBe(retained);
});

it("removes a trailing entry from a fork that skips part of the shared history", async () => {
  setRuntimeConfigSnapshot({ session: { transcriptStorage: "v2" } });
  const { scope, manager } = await openSession();
  const kept = await appendUser(manager, "keep");
  await appendUser(manager, "dropped one");
  await appendUser(manager, "dropped two");
  await manager.appendLeafControlAsync({ targetId: kept, appendParentId: kept });
  await appendUser(manager, "after the rewind");
  await waitForSessionTranscriptProjection(scope);
  const child = { ...scope, sessionKey: "agent:main:gapped", sessionId: "gapped" };
  const fork = await forkSessionFromParentTranscript({
    agentId: scope.agentId,
    parentEntry: { sessionId: scope.sessionId, updatedAt: Date.now() },
    parentSessionKey: scope.sessionKey,
    sessionKey: child.sessionKey,
    storePath: scope.storePath,
    targetSessionId: child.sessionId,
  });
  assert(fork.status === "created");
  await upsertSessionEntryCore(child, { sessionId: child.sessionId, updatedAt: Date.now() });
  const { db } = openOpenClawAgentDatabase({
    agentId: scope.agentId,
    path: resolveSessionTranscriptDatabasePath(scope),
  });
  expect(
    db.prepare("SELECT count(*) AS gaps FROM transcript_v2_gaps WHERE session_id = 'gapped'").get(),
  ).toEqual({ gaps: 1 });
  const before = await loadTranscriptEvents(child);
  const source = await loadTranscriptEvents(scope);
  const forked = await SessionManager.openAsync(child);
  const removed = await forked.appendCustomEntryAsync("temporary", { reason: "test" });
  expect(await forked.removeTrailingEntriesAsync((entry) => entry.id === removed)).toBe(1);
  expect(await loadTranscriptEvents(child)).toEqual(before);
  const next = await appendUser(forked, "continues normally");
  expect((await loadTranscriptEvents(child)).at(-1)).toMatchObject({ id: next });
  expect(await loadTranscriptEvents(scope)).toEqual(source);
});

it.each(["read", "receipt"] as const)(
  "fences navigation changes during suffix %s waits",
  async (boundary) => {
    const { scope, manager } = await openSession();
    const seed = await appendUser(manager, "keep");
    const removed = await manager.appendCustomEntryAsync("temporary");
    await manager.appendLeafControlAsync({
      targetId: removed,
      appendParentId: seed,
      appendMode: "side",
    });
    const before = await loadTranscriptEvents(scope);
    const prepareHydration = transcriptHydration.prepareSessionTranscriptHydration;
    const interception =
      boundary === "read"
        ? vi
            .spyOn(transcriptHydration, "prepareSessionTranscriptHydration")
            .mockImplementation((...args) => {
              const prepared = prepareHydration(...args);
              return {
                ...prepared,
                readMaintenance: async (request) => {
                  const facts = await prepared.readMaintenance(request);
                  manager.branch(seed);
                  return facts;
                },
              };
            })
        : afterWorkerCommand("session.transcript.replaceSuffix", () => manager.resetLeaf());
    const failure = await withRestoredMocks([interception], () =>
      manager
        .removeTrailingEntriesAsync((entry) => entry.id === removed)
        .catch((error: unknown) => error),
    );
    if (boundary === "read") {
      expect(failure).toMatchObject({
        message: "Session transcript navigation changed before publication",
      });
      expect(manager.getLeafId()).toBe(seed);
      expect(manager.getAppendParentId()).toBe(seed);
      expect(manager.getAppendMode()).toBeUndefined();
      expect(await loadTranscriptEvents(scope)).toEqual(before);
      const next = await manager.appendCustomEntryAsync("after-navigation-race");
      expect(manager.getEntry(next)?.parentId).toBe(seed);
    } else {
      expect(failure).toMatchObject({ name: "SessionSuffixCommittedError" });
      expect(isRecordedModelFallbackStop(failure)).toBe(true);
      expect(() => manager.getBranch()).toThrow("suffix committed");
      const reopened = await SessionManager.openAsync(scope);
      expect(reopened.getLeafId()).toBe(seed);
      expect(reopened.getEntry(removed)).toBeUndefined();
    }
  },
);

it.each([false, true])(
  "never trims a session the manager moves to during cleanup (late notice=%s)",
  async (late) => {
    const { scope, manager } = await openSession();
    const other = { ...scope, sessionId: "other", sessionKey: "agent:main:other" };
    await upsertSessionEntryCore(other, { sessionId: other.sessionId, updatedAt: 1 });
    for (const target of [manager, await SessionManager.openAsync(other)]) {
      await appendUser(target, "keep");
      await appendUser(target, "tail");
    }
    if (late) {
      await appendLateNotice(scope);
    }
    const stored = async () => [
      await loadTranscriptEvents(scope),
      await loadTranscriptEvents(other),
    ];
    const before = await stored();
    const runExternalRetarget = AsyncLocalStorage.snapshot();
    const observer = afterMaintenanceRead(
      (operation) => !late || operation === "version",
      () => runExternalRetarget(() => manager.setSessionTargetAsync(other)),
    );
    await withRestoredMocks([observer], () =>
      expect(
        manager.removeTrailingEntriesAsync(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "user" &&
            entry.message.content === "tail",
          { [keepPendingResults]: true },
        ),
      ).rejects.toThrow("changed during suffix preparation"),
    );
    expect(manager.getSessionId()).toBe(other.sessionId);
    expect(await stored()).toEqual(before);
  },
);

it.each(["suffix", "version"] as const)(
  "retries a trim refused by a notice committed after the %s read",
  async (boundary) => {
    const { scope, manager } = await openSession();
    const kept = await appendUser(manager, "keep");
    const removed = await appendUser(manager, "temporary");
    const first = await appendLateNotice(scope);
    const writer = await SessionManager.openAsync(scope);
    let second: string | undefined;
    const observer = afterMaintenanceRead(
      (operation) => operation === boundary,
      async () => {
        // Awaited inside the trim's own write admission, so it runs now instead of queueing.
        second = await appendLateNotice(scope, writer);
      },
    );
    const before = structuredClone(manager.getPersistedEntries());
    const trim = () =>
      manager.removeTrailingEntriesAsync((entry) => entry.id === removed, {
        [keepPendingResults]: true,
      });
    await withRestoredMocks([observer], () =>
      expect(trim()).rejects.toThrow("changed while preparing rewrite"),
    );
    expect(second).toEqual(expect.any(String));
    expect(manager.getLeafId()).toBe(removed);
    expect(manager.getPersistedEntries()).toEqual(before);
    expect((await SessionManager.openAsync(scope)).getBranch().map((entry) => entry.id)).toEqual([
      kept,
      removed,
      first,
      second,
    ]);

    expect(await trim()).toBe(1);
    const reopened = await SessionManager.openAsync(scope);
    expect(reopened.getBranch().map((entry) => entry.id)).toEqual([kept, first, second]);
    expect(manager.getBranch()).toEqual(reopened.getBranch());
  },
);

it.each(["removed", "earlier"] as const)(
  "refuses a trim when the %s message was steered to another run before a late notice",
  async (edited) => {
    const { scope, manager } = await openSession();
    await appendUser(manager, "keep");
    const queued = await manager.appendMessageWithTranscriptAnchorAsync(userMessage("queued", 1));
    const removed = edited === "removed" ? queued.entryId : await appendUser(manager, "temporary");
    const { anchor } = queued;
    assert(anchor, "Missing user anchor");
    const rewrite = await rewritePreparedTranscriptMessageAtAnchor(anchor, () => ({
      ...queued.message,
      __openclaw: { steerTargetRunId: "steered-run" },
    }));
    expect(rewrite?.generation).toBe(anchor.generation);
    await appendLateNotice(scope);
    const before = await loadTranscriptEvents(scope);

    await expect(
      manager.removeTrailingEntriesAsync((entry) => entry.id === removed, {
        [keepPendingResults]: true,
      }),
    ).rejects.toThrow("changed while preparing rewrite");

    expect(await loadTranscriptEvents(scope)).toEqual(before);
    expect(manager.getLeafId()).toBe(removed);
  },
);

it("refuses a late notice for callers that did not ask to keep it", async () => {
  const { scope, manager } = await openSession();
  await appendUser(manager, "keep");
  const removed = await appendUser(manager, "temporary");
  await appendLateNotice(scope);
  const before = await loadTranscriptEvents(scope);

  await expect(
    manager.removeTrailingEntriesAsync((entry) => entry.id === removed, {}),
  ).rejects.toThrow("changed while preparing rewrite");

  expect(await loadTranscriptEvents(scope)).toEqual(before);
  expect(manager.getLeafId()).toBe(removed);
});

it("trims at the edge of a bounded view and keeps a late notice", async () => {
  const { scope, manager } = await openSession();
  const kept = await appendUser(manager, "keep");
  const removed = await appendUser(manager, "temporary");
  await waitForSessionTranscriptProjection(scope);
  const bounded = await SessionManager.openAsync(scope, undefined, {
    maxEvents: 1,
    maxBytes: 64_000,
  });
  expect(bounded.getBranch().map((entry) => entry.id)).toEqual([removed]);
  const notice = await appendLateNotice(scope);

  await expect(bounded.removeTrailingEntriesAsync(() => true)).rejects.toThrow(
    "cannot cross the hydrated removal window",
  );
  expect(
    await bounded.removeTrailingEntriesAsync((entry) => entry.id === removed, {
      [keepPendingResults]: true,
    }),
  ).toBe(1);

  expect(bounded.getLeafId()).toBe(notice);
  const next = await appendUser(bounded, "next");
  expect((await SessionManager.openAsync(scope)).getBranch().map((entry) => entry.id)).toEqual([
    kept,
    notice,
    next,
  ]);
});

it("ignores later rows of any size when nothing is selected for removal", async () => {
  const { scope, manager } = await openSession();
  await appendUser(manager, "keep");
  const writer = await SessionManager.openAsync(scope);
  await writer.appendCustomEntryAsync("later", { bytes: "x".repeat(4 * 1024 * 1024) });
  expect(await manager.removeTrailingEntriesAsync(() => false)).toBe(0);
});

it.each(["same", "independent"] as const)(
  "commits awaited rewrites and fences stale %s writers",
  async (writerKind) => {
    const { scope, manager } = await openSession();
    const sourceId = await manager.appendMessageAsync({
      role: "user",
      content: [{ type: "text", text: "original" }],
      timestamp: 1,
    });
    assert(sourceId, "Missing source message ID");
    await manager.reloadPersistedTranscriptAsync();
    const source = manager.getEntry(sourceId);
    assert(source?.type === "message" && source.message.role === "user", "Missing user source");
    expect(Object.isFrozen(source.message.content)).toBe(false);
    vi.spyOn(manager, "prepareTranscriptRewrite").mockImplementation(() => {
      throw new Error("sync compatibility adapter used");
    });
    const rewrite = await manager.prepareTranscriptRewriteAsync();
    const snapshot = rewrite.sessionManager.getEntry(sourceId);
    assert(
      snapshot?.type === "message" && snapshot.message.role === "user",
      "Missing rewrite user",
    );
    expect(snapshot).not.toBe(source);
    expect(snapshot.message).not.toBe(source.message);
    expect(snapshot.message.content).not.toBe(source.message.content);
    source.message.content = "local replacement";
    expect(snapshot.message.content).toEqual([{ type: "text", text: "original" }]);
    await rewrite.sessionManager.resetLeafAsync();
    const replacementText = "pass: opaque-pass-secret-1234567890";
    const replacementId = await appendUser(rewrite.sessionManager, replacementText);
    await rewrite.commit(new Map([[sourceId, replacementId]]));
    expect(manager.getLeafId()).toBe(replacementId);
    expect(manager.getEntry(replacementId)).toMatchObject({
      message: { content: replacementText },
    });
    const committed = await SessionManager.openAsync(scope);
    expect(committed.getBranch()).toEqual(manager.getBranch());
    expect(committed.getEntry(replacementId)).toEqual(manager.getEntry(replacementId));

    const { replacementId: staleId, ...stale } = await prepareUserRewrite(manager, "stale");
    const writer = writerKind === "same" ? manager : await SessionManager.openAsync(scope);
    const laterId = await writer.appendCustomEntryAsync("later", {});
    await expect(stale.commit(new Map([[replacementId, staleId]]))).rejects.toThrow(
      "changed before rewrite publication",
    );
    expect(writer.getLeafId()).toBe(laterId);
    const reopened = await SessionManager.openAsync(scope);
    expect(reopened.getEntry(staleId)).toBeUndefined();
    expect(reopened.getBranch()).toEqual(writer.getBranch());
  },
);

it("preserves a steer acknowledgment committed after rewrite preparation", async () => {
  const { scope, manager } = await openSession();
  const source = await manager.appendMessageWithTranscriptAnchorAsync(userMessage("steer", 1));
  assert(source.anchor, "Persisted user message must have a transcript anchor");
  const { replacementId, ...rewrite } = await prepareUserRewrite(manager);
  const acknowledged = await rewritePreparedTranscriptMessageAtAnchor(source.anchor, () => ({
    ...source.message,
    __openclaw: { steerTargetRunId: "steered-run" },
  }));
  expect(acknowledged?.generation).toBe(source.anchor.generation);
  await expect(rewrite.commit(new Map([[source.entryId, replacementId]]))).rejects.toThrow(
    "changed before rewrite publication",
  );
  const reopened = await SessionManager.openAsync(scope);
  expect(reopened.getEntry(replacementId)).toBeUndefined();
  expect(reopened.getEntry(source.entryId)).toMatchObject({
    message: { __openclaw: { steerTargetRunId: "steered-run" } },
  });
});

it("rejects navigation while a rewrite queues for its first durable admission", async () => {
  const { manager } = await openSession();
  await appendUser(manager, "original");
  const pending = manager.prepareTranscriptRewriteAsync();
  manager.resetLeaf();
  await expect(pending).rejects.toThrow("Session transcript navigation changed before publication");
  expect(manager.getLeafId()).toBeNull();
});

it("restores a cold rewrite suffix outside the writer before repeating its read", async () => {
  const storePath = path.join(tempDirs.make("openclaw-rewrite-cold-"), "agent.sqlite");
  const { scope, options } = await createSessionColdStorageFixture(storePath);
  const manager = await SessionManager.openAsync(scope, undefined, {
    maxBytes: 64_000,
    maxEvents: 1,
  });
  expect(manager.getLeafId()).toBe("history-assistant");
  await expect(
    coldStorage.runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) }),
  ).resolves.toMatchObject({ archivedTranscripts: 1 });
  const original = coldStorage.restoreSessionColdTranscript;
  const held: boolean[] = [];
  using restore = vi
    .spyOn(coldStorage, "restoreSessionColdTranscript")
    .mockImplementation((...args) => {
      held.push(holdsOpenClawAgentWriteAdmission(options));
      return original(...args);
    });
  const staged = await manager.prepareTranscriptRewriteAsync({
    [sessionManagerReplayFrom]: "history-assistant",
  });
  expect(restore).toHaveBeenCalledOnce();
  expect(held).toEqual([false]);
  expect(staged.sessionManager.getLeafId()).toBe("history-assistant");
});

it("cancels a nested rewrite while reading its bounded suffix", async () => {
  const { scope, manager } = await openSession();
  await appendUser(manager, "keep");
  const firstChangedEntryId = await appendUser(manager, "edit");
  await waitForSessionTranscriptProjection(scope);
  const view = await SessionManager.openAsync(scope, undefined, { maxEvents: 1, maxBytes: 64_000 });
  const before = await loadTranscriptEvents(scope);
  const controller = new AbortController();
  const reason = new Error("cancelled during suffix read");
  const prepare = transcriptHydration.prepareSessionTranscriptHydration;
  using hydration = vi
    .spyOn(transcriptHydration, "prepareSessionTranscriptHydration")
    .mockImplementationOnce((...args) => ({
      ...prepare(...args),
      readMaintenance: async (request) => {
        assert(request.operation === "rewrite");
        const signal = args[2];
        assert(signal === controller.signal, "missing rewrite owner signal");
        const held = createDeferred<never>();
        signal.addEventListener("abort", () => held.reject(signal.reason), { once: true });
        queueMicrotask(() => controller.abort(reason));
        return held.promise;
      },
    }));
  await expect(
    withSessionManagerRewrite(
      view,
      () => view.prepareTranscriptRewriteAsync({ [sessionManagerReplayFrom]: firstChangedEntryId }),
      { abortSignal: controller.signal },
    ),
  ).rejects.toBe(reason);
  expect(hydration).toHaveBeenCalledOnce();
  expect(await loadTranscriptEvents(scope)).toEqual(before);
});

it("cancels a waiting rewrite before the previous manager write finishes", async () => {
  const manager = SessionManager.inMemory();
  const started = createDeferred();
  const release = createDeferred();
  const first = withSessionManagerRewrite(manager, async () => {
    started.resolve();
    await release.promise;
  });
  await started.promise;
  const controller = new AbortController();
  const closed = new Error("rewrite cancelled while queued");
  const mutate = vi.fn(() => Promise.resolve());
  const outcome = withSessionManagerRewrite(manager, mutate, {
    abortSignal: controller.signal,
  }).catch((error: unknown) => error);
  try {
    controller.abort(closed);
    expect(await Promise.race([outcome, nextTurn().then(() => "still queued")])).toBe(closed);
  } finally {
    release.resolve();
    await Promise.all([first, outcome]);
  }
  expect(mutate).not.toHaveBeenCalled();
});

it.each(["abort", "retire"] as const)(
  "rejects a detached rewrite on %s while staging the leaf",
  async (action) => {
    const manager = SessionManager.inMemory();
    const sourceId = await appendUser(manager, "original");
    const before = structuredClone(manager.getPersistedEntries());
    const controller = new AbortController();
    const branch = structuredClone(manager.getBranch());
    let retired = false;
    const closed = new Error("rewrite cancelled before adoption");
    const rewrite = await withSessionManagerRewrite(manager, () => prepareUserRewrite(manager), {
      abortSignal: controller.signal,
      assertActive: () => {
        if (retired) {
          throw closed;
        }
      },
    });
    const append = captureMethodCall("appendLeafControlAsync")(SessionManager.prototype);
    const stage = vi
      .spyOn(SessionManager.prototype, "appendLeafControlAsync")
      .mockImplementationOnce(async function (this: SessionManager, params) {
        const leaf = await append(this, params);
        if (action === "abort") {
          controller.abort(closed);
        } else {
          retired = true;
        }
        return leaf;
      });
    try {
      const result = rewrite.commit(new Map([[sourceId, rewrite.replacementId]]));
      await expect(result).rejects.toBe(closed);
      expect(stage).toHaveBeenCalledOnce();
      expect(manager.getPersistedEntries()).toEqual(before);
      expect(manager.getBranch()).toEqual(branch);
      expect(manager.getLeafId()).toBe(sourceId);
    } finally {
      stage.mockRestore();
    }
  },
);

it("reports the committed rewrite when cancellation lands after the worker receipt", async () => {
  const { scope, manager } = await openSession();
  const sourceId = await appendUser(manager, "original");
  const controller = new AbortController();
  const observer = afterWorkerCommand("session.transcript.rewrite", () => controller.abort());
  const failure = await withRestoredMocks([observer], () =>
    withSessionManagerRewrite(
      manager,
      async () => {
        const { replacementId, ...rewrite } = await prepareUserRewrite(manager);
        await rewrite.commit(new Map([[sourceId, replacementId]]));
      },
      { abortSignal: controller.signal },
    ).catch((error: unknown) => error),
  );
  expect(controller.signal.aborted).toBe(true);
  expect(failure).toMatchObject({
    name: "SessionManagerActorCommittedError",
    committedCommand: "session.transcript.rewrite",
    committedReply: { ok: true },
  });
  expect(isRecordedModelFallbackStop(failure)).toBe(true);
  const reopened = await SessionManager.openAsync(scope);
  expect(reopened.getBranch()).toMatchObject([{ message: { content: "replacement" } }]);
});

it("adopts only the submitted rewrite snapshot when the prepared manager changes during its receipt", async () => {
  const { scope, manager } = await openSession();
  const sourceId = await appendUser(manager, "original");
  await manager.appendLabelChangeAsync(sourceId, "retained label");
  const { replacementId, ...rewrite } = await prepareUserRewrite(manager);
  let laterPreparedId: string | undefined;
  const observer = afterWorkerCommand("session.transcript.rewrite", async () => {
    laterPreparedId = await appendUser(rewrite.sessionManager, "uncommitted later edit");
  });
  await withRestoredMocks([observer], () => rewrite.commit(new Map([[sourceId, replacementId]])));
  expect(laterPreparedId).toEqual(expect.any(String));
  expect(rewrite.sessionManager.getLeafId()).toBe(laterPreparedId);
  expect(manager.getLeafId()).toBe(replacementId);
  expect(manager.getEntries().map((entry) => entry.id)).not.toContain(laterPreparedId);
  expect(manager.getLabel(sourceId)).toBe("retained label");
  const reopened = await SessionManager.openAsync(scope);
  expect(reopened.getPersistedEntries()).toEqual(manager.getPersistedEntries());
  expect(reopened.getLeafId()).toBe(replacementId);
});

it.each(["append", "identity", "label", "leaf"] as const)(
  "preserves detached %s edits when rewrite commit is stale",
  async (mutation) => {
    const manager = SessionManager.inMemory();
    const sourceId = await appendUser(manager, "original");
    const rewrite = await manager.prepareTranscriptRewriteAsync();
    const rewrittenIds = new Map<string, string>();
    if (mutation !== "identity") {
      await rewrite.sessionManager.resetLeafAsync();
      rewrittenIds.set(sourceId, await appendUser(rewrite.sessionManager, "replacement"));
    }
    if (mutation === "append") {
      await appendUser(manager, "intervening message");
    } else if (mutation === "identity") {
      manager.newSession({ id: "replacement-session" });
    } else if (mutation === "label") {
      await manager.appendLabelChangeAsync(sourceId, "new label");
    } else {
      await manager.appendLeafControlAsync({ targetId: sourceId, appendParentId: sourceId });
    }
    const expectedEntries = structuredClone(manager.getPersistedEntries());
    const expectedSessionId = manager.getSessionId();
    await expect(rewrite.commit(rewrittenIds)).rejects.toThrow(
      "Session transcript changed before rewrite publication",
    );
    expect(manager.getSessionId()).toBe(expectedSessionId);
    expect(manager.getPersistedEntries()).toEqual(expectedEntries);
  },
);

it("branches a large selected path and rebuilds its new session projection", async () => {
  const { manager } = await openSession("branch-source-v1");
  await appendUser(manager, "selected");
  const selected = await manager.appendCustomEntryAsync("retained", {
    bytes: "x".repeat(4 * 1024 * 1024),
  });
  const omitted = await manager.appendCustomEntryAsync("omit", {});
  const previousSessionId = manager.getSessionId();
  const sessionId = await manager.createBranchedSession(selected);
  expect(sessionId).toBe(manager.getSessionId());
  expect(sessionId).not.toBe(previousSessionId);
  expect(manager.getEntry(omitted)).toBeUndefined();
  const target = manager.getSessionTarget();
  expect(target).toBeDefined();
  await waitForSessionTranscriptProjection(target!);
  expect(
    SessionManager.openBounded(target!, {
      maxEvents: 10,
      maxBytes: 8 * 1024 * 1024,
    }).buildSessionContext(),
  ).toEqual(manager.buildSessionContext());
  const reopened = await SessionManager.openAsync(target!);
  expect(reopened.getHeader()?.parentSession).toBe(previousSessionId);
  expect(reopened.getBranch()).toEqual(manager.getBranch());
  expect(reopened.getLeafId()).toBe(selected);
});

it("preserves a committed branch and a later target rebinding", async () => {
  const { scope, manager } = await openSession();
  const selected = await appendUser(manager, "selected");
  const replacementScope = {
    ...scope,
    sessionId: "replacement",
    sessionKey: "agent:main:replacement",
  };
  await upsertSessionEntryCore(replacementScope, {
    sessionId: replacementScope.sessionId,
    updatedAt: 1,
  });
  const runExternalRetarget = AsyncLocalStorage.snapshot();
  const original = metadataRuntime.withSessionMetadataWorker;
  const rebindAfterCommit: typeof original = async (...args) => {
    const result = await original(...args);
    await runExternalRetarget(() => manager.setSessionTargetAsync(replacementScope));
    return result;
  };
  const observer = vi
    .spyOn(metadataRuntime, "withSessionMetadataWorker")
    .mockImplementation(rebindAfterCommit);
  const publications: Array<{ sessionId: string | undefined; managerSessionId: string }> = [];
  const unsubscribe = onSessionIdentityMutation((mutation) => {
    if (mutation.kind !== "delete" && mutation.current.sessionKeys.includes(scope.sessionKey)) {
      publications.push({
        sessionId: mutation.current.sessionId,
        managerSessionId: manager.getSessionId(),
      });
    }
  });
  const branchSessionId = await withRestoredMocks([{ mockRestore: unsubscribe }, observer], () =>
    manager.createBranchedSession(selected),
  );
  const committed = loadSessionEntry(scope);
  expect(committed).toBeDefined();
  expect(committed?.sessionId).not.toBe(scope.sessionId);
  expect(branchSessionId).toBe(committed?.sessionId);
  expect(publications).toContainEqual({
    sessionId: branchSessionId,
    managerSessionId: branchSessionId,
  });
  expect(manager.getSessionId()).toBe(replacementScope.sessionId);
  expect(manager.getSessionTarget()).toMatchObject({
    sessionId: replacementScope.sessionId,
    sessionKey: replacementScope.sessionKey,
  });
  expect([manager.getBranch(), manager.buildSessionContext().messages]).toEqual([[], []]);
  const reopened = await SessionManager.openAsync({ ...scope, sessionId: committed!.sessionId });
  expect(reopened.getLeafId()).toBe(selected);
});
