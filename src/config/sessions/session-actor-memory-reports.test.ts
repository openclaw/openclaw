import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { createWorkerTranscriptCommitter } from "../../gateway/worker-environments/transcript-commit.js";
import {
  createRequest,
  createTranscriptCommitIdentity,
} from "../../gateway/worker-environments/transcript-commit.test-support.js";
import {
  createWorkerTurnSteering,
  type WorkerTurnSteering,
} from "../../gateway/worker-environments/worker-turn-steering.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { stageSessionPendingInput } from "./session-accessor.pending-inputs.js";
import {
  appendSessionTranscriptReport,
  readLatestSessionTranscriptReport,
} from "./session-accessor.sqlite-transcript-reports.js";
import type { SessionActorAuthority } from "./session-actor-contract.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import {
  commitMemory,
  readMemory,
  mutateMemory,
} from "./session-actor-memory-publication.test-support.js";
import { readSessionActorStorageResult } from "./session-actor-storage-result.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "./session-message-rewrite.js";
import { SqliteTranscriptMutationConflictError } from "./session-mutation-conflict-error.js";
import { withPreparedTranscriptCorrection } from "./session-transcript-correction.js";
import { SessionTranscriptWriterClaimReboundError } from "./session-transcript-writer-claim-error.js";

vi.mock("node:sqlite", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:sqlite")>()),
  DatabaseSync: vi.fn(function () {
    throw new Error("Memory reports opened SQLite");
  }),
}));
vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:worker_threads")>()),
  Worker: vi.fn(function () {
    throw new Error("Memory reports allocated a worker");
  }),
}));

const steeringOwner = vi.hoisted(() => ({ current: undefined as WorkerTurnSteering | undefined }));
vi.mock("../../gateway/worker-environments/worker-turn-run-owner.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../gateway/worker-environments/worker-turn-run-owner.js")
  >()),
  captureWorkerTurnSteering: () => steeringOwner.current,
}));

const authority: SessionActorAuthority = { authorize() {}, assertCurrent() {} };
const env = { OPENCLAW_STATE_DIR: "/synthetic/reports" };
const scope = {
  env,
  agentId: "main",
  storePath: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env }),
  sessionKey: "agent:main:dashboard:incognito-reports",
  sessionId: "reports-1",
};
afterEach(() => {
  steeringOwner.current = undefined;
  memorySessionActorOwners.closeDatabase({ agentId: scope.agentId, path: scope.storePath });
});

async function fixture() {
  const owner = memorySessionActorOwners.get({ agentId: scope.agentId, path: scope.storePath });
  const actor = await owner.acquire(
    { database: owner.identity, sessionKey: scope.sessionKey },
    { assertCurrent() {}, assertReadable() {} },
  );
  const storage = actor.storage!;
  await commitMemory(storage, "session.metadata.initialize", {
    scope,
    entry: { sessionId: scope.sessionId, updatedAt: 1, incognito: true },
  });
  await commitMemory(storage, "session.metadata.append", {
    scope,
    options: {},
    event: JSON.stringify({
      type: "session",
      version: 3,
      id: scope.sessionId,
      cwd: "/synthetic",
      timestamp: "2026-10-11T00:00:00.000Z",
    }),
  });
  const hydrate = async () => {
    const result = await readMemory(storage, "session.history.hydrate", {});
    assert(result.kind === "full", "Expected complete memory transcript");
    return result.snapshot;
  };
  const custom = async (id: string, content: string) =>
    await commitMemory(storage, "session.metadata.append", {
      scope,
      options: { appendIntent: "active-branch" },
      event: JSON.stringify({
        type: "custom_message",
        id,
        parentId: null,
        customType: "status",
        content,
        display: true,
        timestamp: "2026-10-11T00:00:00.000Z",
      }),
    });
  return { actor, storage, hydrate, custom };
}

describe("memory transcript reports and edits", () => {
  it("reselects a mixed-case session report after an intervening append and preserves prepared bytes", async () => {
    const { storage, hydrate, custom } = await fixture();
    const reportScope = { ...scope, sessionKey: "agent:main:dashboard:incognito-RePoRtS" };
    await custom("status-1", "first");
    let intervening: Promise<unknown> | undefined;
    let selections = 0;
    await appendSessionTranscriptReport(reportScope, {
      kind: "custom",
      customTypes: ["status"],
      selectReport(latest) {
        selections++;
        if (selections === 1) {
          intervening = custom("status-2", "second");
        }
        return {
          customType: "status",
          content: `after ${String(latest?.content)}`,
          display: true,
        };
      },
    });
    await intervening;
    expect(selections).toBe(2);
    expect(await readLatestSessionTranscriptReport(reportScope, ["status"])).toMatchObject({
      ok: true,
      value: { content: "after second" },
    });
    expect(
      await readLatestSessionTranscriptReport({ ...reportScope, sessionId: undefined }, ["status"]),
    ).toMatchObject({ ok: true, value: { content: "after second" } });
    const selected = await readMemory(storage, "session.report.prepare", {
      scope: reportScope,
      selection: { kind: "custom", customTypes: ["status"] },
    });
    assert(selected.ok, "Expected report selection");
    const bytes = `{ "type":"custom_message", "id":"prepared-report", "parentId":${JSON.stringify(selected.value.facts.appendParentId)}, "timestamp":"2026-10-11T00:00:00.000Z", "customType":"status", "content":"exact", "display":true }`;
    await commitMemory(storage, "session.report.append", {
      scope: reportScope,
      version: selected.value.version,
      report: { kind: "custom", eventJson: bytes },
    });
    expect((await hydrate()).eventJson?.at(-1)).toBe(bytes);
  });

  it("refuses durable file authority and does not recreate a missing memory session", async () => {
    const { hydrate } = await fixture();
    const before = await hydrate();
    const report = {
      kind: "custom" as const,
      customTypes: ["status"],
      selectReport: () => ({ customType: "status", content: "private", display: true }),
    };
    await expect(
      appendSessionTranscriptReport(scope, report, {
        sessionEntryCurrent: {
          source: {
            agentId: scope.agentId,
            path: "/synthetic/foreign.sqlite",
            databaseIdentity: "foreign",
            sessionKey: scope.sessionKey,
          },
          assertCurrent() {},
        },
      }),
    ).rejects.toThrow("A file session source cannot authorize a memory transcript report");
    expect((await hydrate()).eventJson).toEqual(before.eventJson);
    memorySessionActorOwners.closeDatabase({ agentId: scope.agentId, path: scope.storePath });
    await expect(appendSessionTranscriptReport(scope, report)).resolves.toMatchObject({
      ok: false,
      error: { code: "session-entry-missing" },
    });
    expect(
      memorySessionActorOwners.read({ agentId: scope.agentId, path: scope.storePath }),
    ).toBeUndefined();
  });

  it("preserves admission for identical replay text but revokes it for projection or content edits", async () => {
    const { storage, hydrate } = await fixture();
    const user = {
      type: "message",
      id: "user-1",
      parentId: null,
      timestamp: "2026-10-11T00:00:00.000Z",
      message: { role: "user", content: "question", timestamp: 1 },
    };
    await commitMemory(storage, "session.metadata.append", {
      scope,
      options: {},
      event: { ...user, type: "message" },
      message: {
        messageJson: JSON.stringify(user.message),
        cwd: "/synthetic",
        validateTurn: false,
      },
    });
    const projected = {
      ...user.message,
      __openclaw: {
        steerTargetRunId: "running-turn",
        modelPromptProjection: { version: 1, text: "question" },
      },
    };
    const changedProjection = {
      ...projected,
      __openclaw: {
        ...projected["__openclaw"],
        modelPromptProjection: { version: 1, text: "changed" },
      },
    };
    for (const [index, message] of [
      projected,
      changedProjection,
      { ...changedProjection, content: "edited" },
    ].entries()) {
      const before = await hydrate();
      const replacement = { ...user, message };
      await withPreparedTranscriptCorrection(scope, async (correction) => {
        const events = await correction.readEvents();
        await correction.replaceEvents([...events.slice(0, -1), replacement]);
      });
      const after = await hydrate();
      expect(after.eventJson?.at(-1)).toBe(JSON.stringify(replacement));
      if (index === 0) {
        expect(after.version.generation).toBe(before.version.generation);
      } else {
        expect(after.version.generation).not.toBe(before.version.generation);
      }
    }
  });

  it("rejects a prepared correction after a concurrent edit without losing the appended row", async () => {
    const { hydrate, custom } = await fixture();
    await custom("status-1", "first");
    const before = await hydrate();
    await expect(
      withPreparedTranscriptCorrection(scope, async (correction) => {
        const events = await correction.readEvents();
        await custom("status-2", "second");
        await correction.replaceEvents(
          events.map((event) =>
            typeof event === "object" && event !== null && "id" in event && event.id === "status-1"
              ? Object.assign({}, event, { content: "overwritten" })
              : event,
          ),
        );
      }),
    ).rejects.toBeInstanceOf(SqliteTranscriptMutationConflictError);
    const after = await hydrate();
    expect(after.eventJson?.slice(0, before.eventJson?.length)).toEqual(before.eventJson);
    expect(after.events.at(-1)).toMatchObject({ id: "status-2", content: "second" });
  });

  it("selects one exact keyed correction row and rejects it after a competing append", async () => {
    const { storage, hydrate, custom } = await fixture();
    for (const message of [
      { role: "assistant", idempotencyKey: "target-key", content: "original", timestamp: 1 },
      { role: "assistant", idempotencyKey: "sibling-key", content: "sibling", timestamp: 1 },
    ]) {
      await commitMemory(storage, "session.transcript.appendMessage", {
        scope,
        messageJson: JSON.stringify(message),
        cwd: "/synthetic",
      });
    }
    const before = await hydrate();
    const indexForKey = (key: string) =>
      before.events.findIndex(
        (event) =>
          isRecord(event) && isRecord(event.message) && event.message.idempotencyKey === key,
      );
    const selectedIndex = indexForKey("target-key");
    const siblingIndex = indexForKey("sibling-key");
    expect(selectedIndex).toBeGreaterThanOrEqual(0);
    expect(siblingIndex).toBeGreaterThan(selectedIndex);
    const selectedJson = before.eventJson![selectedIndex]!;
    const siblingJson = before.eventJson![siblingIndex]!;

    await expect(
      withPreparedTranscriptCorrection(
        scope,
        async (correction) => {
          expect(correction.generation).toBe(before.version.generation);
          const events = await correction.readEvents();
          expect(events).toEqual([before.events[selectedIndex]]);
          await custom("status-intervening", "arrived during correction");
          const target = events[0]! as { message: Record<string, unknown> };
          await correction.replaceEvents([
            Object.assign({}, target, {
              message: Object.assign({}, target.message, { content: "rewrite" }),
            }),
          ]);
        },
        undefined,
        "target-key",
      ),
    ).rejects.toBeInstanceOf(SqliteTranscriptMutationConflictError);

    const after = await hydrate();
    expect(after.eventJson?.slice(0, before.eventJson?.length)).toEqual(before.eventJson);
    expect(after.eventJson?.[selectedIndex]).toBe(selectedJson);
    expect(after.eventJson?.[siblingIndex]).toBe(siblingJson);
    expect(after.events.at(-1)).toMatchObject({
      id: "status-intervening",
      content: "arrived during correction",
    });
    expect(after.version.rawSeq).not.toBe(before.version.rawSeq);
  });

  it("selects the latest assistant occurrence for a duplicated correction key", async () => {
    const { storage, hydrate } = await fixture();
    await commitMemory(storage, "session.metadata.append", {
      scope,
      event: {
        type: "message",
        id: "assistant-old",
        parentId: null,
        timestamp: "2026-10-11T00:00:00.000Z",
      },
      options: { appendIntent: "active-branch" },
      message: {
        messageJson: JSON.stringify({
          role: "assistant",
          idempotencyKey: "replayed-key",
          content: "old branch",
          timestamp: 1,
        }),
        cwd: "/synthetic",
        validateTurn: false,
      },
    });
    const before = await hydrate();
    const assistantSource = before.events.find(
      (event) => isIndexedSessionEntry(event) && event.id === "assistant-old",
    );
    assert(
      isIndexedSessionEntry(assistantSource) && assistantSource.type === "message",
      "Expected original assistant source",
    );
    await commitMemory(storage, "session.transcript.rewrite", {
      scope,
      appendParentId: "assistant-old",
      version: before.version,
      entries: [{ ...assistantSource, id: "assistant-copy", parentId: "assistant-old" }],
      sources: [["assistant-copy", assistantSource]],
    });
    const rewritten = await hydrate();
    const expectedAssistant = rewritten.events.findLast(
      (event) =>
        isRecord(event) &&
        isRecord(event.message) &&
        event.message.role === "assistant" &&
        event.message.idempotencyKey === "replayed-key",
    );
    expect(expectedAssistant).toMatchObject({ id: "assistant-copy" });
    await withPreparedTranscriptCorrection(
      scope,
      async (correction) => {
        expect(await correction.readEvents()).toEqual([expectedAssistant]);
      },
      undefined,
      "replayed-key",
    );
  });

  it("rewrites an unbound anchored message while preserving later appends and rejecting competing edits", async () => {
    const { actor, storage, hydrate } = await fixture();
    for (const content of ["first", "later"]) {
      await commitMemory(storage, "session.transcript.appendMessage", {
        scope,
        messageJson: JSON.stringify({ role: "user", content, timestamp: 1 }),
        cwd: "/synthetic",
      });
    }
    const anchor = actor.snapshot(authority)!.transcript.anchors[0]!;
    await expect(
      rewritePreparedTranscriptMessageAtAnchor(anchor, (message) =>
        Object.assign({}, message, { content: "revised" }),
      ),
    ).resolves.toMatchObject({ message: { content: "revised" } });
    const before = await hydrate();
    const currentAnchor = actor.snapshot(authority)!.transcript.anchors[0]!;
    const index = before.events.findIndex(
      (event) =>
        typeof event === "object" &&
        event !== null &&
        "id" in event &&
        event.id === currentAnchor.entryId,
    );
    let competing: ReturnType<typeof storage.mutate> | undefined;
    await expect(
      rewritePreparedTranscriptMessageAtAnchor(currentAnchor, (message) => {
        competing = mutateMemory(storage, "session.correction.commit", {
          scope,
          version: before.version,
          allowLaterAppends: true,
          rows: [
            {
              entryId: currentAnchor.entryId,
              expectedEventJson: before.eventJson![index]!,
              event: Object.assign({}, before.events[index], {
                message: Object.assign({}, message, { content: "competing" }),
              }),
            },
          ],
        });
        return Object.assign({}, message, { content: "lost update" });
      }),
    ).rejects.toBeInstanceOf(SessionTranscriptWriterClaimReboundError);
    readSessionActorStorageResult(await competing!);
    expect((await hydrate()).events).toMatchObject([
      { type: "session" },
      { type: "message", message: { content: "competing" } },
      { type: "message", message: { content: "later" } },
    ]);
  });

  it("refuses a worker batch when placement authority closes during acquisition", async () => {
    const { hydrate } = await fixture();
    const before = await hydrate();
    const committer = createWorkerTranscriptCommitter();
    let current = true;
    const commit = committer.commit({
      identity: createTranscriptCommitIdentity(scope.sessionId, 7),
      sessionTarget: scope,
      request: createRequest(),
      assertCurrent() {
        if (!current) {
          throw new Error("Placement owner ended");
        }
        return undefined;
      },
    });
    current = false;
    await expect(commit).rejects.toThrow("Placement owner ended");
    expect((await hydrate()).eventJson).toEqual(before.eventJson);
  });

  it("commits and replays ordered worker batches without creating a durable ledger", async () => {
    const { hydrate } = await fixture();
    const committer = createWorkerTranscriptCommitter();
    const params = {
      identity: createTranscriptCommitIdentity(scope.sessionId, 7),
      sessionTarget: scope,
      request: createRequest({
        messages: [
          { role: "user", content: [{ type: "text", text: "one" }], timestamp: 1 },
          { role: "user", content: [{ type: "text", text: "two" }], timestamp: 2 },
        ],
      }),
      assertCurrent: () => undefined,
    };
    const first = await committer.commit(params);
    expect(first).toMatchObject({
      ok: true,
      result: {
        entryIds: [expect.any(String), expect.any(String)],
        newLeafId: expect.any(String),
      },
    });
    const before = await hydrate();
    expect(await committer.commit(params)).toEqual(first);
    expect(
      await committer.commit({
        ...params,
        request: {
          ...params.request,
          messages: [{ role: "user", content: [{ type: "text", text: "changed" }], timestamp: 1 }],
        },
      }),
    ).toEqual({ ok: false, reason: "invalid-batch" });
    expect(await committer.commit({ ...params, request: { ...params.request, seq: 3 } })).toEqual({
      ok: false,
      reason: "invalid-batch",
    });
    expect((await hydrate()).eventJson).toEqual(before.eventJson);
    const stale = await committer.commit({
      ...params,
      request: { ...params.request, seq: 2, baseLeafId: "other-branch" },
    });
    expect(stale).toEqual({ ok: false, reason: "stale-base-leaf" });
    expect(
      await committer.commit({
        ...params,
        request: { ...params.request, seq: 2, baseLeafId: "other-branch" },
      }),
    ).toEqual(stale);
    expect((await hydrate()).eventJson).toEqual(before.eventJson);
  });

  it("consumes a steered input's pending custody in the same memory write, once on replay", async () => {
    const { hydrate } = await fixture();
    const pendingInput = expectDefined(
      await stageSessionPendingInput(scope, {
        runId: "steer-input-run",
        message: {
          role: "user",
          content: "Prepared channel turn",
          timestamp: 1,
          idempotencyKey: "steer-input:user",
        },
        assertCurrent: () => {},
      }),
      "Expected pending input custody",
    );
    const steering = createWorkerTurnSteering({ runId: "run", runEpoch: 7, isOpen: () => true });
    steeringOwner.current = steering;
    steering.attach(() => true, false);
    const recorder = {
      resolveMessage: vi.fn(async () => pendingInput.message),
      withPendingInput: <T>(run: () => T) => pendingInput.run(run),
      markRuntimePersisted: vi.fn(),
      markBlocked: vi.fn(),
    };
    const settled = steering.messageInjection.queueMessage(
      "Steer the running turn",
      {
        queueIdentity: "steer-1",
        waitForTranscriptCommit: true,
        userTurnTranscriptRecorder: recorder as unknown as UserTurnTranscriptRecorder,
      },
      () => {},
    );
    await vi.waitFor(() => expect(recorder.resolveMessage).toHaveBeenCalled());
    const committer = createWorkerTranscriptCommitter();
    const params = {
      identity: createTranscriptCommitIdentity(scope.sessionId, 7),
      sessionTarget: scope,
      request: createRequest({
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "Steer the running turn" }],
            timestamp: 3,
            steerIdentity: "steer-1",
          },
        ],
      }),
      assertCurrent: () => undefined,
    };
    const first = await committer.commit(params);
    expect(first).toMatchObject({ ok: true, result: { entryIds: [pendingInput.inputId] } });
    await expect(settled).resolves.toBeUndefined();
    expect(pendingInput.state).toBe("consumed");
    expect(recorder.markBlocked).not.toHaveBeenCalled();
    const before = await hydrate();
    expect(await committer.commit(params)).toEqual(first);
    expect((await hydrate()).eventJson).toEqual(before.eventJson);
    const users = (before.eventJson ?? [])
      .map((json) => JSON.parse(json) as { id?: string; message?: Record<string, unknown> })
      .filter((event) => event.message?.role === "user");
    expect(users).toEqual([
      expect.objectContaining({
        id: pendingInput.inputId,
        message: expect.objectContaining({ idempotencyKey: "steer-input:user" }),
      }),
    ]);
  });
});
