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

async function runCommand(body: string, owner = true, senderId?: string) {
  const params = buildCommandTestParams(body, baseCommandTestConfig);
  params.command.senderIsOwner = owner;
  if (senderId !== undefined) {
    params.command.senderId = senderId;
  }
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

it("C13_item6_part5_adoptedWithoutReceipt_routes_through_canonical_claim_owner_and_blocks_before_ack", async () => {
  const { vi } = await import("vitest");
  const { openOpenClawAgentDatabase } = await import("../../state/openclaw-agent-db.js");
  const { runWithContinuationTurnContext } =
    await import("../../state/continuation-turn-context.js");
  const { settleManagedSystemEventsAfterTurnAdoption } =
    await import("./session-system-event-adoption.js");
  const db = openOpenClawAgentDatabase({ agentId: "main", env: process.env })
    .db as import("node:sqlite").DatabaseSync;
  const now = Date.now();

  // Seed fenced turn T_AWR_FENCED -> adoptedWithoutReceipt MUST refuse BEFORE delivery.acknowledge()!
  db.prepare(
    `INSERT INTO agent_delivery_adoptions(
      entry_id, root_entry_id, source_record_id, origin_summary_json,
      adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
      execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
      agent_id, session_key, owner_lineage_id, recovery_principal_id,
      authority_epoch, adopted_session_id, adopted_lifecycle_revision,
      adopted_recipient_epoch, dispatch_target_session_id,
      dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
      transcript_event_seq, dispatch_state, adopted_at, updated_at
    ) VALUES ('e_awr_f', 'r_awr', 'src-awr', '{}', 'T_AWR_FENCED', 'T_AWR_FENCED', 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-1', 'owner-A', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, 'uncertain', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO agent_fenced_turns(turn_run_id, agent_id, session_key, fenced_reason, fenced_at)
     VALUES ('T_AWR_FENCED', 'main', 'agent:main:main', 'restart_no_resume', ?)`,
  ).run(now);

  const ackSpy = vi.fn(async () => {});
  await expect(
    runWithContinuationTurnContext(
      { db, turnRunId: "T_AWR_FENCED", entryIds: ["e_awr_f"], rootEntryIds: ["r_awr"] },
      () =>
        settleManagedSystemEventsAfterTurnAdoption({
          deliveries: [{ id: "del-awr-1", adoptedWithoutReceipt: true, acknowledge: ackSpy }],
          persistedMessage: {},
        }),
    ),
  ).rejects.toThrow(/Continuation effect blocked/);
  expect(ackSpy).toHaveBeenCalledTimes(0);

  // Unblocked turn T_AWR_OK -> claims, acknowledges (1), and completes confirmed_succeeded!
  db.prepare(
    `INSERT INTO agent_delivery_adoptions(
      entry_id, root_entry_id, source_record_id, origin_summary_json,
      adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
      execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
      agent_id, session_key, owner_lineage_id, recovery_principal_id,
      authority_epoch, adopted_session_id, adopted_lifecycle_revision,
      adopted_recipient_epoch, dispatch_target_session_id,
      dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
      transcript_event_seq, dispatch_state, adopted_at, updated_at
    ) VALUES ('e_awr_ok', 'r_awr_ok', 'src-awr-ok', '{}', 'T_AWR_OK', 'T_AWR_OK', 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-1', 'owner-A', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, 'uncertain', ?, ?)`,
  ).run(now, now);
  await runWithContinuationTurnContext(
    { db, turnRunId: "T_AWR_OK", entryIds: ["e_awr_ok"], rootEntryIds: ["r_awr_ok"] },
    () =>
      settleManagedSystemEventsAfterTurnAdoption({
        deliveries: [{ id: "del-awr-2", adoptedWithoutReceipt: true, acknowledge: ackSpy }],
        persistedMessage: {},
      }),
  );
  expect(ackSpy).toHaveBeenCalledTimes(1);
  const op = db
    .prepare(
      `SELECT effect_outcome FROM agent_effect_operations WHERE turn_run_id = 'T_AWR_OK'`,
    )
    .get() as { effect_outcome: string };
  expect(op.effect_outcome).toBe("confirmed_succeeded");
});

it("C13_item7_non_owner_occupant_B_cannot_see_or_dispose_owner_A_pending_actions_and_missing_agentId_fails_closed", async () => {
  const { openOpenClawAgentDatabase } = await import("../../state/openclaw-agent-db.js");
  const { recordInterruptedObligationWithDimensions } =
    await import("../../state/continuation-lineage-adoption.js");
  const { claimContinuationEffectOperation, computeEffectPayloadDigest } =
    await import("../../state/continuation-effect-ledger.js");
  const { claimActiveContinuationEffect } =
    await import("../../state/continuation-turn-context.js");

  const db = openOpenClawAgentDatabase({ agentId: "main", env: process.env })
    .db as import("node:sqlite").DatabaseSync;
  const now = Date.now();

  // Seed owner-A's adoption, interrupted obligation, and blocked pending action
  db.prepare(
    `INSERT INTO agent_delivery_adoptions(
      entry_id, root_entry_id, source_record_id, origin_summary_json,
      adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
      execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
      agent_id, session_key, owner_lineage_id, recovery_principal_id,
      authority_epoch, adopted_session_id, adopted_lifecycle_revision,
      adopted_recipient_epoch, dispatch_target_session_id,
      dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
      transcript_event_seq, dispatch_state, adopted_at, updated_at
    ) VALUES ('e_i7_old', 'r_i7', 'src-i7-o', '{}', 'T_I7_OLD', 'T_I7_OLD', 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-A', 'owner-A', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, 'uncertain', ?, ?)`,
  ).run(now, now);
  claimContinuationEffectOperation(db, {
    opId: "op-i7-old",
    turnRunId: "T_I7_OLD",
    entryIds: ["e_i7_old"],
    rootEntryIds: ["r_i7"],
    effectKind: "tool",
    conflictScopeKey: "tool:deploy",
    payloadDigestSha256: computeEffectPayloadDigest({ x: 1 }),
    payloadJson: '{"x":1}',
    now,
  });
  recordInterruptedObligationWithDimensions(db, {
    entryId: "e_i7_old",
    sourceRecordId: "src-i7-o",
    originSummaryJson: "{}",
    turnRunId: "T_I7_OLD",
    agentId: "main",
    sessionKey: "agent:main:main",
    ownerLineageId: "lin-A",
    recoveryPrincipalId: "owner-A",
    authorityEpoch: 1,
    lastProvenStage: "dispatch_initiated",
    knownEffectsJson: "{}",
    dimensions: ["model_dispatch"],
    now,
  });
  db.prepare(
    `INSERT INTO agent_delivery_adoptions(
      entry_id, root_entry_id, source_record_id, origin_summary_json,
      adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
      execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
      agent_id, session_key, owner_lineage_id, recovery_principal_id,
      authority_epoch, adopted_session_id, adopted_lifecycle_revision,
      adopted_recipient_epoch, dispatch_target_session_id,
      dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
      transcript_event_seq, dispatch_state, adopted_at, updated_at
    ) VALUES ('e_i7_new', 'r_i7', 'src-i7-n', '{}', 'T_I7_NEW', 'T_I7_NEW', 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-A', 'owner-A', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, 'uncertain', ?, ?)`,
  ).run(now + 5, now + 5);
  const blocked = claimContinuationEffectOperation(db, {
    turnRunId: "T_I7_NEW",
    entryIds: ["e_i7_new"],
    rootEntryIds: ["r_i7"],
    effectKind: "tool",
    conflictScopeKey: "tool:deploy",
    payloadDigestSha256: computeEffectPayloadDigest({ x: 2 }),
    payloadJson: '{"x":2}',
    now: now + 6,
  });
  expect(blocked.admitted).toBe(false);
  const paId = !blocked.admitted ? blocked.pendingActionId! : "";
  expect(paId).toBeTruthy();

  // 1. Current occupant B (senderIsOwner=true, senderId="owner-B") MUST NOT see owner-A's pending action
  //    AND MUST be refused on /continuations re-elect & dispose-op!
  const listForB = await runCommand("/continuations", true, "owner-B");
  expect(listForB).not.toContain(paId);
  await expect(runCommand("/continuations re-elect e_i7_old", true, "owner-B")).rejects.toThrow(
    /Unauthorized/,
  );

  // 2. Historical owner-A (even with senderIsOwner=false after handover!) CAN see A's pending action AND re-elect!
  const listForA = await runCommand("/continuations", false, "owner-A");
  expect(listForA).toContain(paId);
  const reelectByA = await runCommand("/continuations re-elect e_i7_old", false, "owner-A");
  expect(reelectByA).toContain("re_elected");

  // 3. Recovery route with mirror=undefined (no agentId) and a live adopted entry MUST fail closed!
  expect(() =>
    claimActiveContinuationEffect({
      effectKind: "channel_egress",
      conflictScopeKey: "queue-recovery:telegram:chat-1",
      payload: { text: "recover without agentId" },
      routeHint: { sessionKey: "agent:main:main" },
    }),
  ).toThrow(/missing_continuation_context/);
});
