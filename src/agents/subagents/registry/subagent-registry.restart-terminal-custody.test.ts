// Continuation (karmaterminal): restart custody for accepted delegates, on upstream #185730's
// restart semantics (🌊's ruling, karmaterminal/openclaw-bootstrap#1727) and upstream #201544's
// graceful-shutdown completion (🌊's ruling on #201544, openclaw/openclaw#129388). A continuation
// delegate hands custody to its `subagent_runs` row at admission (RFC
// docs/design/continue-work-signal-v2.md §5.4.4), so that row is the per-child custody receipt.
// 1. A graceful shutdown stops an accepted delegate with an error outcome its requester is still
//    owed. After startup the requester receives that one outcome; it is never a success return.
// 2. A delegate row the previous Gateway lifecycle left running has no execution owner; the
//    next activation settles it to an explicit interrupted outcome. It is never relaunched and
//    carries no completion text. That interruption is its one outcome: the requester receives
//    it after startup through the delegate's return mode, after a crash as after a graceful stop.
// 3. The root's generic resume input and a delegate's own outcome describe different facts: the
//    resume input names no child and claims no child completion. Every accepted delegate is
//    accounted for once, by its own outcome, and no child gets a second outcome.
// 4. Terminal custody is in the durable run row (internal evidence): terminal, the restart
//    interruption as its error outcome, its delivery still pending. The parent sees the child
//    ended through its `subagents` list and its next turn's runtime facts, and the interruption
//    itself only in the completion message. `agents_wait` refuses the parent's own announcing
//    children (they report back as completion messages); it is not an inspection of the row.
//    Upstream #215501 removed the `subagents` wait snapshot that showed the interruption to the
//    parent before delivery; if pre-delivery parent inspection is ever required, that is separate
//    product work, not something these cases prove.
// 5. A crash is pinned apart from a graceful stop: no root resume input, no graceful-stop wording,
//    and exactly one interrupted outcome for each delegate the crashed process ran, through its
//    return mode. Upstream #200807's restart sweeper fails a plain sibling but never adds a second
//    outcome for the delegate.
// 6. A restart the delegate's work survives settles nothing early: a delegate the new lifecycle
//    runs, or one parked in `sessions_yield`, gets no outcome and no terminal settlement.
// 7. A delegate whose child session entry is missing has no spawn lineage to follow (🌊's ruling
//    on upstream #201970's root walk): no root is inferred or resumed for it. While its row still
//    binds its requester, its one outcome says "lineage missing; election outcome unknown", once,
//    through its return mode. Without that binding it is recorded unresolved and its outcome
//    suspended-unbound (🌊's T1), not closed: no notice and no delivery attempt or retry. It is
//    owed to no session, so a later session at the recorded requester key gets no runtime fact,
//    pending descendant, reset retention or maintenance protection from it. The fork's seven-day
//    retention keeps it inspectable, then the sweeper discards it quietly and idempotently.
//    Only an existing terminal policy, its requester's election to stop it, closes it as
//    intentional non-delivery.
// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { childOutcomeText, gracefulStopStatus, parent, recordRequesterMessages, resolveGateway, restartInterruptedStatus, useRestartCustodyWorld } from "./subagent-registry.restart-custody.test-support.js";
import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { resolveContinuationResetRetentions } from "../../../auto-reply/continuation/session-reset-retention-resolve.js";
import { enqueueContinuationReturnDeliveries } from "../../../auto-reply/continuation/targeting.js";
import { getRuntimeConfig } from "../../../config/config.js";
import {
  loadExactSessionEntry,
  loadTranscriptEvents,
  patchSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { prepareSessionMaintenancePreservation } from "../../../config/sessions/store-maintenance-preserve.js";
import { buildGatewayRestartResumeText } from "../../../gateway/session-restart-resume-prompt.js";
import {
  getAgentEventLifecycleGeneration,
  rotateAgentEventLifecycleGeneration,
} from "../../../infra/agent-events.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../../../infra/agent-run-registry.js";
import { loadPendingSessionDeliveries } from "../../../infra/session-delivery-queue-storage.js";
import { sqliteWorkerOwnerProbe } from "../../../infra/sqlite-worker-owner-probe.test-support.js";
import { resolveSystemEventQueueKey } from "../../../infra/system-event-ownership.js";
import { peekSystemEventEntries } from "../../../infra/system-events.js";
import { formatContinuationChildRunId } from "../../../shared/continuation-run-key.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import { buildRuntimeFactsContext } from "../../runtime-facts-prompt.js";
import { deriveContinuationDelegateChildSessionKey } from "../../subagent-continuation-ids.js";
import { createAgentsWaitTool } from "../../tools/agents-wait-tool.js";
import { createSubagentsTool } from "../../tools/subagents-tool.js";
import { resolveSubagentSessionAttachmentRootDir } from "../subagent-attachment-paths.js";
import {
  markContinuationRunsRetainedByReset,
  settleContinuationResetRetentions,
} from "./subagent-continuation-reset-retention.js";
import { runSubagentStateWorkerOperation } from "./subagent-control.test-support.js";
import { subagentWorkerOutcomeStatus } from "./subagent-lifecycle-events.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import "./subagent-registry-maintenance.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import { writeSubagentSessionEntry } from "./subagent-registry.persistence.test-support.js";
import {
  activateSubagentRegistry,
  countPendingDescendantRuns,
  isSubagentRunLive,
  listUnsettledRequesterChildren,
  testing,
} from "./subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

const UNBOUND_SUSPENDED_RETENTION_MS = 7 * 24 * 60 * 60_000;

const {
  fixture,
  addRunningChild,
  shutDownGracefully,
  restartGateway,
  removeChildSession,
  writeParentSession,
  resumeRoots,
} = useRestartCustodyWorld();

function expectInterrupted(row: SubagentRunRecord | undefined) {
  expect(row?.execution).toMatchObject({
    status: "terminal",
    endedAt: expect.any(Number),
    outcome: { status: "error", error: expect.stringContaining("interrupted") },
  });
  expect(row?.endedReason).toBe("subagent-error");
  expect(row?.completion).toMatchObject({ required: true, resultText: null });
}

/**
 * Upstream #207713's restart-settle error for a plain (non-delegate) child. Its owner,
 * subagent-registry-sweep-settle.ts, keeps the constant module-private, so upstream's own tests
 * (subagent-registry-sweep-settle.restart.test.ts, session-restart-resume-custody.test.ts) restate
 * it verbatim; this does the same.
 */
const SWEEPER_RESTART_INTERRUPTED_ERROR =
  "The Gateway restarted without confirming this subagent's result. Remote work may still be running or may have finished. Check the original worker and its saved work before retrying.";

/** Upstream #201544: the shutdown's error outcome, owed to the requester. */
function expectGracefullyStopped(row: SubagentRunRecord | undefined) {
  expect(row?.execution).toMatchObject({
    status: "terminal",
    outcome: { status: "error", error: "Gateway stopped" },
  });
  expect(row?.endedReason).toBe("subagent-error");
  expect(row?.completion).toMatchObject({ required: true, resultText: null });
}

/**
 * Two separate facts, neither a parent-visible view of the outcome before delivery (upstream
 * #215501 removed the `subagents` wait snapshot that was one; restoring such a view would be
 * separate product work):
 * - `agents_wait` refuses these runs as the session's own announcing children: it collects only
 *   collect=true runs, names them, and says each reports back as a completion message. A child
 *   the session does not own would come back as an error instead, so the refusal is owner-checked.
 * - Terminal custody is in the durable run row (internal evidence): terminal, an error outcome
 *   with its exact text, and its delivery status when given.
 */
async function expectOwnedAnnouncingRefusalAndTerminalRows(
  runs: Array<{ runId: string; error: string; deliveryStatus?: string }>,
) {
  const ids = runs.map((run) => run.runId);
  await expect(
    createAgentsWaitTool({ agentSessionKey: parent, agentId: "main" }).execute("wait", {
      ids,
      timeoutSeconds: 0,
    }),
  ).rejects.toThrow(
    `agents_wait only collects runs started with collect=true. ${ids.join(", ")} will report back to this session as a completion message`,
  );
  const durable = loadSubagentRegistryFromSqlite();
  for (const { runId, error, deliveryStatus } of runs) {
    const row = durable.get(runId);
    expect(row?.execution).toMatchObject({
      status: "terminal",
      endedAt: expect.any(Number),
      outcome: { error },
    });
    expect(subagentWorkerOutcomeStatus(row?.endedReason, row?.execution.outcome)).toBe("error");
    if (deliveryStatus) {
      expect(row?.delivery?.status).toBe(deliveryStatus);
    }
  }
}

it("1: a graceful shutdown stops an accepted delegate with one outcome of its own; the root's resume input claims none", async () => {
  await writeParentSession();
  const child = await addRunningChild("graceful-delegate");

  await shutDownGracefully([child]);
  const stopped = loadSubagentRegistryFromSqlite().get("graceful-delegate");
  expectGracefullyStopped(stopped);
  // Owed, not delivered: the shutdown records the outcome and leaves delivery to startup.
  expect(stopped?.delivery).toEqual({ status: "pending" });
  expect(fixture.announce).not.toHaveBeenCalled();

  const messages = recordRequesterMessages();
  await restartGateway();
  await resumeRoots();

  // A stopped child is terminal before startup, so only its outcome reaches the requester.
  expect(messages).toEqual([
    {
      sessionKey: parent,
      source: "outcome:graceful-delegate",
      text: childOutcomeText("graceful-delegate", gracefulStopStatus),
    },
  ]);
  expect(buildGatewayRestartResumeText()).not.toContain("graceful-delegate");
  expect(fixture.announce).toHaveBeenCalledTimes(1);
  const delivered = loadSubagentRegistryFromSqlite().get("graceful-delegate");
  expectGracefullyStopped(delivered);
  expect(delivered?.delivery).toMatchObject({ status: "delivered" });
  // Its spawn lineage is intact, so item 7 records nothing.
  expect(delivered?.continuationLineageMissing).toBeUndefined();
  expect(fixture.gateway).not.toHaveBeenCalled();
});

it("2: a crash-restored delegate whose requester had asked to stop it settles interrupted and quietly", async () => {
  await writeParentSession();
  // The kill owner committed its intent, then the process died before termination.
  await addRunningChild("crashed-killing", {
    killIntent: {
      requestedAt: Date.now() - 500,
      reason: "killed by requester",
      lifecycleGeneration: getAgentEventLifecycleGeneration(),
    },
  });
  const messages = recordRequesterMessages();

  await restartGateway();
  await resumeRoots();

  // The requester's election to stop it stands: no outcome follows, as for the finished kill.
  const settled = loadSubagentRegistryFromSqlite().get("crashed-killing");
  expectInterrupted(settled);
  expect(settled?.killIntent).toBeUndefined();
  // The requester's stop closes delivery. Upstream #204260 retired the disposition that recorded
  // it: cleanup consumes suppressCompletionDelivery and, for a row that still expects its
  // completion, records the closure as a not-required delivery (planAnnounceCleanup).
  expect(settled).toMatchObject({
    cleanupCompletedAt: expect.any(Number),
    expectsCompletionMessage: true,
    delivery: { status: "not_required" },
  });
  expect(messages).toEqual([]);
  expect(fixture.gateway).not.toHaveBeenCalled();
  expect(fixture.announce).not.toHaveBeenCalled();
});

it("2: an interrupted delegate's materialized attachments are released", async () => {
  const attachmentId = "6f9c1a52-3b7d-4e8a-9c21-0d4e5f6a7b8c";
  const childSessionKey = "agent:main:subagent:crashed-attachments";
  const attachmentDir = path.join(
    resolveSubagentSessionAttachmentRootDir({ agentId: "main", childSessionKey }),
    attachmentId,
  );
  await fs.mkdir(attachmentDir, { recursive: true });
  await fs.writeFile(path.join(attachmentDir, "input.txt"), "input", "utf8");
  await addRunningChild("crashed-attachments", { attachmentId });

  await restartGateway();

  expectInterrupted(loadSubagentRegistryFromSqlite().get("crashed-attachments"));
  await expect(fs.stat(attachmentDir)).rejects.toMatchObject({ code: "ENOENT" });
});

it("2: an in-process restart settles the earlier delegate and retires an old kill", async () => {
  await writeParentSession();
  await addRunningChild("earlier-lifecycle");
  const killIntent = {
    requestedAt: Date.now() - 500,
    reason: "killed by requester",
    lifecycleGeneration: getAgentEventLifecycleGeneration(),
  };
  await addRunningChild("earlier-lifecycle-killing", { killIntent });
  expect(loadSubagentRegistryFromSqlite().get("earlier-lifecycle-killing")).toMatchObject({
    killIntent,
    execution: { status: "running" },
  });
  await fixture.settle();
  // An in-process restart keeps module state; only the lifecycle generation rotates.
  rotateAgentEventLifecycleGeneration();
  const messages = recordRequesterMessages();

  await activateSubagentRegistry(resolveGateway);
  await fixture.settle();

  const durable = loadSubagentRegistryFromSqlite();
  expectInterrupted(durable.get("earlier-lifecycle"));
  // The old kill's generation is gone; the sweeper completes it and retires its obligations.
  expect(durable.has("earlier-lifecycle-killing")).toBe(false);
  expect(fixture.gateway).not.toHaveBeenCalled();
  // In-process, both settled delegates report one outcome now; the old kill is not relaunched.
  expect(messages.toSorted((a, b) => a.source.localeCompare(b.source))).toEqual([
    {
      sessionKey: parent,
      source: "outcome:earlier-lifecycle",
      text: childOutcomeText("earlier-lifecycle", restartInterruptedStatus),
    },
    expect.objectContaining({
      sessionKey: parent,
      source: "outcome:earlier-lifecycle-killing",
      text: expect.stringContaining("ended without a result: 1 stopped, killed, or deleted"),
    }),
  ]);
  expect(loadSubagentRegistryFromSqlite().get("earlier-lifecycle")?.delivery).toMatchObject({
    status: "delivered",
  });
});

it("4: a crash-settled delegate's row holds its restart interruption, still owed; the parent's list and runtime facts show it ended", async () => {
  await addRunningChild("inspected-delegate");
  // Another requester's delegate settles too, but never reaches this parent's view.
  await addRunningChild("other-parent-delegate", {
    requesterSessionKey: "agent:main:other",
    requesterDisplayKey: "other",
  });

  await restartGateway();

  // The parent's own tool: the list names the child as ended, never active or done...
  const subagents = createSubagentsTool({ agentSessionKey: parent });
  const list = (await subagents.execute("list", { action: "list" })).details as {
    active: Array<{ runId: string }>;
    recent: Array<{ runId: string }>;
  };
  expect(list.active).toEqual([]);
  expect(list.recent).toEqual([
    expect.objectContaining({
      runId: "inspected-delegate",
      status: "failed",
      deliveryStatus: "pending",
      endedAt: expect.any(Number),
    }),
  ]);
  // ...agents_wait refuses it as this parent's own announcing child, and its durable row holds
  // the interruption (internal evidence; the parent sees that text only in the completion message).
  await expectOwnedAnnouncingRefusalAndTerminalRows([
    {
      runId: "inspected-delegate",
      error: "subagent run interrupted: the Gateway restarted before it ended",
      deliveryStatus: "pending",
    },
  ]);

  // The parent's next turn carries the same ended row as a result still awaiting delivery.
  const facts = (
    await buildRuntimeFactsContext({
      cfg: getRuntimeConfig(),
      executionHost: false,
      capabilityToolNames: new Set(["sessions_spawn", "subagents", "continue_delegate"]),
      sessionKey: parent,
      agentId: "main",
    })
  )
    .map((fragment) => fragment.text)
    .join("\n\n");
  expect(facts).toContain("## Child results awaiting delivery");
  expect(facts).toMatch(
    /run_json="inspected-delegate"; .*outcome=error; delivery=pending; .*result_json="";/,
  );
  expect(facts).not.toContain("## Active Subagents");
  expect(facts).not.toContain("other-parent-delegate");
  expect(fixture.announce).not.toHaveBeenCalled();
  expect(fixture.wake).not.toHaveBeenCalled();
});

it("3: each accepted delegate keeps its own receipt without resuming a finished parent", async () => {
  const parentStorePath = await writeParentSession();
  const reached = await addRunningChild("resume-reached");
  // Accepted, but the bounded shutdown kill never reaches it: no execution was live for it in
  // this lifecycle (its run had not registered yet, or the kill did not settle in time).
  await addRunningChild("resume-unreached");

  await shutDownGracefully([reached]);
  // Upstream #200533 moved queued-input custody to pending rows; the marker carries no ids.
  expect(
    loadExactSessionEntry({ agentId: "main", sessionKey: parent, storePath: parentStorePath })
      ?.entry.resumeAfterRestart,
  ).toBeUndefined();

  const messages = recordRequesterMessages();
  await restartGateway();
  await resumeRoots();

  // The parent has no active work to resume; each delegate still sends its own outcome,
  // with no prescribed order between siblings. Sorting retains exact contents and cardinality.
  expect(messages.toSorted((a, b) => a.source.localeCompare(b.source))).toEqual([
    {
      sessionKey: parent,
      source: "outcome:resume-reached",
      text: childOutcomeText("resume-reached", gracefulStopStatus),
    },
    {
      sessionKey: parent,
      source: "outcome:resume-unreached",
      text: childOutcomeText("resume-unreached", restartInterruptedStatus),
    },
  ]);
  // ...and every accepted delegate still has its own terminal custody receipt.
  const durable = loadSubagentRegistryFromSqlite();
  expectGracefullyStopped(durable.get("resume-reached"));
  expectInterrupted(durable.get("resume-unreached"));
  expect(durable.get("resume-reached")?.delivery).toMatchObject({ status: "delivered" });
  expect(durable.get("resume-unreached")?.delivery).toMatchObject({ status: "delivered" });
  // The parent read each delegate's own outcome in its completion message (above); agents_wait
  // refuses them as its own announcing children, and each durable row holds that outcome.
  await expectOwnedAnnouncingRefusalAndTerminalRows([
    { runId: "resume-reached", error: "Gateway stopped" },
    {
      runId: "resume-unreached",
      error: "subagent run interrupted: the Gateway restarted before it ended",
    },
  ]);
  expect(fixture.gateway).not.toHaveBeenCalled();
});

it("3: activation settles an earlier process's delegate before the sweeper, so its requester gets no second outcome", async () => {
  await writeParentSession();
  // Rows the earlier Gateway process created, owed to this requester: upstream's sweeper fails
  // such a child with its own notice once the root's resume re-admits completion custody.
  const earlier = Math.floor(performance.timeOrigin) - 10 * 60_000;
  const earlierRow = {
    requesterAgentId: "main",
    createdAt: earlier,
    execution: {
      status: "running" as const,
      startedAt: earlier,
      lifecycleGeneration: getAgentEventLifecycleGeneration(),
    },
  };
  const reached = await addRunningChild("swept-reached");
  await addRunningChild("swept-delegate", earlierRow);
  await addRunningChild("swept-plain", {
    ...earlierRow,
    drainsContinuationDelegateQueue: undefined,
  });
  await shutDownGracefully([reached]);
  const messages = recordRequesterMessages();
  const registryWarn = vi.spyOn(subagentRegistryLog, "warn");

  await restartGateway();
  // Activation has already settled the delegate, before the root resume and any sweep. A sweep
  // this early fails nothing: retired custody still owes the plain child's notice.
  expectInterrupted(subagentRuns.get("swept-delegate"));
  await testing.sweepOnceForTests();
  await fixture.settle();
  expect(subagentRuns.get("swept-plain")?.execution.endedAt).toBeUndefined();
  await resumeRoots();

  const durable = loadSubagentRegistryFromSqlite();
  const noticeRunIds = () =>
    [...fixture.announce.mock.calls, ...fixture.wake.mock.calls].map(([request]) => {
      const params = request as { childRunId?: string; settledEntry?: { runId?: string } };
      return params.childRunId ?? params.settledEntry?.runId;
    });
  // The sweeper is live here: it failed the plain child and announced that failure...
  expect(durable.get("swept-plain")?.execution.outcome).toMatchObject({
    status: "error",
    error: expect.stringContaining(SWEEPER_RESTART_INTERRUPTED_ERROR),
  });
  expect(noticeRunIds()).toContain("swept-plain");
  // ...but the delegate keeps the receipt activation wrote, and its requester gets exactly that
  // one outcome: never the sweeper's second.
  expectInterrupted(durable.get("swept-delegate"));
  expect(durable.get("swept-delegate")?.execution.outcome).toMatchObject({
    error: "subagent run interrupted: the Gateway restarted before it ended",
  });
  expect(registryWarn).not.toHaveBeenCalledWith(
    "Settling subagent interrupted by Gateway restart",
    expect.objectContaining({ runId: "swept-delegate" }),
  );
  expect(
    fixture.announce.mock.calls.filter(([request]) => request.childRunId === "swept-delegate"),
  ).toHaveLength(1);
  expect(messages.filter(({ source }) => source === "outcome:swept-delegate")).toEqual([
    {
      sessionKey: parent,
      source: "outcome:swept-delegate",
      text: childOutcomeText("swept-delegate", restartInterruptedStatus),
    },
  ]);
  expect(messages.filter(({ source }) => source === "restart")).toEqual([]);
  // Every child is accounted for once, with no prescribed sibling delivery order.
  expect(messages.map(({ source }) => source).toSorted()).toEqual(
    ["outcome:swept-reached", "outcome:swept-delegate", "outcome:swept-plain"].toSorted(),
  );
});

const target = "agent:main:target";
const silentWake = (runId: string) => ({ reason: "silent-wake-enrichment", parentRunId: runId });
const RETURN_MODES = [
  {
    mode: "silent",
    fields: { silentAnnounce: true },
    recipient: parent,
    wakeRecipients: false,
    returnWake: (_runId: string) => false,
    wakes: false,
  },
  {
    mode: "silent-wake",
    fields: { silentAnnounce: true, wakeOnReturn: true },
    recipient: parent,
    wakeRecipients: false,
    returnWake: silentWake,
    wakes: true,
  },
  {
    mode: "targeted",
    fields: { continuationTargetSessionKey: target },
    recipient: target,
    wakeRecipients: true,
    returnWake: (_runId: string) => undefined,
    wakes: false,
  },
] as const;

it.each(RETURN_MODES)(
  "3: a $mode return carries the stopped and the unreached delegate's one outcome each",
  async ({ mode, fields, recipient, wakeRecipients, returnWake, wakes }) => {
    await writeParentSession();
    const reached = await addRunningChild(`${mode}-reached`, fields);
    await addRunningChild(`${mode}-unreached`, fields);
    await shutDownGracefully([reached]);

    const messages = recordRequesterMessages();
    await restartGateway();
    await resumeRoots();

    // Each delegate's outcome travels its own return route, once.
    const returned = (runId: string, status: (runId: string) => string) => [
      {
        sessionKey: recipient,
        source: `return:${runId}`,
        text: childOutcomeText(runId, status),
        wakeRecipients,
        returnWake: returnWake(runId),
      },
      ...(wakes
        ? [{ sessionKey: parent, source: `wake:${runId}`, reason: "silent-wake-enrichment" }]
        : []),
    ];
    // Siblings may interleave, but each child's return still precedes its own wake.
    expect(messages).toHaveLength(wakes ? 4 : 2);
    for (const [runId, status] of [
      [`${mode}-reached`, gracefulStopStatus],
      [`${mode}-unreached`, restartInterruptedStatus],
    ] as const) {
      expect(messages.filter(({ source }) => source.endsWith(`:${runId}`))).toEqual(
        returned(runId, status),
      );
    }
    expect(fixture.announce).toHaveBeenCalledTimes(2);
  },
);

const DIRECT_RETURN = {
  mode: "direct",
  fields: {},
  recipient: parent,
  wakeRecipients: undefined,
  returnWake: (_runId: string) => undefined,
  wakes: false,
} as const;

/** What one delegate's outcome looks like at the delivery seams for its return mode. */
function deliveredThrough(
  {
    mode,
    recipient,
    wakeRecipients,
    returnWake,
    wakes,
  }: (typeof RETURN_MODES)[number] | typeof DIRECT_RETURN,
  runId: string,
  status: (runId: string) => string,
  childSessionKey?: string,
) {
  if (mode === "direct") {
    return [
      {
        sessionKey: parent,
        source: `outcome:${runId}`,
        text: childOutcomeText(runId, status, childSessionKey),
      },
    ];
  }
  return [
    {
      sessionKey: recipient,
      source: `return:${runId}`,
      text: childOutcomeText(runId, status, childSessionKey),
      wakeRecipients,
      returnWake: returnWake(runId),
    },
    ...(wakes
      ? [{ sessionKey: parent, source: `wake:${runId}`, reason: "silent-wake-enrichment" }]
      : []),
  ];
}

it.each([DIRECT_RETURN, ...RETURN_MODES])(
  "5: after a crash, a $mode delegate the crashed process ran gets one interrupted outcome on its own route",
  async (returnMode) => {
    await writeParentSession();
    // The crashed process created and ran these, under the lifecycle it held.
    const earlier = Math.floor(performance.timeOrigin) - 10 * 60_000;
    const earlierRow = {
      createdAt: earlier,
      execution: {
        status: "running" as const,
        startedAt: earlier,
        lifecycleGeneration: getAgentEventLifecycleGeneration(),
      },
    };
    const delegate = `crashed-${returnMode.mode}`;
    const plain = `${delegate}-plain`;
    await addRunningChild(delegate, { ...returnMode.fields, ...earlierRow });
    // A plain sibling: upstream #200807's restart sweeper is live and fails it.
    await addRunningChild(plain, { ...earlierRow, drainsContinuationDelegateQueue: undefined });
    // The process dies here: no shutdown kill, no resume marker.
    const messages = recordRequesterMessages();
    const registryWarn = vi.spyOn(subagentRegistryLog, "warn");

    await restartGateway();
    // Activation settles the delegate before any sweep; retired custody delivers nothing yet.
    expectInterrupted(loadSubagentRegistryFromSqlite().get(delegate));
    expect(loadSubagentRegistryFromSqlite().get(delegate)?.delivery).toEqual({ status: "pending" });
    await testing.sweepOnceForTests();
    await fixture.settle();
    expect(messages).toEqual([]);
    await resumeRoots();

    // One interrupted outcome on the delegate's own route, and no root resume input.
    const forDelegate = messages.filter(({ source }) => source.endsWith(`:${delegate}`));
    expect(forDelegate).toEqual(deliveredThrough(returnMode, delegate, restartInterruptedStatus));
    expect(messages.filter(({ source }) => source === "restart")).toEqual([]);
    // Neither the graceful stop's wording nor the sweeper's ("The Gateway stopped before...").
    for (const message of forDelegate) {
      expect("text" in message ? message.text : "").not.toContain("Gateway stopped");
    }
    const durable = loadSubagentRegistryFromSqlite();
    expect(durable.get(delegate)?.execution.outcome).toMatchObject({
      status: "error",
      error: "subagent run interrupted: the Gateway restarted before it ended",
    });
    expect(durable.get(delegate)?.delivery).toMatchObject({ status: "delivered" });
    expect(
      fixture.announce.mock.calls.filter(([request]) => request.childRunId === delegate),
    ).toHaveLength(1);
    // The sweeper settled the plain sibling with its own outcome, and never the delegate.
    const restartSettles = registryWarn.mock.calls
      .filter(([message]) => message === "Settling subagent interrupted by Gateway restart")
      .map(([, meta]) => (meta as { runId?: string }).runId);
    expect(restartSettles).toEqual([plain]);
    expect(durable.get(plain)?.execution.outcome).toMatchObject({
      status: "error",
      error: expect.stringContaining(SWEEPER_RESTART_INTERRUPTED_ERROR),
    });
    // Never relaunched, and no longer running work its requester waits for.
    expect(fixture.gateway).not.toHaveBeenCalled();
    const unsettled = await listUnsettledRequesterChildren({ requesterSessionKey: parent });
    expect(unsettled.map((child) => child.runId)).not.toContain(delegate);
  },
);

it("6: an in-process restart leaves a delegate the new lifecycle is running: no outcome, no terminal state", async () => {
  await writeParentSession();
  // An in-process restart keeps module state; only the lifecycle generation rotates.
  rotateAgentEventLifecycleGeneration();
  // This lifecycle admitted the delegate before activation, and its run is live.
  const live = await addRunningChild("live-delegate");
  const before = loadSubagentRegistryFromSqlite().get("live-delegate");
  const claim = claimAgentRunContext(
    live.runId,
    { sessionKey: live.childSessionKey },
    { trackOwner: true, ownsContext: true },
  );
  const messages = recordRequesterMessages();
  const registryWarn = vi.spyOn(subagentRegistryLog, "warn");
  try {
    await activateSubagentRegistry(resolveGateway);
    await fixture.settle();
    await resumeRoots();

    expect(loadSubagentRegistryFromSqlite().get("live-delegate")).toEqual(before);
    expect(messages).toEqual([]);
    expect(fixture.announce).not.toHaveBeenCalled();
    expect(isSubagentRunLive(live)).toBe(true);
    expect(registryWarn).not.toHaveBeenCalledWith(
      "Settling subagent interrupted by Gateway restart",
      expect.anything(),
    );
  } finally {
    releaseAgentRunContext(live.runId, claim);
  }
});

it("6: a crash leaves a delegate parked in sessions_yield to its message wait: no outcome, no terminal settlement", async () => {
  await writeParentSession();
  const earlier = Math.floor(performance.timeOrigin) - 10 * 60_000;
  // The crashed process ran it until it yielded, waiting for its requester's next message.
  await addRunningChild("parked-delegate", {
    createdAt: earlier,
    pauseReason: "sessions_yield",
    waitForMessage: true,
    execution: {
      status: "terminal",
      startedAt: earlier,
      endedAt: earlier + 1_000,
      lifecycleGeneration: getAgentEventLifecycleGeneration(),
    },
  });
  const before = loadSubagentRegistryFromSqlite().get("parked-delegate");
  const messages = recordRequesterMessages();

  await restartGateway();
  await resumeRoots();

  const parked = loadSubagentRegistryFromSqlite().get("parked-delegate");
  expect(parked).toMatchObject({ pauseReason: "sessions_yield", waitForMessage: true });
  expect(parked?.execution).toEqual(before?.execution);
  expect(parked?.endedReason).toBe(before?.endedReason);
  expect(parked?.delivery).toEqual(before?.delivery);
  expect(messages).toEqual([]);
  expect(fixture.announce).not.toHaveBeenCalled();
  expect(fixture.gateway).not.toHaveBeenCalled();
});

/** A production delegate: its run id is its election's claimed launch key (RFC §5.4.4). */
function productionDelegate(name: string) {
  const electionId = `election-${name}`;
  return {
    electionId,
    runId: formatContinuationChildRunId(electionId, 1),
    childSessionKey: deriveContinuationDelegateChildSessionKey("main", `flow-${name}`),
  };
}

it("a committed reset mark survives a crash before its child resume and returns once on boot", async () => {
  const storePath = await writeParentSession();
  const delegate = productionDelegate("reset-mark-crash");
  await addRunningChild(delegate.runId, {
    childSessionKey: delegate.childSessionKey,
    continuationRecipientAuthorityBinding: { version: 1, selection: "pending", fanoutMode: "all" },
    requesterSettleWake: { status: "pending", attemptCount: 0 },
  });
  const [marked] = await markContinuationRunsRetainedByReset({
    cfg: getRuntimeConfig(),
    reset: { resetId: "reset-mark-crash", sessionKey: parent, agentId: "main" },
    fromRevision: "rev-parent",
    toRevision: "after-reset",
  });
  expect(marked).toBe(delegate.runId);
  await patchSessionEntryCore({ storePath, sessionKey: parent }, (entry) => ({
    ...entry,
    lifecycleRevision: "after-reset",
  }));
  const markedRun = subagentRuns.get(delegate.runId)!;
  expect(
    await settleContinuationResetRetentions(
      new Map([[delegate.runId, { expected: markedRun, state: "adopted" }]]),
    ),
  ).toEqual([delegate.runId]);
  const running = loadSubagentRegistryFromSqlite().get(delegate.runId);
  expect(running?.execution.status).toBe("running");
  expect(running?.continuationResetRetention?.state).toBe("adopted");
  expect(running?.requesterSettleWake?.status).toBe("pending");
  expect(running?.delivery?.status).toBe("pending");
  // The process ends after mark settlement and before resumeSubagentRun, with no terminal row.
  const messages = recordRequesterMessages();
  const realTarget = await vi.importActual<
    typeof import("../../../auto-reply/continuation/targeting.js")
  >("../../../auto-reply/continuation/targeting.js");
  vi.mocked(enqueueContinuationReturnDeliveries).mockImplementation(
    realTarget.enqueueContinuationReturnDeliveries,
  );
  const returnRows = async () =>
    (await loadPendingSessionDeliveries(captureOpenClawStateWorkerContext())).filter(
      (row) => row.kind === "systemEvent" && row.continuationSourceRunId === delegate.runId,
    );
  const queuedReturns = () =>
    peekSystemEventEntries(resolveSystemEventQueueKey(parent, "main")).filter((event) =>
      event.text.includes(delegate.runId),
    );
  await restartGateway();
  await resumeRoots();
  const rows = await returnRows();
  expect(rows).toHaveLength(1);
  const [held] = rows;
  expect(held).toMatchObject({
    sessionKey: parent,
    continuationSourceRunId: delegate.runId,
    text: expect.stringContaining(restartInterruptedStatus(delegate.runId)),
  });
  expect(messages.filter((message) => message.source.startsWith("outcome:"))).toEqual([]);
  await resolveContinuationResetRetentions({
    cfg: getRuntimeConfig(),
    markedBefore: running!.continuationResetRetention!.markedAt + 1,
  });
  await fixture.settle();
  expect(
    loadSubagentRegistryFromSqlite().get(delegate.runId)?.continuationResetRetention?.state,
  ).toBe("adopted");
  await restartGateway();
  await resumeRoots();
  expect((await returnRows()).map((row) => row.id)).toEqual([held!.id]);
  expect(queuedReturns()).toEqual([expect.objectContaining({ sessionDeliveryAckId: held!.id })]);
  expect(messages).toEqual([
    {
      sessionKey: parent,
      source: `wake:${delegate.runId}`,
      reason: "delegate-return",
    },
  ]);
  expect(loadSubagentRegistryFromSqlite().get(delegate.runId)?.delivery?.status).toBe("delivered");
  expect(loadSubagentRegistryFromSqlite().get(delegate.runId)?.requesterSettleWake).toBeUndefined();
  expect(buildGatewayRestartResumeText()).not.toContain(delegate.runId);
  expect(fixture.gateway).not.toHaveBeenCalled();
});

const gracefulStopCause = (runId: string) =>
  `stopped by a graceful Gateway shutdown before run ${runId} finished (recorded error: Gateway stopped)`;
const restartInterruptedCause = (runId: string) =>
  `interrupted: the Gateway restarted before run ${runId} ended, and no graceful shutdown reached it`;
/** Item 7: the delegate's one outcome when its spawn lineage is missing. */
const lineageMissingStatus =
  (electionId: string, cause: (runId: string) => string) => (runId: string) =>
    `lineage missing; election outcome unknown (election ${electionId}): ${cause(runId)}. Its child session entry is missing, so no root was resumed for it and any work it saved cannot be located. Not a task failure; the run was not resumed.`;

it.each([DIRECT_RETURN, ...RETURN_MODES])(
  "7: a graceful restart that finds a $mode delegate's child session entry missing sends one lineage-missing outcome on its route and resumes no root",
  async (returnMode) => {
    await writeParentSession();
    const delegate = productionDelegate(`graceful-${returnMode.mode}`);
    const child = await addRunningChild(delegate.runId, {
      ...returnMode.fields,
      childSessionKey: delegate.childSessionKey,
    });
    await removeChildSession(child);

    await shutDownGracefully([child]);
    const messages = recordRequesterMessages();
    await restartGateway();
    await resumeRoots();

    // The requester's one message is the delegate's outcome, on its own route; no root resume
    // input, since nothing verifies the requester as the root of this delegate's work.
    expect(messages).toEqual(
      deliveredThrough(
        returnMode,
        delegate.runId,
        lineageMissingStatus(delegate.electionId, gracefulStopCause),
        delegate.childSessionKey,
      ),
    );
    const durable = loadSubagentRegistryFromSqlite().get(delegate.runId);
    expectGracefullyStopped(durable);
    expect(durable?.continuationLineageMissing).toEqual({ recordedAt: expect.any(Number) });
    expect(durable?.delivery).toMatchObject({ status: "delivered" });
    expect(fixture.announce).toHaveBeenCalledTimes(1);
    expect(fixture.gateway).not.toHaveBeenCalled();
  },
);

it("7: the lineage-missing outcome goes out once: a replayed activation, a second restart and its sweeps add none", async () => {
  await writeParentSession();
  const delegate = productionDelegate("once");
  const child = await addRunningChild(delegate.runId, {
    childSessionKey: delegate.childSessionKey,
  });
  await removeChildSession(child);
  await shutDownGracefully([child]);
  const messages = recordRequesterMessages();

  await restartGateway();
  const decided = loadSubagentRegistryFromSqlite().get(delegate.runId)?.continuationLineageMissing;
  expect(decided).toEqual({ recordedAt: expect.any(Number) });
  // Activation replays before startup delivers, then the same state restarts again.
  await activateSubagentRegistry(resolveGateway);
  await fixture.settle();
  await resumeRoots();
  await restartGateway();
  await resumeRoots();

  expect(messages).toEqual(
    deliveredThrough(
      DIRECT_RETURN,
      delegate.runId,
      lineageMissingStatus(delegate.electionId, gracefulStopCause),
      delegate.childSessionKey,
    ),
  );
  expect(fixture.announce).toHaveBeenCalledTimes(1);
  expect(loadSubagentRegistryFromSqlite().get(delegate.runId)?.continuationLineageMissing).toEqual(
    decided,
  );
});

it("7: after a crash, a delegate whose child session entry is missing gets one lineage-missing interrupted outcome", async () => {
  await writeParentSession();
  const earlier = Math.floor(performance.timeOrigin) - 10 * 60_000;
  const delegate = productionDelegate("crashed");
  const child = await addRunningChild(delegate.runId, {
    childSessionKey: delegate.childSessionKey,
    createdAt: earlier,
    execution: {
      status: "running",
      startedAt: earlier,
      lifecycleGeneration: getAgentEventLifecycleGeneration(),
    },
  });
  await removeChildSession(child);
  const messages = recordRequesterMessages();

  await restartGateway();
  await resumeRoots();

  expect(messages).toEqual(
    deliveredThrough(
      DIRECT_RETURN,
      delegate.runId,
      lineageMissingStatus(delegate.electionId, restartInterruptedCause),
      delegate.childSessionKey,
    ),
  );
  const durable = loadSubagentRegistryFromSqlite().get(delegate.runId);
  expectInterrupted(durable);
  expect(durable?.continuationLineageMissing).toEqual({ recordedAt: expect.any(Number) });
  expect(durable?.delivery).toMatchObject({ status: "delivered" });
});

const UNBOUND = [
  // The requester's session is gone too: the row names a requester nothing can admit.
  { reason: "requester-session-missing", requester: {}, writesParent: false },
  // The row never recorded its requester's agent, so no requester admission can match it.
  {
    reason: "requester-agent-unresolved",
    requester: { requesterAgentId: undefined },
    writesParent: true,
  },
] as const;

it.each(UNBOUND)(
  "7: with no requester binding left ($reason), a missing child session entry stays suspended until seven-day expiry, then discards without notice or history",
  async ({ reason, requester, writesParent }) => {
    if (writesParent) {
      await writeParentSession();
    }
    const delegate = productionDelegate(`unbound-${reason}`);
    const child = await addRunningChild(delegate.runId, {
      childSessionKey: delegate.childSessionKey,
      ...requester,
    });
    await removeChildSession(child);
    await shutDownGracefully([child]);
    const messages = recordRequesterMessages();
    const registryWarn = vi.spyOn(subagentRegistryLog, "warn");

    await restartGateway();
    await resumeRoots();

    expect(messages).toEqual([]);
    expect(fixture.announce).not.toHaveBeenCalled();
    expect(fixture.gateway).not.toHaveBeenCalled();
    const durable = loadSubagentRegistryFromSqlite().get(delegate.runId);
    expectGracefullyStopped(durable);
    const lineage = { recordedAt: expect.any(Number), unresolved: reason };
    expect(durable?.continuationLineageMissing).toEqual(lineage);
    // Unresolved, not intentional non-delivery: nothing suppresses the outcome and its cleanup
    // stays unfinished; it is suspended, which stops retries and keeps the row inspectable.
    const lastError = `lineage missing; no requester binding (${reason})`;
    expect(durable?.delivery).toEqual({
      status: "suspended",
      suspendedAt: durable?.continuationLineageMissing?.recordedAt,
      lastError,
    });
    expect(durable?.suppressCompletionDelivery).toBeUndefined();
    expect(durable?.cleanupCompletedAt).toBeUndefined();
    expect(registryWarn).toHaveBeenCalledWith(
      "continuation delegate restart lineage missing; outcome left unresolved",
      {
        runId: delegate.runId,
        electionId: delegate.electionId,
        childSessionKey: delegate.childSessionKey,
        requesterSessionKey: parent,
        reason,
      },
    );

    // A second restart keeps the row before expiry; at the retention edge its sweeper discards
    // the unbound outcome without sending or appending anything at the dead requester key.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      await restartGateway();
      await resumeRoots();
      expect(loadSubagentRegistryFromSqlite().get(delegate.runId)).toEqual(durable);
      vi.spyOn(Date, "now").mockReturnValue(
        durable!.delivery!.suspendedAt! + UNBOUND_SUSPENDED_RETENTION_MS,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      await fixture.settle();
    } finally {
      vi.useRealTimers();
    }

    expect(loadSubagentRegistryFromSqlite().get(delegate.runId)).toBeUndefined();
    await testing.sweepOnceForTests();
    expect(loadSubagentRegistryFromSqlite().get(delegate.runId)).toBeUndefined();
    expect(messages).toEqual([]);
    expect(fixture.announce).not.toHaveBeenCalled();
    // No notice or status entry either, even where a session exists at the recorded requester key.
    expect(await customMessages("sess-parent")).toEqual([]);
    expect(await transcriptMentions("sess-parent", delegate.runId)).toBe(false);
  },
);

async function customMessages(sessionId: string) {
  const transcript = await loadTranscriptEvents({ agentId: "main", sessionKey: parent, sessionId });
  return transcript.filter((event) => isRecord(event) && event.type === "custom_message");
}

/** Upstream's history settle names the child run in its status entry (#204178). */
async function transcriptMentions(sessionId: string, runId: string) {
  const transcript = await loadTranscriptEvents({ agentId: "main", sessionKey: parent, sessionId });
  return JSON.stringify(transcript).includes(runId);
}

it("7: a later session at an unbound outcome's requester key is not its requester: no runtime fact, pending descendant, reset retention, maintenance protection, history entry or notice", async () => {
  const delegate = productionDelegate("key-reuse");
  const child = await addRunningChild(delegate.runId, {
    childSessionKey: delegate.childSessionKey,
    // An accepted continuation delegate carries its recipient binding (subagent-spawn-request.ts).
    continuationRecipientAuthorityBinding: { version: 1, selection: "pending", fanoutMode: "all" },
  });
  await removeChildSession(child);
  await shutDownGracefully([child]);
  const messages = recordRequesterMessages();
  await restartGateway();
  await resumeRoots();
  const durable = loadSubagentRegistryFromSqlite().get(delegate.runId);
  expect(durable?.continuationLineageMissing?.unresolved).toBe("requester-session-missing");
  expect(durable?.delivery?.status).toBe("suspended");

  // A new conversation takes the recorded requester key.
  const storePath = await writeSubagentSessionEntry({
    stateDir: fixture.stateDir,
    agentId: "main",
    sessionKey: parent,
    defaultSessionId: "sess-later",
  });
  const facts = (
    await buildRuntimeFactsContext({
      cfg: getRuntimeConfig(),
      executionHost: false,
      capabilityToolNames: new Set(["sessions_spawn", "subagents", "continue_delegate"]),
      sessionKey: parent,
      agentId: "main",
    })
  )
    .map((fragment) => fragment.text)
    .join("\n\n");
  // Neither awaiting delivery nor recently completed: it is not this session's child.
  expect(facts).not.toContain(delegate.runId);
  expect(await countPendingDescendantRuns(parent, () => {})).toBe(0);
  const reset = { resetId: "reset-later", sessionKey: parent, agentId: "main" };
  expect(
    await markContinuationRunsRetainedByReset({
      cfg: getRuntimeConfig(),
      reset,
      toRevision: "rev-later",
    }),
  ).toEqual([]);
  const preservation = await prepareSessionMaintenancePreservation(storePath);
  try {
    expect(preservation.capture().providerKeys).toEqual([]);
  } finally {
    preservation.dispose();
  }

  // Retention discards the unbound row without settling it into the later session's history.
  vi.spyOn(Date, "now").mockReturnValue(
    durable!.delivery!.suspendedAt! + UNBOUND_SUSPENDED_RETENTION_MS + 1,
  );
  const worker = sqliteWorkerOwnerProbe.command(
    stateWorker,
    (command, options, scope) => {
      if (command.type === "subagents.persistChanges") {
        throw new Error("injected expiry deletion refusal");
      }
      return scope.execute(command, options);
    },
    { original: runSubagentStateWorkerOperation },
  );
  const sweepWarning = vi.spyOn(subagentRegistryLog, "warn");
  try {
    await testing.sweepOnceForTests();
    expect(sweepWarning).toHaveBeenCalledWith(
      "subagent sweep skipped a run; retrying next sweep",
      expect.objectContaining({
        runId: delegate.runId,
        error: expect.objectContaining({
          cause: expect.objectContaining({ message: "injected expiry deletion refusal" }),
        }),
      }),
    );
    expect(loadSubagentRegistryFromSqlite().get(delegate.runId)).toEqual(durable);
  } finally {
    worker.mockRestore();
  }
  await testing.sweepOnceForTests();
  await fixture.settle();
  expect(loadSubagentRegistryFromSqlite().get(delegate.runId)).toBeUndefined();
  expect(await customMessages("sess-later")).toEqual([]);
  expect(await transcriptMentions("sess-later", delegate.runId)).toBe(false);
  expect(messages).toEqual([]);
});

it("7: an in-process restart suspends an unbound delegate it settles, and starts no delivery attempt", async () => {
  const delegate = productionDelegate("in-process-unbound");
  const child = await addRunningChild(delegate.runId, {
    childSessionKey: delegate.childSessionKey,
  });
  await removeChildSession(child);
  // An in-process restart keeps completion custody live; only the lifecycle generation rotates.
  rotateAgentEventLifecycleGeneration();
  const messages = recordRequesterMessages();

  await activateSubagentRegistry(resolveGateway);
  await fixture.settle();
  for (let sweep = 0; sweep < 3; sweep += 1) {
    await testing.sweepOnceForTests();
    await fixture.settle();
  }

  const durable = loadSubagentRegistryFromSqlite().get(delegate.runId);
  expectInterrupted(durable);
  expect(durable?.continuationLineageMissing).toEqual({
    recordedAt: expect.any(Number),
    unresolved: "requester-session-missing",
  });
  expect(durable?.delivery).toEqual({
    status: "suspended",
    suspendedAt: durable?.continuationLineageMissing?.recordedAt,
    lastError: "lineage missing; no requester binding (requester-session-missing)",
  });
  expect(messages).toEqual([]);
  expect(fixture.announce).not.toHaveBeenCalled();
});

it("7: an unbound delegate drops its requester's yield-batch wake, so no later session at the key is woken with its result", async () => {
  const delegate = productionDelegate("unbound-wake");
  const child = await addRunningChild(delegate.runId, {
    childSessionKey: delegate.childSessionKey,
    // The electing turn yielded on a batch holding this delegate before the restart.
    requesterTurnRunId: "electing-turn",
    requesterSettleWake: {
      status: "pending",
      attemptCount: 0,
      batchRunIds: [delegate.runId],
      requesterYieldBatch: true,
      requesterRunId: "electing-turn",
    },
  });
  await removeChildSession(child);
  rotateAgentEventLifecycleGeneration();
  const messages = recordRequesterMessages();
  await activateSubagentRegistry(resolveGateway);
  await fixture.settle();
  await writeParentSession();
  for (let sweep = 0; sweep < 3; sweep += 1) {
    await testing.sweepOnceForTests();
    await fixture.settle();
  }

  const durable = loadSubagentRegistryFromSqlite().get(delegate.runId);
  expect(durable?.continuationLineageMissing?.unresolved).toBe("requester-session-missing");
  expect(durable?.delivery?.status).toBe("suspended");
  expect(durable?.requesterSettleWake).toBeUndefined();
  expect(fixture.wake).not.toHaveBeenCalled();
  expect(messages).toEqual([]);
});

it("7: a requester that elected to stop its delegate still gets intentional non-delivery when lineage and requester are both missing", async () => {
  // As in the unbound case, neither the requester's session nor the child's entry remains; but the
  // requester asked to stop this delegate before the crash, an election that stands (item 2).
  const delegate = productionDelegate("stopped-unbound");
  const child = await addRunningChild(delegate.runId, {
    childSessionKey: delegate.childSessionKey,
    killIntent: {
      requestedAt: Date.now() - 500,
      reason: "killed by requester",
      lifecycleGeneration: getAgentEventLifecycleGeneration(),
    },
  });
  await removeChildSession(child);
  const messages = recordRequesterMessages();
  const registryWarn = vi.spyOn(subagentRegistryLog, "warn");

  await restartGateway();
  await resumeRoots();

  const settled = loadSubagentRegistryFromSqlite().get(delegate.runId);
  expectInterrupted(settled);
  expect(settled?.continuationLineageMissing).toBeUndefined();
  // The requester's stop closes delivery. Upstream #204260 retired the disposition that recorded
  // it: cleanup consumes suppressCompletionDelivery and, for a row that still expects its
  // completion, records the closure as a not-required delivery (planAnnounceCleanup).
  expect(settled).toMatchObject({
    cleanupCompletedAt: expect.any(Number),
    expectsCompletionMessage: true,
    delivery: { status: "not_required" },
  });
  expect(messages).toEqual([]);
  expect(registryWarn).not.toHaveBeenCalledWith(
    "continuation delegate restart lineage missing; outcome left unresolved",
    expect.anything(),
  );
});

it("7: a delegate whose delivery already failed for good keeps that outcome: no lineage decision, no notice", async () => {
  await writeParentSession();
  const delegate = productionDelegate("given-up");
  const endedAt = Date.now() - 500;
  const child = await addRunningChild(delegate.runId, {
    childSessionKey: delegate.childSessionKey,
    endedReason: "subagent-error",
    cleanupCompletedAt: endedAt,
    completion: { required: true, resultText: null, capturedAt: endedAt },
    delivery: { status: "failed", lastError: "requester unreachable" },
    execution: {
      status: "terminal",
      startedAt: endedAt - 1_000,
      endedAt,
      lifecycleGeneration: getAgentEventLifecycleGeneration(),
      outcome: { status: "error", error: "Gateway stopped" },
    },
  });
  expect(loadSubagentRegistryFromSqlite().get(delegate.runId)?.delivery).toMatchObject({
    status: "failed",
  });
  await removeChildSession(child);
  const messages = recordRequesterMessages();

  await restartGateway();
  await resumeRoots();

  expect(messages).toEqual([]);
  const durable = loadSubagentRegistryFromSqlite().get(delegate.runId);
  expect(durable?.continuationLineageMissing).toBeUndefined();
  expect(durable?.delivery).toMatchObject({ status: "failed" });
});
