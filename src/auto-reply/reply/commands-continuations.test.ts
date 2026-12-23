// Continuation (karmaterminal): /continuations cancel is the explicit "stop the search"
// (karmaterminal/openclaw#1271). Real command handler and real custody.
import { expect, it, onTestFinished, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { assignSessionOwner, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { captureSessionRecipientAuthority } from "../../config/sessions/session-sharing-store.async.js";
import { approveHeldNotice } from "../../gateway/held-notice-approval.js";
import { QuestionManager } from "../../gateway/question-manager.js";
import { createDirectChatContext } from "../../gateway/server-chat.agent-events.test-helpers.js";
import { createQuestionHandlers } from "../../gateway/server-methods/question.js";
import { createSecretStoreWriteService } from "../../gateway/server-methods/secrets.js";
import type { GatewayClient, RespondFn } from "../../gateway/server-methods/types.js";
import { createOperatorClient } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { recoverPendingProducedSessionDeliveries } from "../../gateway/server-restart-sentinel.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import {
  enqueueSessionDelivery,
  loadPendingSessionDeliveries,
} from "../../infra/session-delivery-queue-storage.js";
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "../../state/openclaw-state-worker-store.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { bindCommandOwnerAuthority } from "../command-owner-authority.js";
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

async function heldFixture() {
  const queueContext = captureOpenClawStateWorkerContext();
  const destination = "agent:main:reviewed";
  await replaceSessionEntry(
    { agentId: "main", sessionKey: destination },
    { sessionId: "reviewed", lifecycleRevision: "r1", updatedAt: 1 },
  );
  const owner = { type: "human" as const, id: "receiver" };
  assignSessionOwner({ agentId: "main", sessionKey: destination }, { owner, assignedBy: owner });
  const content = "private interruption";
  const enqueue = (label: string) =>
    enqueueSessionDelivery(
      {
        kind: "systemEvent",
        sessionKey,
        text: content,
        awaitPromptAdoption: true,
        idempotencyKey: `continuation-spawn-interrupted:queue-entry:${label}`,
      },
      queueContext,
    );
  const [first, second] = await Promise.all([enqueue("first"), enqueue("second")]);
  const db = openOpenClawStateDatabase().db;
  const unrecognized = db
    .prepare(
      `UPDATE delivery_queue_entries SET entry_json = json_set(entry_json, '$.recipientAuthority', json(?))
     WHERE queue_name = 'session' AND id = ? RETURNING entry_json`,
    )
    .get(JSON.stringify({ state: "unrecognized" }), second);
  expect(typeof unrecognized?.entry_json).toBe("string");
  const recover = () =>
    recoverPendingProducedSessionDeliveries({
      deps: {} as never,
      queueContext,
      log: { info() {}, warn() {}, error() {} },
    });
  await expect(recover()).resolves.toMatchObject({ held: 2, recovered: 0 });
  return {
    queueContext,
    destination,
    owner,
    content,
    first,
    second,
    db,
    unrecognized,
    ...heldCommandHarness(),
  };
}

function heldCommandHarness() {
  const scheduler = createTestGatewayScheduler();
  const manager = new QuestionManager(scheduler);
  onTestFinished(async () => {
    manager.close();
    await manager.drain();
    await scheduler.stop();
  });
  const broadcast = vi.fn();
  const gateway = createDirectChatContext({
    questionManager: manager,
    broadcast,
    getRuntimeConfig: () => baseCommandTestConfig,
  });
  const handlers = createQuestionHandlers(
    manager,
    createSecretStoreWriteService({ reloadSecrets: async () => ({ warningCount: 0 }) }),
    scheduler,
  );
  const reviewer = createOperatorClient({ profileId: "reviewer", scopes: ["operator.admin"] });
  const questionRpc = async (
    method: "question.get" | "question.resolve",
    params: Record<string, unknown>,
    client: GatewayClient,
  ) => {
    const respond = vi.fn<RespondFn>();
    await handlers[method]!({
      context: gateway,
      req: { type: "req", id: "held-question", method, params },
      params,
      client,
      respond,
      isWebchatConnect: () => false,
    });
    return respond.mock.calls[0]?.[0];
  };
  const answer = (id: string, label: string, client = reviewer) =>
    questionRpc("question.resolve", { id, answers: { answers: { held_notice: [label] } } }, client);
  let current = true;
  async function command(body: string, scopes: string[], connected = true) {
    const params = buildCommandTestParams(`/continuations ${body}`, baseCommandTestConfig);
    params.command.senderIsOwner = true;
    bindCommandOwnerAuthority(params.ctx, {
      isCurrent: () => current,
      operatorAuthority: createTestOperatorAuthority({ profileId: "reviewer", scopes }),
    });
    return (
      (
        await withPluginRuntimeGatewayContextResolver(
          () => (connected ? gateway : undefined),
          () => handleContinuationsCommand(params, true),
        )
      )?.reply?.text ?? ""
    );
  }
  const waitQuestion = async (prior: Set<string>) =>
    vi.waitFor(
      () => {
        const question = manager.list().find((q) => !prior.has(q.id) && q.status === "pending");
        if (!question) {
          throw new Error("Awaiting the scoped approval.");
        }
        return question;
      },
      { timeout: 8000 },
    );
  const begin = async (body: string) => {
    const prior = new Set(manager.list().map((q) => q.id));
    const pending = command(body, ["operator.admin"]);
    const question = await waitQuestion(prior);
    return { pending, question, prior };
  };
  return {
    manager,
    gateway,
    reviewer,
    answer,
    questionRpc,
    command,
    begin,
    waitQuestion,
    setCurrent: (value: boolean) => {
      current = value;
    },
  };
}

it("confines human approval to its original item, action and audience while authority remains current", async () => {
  const {
    first,
    second,
    destination,
    content,
    db,
    queueContext,
    gateway,
    reviewer,
    manager,
    waitQuestion,
    command,
    answer,
  } = await heldFixture();
  for (const body of [
    "held",
    "drain",
    `audit ${first}`,
    `inspect ${first}`,
    `release ${first} ${destination}`,
    `drop ${first}`,
  ]) {
    expect(await command(body, ["operator.write"])).toContain("administrator is required");
  }
  const admin = ["operator.admin"];
  expect(await command(`drop ${second}`, admin, false)).toContain("requires confirmation");
  expect(await command("drain", admin)).toContain("2 held");
  const list = await command("held", admin);
  expect(list).toContain(first);
  expect(list).toContain(second);
  expect(list).not.toContain(content);
  expect(await command(`inspect ${first}`, admin)).not.toContain(content);
  expect(await command(`release ${first}`, admin)).toContain("destination");
  const audience = await captureSessionRecipientAuthority(
    { agentId: "main", sessionKey: destination },
    { includeNoticeTarget: true },
  );
  const intended = {
    id: first,
    sourceSessionKey: sessionKey,
    actor: "reviewer",
    action: "release" as const,
    destination: audience,
  };
  const digest = sha256Hex(
    String(
      db
        .prepare(
          "SELECT entry_json FROM delivery_queue_entries WHERE queue_name='session' AND id=?",
        )
        .get(first)?.entry_json,
    ),
  );
  const getGrant = async () => {
    const beforeGrant = new Set(manager.list().map((q) => q.id));
    const granting = approveHeldNotice({
      command: intended,
      digest,
      databasePath: queueContext.admission.databasePath,
      agentId: "main",
      gateway,
      assertCurrent: queueContext.admission.assertCurrent,
    });
    const scoped = await waitQuestion(beforeGrant);
    expect(await answer(scoped.id, "Approve once")).toBe(true);
    const grant = await granting;
    if (!grant) {
      throw new Error("Expected an independently approved grant");
    }
    return grant;
  };
  const grant = await getGrant();
  for (const changed of [
    { ...intended, id: second },
    { id: first, sourceSessionKey: sessionKey, actor: "reviewer", action: "drop" as const },
    { ...intended, destination: { ...audience, epoch: "00000000-0000-4000-8000-000000000001" } },
  ]) {
    await expect(
      runOpenClawStateWorkerOperation(
        queueContext,
        (scope) =>
          scope.execute({
            type: "sessionDelivery.decideHeld",
            input: changed,
          }),
        grant,
      ),
    ).rejects.toThrow("does not authorize");
  }
  reviewer.invalidated = true;
  await expect(
    runOpenClawStateWorkerOperation(
      queueContext,
      (scope) =>
        scope.execute({
          type: "sessionDelivery.decideHeld",
          input: intended,
        }),
      grant,
    ),
  ).rejects.toThrow();
  reviewer.invalidated = false;
  await expect(
    runOpenClawStateWorkerOperation(
      queueContext,
      (scope) =>
        scope.execute({
          type: "sessionDelivery.decideHeld",
          input: intended,
        }),
      grant,
    ),
  ).rejects.toThrow();
  expect(await command("drain", admin)).toContain("2 held");
  const fresh = await getGrant();
  const submit = () =>
    runOpenClawStateWorkerOperation(
      queueContext,
      (scope) =>
        scope.execute({
          type: "sessionDelivery.decideHeld",
          input: intended,
        }),
      fresh,
    );
  const firstDecision = await submit();
  if (firstDecision.status !== "decided") {
    throw new Error("Expected an atomic disposition");
  }
  await expect(submit()).resolves.toEqual({
    status: "already_decided",
    decision: firstDecision.decision,
  });
  expect(await loadPendingSessionDeliveries(queueContext)).toHaveLength(1);
});

it("requires an admitted admin and records one item- and destination-specific decision per held notice", async () => {
  const {
    first,
    second,
    destination,
    owner,
    content,
    unrecognized,
    manager,
    waitQuestion,
    command,
    begin,
    answer,
    questionRpc,
    setCurrent,
  } = await heldFixture();
  let db = openOpenClawStateDatabase().db;
  const admin = ["operator.admin"];
  const review = await begin(`release ${first} ${destination}`);
  const prompt = review.question.questions[0]?.question;
  expect(prompt).toContain(first);
  expect(prompt).toContain(`Action: release`);
  expect(prompt).toContain(`Destination: ${JSON.stringify(destination)}`);
  expect(prompt).toContain(`Audience: ${JSON.stringify(owner)}`);
  expect(
    await answer(
      review.question.id,
      "Approve once",
      createOperatorClient({ profileId: "other", scopes: admin }),
    ),
  ).toBe(false);
  expect(
    await answer(
      review.question.id,
      "Approve once",
      createOperatorClient({ profileId: "reviewer", scopes: ["operator.write"] }),
    ),
  ).toBe(false);
  expect(await answer(review.question.id, "Approve once")).toBe(true);
  expect(await review.pending).toContain("decision recorded");
  expect(await command(`release ${first} ${destination}`, admin)).toContain("already has");
  expect(await command(`drop ${first}`, admin)).toContain("already has");
  const audit = await begin(`audit ${second}`);
  expect(await answer(audit.question.id, "Approve once")).toBe(true);
  audit.prior.add(audit.question.id);
  const receipt = await waitQuestion(audit.prior);
  expect(receipt.sessionKey).toBeUndefined();
  expect(receipt.questions[0]?.question).toContain(sha256Hex(String(unrecognized?.entry_json)));
  expect(receipt.questions[0]?.question).not.toContain(sessionKey);
  expect(receipt.questions[0]?.question).not.toContain(content);
  expect(
    await questionRpc(
      "question.get",
      { id: receipt.id },
      createOperatorClient({ profileId: "other", scopes: admin }),
    ),
  ).toBe(false);
  expect(
    await questionRpc(
      "question.get",
      { id: receipt.id },
      createOperatorClient({ profileId: "reviewer", scopes: ["operator.write"] }),
    ),
  ).toBe(false);
  expect(await answer(receipt.id, "Done")).toBe(true);
  expect(await audit.pending).not.toContain(sha256Hex(String(unrecognized?.entry_json)));
  expect(await command("drain", admin)).toContain("1 held");
  const tamper = await begin(`drop ${second}`);
  db.prepare(
    "UPDATE delivery_queue_entries SET entry_json=entry_json || ' ' WHERE queue_name='session' AND id=?",
  ).run(second);
  expect(await answer(tamper.question.id, "Approve once")).toBe(true);
  expect(await tamper.pending).toContain("changed since approval");
  db.prepare(
    "UPDATE delivery_queue_entries SET entry_json=? WHERE queue_name='session' AND id=?",
  ).run(String(unrecognized?.entry_json), second);
  const revoked = await begin(`drop ${second}`);
  setCurrent(false);
  expect(await answer(revoked.question.id, "Approve once")).toBe(false);
  setCurrent(true);
  if (manager.get(revoked.question.id)?.status === "pending") {
    manager.cancel(revoked.question.id, "test-cancel");
  }
  await Promise.allSettled([revoked.pending]);
  expect(await command("drain", admin)).toContain("1 held");
  const drop = await begin(`drop ${second}`);
  expect(await answer(drop.question.id, "Approve once")).toBe(true);
  expect(await drop.pending).toContain("decision recorded");
  await closeOpenClawStateDatabaseAsync();
  db = openOpenClawStateDatabase().db;
  expect(await command(`drop ${second}`, admin)).toContain("already has");
  expect(await command(`release ${second} ${destination}`, admin)).toContain("already has");
  expect(await loadPendingSessionDeliveries(captureOpenClawStateWorkerContext())).toMatchObject([
    {
      sessionKey: destination,
      text: content,
      recipientAuthority: { noticeTarget: { ownerId: owner.id, sessionKey: destination } },
    },
  ]);
  for (const [id, action] of [
    [first, "release"],
    [second, "drop"],
  ] as const) {
    const row = db
      .prepare(
        "SELECT entry_json FROM delivery_queue_entries WHERE queue_name='session' AND id=? AND status='notice_disposed'",
      )
      .get(id);
    const audited = JSON.parse(String(row?.entry_json));
    expect(audited.decision).toMatchObject({
      entryId: id,
      action,
      role: "operator.admin",
      actor: "reviewer",
      approvalId: action === "drop" ? drop.question.id : review.question.id,
      originalSha256: sha256Hex(audited.originalEntryJson),
    });
    expect(JSON.parse(audited.originalEntryJson)).toMatchObject({ id, sessionKey, text: content });
    if (id === second) {
      expect(audited.originalEntryJson).toBe(unrecognized?.entry_json);
    }
    expect(await command(`inspect ${id}`, admin)).not.toContain(content);
  }
  const disposedAudit = await begin(`audit ${second}`);
  expect(await answer(disposedAudit.question.id, "Approve once")).toBe(true);
  disposedAudit.prior.add(disposedAudit.question.id);
  const archived = await waitQuestion(disposedAudit.prior);
  expect(archived.questions[0]?.question).toContain("ADMIN drop");
  expect(archived.questions[0]?.question).toContain(sha256Hex(String(unrecognized?.entry_json)));
  expect(await answer(archived.id, "Done")).toBe(true);
  await disposedAudit.pending;
  db.prepare(
    "UPDATE delivery_queue_entries SET entry_json=json_set(entry_json,'$.originalEntryJson','{}') WHERE queue_name='session' AND id=?",
  ).run(second);
  const corrupt = await begin(`audit ${second}`);
  expect(await answer(corrupt.question.id, "Approve once")).toBe(true);
  expect(await corrupt.pending).toContain("No verified integrity receipt");
});

it("transfers one unproved record into attended custody before the drain can clear", async () => {
  const { command, begin, answer } = heldCommandHarness();
  const { getDelegateRecord, updateDelegateRecord } =
    await import("../continuation/delegate-flow-store.js");
  const { recoverPendingContinuationDelegates } =
    await import("../continuation/delegate-dispatch-recovery.js");
  const task = "private record-backed obligation";
  const elected = await enqueuePendingDelegate(sessionKey, { task });
  const current = await getDelegateRecord(elected.recordId);
  if (!current) {
    throw new Error("Missing delegate election");
  }
  expect(
    (
      await updateDelegateRecord({
        record: current,
        changes: { claimedRequesterOccurrence: null, persistedChainState: null },
        patch: {
          status: "failed",
          failureReason: "spawn-interrupted",
          terminalNoticePending: "delegate-spawn-interrupted",
        },
      })
    ).applied,
  ).toBe(true);
  const admin = ["operator.admin"];
  expect(await command("drain", admin)).toContain("1 unpublished");
  await recoverPendingContinuationDelegates();
  await recoverPendingContinuationDelegates();
  const id = sha256Hex(`continuation-spawn-interrupted:record:${elected.recordId}`);
  const listing = await command("held", admin);
  expect(listing).toContain(id);
  expect(listing).not.toContain(task);
  expect(await command("drain", admin)).toContain("0 pending, 1 held, 0 unpublished");
  expect(await command(`inspect ${id}`, admin)).not.toContain(task);
  const cancel = await begin(`drop ${id}`);
  expect(await answer(cancel.question.id, "Approve once")).toBe(true);
  expect(await cancel.pending).toContain("decision recorded");
  expect(await command("drain", admin)).toContain("drain clear");
});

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
    await import("../../state/continuation-turn-context-store.js");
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
    .prepare(`SELECT effect_outcome FROM agent_effect_operations WHERE turn_run_id = 'T_AWR_OK'`)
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
