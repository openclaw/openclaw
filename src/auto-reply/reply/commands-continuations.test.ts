// Continuation (karmaterminal): /continuations cancel is the explicit "stop the search"
// (karmaterminal/openclaw#1271). Real command handler and real custody.
import { expect, it } from "vitest";
import {
  readCustodyRecordForTest,
  useContinuationCustodyTestState,
} from "../continuation/custody/custody.test-support.js";
import {
  consumePendingDelegates,
  enqueuePendingDelegate,
  markPendingDelegateSpawnAccepted,
} from "../continuation/delegate-store.js";
import { enqueuePendingWork } from "../continuation/work-store.test-support.js";
import { handleContinuationsCommand } from "./commands-continuations.js";
import { baseCommandTestConfig, buildCommandTestParams } from "./commands.test-harness.js";

useContinuationCustodyTestState();

const sessionKey = "agent:main:main";

async function electWork(reason: string): Promise<string> {
  const now = Date.now();
  const work = await enqueuePendingWork({
    sessionKey,
    hop: 1,
    delayMs: 60_000,
    electedAt: now,
    dueAt: now + 60_000,
    maxChainLength: 8,
    reason,
  });
  return work!.flowId!;
}

async function runCommand(body: string, owner = true) {
  const params = buildCommandTestParams(body, baseCommandTestConfig);
  params.command.senderIsOwner = owner;
  return (await handleContinuationsCommand(params, true))?.reply?.text ?? "";
}

it("cancels exactly the named records and replies with a receipt for each", async () => {
  const keep = await enqueuePendingDelegate(sessionKey, {
    task: "keep searching the east wing",
    delayMs: 60_000,
  });
  const stop = await enqueuePendingDelegate(sessionKey, {
    task: "search the winter annex",
    delayMs: 60_000,
  });
  const stopWork = await electWork("come back to the annex search");
  const keepWork = await electWork("come back to the east wing");
  const admitted = await enqueuePendingDelegate(sessionKey, { task: "already running" });
  const [claimed] = await consumePendingDelegates(sessionKey);
  expect(claimed?.flowId).toBe(admitted.recordId);
  expect(await markPendingDelegateSpawnAccepted(claimed!, "agent:main:subagent:running")).toBe(
    true,
  );
  const foreign = await enqueuePendingDelegate("agent:main:other", { task: "another session's" });

  const listing = await runCommand("/continuations");
  for (const recordId of [keep.recordId, stop.recordId, stopWork, keepWork]) {
    expect(listing).toContain(recordId);
  }
  expect(listing).not.toContain(admitted.recordId);
  expect(listing).not.toContain(foreign.recordId);

  const receipt = await runCommand(
    `/continuations cancel ${stop.recordId} ${stopWork} ${admitted.recordId} ${foreign.recordId}`,
  );

  expect(receipt.split("\n")).toEqual([
    "Continuation cancel receipt:",
    `• ${stop.recordId} · delegate · was queued → cancelled`,
    `• ${stopWork} · work · was queued → cancelled`,
    `• ${admitted.recordId} · delegate · was succeeded → handed-off (child agent:main:subagent:running)`,
    `• ${foreign.recordId} → not-found`,
  ]);
  expect(await readCustodyRecordForTest(stop.recordId)).toMatchObject({
    status: "cancelled",
    phase: "Cancelled by owner",
  });
  expect(await readCustodyRecordForTest(stopWork)).toMatchObject({ status: "cancelled" });
  for (const recordId of [keep.recordId, keepWork, foreign.recordId]) {
    expect(await readCustodyRecordForTest(recordId)).toMatchObject({ status: "queued" });
  }
  expect(await readCustodyRecordForTest(admitted.recordId)).toMatchObject({
    status: "succeeded",
  });
});

it("refuses cancel from a sender who is not the owner and ends nothing", async () => {
  const stop = await enqueuePendingDelegate(sessionKey, { task: "not yours to stop" });

  const reply = await runCommand(`/continuations cancel ${stop.recordId}`, false);

  expect(reply).toContain("owner-only");
  expect(await readCustodyRecordForTest(stop.recordId)).toMatchObject({ status: "queued" });
});

it("surfaces held unproven claims, held fold cohorts, and refused completions without exposing payloads", async () => {
  const { annotateContinuationFoldCohort, claimContinuationSpawnAttempt } =
    await import("../continuation/custody/custody-store.js");
  const { subagentRuns } =
    await import("../../agents/subagents/registry/subagent-registry-memory.js");

  const secretTask = "SECRET-HELD-CLAIM-PAYLOAD-8841";
  const secretResult = "SECRET-REFUSED-COMPLETION-PAYLOAD-9921";
  const heldClaim = await enqueuePendingDelegate(sessionKey, { task: secretTask });
  const claimed = await claimContinuationSpawnAttempt({
    recordId: heldClaim.recordId,
    ownerSessionKey: sessionKey,
    expectedRevision: heldClaim.revision,
    now: Date.now(),
  });
  expect(claimed.outcome).toBe("claimed");

  await annotateContinuationFoldCohort({
    cohortId: "continuation-fold-held-inspect-300",
    ownerSessionKey: sessionKey,
    amount: 300,
    records: [],
    now: Date.now(),
    initialState: "held",
    initialPayer: "requester-incarnation-unproven",
  });

  const refusedRunId = "refused-upgrade-run-inspect-1";
  subagentRuns.set(refusedRunId, {
    runId: refusedRunId,
    childSessionKey: "agent:main:subagent:refused-inspect-child",
    requesterSessionKey: sessionKey,
    requesterDisplayKey: sessionKey,
    task: "SECRET-REFUSED-TASK-7711",
    cleanup: "keep",
    createdAt: Date.now() - 1000,
    execution: { status: "terminal", startedAt: Date.now() - 1000, endedAt: Date.now() - 500 },
    delivery: { status: "discarded" },
    suppressCompletionDelivery: true,
    completion: { required: true, resultText: secretResult },
  });
  try {
    const listing = await runCommand("/continuations");
    expect(listing).toContain(heldClaim.recordId);
    expect(listing).toContain("held");
    expect(listing).toContain("continuation-fold-held-inspect-300");
    expect(listing).toContain("300");
    expect(listing).toContain(refusedRunId);
    expect(listing).not.toContain(secretTask);
    expect(listing).not.toContain(secretResult);
    expect(listing).not.toContain("SECRET-REFUSED-TASK-7711");
  } finally {
    subagentRuns.delete(refusedRunId);
  }
});

it("lists a running claim with stored occurrence as held without payload when current owner is unreadable", async () => {
  const { claimContinuationSpawnAttempt, annotateContinuationFoldCohort } =
    await import("../continuation/custody/custody-store.js");
  const secretTask = "SECRET-UNREADABLE-OWNER-TASK-5512";
  const row = await enqueuePendingDelegate(sessionKey, { task: secretTask });
  const claimed = await claimContinuationSpawnAttempt({
    recordId: row.recordId,
    ownerSessionKey: sessionKey,
    expectedRevision: row.revision,
    now: Date.now(),
    stateJson: JSON.stringify({
      ...JSON.parse(row.stateJson),
      claimedRequesterOccurrence: { sessionId: "orig-sess", lifecycleRevision: "orig-rev" },
    }),
  });
  expect(claimed.outcome).toBe("claimed");

  await annotateContinuationFoldCohort({
    cohortId: "continuation-fold-unknown-amt-inspect",
    ownerSessionKey: sessionKey,
    amount: 1,
    amountUnknown: true,
    records: [],
    now: Date.now(),
    initialState: "held",
    initialPayer: "requester-incarnation-unproven",
  });

  const listing = await runCommand("/continuations");
  expect(listing).toContain(row.recordId);
  expect(listing).toContain("Held recovery claims");
  expect(listing).not.toContain("Continuation elections (");
  expect(listing).not.toContain(secretTask);
  expect(listing).toContain("continuation-fold-unknown-amt-inspect");
  expect(listing).toContain("unknown amount");
});

it("does not report a spawn-interrupted delegate whose notice was already delivered as suppressed", async () => {
  const { updateContinuationRecords } = await import("../continuation/custody/custody-store.js");
  const row = await enqueuePendingDelegate(sessionKey, { task: "already delivered notice task" });
  const updated = await updateContinuationRecords(
    [
      {
        recordId: row.recordId,
        ownerSessionKey: sessionKey,
        expectedRevision: row.revision,
        patch: {
          status: "failed",
          phase: "Delegate spawn interrupted before admission could be proven",
          failureReason: "spawn-interrupted",
          terminalNoticePending: null,
        },
      },
    ],
    { now: Date.now() },
  );
  expect(updated.outcome).toBe("applied");

  const listing = await runCommand("/continuations");
  expect(listing).not.toContain(row.recordId);
  expect(listing).not.toContain("held: interrupted notice suppressed");
});
