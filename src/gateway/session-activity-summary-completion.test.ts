import { expect, it } from "vitest";
import { beginActivitySummaryCompletion } from "../config/sessions/activity-summary-completion.js";
import { ACTIVITY_SUMMARY_FORMAT_REVISION } from "../config/sessions/activity-summary.js";
import type { SessionActorHotState } from "../config/sessions/session-actor-contract.js";
import type { TranscriptTurnAdmission } from "../config/sessions/transcript-entry-anchor.js";

it("binds accepted first turns and compaction successors while retaining omission provenance", async () => {
  const storePath = "/recap/agent.sqlite";
  const sessionKey = "agent:main:recap";
  const initial: SessionActorHotState = {
    target: {
      sessionKey,
      database: { kind: "file", physicalIdentity: "recap", nativeLocation: storePath },
    },
    version: { epoch: "recap", sequence: 1 },
    writeToken: "committed",
    dependencySessionIds: [],
    entry: {
      sessionId: "before",
      lifecycleRevision: "lifecycle",
      activeWriterRunId: "writer",
      updatedAt: 1,
    },
    hasBoard: false,
    participants: [],
    members: [],
    pendingInputs: [],
    completionKeys: [],
    transcript: {
      watermark: { generation: null, maxSeq: 3 },
      version: { generation: null, rawSeq: 3, updatedAt: 1 },
      anchorsState: "resident",
      anchors: [],
      idempotency: [],
      modelContext: { kind: "resident", entries: [] },
    },
  };
  const snapshot = (
    sessionId = initial.entry!.sessionId,
    generation: string | null = null,
  ): SessionActorHotState => ({
    ...initial,
    entry: { ...initial.entry!, sessionId },
    transcript: {
      ...initial.transcript,
      watermark: { generation, maxSeq: 4 },
      projection: {
        cold: false,
        generation: generation ?? undefined,
        updatedAt: 1,
        hasUnclassified: false,
        latestIndexedReset: null,
        hasUnindexedPrefix: false,
        latestSeq: 4,
        state: {
          activeEventCount: 2,
          activeMessageCount: 2,
          indexedSeq: 4,
          leafEventId: "answer",
          needsRebuild: false,
        },
      },
    },
  });
  const prepare = (omittedContent = false) => {
    const completion = beginActivitySummaryCompletion({
      entry: initial.entry!,
      generation: null,
      totalMessages: 3,
      leafEntryId: "before-answer",
      assertCurrent() {},
      storePath,
      sessionKey,
      omittedContent,
      context: [],
    });
    completion.offer("The earlier repair remains verified. Approval is pending.");
    return completion;
  };
  const next = snapshot("accepted-successor", "compacted-generation");
  const fact = {
    kind: "durable" as const,
    count: 1,
    hostCompactionCommitted: true,
    target: {
      agentId: "main",
      storePath,
      sessionKey,
      sessionId: next.entry!.sessionId,
      lifecycleRevision: next.entry!.lifecycleRevision,
      activeWriterRunId: next.entry!.activeWriterRunId,
    },
    admissionTransitions: [
      {
        previous: {
          sessionId: initial.entry!.sessionId,
          lifecycleRevision: initial.entry!.lifecycleRevision,
        },
        current: {
          sessionId: next.entry!.sessionId,
          lifecycleRevision: next.entry!.lifecycleRevision,
        },
      },
    ],
  };
  expect(await prepare().take(next)).toBeUndefined();
  expect(await prepare().take(next, [{ ...fact, hostCompactionCommitted: false }])).toBeUndefined();
  expect(await prepare().take(next, [{ ...fact, admissionTransitions: [] }])).toBeUndefined();
  expect(
    await prepare().take(next, [
      { ...fact, target: { ...fact.target, activeWriterRunId: "unrelated-writer" } },
    ]),
  ).toBeUndefined();
  expect(
    await prepare().take(next, [
      { ...fact, target: { ...fact.target, storePath: "/different-store" } },
    ]),
  ).toBeUndefined();
  expect(await prepare().take(next, [fact])).toMatchObject({
    sessionId: "accepted-successor",
    generation: "compacted-generation",
    omittedContent: false,
    coveredMessages: 2,
  });
  expect(await prepare(true).take(next, [fact])).toMatchObject({ omittedContent: true });
  const retained = beginActivitySummaryCompletion({
    entry: initial.entry!,
    generation: null,
    totalMessages: 3,
    leafEntryId: "before-answer",
    assertCurrent() {},
    storePath,
    sessionKey,
    omittedContent: false,
    context: [],
    previous: {
      version: 1,
      formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
      text: "Earlier verified outcome.",
      updatedAt: 1,
      sessionId: initial.entry!.sessionId,
      lifecycleRevision: initial.entry!.lifecycleRevision,
      generation: null,
      maxSeq: 3,
      leafEntryId: "old-answer",
      coveredMessages: 3,
      totalMessages: 3,
      omittedContent: false,
    },
  });
  expect(await retained.take(next, [fact])).toMatchObject({
    text: "Earlier verified outcome.",
    sessionId: "accepted-successor",
    coveredMessages: 0,
    totalMessages: 2,
    omittedContent: false,
  });
  const reset = { ...next, entry: { ...next.entry!, lifecycleRevision: "unrelated-reset" } };
  expect(await prepare().take(reset, [fact])).toBeUndefined();
  const admission: TranscriptTurnAdmission = {
    agentId: "main",
    sessionId: initial.entry!.sessionId,
    sessionKey,
    storePath,
    generation: "initial-generation",
    entryId: "original-input",
    rawSeq: 1,
    effectiveParentId: null,
    activeMessagePosition: 0,
    logicalTurnId: "first-turn",
    role: "user",
  };
  const initialCompletion = (receipt: TranscriptTurnAdmission | undefined) => {
    const completion = beginActivitySummaryCompletion({
      entry: initial.entry!,
      generation: null,
      totalMessages: 0,
      leafEntryId: null,
      assertCurrent() {},
      storePath: "/recap/sessions.json",
      sessionKey,
      omittedContent: false,
      context: [],
      initialTranscriptPath: storePath,
      readInitialAdmission: () => receipt,
    });
    completion.offer("Completed the first requested repair. Approval is pending.");
    return completion;
  };
  const firstTurn = snapshot(initial.entry!.sessionId, admission.generation);
  expect(await initialCompletion(admission).take(firstTurn)).toMatchObject({
    sessionId: initial.entry!.sessionId,
    generation: admission.generation,
  });
  for (const receipt of [
    undefined,
    { ...admission, sessionId: "other-session" },
    { ...admission, sessionKey: "agent:main:other" },
    { ...admission, storePath: "/other/agent.sqlite" },
    { ...admission, generation: "rewritten-generation" },
  ]) {
    expect(await initialCompletion(receipt).take(firstTurn)).toBeUndefined();
  }
  expect(
    await initialCompletion(admission).take(
      snapshot(initial.entry!.sessionId, "rewound-generation"),
    ),
  ).toBeUndefined();
});
