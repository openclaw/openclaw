import { assert, expect, it, vi } from "vitest";
import { readActivitySummarySource } from "../../gateway/session-activity-summary-source.js";
import { readActivitySummaryBatch } from "../../gateway/session-activity-summary-source.worker.js";
import { readSessionTranscriptAccountingAsync } from "../../gateway/session-transcript-readers.js";
import { capturePersistedModelPromptProjection } from "../../sessions/user-turn-transcript-updates.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { captureRuntimeConfigAsyncReader } from "../io.runtime.js";
import { resolveSessionStorePathCore } from "./paths.js";
import { readSessionTranscriptBoundedActiveContextCore } from "./session-accessor.sqlite-active-context.js";
import { patchSessionEntryCore } from "./session-accessor.sqlite-entry.js";
import { applySessionEntryLifecycleMutation } from "./session-accessor.sqlite-projection.js";
import { readTranscriptEventRows } from "./session-accessor.sqlite-read.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { rewriteTranscriptEventRowsExact } from "./session-accessor.sqlite-transcript-write.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import type { SessionTranscriptTurnMessageAppend } from "./session-accessor.types.js";
import type { SessionActor, SessionActorAuthority } from "./session-actor-contract.js";
import { createSessionActorFactory } from "./session-actor-durable.js";
import { retainSessionActorAccounting } from "./session-actor-replica.js";
import { summaryFacts, transcriptTurnCommand } from "./session-actor-transcript.test-support.js";
import { createSessionCompoundWorkerFixture } from "./session-compound-worker.test-support.js";
import { recordSessionParticipantInWorker } from "./session-sharing-store.async.js";
import { readSessionTranscriptAnchorsAsync } from "./session-transcript-anchor-read.js";
import { prepareSessionTranscriptHydration } from "./session-transcript-hydration.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { buildSessionTranscriptTurnExpectedState } from "./session-transcript-turn-state.js";
import { historyLane, sessionStoreLane } from "./session-transcript-worker-resources.js";
import { messageEvent } from "./transcript-message.test-support.js";
import { withOwnedSessionTranscriptWrites } from "./transcript-write-context.js";

// mock-isolation: this transport proof does not schedule unrelated maintenance.
vi.mock("./session-accessor.sqlite-maintenance-kick.js", () => ({
  kickSessionEntryMaintenanceAfterWrite() {},
}));
// mock-isolation: Keep background disk-budget eviction out of the fixture's transport proof.
vi.mock("./session-history-eviction.js", () => ({ kickSessionHistoryDiskBudgetMaintenance() {} }));

const authority: SessionActorAuthority = { assertCurrent() {}, authorize() {} };

async function acquireActor(
  fixture: ReturnType<typeof createSessionCompoundWorkerFixture>,
  env: NodeJS.ProcessEnv,
) {
  const identity = readOpenClawAgentDatabaseIdentity(fixture.database);
  assert(typeof identity.identity === "string", "Fixture requires durable storage");
  const database = { agentId: "main", path: fixture.database.path, env };
  const actor = await createSessionActorFactory(database).acquire(
    {
      sessionKey: fixture.scope.sessionKey,
      database: {
        kind: "file",
        physicalIdentity: identity.identity,
        birthtime: identity.birthtime,
        nativeLocation: fixture.database.path,
      },
    },
    { assertCurrent() {}, assertReadable() {} },
  );
  assert(!("kind" in actor), "Durable session must be actor-owned");
  return { actor, database };
}

function appendMessage(
  actor: SessionActor,
  scope: { agentId: string; sessionKey: string; sessionId: string },
  eventId: string,
  message: SessionTranscriptTurnMessageAppend["message"],
  now: number,
  commandId = eventId,
) {
  return actor.appendToolResult(
    transcriptTurnCommand(scope, commandId, [{ eventId, message, now }]),
    authority,
  );
}

function transcriptTurns(
  actor: SessionActor,
  scope: { agentId: string; storePath: string; sessionKey: string; sessionId: string },
  limits: { maxBytes: number; maxEvents: number },
) {
  const append = async (id: string, role: "user" | "assistant", content: string) => {
    const result = await appendMessage(actor, scope, id, { role, content }, 10);
    assert(result.kind === "committed", "Expected a committed transcript append");
    const anchor = result.receipt.transcript.appendedMessages.find(
      (message) => message.messageId === id,
    )?.anchor;
    assert(anchor, "Expected the committed message anchor");
    return anchor;
  };
  const admit = async (
    id: string,
    content: string,
  ): Promise<UserTurnTranscriptAdmissionReceipt> => ({
    ...(await append(id, "user", content)),
    logicalTurnId: id,
    role: "user",
  });
  const read = async (admission?: UserTurnTranscriptAdmissionReceipt) => {
    const actual = await runWithSessionTranscriptReadFence(admission, () =>
      prepareSessionTranscriptHydration(scope, limits).read(),
    );
    expect(actual.kind).toBe("bounded");
    expect(actual.snapshot).toEqual(
      runWithSessionTranscriptReadFence(admission, () =>
        readSessionTranscriptBoundedActiveContextCore(scope, limits),
      ),
    );
    return actual.snapshot;
  };
  return { append, admit, read };
}

it("carries the first exact history read across ordinary appends in a cold long chat", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
    await captureRuntimeConfigAsyncReader()();
    const fixture = createSessionCompoundWorkerFixture();
    const scope = { ...fixture.scope, env };
    const events = Array.from({ length: 4096 }, (_, i) =>
      messageEvent(`m-${i}`, i ? `m-${i - 1}` : null, { role: "user", content: "é" }),
    );
    runOpenClawAgentWriteTransaction(
      (database) =>
        appendTranscriptEventsInTransaction(database, scope, events, {
          scheduleProjectionReconcile: false,
        }),
      { agentId: scope.agentId, path: fixture.database.path },
    );
    const { actor } = await acquireActor(fixture, env);
    const reads = vi.spyOn(historyLane.pool, "run");
    const account = () =>
      readSessionTranscriptAccountingAsync(scope, { includeByteSize: true, includeUsage: false });
    let eventCount = events.length;
    let byteSize = events.reduce(
      (sum, event) => sum + Buffer.byteLength(JSON.stringify(event)) + 1,
      0,
    );
    try {
      await actor.read(authority);
      expect(await account()).toEqual({ eventCount: events.length, byteSize });
      expect(reads).toHaveBeenCalledTimes(1);
      await patchSessionEntryCore(scope, () => ({ label: "Renamed" }));
      expect(actor.snapshot(authority)?.entry?.label).toBe("Renamed");
      for (const id of ["next", "last"]) {
        const outcome = await appendMessage(actor, scope, id, { role: "user", content: id }, 10);
        assert(outcome.kind === "committed");
        const appended = outcome.receipt.transcript.appendedEvents;
        assert(appended?.length === 1);
        byteSize += Buffer.byteLength(JSON.stringify(appended[0]!.event)) + 1;
        eventCount++;
        expect(await account()).toEqual({ eventCount, byteSize });
      }
      expect(reads).toHaveBeenCalledTimes(1);
      const previous = actor.snapshot(authority)!.transcript;
      assert(previous.contextStats);
      const event = {
        ...events[0]!,
        message: { role: "user", content: "é", __openclaw: { steerTargetRunId: "new-run" } },
      };
      const expectedEventJson = JSON.stringify(events[0]);
      await expect(
        rewriteTranscriptEventRowsExact(scope, {
          expectedGeneration: previous.version.generation,
          rows: [{ seq: 0, expectedEventJson, event }],
        }),
      ).resolves.not.toBeNull();
      await actor.read(authority);
      const current = actor.snapshot(authority)!.transcript.version;
      expect(current.rawSeq).toBe(previous.version.rawSeq);
      expect(current.generation).toBe(previous.version.generation);
      expect(current.updatedAt).not.toBe(previous.version.updatedAt);
      retainSessionActorAccounting(
        { ...scope, path: fixture.database.path },
        {
          sessionId: scope.sessionId,
          version: previous.version,
          stats: previous.contextStats,
        },
      );
      byteSize += Buffer.byteLength(JSON.stringify(event)) - Buffer.byteLength(expectedEventJson);
      expect(await account()).toEqual({ eventCount, byteSize });
      expect(reads).toHaveBeenCalledTimes(2);
    } finally {
      reads.mockRestore();
      await actor.release();
    }
  }));

it("reuses durable summaries and accounting while refreshing transcript writes and resets", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
    await captureRuntimeConfigAsyncReader()();
    const fixture = createSessionCompoundWorkerFixture();
    const scope = { ...fixture.scope, env };
    const answer = messageEvent("answer", "initial-runtime", {
      role: "assistant",
      content: "Original answer",
      usage: { input: 200, output: 7 },
    });
    const events = [
      { type: "session", id: scope.sessionId, version: 3, cwd: "/synthetic" },
      {
        type: "custom",
        id: "initial-model",
        parentId: null,
        customType: "model-snapshot",
        data: { provider: "synthetic", modelApi: "test-api", modelId: "first-model", timestamp: 1 },
      },
      messageEvent("question", "initial-model", { role: "user", content: "Original question" }),
      {
        type: "custom_message",
        id: "initial-runtime",
        parentId: "question",
        customType: "openclaw.runtime-context",
        content: "Initial runtime",
        display: false,
        details: { source: "openclaw-runtime-context", runtimeContextCarrier: true },
      },
      answer,
    ];
    await replaceTranscriptEvents(scope, events);
    const { actor, database } = await acquireActor(fixture, env);
    const historyReads = vi.spyOn(historyLane.pool, "run");
    const discoveryReads = vi.spyOn(sessionStoreLane.pool, "run");
    const clearReads = () => {
      historyReads.mockClear();
      discoveryReads.mockClear();
    };
    const expectResident = () => {
      expect(historyReads).not.toHaveBeenCalled();
      expect(discoveryReads).not.toHaveBeenCalled();
    };
    const accountingOptions = { includeByteSize: true, includeUsage: true, includeTurnTaint: true };
    const initialAccounting = {
      byteSize: events
        .filter((event) => event.type === "message" || event.type === "custom_message")
        .reduce((bytes, event) => bytes + Buffer.byteLength(JSON.stringify(event)) + 1, 0),
      eventCount: 3,
      turnTainted: false,
      usage: { promptTokens: 200, outputTokens: 7, trailingMessages: [] },
    };
    try {
      expect(await readSessionTranscriptAccountingAsync(scope, accountingOptions)).toEqual(
        initialAccounting,
      );
      expect(historyReads).toHaveBeenCalled();
      const cold = await readActivitySummarySource({ scope, assertCurrent() {} });
      expect(cold?.notes).toEqual(["user: Original question", "assistant: Original answer"]);
      expect(summaryFacts(cold)).toEqual(summaryFacts(readActivitySummaryBatch({ scope })));
      expect(historyReads).toHaveBeenCalled();
      await actor.read(authority);
      await withOwnedSessionTranscriptWrites(
        {
          sessionTarget: scope,
          sessionActor: { actor, database },
          withTranscriptWrite: async (write) => write(),
        },
        async () => {
          const hydration = prepareSessionTranscriptHydration(scope, {
            maxBytes: 1024 * 1024,
            maxEvents: 100,
          });
          assert(hydration.readCohort, "Expected bounded transcript cohort reader");
          await hydration.readCohort(
            { sessionKey: scope.sessionKey, entryIds: ["question"] },
            (prepared) => {
              assert(prepared.kind === "bounded", "Expected bounded transcript hydration");
              expect(prepared.snapshot.events).toEqual(events);
              expect(prepared.transcript?.anchors.map((anchor) => anchor.entryId)).toEqual([
                "question",
              ]);
            },
          );
          clearReads();
          const seeded = await readSessionTranscriptAnchorsAsync(scope, {
            entryIds: ["question"],
          });
          expect(seeded.anchors.map((anchor) => anchor.entryId)).toEqual(["question"]);
          expectResident();
          const uncovered = await readSessionTranscriptAnchorsAsync(scope, {
            entryIds: ["answer"],
          });
          expect(uncovered.anchors.map((anchor) => anchor.entryId)).toEqual(["answer"]);
          expect(historyReads).toHaveBeenCalled();
          clearReads();
          const initial = await readActivitySummarySource({ scope, assertCurrent() {} });
          expect(summaryFacts(initial)).toEqual(summaryFacts(cold));
          expect(initial?.notes).toEqual(cold?.notes);
          expect(await readSessionTranscriptAccountingAsync(scope, accountingOptions)).toEqual(
            initialAccounting,
          );
          expectResident();
          const previousSeq = actor.snapshot(authority)!.transcript.version.rawSeq!;
          const metadata = [
            {
              type: "custom",
              id: "switched-model",
              parentId: "answer",
              customType: "model-snapshot",
              data: {
                provider: "synthetic",
                modelApi: "test-api",
                modelId: "second-model",
                timestamp: 2,
              },
            },
            {
              type: "custom_message",
              id: "updated-runtime",
              parentId: "switched-model",
              customType: "openclaw.system-update",
              content: "Updated runtime",
              display: false,
              details: { kind: "runtime-context", turnScoped: true },
            },
          ];
          for (const event of metadata) {
            const appendedMetadata = await actor.appendTranscriptEvent(
              {
                commandId: event.id,
                phaseId: "turn",
                sessionId: scope.sessionId,
                lifecycleRevision: actor.snapshot(authority)!.entry!.lifecycleRevision ?? null,
                eventJson: JSON.stringify(event),
              },
              authority,
            );
            expect(appendedMetadata.kind).toBe("committed");
          }
          const userMessage = { role: "user" as const, content: "Next question", timestamp: 4 };
          const appended = await appendMessage(
            actor,
            scope,
            "next-question",
            userMessage,
            4,
            "next-turn",
          );
          expect(appended.kind).toBe("committed");
          assert(appended.kind === "committed", "Expected a committed user append");
          const userAnchor = appended.receipt.transcript.appendedMessages.find(
            (message) => message.messageId === "next-question",
          )?.anchor;
          assert(userAnchor, "User append omitted its committed anchor");
          clearReads();
          expect(
            (await readSessionTranscriptAnchorsAsync(scope, { entryIds: ["next-question"] }))
              .anchors,
          ).toContainEqual(userAnchor);
          expectResident();
          const accounting = await readSessionTranscriptAccountingAsync(scope, accountingOptions);
          expect(accounting.usage).toEqual({
            promptTokens: 200,
            outputTokens: 7,
            trailingMessages: [userMessage],
          });
          const trailing = accounting.usage?.trailingMessages[0];
          if (trailing?.role === "user") {
            trailing.content = "caller-owned copy";
          }
          expect(
            (await readSessionTranscriptAccountingAsync(scope, accountingOptions)).usage
              ?.trailingMessages,
          ).toEqual([userMessage]);
          expect(
            await readSessionTranscriptAccountingAsync(scope, {
              ...accountingOptions,
              includeByteSize: false,
              includeUsage: false,
            }),
          ).toEqual({ turnTainted: false });
          expect(historyReads).not.toHaveBeenCalled();
          const committed = vi.fn();
          const captured = await capturePersistedModelPromptProjection({
            admission: { ...userAnchor, logicalTurnId: "next-turn", role: "user" },
            message: userMessage,
            text: "Next question",
            assertCurrent() {},
            assertWritable() {},
            externalDispatch: false,
            onCommitted: committed,
          });
          expect(committed).toHaveBeenCalledWith(
            expect.objectContaining({ generation: userAnchor.generation }),
            expect.objectContaining({
              __openclaw: { modelPromptProjection: { version: 1, text: "Next question" } },
            }),
          );
          clearReads();
          expect(
            (await readSessionTranscriptAnchorsAsync(scope, { entryIds: ["next-question"] }))
              .anchors,
          ).toContainEqual(userAnchor);
          expectResident();
          expect(
            (
              await appendMessage(
                actor,
                scope,
                "next-answer",
                {
                  role: "assistant",
                  content: "Next answer",
                  usage: { input: 500, output: 11 },
                  __openclaw: { turnTainted: true },
                },
                5,
              )
            ).kind,
          ).toBe("committed");
          clearReads();
          const anchors = await readSessionTranscriptAnchorsAsync(scope, {
            entryIds: ["next-question", "next-answer"],
            afterSeq: previousSeq,
            includeWatermark: true,
          });
          expect(anchors.anchors.map((anchor) => anchor.entryId)).toEqual([
            "next-question",
            "next-answer",
          ]);
          expect(anchors.tail?.entries.map((entry) => entry.entryId)).toEqual([
            "next-question",
            "next-answer",
          ]);
          expectResident();
          clearReads();
          const summary = await readActivitySummarySource({ scope, assertCurrent() {} });
          expect(summaryFacts(summary)).toEqual(summaryFacts(readActivitySummaryBatch({ scope })));
          expect(summary?.snapshot.totalMessages).toBe(4);
          expect(summary?.notes).toEqual([
            "user: Original question",
            "assistant: Original answer",
            "user: Next question",
            "assistant: Next answer",
          ]);
          expect(summary?.snapshot.activeLeafEntryId).toBe("next-answer");
          expect(summary?.page.events).toContainEqual({
            event: expect.objectContaining({ id: "next-question", message: captured }),
          });
          expect(summary?.page.events.at(-1)?.event).toMatchObject({
            id: "next-answer",
            message: { content: "Next answer" },
          });
          expect((await hydration.read()).snapshot.events).toContainEqual(
            expect.objectContaining({ id: "next-question", message: captured }),
          );
          const completedAccounting = await readSessionTranscriptAccountingAsync(
            scope,
            accountingOptions,
          );
          expect(completedAccounting).toMatchObject({
            eventCount: 6,
            turnTainted: true,
            usage: { promptTokens: 500, outputTokens: 11, trailingMessages: [] },
          });
          expectResident();
          expect(
            await runWithSessionTranscriptReadFence(
              { ...userAnchor, logicalTurnId: "next-turn", role: "user" },
              () => readSessionTranscriptAccountingAsync(scope, accountingOptions),
            ),
          ).toEqual(completedAccounting);
          expect(historyReads).toHaveBeenCalled();
          historyReads.mockClear();
          const updateMetadata = (label: string) =>
            applySessionEntryLifecycleMutation({
              ...scope,
              skipMaintenance: true,
              upserts: [
                {
                  sessionKey: scope.sessionKey,
                  buildEntry: ({ currentEntry }) => ({ ...currentEntry!, label }),
                },
              ],
            });
          await updateMetadata("next turn");
          expect(actor.snapshot(authority)?.entry?.label).toBe("next turn");
          historyReads.mockClear();
          const warm = await hydration.read();
          expect(warm.snapshot.events).toMatchObject([
            ...events,
            ...metadata,
            { id: "next-question", message: { role: "user", content: "Next question" } },
            { id: "next-answer", message: { role: "assistant", content: "Next answer" } },
          ]);
          expect(historyReads).not.toHaveBeenCalled();

          const expectedState = buildSessionTranscriptTurnExpectedState(
            actor.snapshot(authority)!.entry!,
          );
          const recordAndAdopt = async (contributionCount: number) => {
            await expect(
              recordSessionParticipantInWorker(scope, {
                identity: { type: "agent", id: "helper" },
                sessionAgentId: scope.agentId,
                promptedAt: 10 + contributionCount,
              }),
            ).resolves.toBe(contributionCount === 1 ? "inserted" : "updated");
            const adopted = await actor.adoptRun(
              {
                commandId: `participant-${contributionCount}`,
                phaseId: "turn",
                sessionId: scope.sessionId,
                expectedState,
                lifecycle: {},
                runId: `participant-${contributionCount}`,
              },
              authority,
            );
            expect(adopted.kind).toBe("committed");
            expect(actor.snapshot(authority)?.participants).toEqual([
              {
                identity: { type: "agent", id: "helper" },
                contributionCount,
                firstPromptedAt: 11,
                lastPromptedAt: 10 + contributionCount,
              },
            ]);
          };
          for (const contributionCount of [1, 2]) {
            await recordAndAdopt(contributionCount);
            historyReads.mockClear();
            expect((await hydration.read()).snapshot.events).toEqual(warm.snapshot.events);
            expect(historyReads).not.toHaveBeenCalled();
          }

          const row = readTranscriptEventRows(fixture.database, scope.sessionId).find(
            (candidate) => JSON.parse(candidate.eventJson).id === answer.id,
          )!;
          const rewrittenAnswer = {
            ...answer,
            message: { role: "assistant", content: "Corrected answer" },
          };
          await expect(
            rewriteTranscriptEventRowsExact(scope, {
              expectedGeneration: warm.snapshot.version.generation,
              rows: [{ seq: row.seq, expectedEventJson: row.eventJson, event: rewrittenAnswer }],
            }),
          ).resolves.not.toBeNull();
          await updateMetadata("after rewrite");
          expect(actor.snapshot(authority)).toBeUndefined();
          await recordAndAdopt(3);
          historyReads.mockClear();
          const rewrittenAnchors = await readSessionTranscriptAnchorsAsync(scope, {
            entryIds: ["next-question"],
          });
          expect(rewrittenAnchors.anchors).toHaveLength(1);
          expect(rewrittenAnchors.anchors[0]).toMatchObject({ entryId: "next-question" });
          expect(rewrittenAnchors.anchors[0]?.generation).not.toBe(userAnchor.generation);
          expect(historyReads).toHaveBeenCalled();
          historyReads.mockClear();
          const rewrittenSummary = await readActivitySummarySource({ scope, assertCurrent() {} });
          expect(summaryFacts(rewrittenSummary)).toEqual(
            summaryFacts(readActivitySummaryBatch({ scope })),
          );
          expect(rewrittenSummary?.notes).toEqual([
            "user: Original question",
            "assistant: Corrected answer",
            "user: Next question",
            "assistant: Next answer",
          ]);
          expect(historyReads).toHaveBeenCalled();
          historyReads.mockClear();
          const refreshed = await hydration.read();
          expect(refreshed.snapshot.events).toContainEqual(rewrittenAnswer);
          expect(refreshed.snapshot.events).not.toContainEqual(answer);
          expect(historyReads).toHaveBeenCalled();

          await applySessionEntryLifecycleMutation({
            ...scope,
            skipMaintenance: true,
            upserts: [
              {
                sessionKey: scope.sessionKey,
                buildEntry: ({ currentEntry }) => ({ ...currentEntry!, label: "after reset" }),
                resetBoundary: {
                  context: "clear",
                  reason: "reset",
                  boundaryId: "reset-boundary",
                  cwd: "/synthetic",
                },
              },
            ],
          });
          expect(actor.snapshot(authority)).toBeUndefined();
          await actor.read(authority);
          historyReads.mockClear();
          const reset = await hydration.read();
          expect(reset.snapshot.events).toContainEqual(
            expect.objectContaining({ type: "reset", id: "reset-boundary", reason: "reset" }),
          );
          expect(historyReads).toHaveBeenCalled();
        },
      );
    } finally {
      historyReads.mockRestore();
      discoveryReads.mockRestore();
      await actor.release();
    }
  }));

it("slides durable context within its bounds and reloads only when an admission outlives resident coverage", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
    const fixture = createSessionCompoundWorkerFixture();
    const scope = { ...fixture.scope, env };
    const limits = { maxBytes: 4096, maxEvents: 3 };
    const header = { type: "session", id: scope.sessionId, version: 3, cwd: "/synthetic" };
    const events = [
      header,
      ...Array.from({ length: 5 }, (_, index) =>
        messageEvent(`old-${index}`, index === 0 ? null : `old-${index - 1}`, {
          role: index % 2 === 0 ? "assistant" : "user",
          content: `Old message ${index}`,
        }),
      ),
    ];
    await replaceTranscriptEvents(scope, events);
    const { actor, database } = await acquireActor(fixture, env);
    const historyReads = vi.spyOn(historyLane.pool, "run");
    try {
      await actor.read(authority);
      await withOwnedSessionTranscriptWrites(
        {
          sessionTarget: scope,
          sessionActor: { actor, database },
          withTranscriptWrite: async (write) => write(),
        },
        async () => {
          const { append, admit, read } = transcriptTurns(actor, scope, limits);
          const first = await admit("first-input", "First input");
          historyReads.mockClear();
          const cold = await read(first);
          expect(cold).toMatchObject({
            events: [header, ...events.slice(3)],
            totalEvents: 6,
            activeLeafEntryId: "old-4",
            truncated: true,
          });
          expect(historyReads).toHaveBeenCalled();
          await append("first-reply", "assistant", "First reply");
          const second = await admit("second-input", "Second input");
          await capturePersistedModelPromptProjection({
            admission: second,
            message: { role: "user", content: "Second input", timestamp: 10 },
            text: "Second input",
            assertCurrent() {},
            assertWritable() {},
            externalDispatch: false,
            onCommitted() {},
          });
          historyReads.mockClear();
          const fenced = await read(second);
          expect(fenced).toMatchObject({
            events: [
              header,
              expect.objectContaining({ id: "old-4" }),
              expect.objectContaining({ id: "first-input" }),
              expect.objectContaining({ id: "first-reply" }),
            ],
            totalEvents: 8,
            activeLeafEntryId: "first-reply",
          });
          expect(fenced).toHaveProperty(
            "parents",
            new Map([
              ["old-4", "old-3"],
              ["first-input", "old-4"],
              ["first-reply", "first-input"],
            ]),
          );
          const current = await read();
          expect(current).toMatchObject({
            events: [
              header,
              expect.objectContaining({ id: "first-input" }),
              expect.objectContaining({ id: "first-reply" }),
              expect.objectContaining({
                id: "second-input",
                message: expect.objectContaining({
                  __openclaw: { modelPromptProjection: { version: 1, text: "Second input" } },
                }),
              }),
            ],
            totalEvents: 8,
          });
          expect(historyReads).not.toHaveBeenCalled();

          const oversized = await admit("oversized-input", "x".repeat(8192));
          historyReads.mockClear();
          expect(await read(oversized)).toMatchObject({ events: current.events, totalEvents: 9 });
          expect(await read()).toMatchObject({ events: [header], totalEvents: 9, truncated: true });
          expect(historyReads).not.toHaveBeenCalled();
          await append("after-oversized", "assistant", "Visible reply after large input");

          const evicted = await admit("evicting-input", "y".repeat(600 * 1024));
          historyReads.mockClear();
          expect(await read()).toMatchObject({
            events: [header],
            totalEvents: 11,
            truncated: true,
          });
          expect(historyReads).not.toHaveBeenCalled();
          expect(await read(evicted)).toMatchObject({
            events: [header, expect.objectContaining({ id: "after-oversized" })],
            totalEvents: 11,
            activeLeafEntryId: "after-oversized",
          });
          expect(historyReads).toHaveBeenCalled();
        },
      );
    } finally {
      historyReads.mockRestore();
      await actor.release();
    }
  }));

const custom = (id: string, parentId: string, customType: string, data: unknown) => ({
  type: "custom",
  id,
  parentId,
  customType,
  data,
});
const summary = (type: "compaction" | "reset", id: string, parentId: string, kept: string) => ({
  type,
  id,
  parentId,
  firstKeptEntryId: kept,
  timestamp: "2026-10-12T00:00:00.000Z",
  ...(type === "compaction" && { summary: "Earlier work", tokensBefore: 100 }),
});

it.each([
  { name: "compacted", entry: summary("compaction", "special", "old-5", "old-3") },
  { name: "reset", entry: summary("reset", "special", "old-5", "old-4") },
  {
    name: "cache-marked",
    entry: custom("special", "old-5", "openclaw.cache-ttl", {
      timestamp: 5,
      provider: "synthetic",
      modelId: "first-model",
    }),
  },
  {
    name: "branched",
    entry: {
      type: "branch_summary",
      id: "special",
      parentId: "old-5",
      fromId: "old-5",
      summary: "Other branch",
      timestamp: "2026-10-12T00:00:00.000Z",
    },
  },
])("reads only new payloads of a $name history while its window slides", ({ entry }) =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
    const fixture = createSessionCompoundWorkerFixture();
    const scope = { ...fixture.scope, env };
    const limits = { maxBytes: 64 * 1024, maxEvents: 12 };
    const old = Array.from({ length: 6 }, (_, index) =>
      messageEvent(`old-${index}`, index === 0 ? "thinking" : `old-${index - 1}`, {
        role: index % 2 === 0 ? "user" : "assistant",
        content: `Old message ${index}`,
      }),
    );
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3, cwd: "/synthetic" },
      { type: "thinking_level_change", id: "thinking", parentId: null, thinkingLevel: "high" },
      ...old,
      entry,
      messageEvent("after-0", "special", { role: "user", content: "After" }),
      messageEvent("after-1", "after-0", { role: "assistant", content: "Answer" }),
    ]);
    const { actor, database } = await acquireActor(fixture, env);
    const historyReads = vi.spyOn(historyLane.pool, "run");
    const sentPayloads = async () => {
      const replies = await Promise.all(historyReads.mock.results.map((result) => result.value));
      historyReads.mockClear();
      return [...JSON.stringify(replies).matchAll(/"content":"([^"]*)"/g)].map((match) => match[1]);
    };
    try {
      await actor.read(authority);
      await withOwnedSessionTranscriptWrites(
        {
          sessionTarget: scope,
          sessionActor: { actor, database },
          withTranscriptWrite: async (write) => write(),
        },
        async () => {
          const { append, admit, read } = transcriptTurns(actor, scope, limits);
          await read(await admit("turn-0", "Question 0"));
          expect(await sentPayloads()).toContain("Answer");
          for (let index = 1; index < 8; index++) {
            await append(`reply-${index}`, "assistant", `Reply ${index}`);
            const question = `Question ${index}`;
            const admission = await admit(`turn-${index}`, question);
            await capturePersistedModelPromptProjection({
              admission,
              message: { role: "user", content: question, timestamp: 10 },
              text: question,
              assertCurrent() {},
              assertWritable() {},
              externalDispatch: false,
              onCommitted() {},
            });
            const fenced = await read(admission);
            expect((await sentPayloads()).length).toBeLessThanOrEqual(2);
            expect(fenced.events.at(-1)).toMatchObject({ id: `reply-${index}` });
            await read();
            historyReads.mockClear();
          }
          const rows = readTranscriptEventRows(fixture.database, scope.sessionId);
          const target = rows.find((row) => JSON.parse(row.eventJson).id === "reply-7")!;
          await rewriteTranscriptEventRowsExact(scope, {
            expectedGeneration: (await read()).version.generation,
            rows: [
              {
                seq: target.seq,
                expectedEventJson: target.eventJson,
                event: { ...JSON.parse(target.eventJson), marker: "changed elsewhere" },
              },
            ],
          });
          expect((await read()).events).toContainEqual(
            expect.objectContaining({ id: "reply-7", marker: "changed elsewhere" }),
          );
        },
      );
    } finally {
      historyReads.mockRestore();
      await actor.release();
    }
  }),
);

it("rereads an admitted turn from resident context when the target names the session-store locator", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
    const fixture = createSessionCompoundWorkerFixture();
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main", env });
    const scope = { ...fixture.scope, env, storePath };
    const limits = { maxBytes: 1024 * 1024, maxEvents: 100 };
    await replaceTranscriptEvents({ ...fixture.scope, env }, [
      { type: "session", id: scope.sessionId, version: 3, cwd: "/synthetic" },
      messageEvent("question", null, { role: "user", content: "Question" }),
    ]);
    const { actor, database } = await acquireActor(fixture, env);
    const historyReads = vi.spyOn(historyLane.pool, "run");
    try {
      await actor.read(authority);
      await withOwnedSessionTranscriptWrites(
        {
          sessionTarget: scope,
          sessionActor: { actor, database },
          withTranscriptWrite: async (write) => write(),
        },
        async () => {
          const input = await appendMessage(
            actor,
            scope,
            "input",
            { role: "user", content: "Input" },
            10,
          );
          assert(input.kind === "committed", "Expected a committed user append");
          const anchor = input.receipt.transcript.appendedMessages[0]?.anchor;
          assert(anchor, "User append omitted its committed anchor");
          const admission = { ...anchor, logicalTurnId: "input", role: "user" as const };
          const read = () =>
            runWithSessionTranscriptReadFence(admission, () =>
              prepareSessionTranscriptHydration(scope, limits).read(),
            );
          const cold = await read();
          expect(historyReads).toHaveBeenCalled();
          historyReads.mockClear();
          expect((await read()).snapshot).toEqual(cold.snapshot);
          expect(historyReads).not.toHaveBeenCalled();
        },
      );
    } finally {
      historyReads.mockRestore();
      await actor.release();
    }
  }));
