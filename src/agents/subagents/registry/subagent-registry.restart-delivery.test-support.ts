import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import { expect, it, onTestFinished, vi, type Mock } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../../packages/gateway-protocol/src/schema/users.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createQueueTestRun } from "../../../auto-reply/reply/queue.test-helpers.js";
import * as sessionEvents from "../../../auto-reply/reply/session-event-handoff.js";
import { getRuntimeConfig, type OpenClawConfig } from "../../../config/config.js";
import { setRuntimeConfigSnapshot } from "../../../config/io.js";
import {
  appendSessionTranscriptReport,
  loadExactSessionEntryReadOnly,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import { stageSessionPendingInput } from "../../../config/sessions/session-accessor.pending-inputs.js";
import type { InternalSessionEntry as SessionEntry } from "../../../config/sessions/types.js";
import { decideChannelOwnerPrincipal } from "../../../gateway/operator-admission.js";
import { captureChannelOperatorRunAuthority } from "../../../gateway/operator-run-authority.js";
import { captureQueuedOperatorRecoverySource } from "../../../gateway/operator-run-recovery-source.js";
import { withOperatorToolGatewayAuthority } from "../../../gateway/server-plugin-in-process-dispatch.js";
import { persistGatewaySessionLifecycleEvent } from "../../../gateway/session-lifecycle-state.js";
import { resumeMarkedSessions } from "../../../gateway/session-restart-resume.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../../../infra/agent-run-registry.js";
import {
  bindGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../../process/gateway-work-admission.js";
import { chatRef } from "../../../sessions/chat-ref.js";
import { owe, readPendingOwed, type Owed } from "../../../sessions/owed.js";
import { releaseSessionControllerClaim } from "../../../sessions/session-controller.mailbox-claim.js";
import {
  abortSessionControllerInput,
  bindSessionControllerSource,
} from "../../../sessions/session-controller.mailbox-source.js";
import {
  claimSessionControllerInput,
  reserveSessionControllerSource,
  retireSessionControllerInput,
  sessionControllerMailboxes,
  type SessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
import { captureSessionTarget } from "../../../sessions/session-controller.target.js";
import { buildAgentRunTerminalOutcome } from "../../agent-run-terminal-outcome.js";
import { createSubagentRunParams } from "../../subagent-test-fixtures.test-helpers.js";
import { maybeWakeRequesterAfterAllChildrenSettled } from "../announce/subagent-announce.requester-settle-wake.js";
import {
  promoteFollowupYield,
  readFollowupSuccessor,
  SessionFollowupCompletion,
} from "../completion/session-followup-completion.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import type { GatewayRequest } from "./subagent-registry.lifecycle-fixture.test-support.js";
import {
  createRequesterYieldTool,
  visibleChild,
} from "./subagent-registry.requester-wake-receipts.test-support.js";
import type { RequesterWakeFixture } from "./subagent-registry.requester-wake-session.test-support.js";
import * as registry from "./subagent-registry.test-helpers.js";
import { buildRequesterSettleWakeIdentity } from "./subagent-requester-settle-identity.js";

export function registerRequesterRestartDeliveryTests<Response>({
  requesterSessionKey,
  getFixture,
  prepareChildSession,
  callGatewayMock,
  spawnVisibleChild,
  settleTurn,
  flushOwnedWork,
  waitForDeliveredCleanup,
  getRequesterWakeCalls,
  createGatewayContext,
  getLifecycleHandler,
}: Pick<
  RequesterWakeFixture,
  | "requesterSessionKey"
  | "getFixture"
  | "prepareChildSession"
  | "spawnVisibleChild"
  | "settleTurn"
  | "flushOwnedWork"
  | "waitForDeliveredCleanup"
  | "getRequesterWakeCalls"
  | "createGatewayContext"
  | "getLifecycleHandler"
> & { callGatewayMock: Mock<(request: GatewayRequest) => Promise<Response>> }): void {
  it.each([
    { reason: "stopped", deferred: false },
    { reason: "restart-interrupted", deferred: false },
    { reason: "stopped", deferred: true },
    { reason: "restart-interrupted", deferred: true },
    { reason: "resuming", deferred: false },
    { reason: "stopped-with-command", deferred: false },
    { reason: "stopped-while-resuming", deferred: false },
  ])(
    "recovers a saved child wake once only for a resumable parent ($reason, deferred=$deferred)",
    async ({ reason, deferred }) => {
      const { sessionStore, sessionStorePath } = getFixture();
      const requesterRunId = "parent-before-restart";
      const interruptedRunId = "parent-during-restart";
      const child = visibleChild("saved-wake");
      const childSessionIdentity = await prepareChildSession(child.childSessionKey, "sess-child");
      const parent = {
        ...sessionStore[requesterSessionKey]!,
        status: "killed" as const,
        abortedLastRun: true,
        lastRunId: interruptedRunId,
        resumeAfterRestart:
          reason === "restart-interrupted" ? { sourceRunId: interruptedRunId } : undefined,
      };
      sessionStore[requesterSessionKey] = parent;
      await replaceSessionEntry(
        { storePath: sessionStorePath, sessionKey: requesterSessionKey },
        parent,
      );
      await registry.addSubagentRunForTests({
        ...child,
        childAgentId: "main",
        childSessionIdentity,
        requesterSessionKey,
        requesterAgentId: "main",
        completionRequesterSessionId: parent.sessionId,
        endedAt: Date.now(),
        outcome: { status: "ok" },
        completion: { required: true, resultText: "Saved child result" },
        delivery: { status: "delivered" },
        cleanupCompletedAt: Date.now(),
        requesterSettleWake: {
          status: "pending",
          attemptCount: 0,
          requesterYieldBatch: true,
          requesterRunId,
          batchRunIds: [child.runId],
          rearmGeneration: 1,
        },
      });
      const queuedInput =
        reason.endsWith("resuming") || reason === "stopped-with-command"
          ? reserveSessionControllerSource(requesterSessionKey, {
              policy: { mode: "followup" },
              target: captureSessionTarget({
                storeScope: sessionStorePath,
                sessionKey: requesterSessionKey,
                agentId: "main",
                incarnation: parent.sessionId,
              }),
            })
          : undefined;
      if (queuedInput) {
        onTestFinished(() => retireSessionControllerInput(queuedInput));
      }
      if (queuedInput && reason.endsWith("resuming")) {
        const resumedRun = createQueueTestRun({ prompt: "resume" });
        resumedRun.run.inputProvenance = { kind: "internal_system", sourceTool: "restart" };
        bindSessionControllerSource(queuedInput, resumedRun);
        if (reason === "stopped-while-resuming") {
          const pending = claimSessionControllerInput(resumedRun);
          await vi.advanceTimersByTimeAsync(0);
          const claim = await pending;
          onTestFinished(() => releaseSessionControllerClaim(claim));
          expect(abortSessionControllerInput(queuedInput, new Error("stopped"))).toBe(true);
          expect(queuedInput.phase).toBe("claimed");
        }
      }
      const context = createGatewayContext();
      bindGatewayContextResolver(subagentRuns.get(child.runId)!, context.resolveGatewayContext);
      await registry.initSubagentRegistry();
      expect(loadSubagentRegistryFromSqlite().get(child.runId)?.requesterSettleWake).toBeDefined();
      const capacity = deferred ? createDeferred() : undefined;
      if (capacity) {
        vi.mocked(maybeWakeRequesterAfterAllChildrenSettled).mockRejectedValueOnce(
          new WorkerTaskError("worker busy", "overloaded", { capacityAvailable: capacity.promise }),
        );
      }
      await registry.activateSubagentRegistry(() => context);
      await vi.advanceTimersByTimeAsync(0);
      if (queuedInput && reason === "resuming") {
        try {
          await vi.waitFor(() => expect(queuedInput.mailbox.entries).toHaveLength(2));
          expect(getRequesterWakeCalls()).toHaveLength(0);
        } finally {
          retireSessionControllerInput(queuedInput);
        }
      }
      await flushOwnedWork();
      if (capacity) {
        expect(getRequesterWakeCalls()).toHaveLength(0);
        expect(
          loadSubagentRegistryFromSqlite().get(child.runId)?.requesterSettleWake,
        ).toBeDefined();
        capacity.resolve();
        await flushOwnedWork();
      }
      expect(
        loadSubagentRegistryFromSqlite().get(child.runId)?.requesterSettleWake,
      ).toBeUndefined();
      await registry.testing.sweepOnceForTests();
      await flushOwnedWork();
      expect(getRequesterWakeCalls()).toHaveLength(reason.startsWith("stopped") ? 0 : 1);
    },
  );

  const arriving = { pile: true, busy: true, arriving: true } as const;
  it.each([
    { name: "a later turn answered something else", turn: "later", status: "done", wakes: 1 },
    { name: "five results wait", turn: "later", status: "done", pile: true, wakes: 1 },
    { name: "a pile lost its queue rows", turn: "later", pile: true, unqueued: true, wakes: 1 },
    { name: "a later turn is still running", turn: "later", busy: true, wakes: 1 },
    { name: "more arrive", turn: "later", ...arriving, wakes: 2 },
    { name: "the queued turn fails", turn: "later", ...arriving, fails: true, wakes: 2 },
    { name: "the queued turn is stopped", turn: "later", ...arriving, stopped: true, wakes: 1 },
    { name: "a restart finds one queued", turn: "later", pile: true, restarted: true, wakes: 1 },
    { name: "the newer turn fails", turn: "later", status: "done", fails: true, wakes: 2 },
    { name: "the newer turn is stopped", turn: "later", busy: true, stopped: true, wakes: 1 },
    { name: "an interrupted turn will resume", turn: "later", resuming: true, wakes: 1 },
    { name: "the answers go to different places", turn: "later", routes: true, wakes: 2 },
    { name: "the chat is still paused", turn: "yielded", wakes: 1 },
    { name: "the newer result waits for a sibling", turn: "later", sibling: true, wakes: 1 },
    { name: "the newer result waits for a nested child", turn: "later", nested: true, wakes: 1 },
    { name: "the older turn was cancelled", turn: "later", older: "cancelled", wakes: 2 },
    { name: "the older input was used", turn: "later", older: "consumed", wakes: 1 },
    { name: "nothing was delivered", turn: "later", status: "done", delivery: "pending", wakes: 2 },
    { name: "two people without a sign-in asked", turn: "later", people: "two", wakes: 2 },
    { name: "one person without a sign-in asked", turn: "later", people: "one", wakes: 1 },
    { name: "nobody knows who asked", turn: "later", people: "unknown", wakes: 2 },
    { name: "one person's access changed", turn: "later", people: "changed", wakes: 2 },
    { name: "a session awaits the older answer", turn: "later", followup: true, wakes: 2 },
  ] as const)("gives saved child results $wakes turns when $name", async (scenario) => {
    const { sessionStore, sessionStorePath } = getFixture();
    const facts: {
      name: string;
      status?: "done";
      delivery?: "pending";
      busy?: boolean;
      resuming?: boolean;
      routes?: boolean;
      sibling?: boolean;
      nested?: boolean;
      stopped?: boolean;
      fails?: boolean;
      pile?: boolean;
      unqueued?: boolean;
      arriving?: boolean;
      restarted?: boolean;
      older?: "cancelled" | "consumed";
      people?: "two" | "one" | "unknown" | "changed";
      followup?: boolean;
    } = scenario;
    const hasRunningChild = facts.sibling || facts.nested;
    const olderStarts = hasRunningChild || (facts.stopped && !facts.arriving);
    const at = (second: number) => Date.now() - 60_000 + second * 1_000;
    const wake = { status: "dispatching" as const, attemptCount: 1, rearmGeneration: 1 };
    const names = ["first", "second", ...(facts.pile ? ["third", "fourth", "fifth"] : [])];
    const children = names.map((name) => visibleChild(`saved-${name}`));
    const sibling = visibleChild("saved-sibling");
    const turnRunId = scenario.turn === "yielded" ? "yielded-turn-1" : "later-turn";
    const saveParent = async (entry: SessionEntry) => {
      sessionStore[requesterSessionKey] = entry;
      await replaceSessionEntry(
        { storePath: sessionStorePath, sessionKey: requesterSessionKey },
        entry,
      );
    };
    const parent = { ...sessionStore[requesterSessionKey]!, startedAt: at(1) };
    await saveParent({
      ...parent,
      ...(facts.status
        ? { lastRunId: turnRunId, status: facts.status, endedAt: at(10) }
        : { lifecycleRunId: turnRunId, endedAt: facts.busy ? undefined : at(10) }),
      ...(facts.resuming ? { resumeAfterRestart: { sourceRunId: turnRunId } } : {}),
    });
    const newestRunId = children.at(-1)!.runId;
    const wakeRunId = (runId: string) =>
      buildRequesterSettleWakeIdentity({
        requesterSessionKey,
        requesterAgentId: "main",
        batchRunIds: [runId],
        rearmGeneration: wake.rearmGeneration,
        retainedWake: wake,
      }).runId;
    const olderRunId = children[0]!.runId;
    const savedRunIds = new Map([[olderRunId, facts.older ? wakeRunId(olderRunId) : "saved-wake"]]);
    if (facts.pile && !facts.restarted) {
      savedRunIds.set(newestRunId, wakeRunId(newestRunId));
    }
    const queued = [...savedRunIds.values()].map((runId): Owed => ({
      id: `${runId}:user`,
      to: chatRef({
        agentId: "main",
        storePath: sessionStorePath,
        sessionKey: requesterSessionKey,
      }),
      kind: "exec",
      text: "Saved wake",
    }));
    for (const input of facts.unqueued || facts.older || facts.arriving ? [] : queued) {
      await owe(input);
    }
    if (facts.older === "cancelled") {
      const runId = savedRunIds.get(olderRunId)!;
      const receipt = await stageSessionPendingInput(
        {
          agentId: "main",
          sessionKey: requesterSessionKey,
          sessionId: parent.sessionId,
          storePath: sessionStorePath,
        },
        {
          runId,
          trackCompletion: true,
          assertCurrent: () => {},
          message: {
            role: "user",
            content: "Saved wake",
            timestamp: at(3),
            idempotencyKey: `${runId}:user`,
          },
        },
      );
      await expectDefined(
        receipt?.completeAsync,
        "input completion",
      )(buildAgentRunTerminalOutcome({ status: "error", error: "cancelled", stopReason: "rpc" }));
      receipt!.finish("cancelled", "failed");
      await receipt!.settled?.();
    }
    const saveChild = async (index: number) => {
      const child = children[index]!;
      const savedRunId = facts.arriving ? undefined : savedRunIds.get(child.runId);
      await registry.addSubagentRunForTests({
        ...child,
        childAgentId: "main",
        childSessionIdentity: await prepareChildSession(child.childSessionKey, `sess-${index}`),
        requesterSessionKey,
        requesterAgentId: "main",
        ...(facts.busy ? { requesterStorePath: sessionStorePath } : {}),
        ...(facts.routes
          ? { requesterOrigin: { channel: ["telegram", "discord"][index], to: "dm:operator" } }
          : {}),
        ...(facts.people && facts.people !== "changed"
          ? {}
          : {
              requesterOperatorSource: {
                kind: "local-owner" as const,
                snapshot: { profileId: GATEWAY_OWNER_PROFILE_ID, scopes: ["operator.write"] },
              },
            }),
        completionRequesterSessionId: parent.sessionId,
        endedAt: at(0),
        outcome: { status: "ok" },
        completion: { required: true, resultText: `Saved result ${index}` },
        delivery:
          facts.delivery === "pending"
            ? { status: "pending" }
            : {
                status: "delivered",
                deliveredAt: at(2 + index),
                ...(facts.older === "consumed" && index === 0
                  ? {
                      requesterDelivery: {
                        state: "consumed" as const,
                        runId: savedRunIds.get(olderRunId)!,
                        at: at(4),
                      },
                    }
                  : {}),
              },
        cleanupCompletedAt: at(0),
        requesterSettleWake: {
          ...wake,
          batchRunIds: facts.sibling && index === 1 ? [child.runId, sibling.runId] : [child.runId],
          requesterYieldBatch: true,
          requesterRunId: `yielded-turn-${index}`,
          ...(savedRunId
            ? {
                privateInput: {
                  runId: savedRunId,
                  message: "Saved",
                  privateOnly: false as const,
                },
              }
            : {}),
        },
      });
    };
    for (const index of facts.arriving ? [0] : children.keys()) {
      await saveChild(index);
    }
    if (hasRunningChild) {
      await registry.addSubagentRunForTests({
        ...sibling,
        childAgentId: "main",
        childSessionIdentity: await prepareChildSession(sibling.childSessionKey, "sess-sibling"),
        requesterSessionKey: facts.nested ? children[1]!.childSessionKey : requesterSessionKey,
        requesterAgentId: "main",
        completionRequesterSessionId: facts.nested ? "sess-1" : parent.sessionId,
        startedAt: at(0),
        ...(facts.sibling
          ? {
              requesterSettleWake: {
                ...wake,
                batchRunIds: [children[1]!.runId, sibling.runId],
                requesterYieldBatch: true,
                requesterRunId: "yielded-turn-1",
              },
            }
          : {}),
      });
    }
    let endTurn = facts.resuming ? () => {} : undefined;
    let queue: SessionControllerInput[] | undefined;
    if (facts.busy) {
      const input = reserveSessionControllerSource(requesterSessionKey, {
        policy: { mode: "followup" },
        target: captureSessionTarget({
          storeScope: sessionStorePath,
          sessionKey: requesterSessionKey,
          agentId: "main",
          incarnation: parent.sessionId,
        }),
      });
      const run = createQueueTestRun({ prompt: "Keep working" });
      bindSessionControllerSource(input, run);
      onTestFinished(() => retireSessionControllerInput(input));
      const pending = claimSessionControllerInput(run);
      await vi.advanceTimersByTimeAsync(0);
      const claim = await pending;
      endTurn = () => releaseSessionControllerClaim(claim);
      queue = input.mailbox.entries;
      onTestFinished(() => releaseSessionControllerClaim(claim));
    }
    const context = createGatewayContext();
    const bindChild = (child: (typeof children)[number]) =>
      bindGatewayContextResolver(subagentRuns.get(child.runId)!, context.resolveGatewayContext);
    for (const child of facts.arriving ? [children[0]!] : children) {
      bindChild(child);
    }
    if (hasRunningChild) {
      bindChild(sibling);
    }
    const custody = {
      signal: new AbortController().signal,
      assertCurrent: () => {},
      release: () => {},
      run: <T>(run: () => T) => run(),
      runWithRequester: <T>(run: () => T) => run(),
    };
    if (facts.people && facts.people !== "unknown") {
      for (const [index, child] of children.entries()) {
        subagentRuns.bindCompletionAuthority(subagentRuns.get(child.runId)!, {
          ...custody,
          operatorAuthority: undefined,
          scopes: ["operator.write"],
          requesterOrigin: {
            sessionKey: requesterSessionKey,
            messageProvider: "telegram",
            conversationId: "group",
            senderId: facts.people === "two" ? `person-${index}` : "person",
          },
          ...(facts.people === "changed" ? { runtimePolicySessionKey: `policy-${index}` } : {}),
        });
      }
    }
    const followup = facts.followup
      ? SessionFollowupCompletion.bind({
          runId: "yielded-turn-0",
          requesterSessionKey: "agent:main:waiting",
          requesterSessionId: "waiting-session",
          requesterAgentId: "main",
          targetAgentId: "main",
          targetSessionKey: requesterSessionKey,
          custody,
        })
      : undefined;
    const capacity = createDeferred();
    let isWorkerBusy = true;
    if (followup) {
      onTestFinished(() => followup.close());
      const wakeRequester = vi.mocked(maybeWakeRequesterAfterAllChildrenSettled);
      const runWake = wakeRequester.getMockImplementation()!;
      onTestFinished(() => void wakeRequester.mockImplementation(runWake));
      wakeRequester.mockImplementation(async (params) => {
        if (isWorkerBusy && params.settledEntry.runId === olderRunId) {
          throw new WorkerTaskError("worker busy", "overloaded", {
            capacityAvailable: capacity.promise,
          });
        }
        return await runWake(params);
      });
      followup.markAccepted("yielded-turn-0");
      promoteFollowupYield({
        requesterTurnRunId: "yielded-turn-0",
        entries: [subagentRuns.get(olderRunId)!],
        rearmGeneration: wake.rearmGeneration,
      });
      await followup.settle("yielded-turn-0", {
        status: "ok",
        yielded: true,
        terminalReply: { disposition: "empty" },
      });
      followup.finishExecution("yielded-turn-0");
      const dispatch = callGatewayMock.getMockImplementation()!;
      onTestFinished(() => void callGatewayMock.mockImplementation(dispatch));
      callGatewayMock.mockImplementation(async (request) => {
        const runId = String(request.params?.idempotencyKey);
        const next = readFollowupSuccessor(runId, requesterSessionKey);
        if (request.method === "agent" && next) {
          await followup.prepareSuccessor(next);
          followup.adopt(next);
          followup.markAccepted(runId);
          await followup.settle(runId, {
            status: "ok",
            terminalReply: { disposition: "visible", text: "Answer" },
            replyText: "Answer",
          });
          followup.finishExecution(runId);
        }
        return dispatch(request);
      });
    }
    const endedChild = children[facts.arriving ? 0 : 1]!;
    if (facts.fails) {
      const dispatch = callGatewayMock.getMockImplementation()!;
      onTestFinished(() => void callGatewayMock.mockImplementation(dispatch));
      callGatewayMock.mockImplementation(async (request) => {
        const runId = request.params?.idempotencyKey;
        if (request.method !== "agent" || !String(runId).includes(endedChild.runId)) {
          return dispatch(request);
        }
        const input = [...sessionControllerMailboxes()]
          .flatMap((mailbox) => mailbox.entries)
          .find((entry) => entry.protocolRunId === runId);
        await expectDefined(input?.onTranscriptCommitted, "input commit callback")(String(runId));
        throw new Error("The turn failed");
      });
    }
    await registry.initSubagentRegistry();
    await registry.activateSubagentRegistry(() => context);
    const flushWakes = () =>
      queue ? vi.waitFor(() => expect(queue).toHaveLength(2)) : flushOwnedWork();
    await flushWakes();
    for (let index = 1; facts.arriving && index < children.length; index++) {
      await saveChild(index);
      bindChild(children[index]!);
      const { mock } = vi.mocked(maybeWakeRequesterAfterAllChildrenSettled);
      const seen = mock.calls.length;
      await registry.testing.sweepOnceForTests();
      await vi.waitFor(() => {
        const waited = mock.settledResults
          .slice(seen)
          .some(
            ({ type }, call) =>
              type === "fulfilled" &&
              mock.calls[seen + call]?.[0].settledEntry.runId === children[index]!.runId,
          );
        expect(waited || queue!.length > 2).toBe(true);
      });
      expect(queue).toHaveLength(2);
    }
    if (endTurn) {
      await registry.testing.sweepOnceForTests();
      await flushWakes();
      expect(getRequesterWakeCalls()).toHaveLength(0);
      const waiting = loadSubagentRegistryFromSqlite();
      expect(children.every((child) => waiting.get(child.runId)?.requesterSettleWake)).toBe(true);
      if (facts.stopped) {
        await registry.retireSubagentObligations(subagentRuns.get(endedChild.runId)!, () => {}, {
          requesterNotified: true,
        });
      }
      endTurn();
      await saveParent({ ...parent, lastRunId: turnRunId, status: "done", endedAt: at(10) });
    }
    if (!facts.busy) {
      await registry.testing.sweepOnceForTests();
    }
    await flushOwnedWork();
    if (followup) {
      expect(getRequesterWakeCalls()).toHaveLength(1);
      expect(getRequesterWakeCalls()[0]?.params?.idempotencyKey).toContain(newestRunId);
      isWorkerBusy = false;
      capacity.resolve();
      await flushOwnedWork();
      await expect(followup.take(0)).resolves.toMatchObject({ replyText: "Answer" });
    }

    expect(getRequesterWakeCalls()).toHaveLength(scenario.wakes);
    if (scenario.wakes === 2 && (facts.people || followup)) {
      for (const call of getRequesterWakeCalls()) {
        const message = String(call.params?.message);
        expect(children.filter((child) => message.includes(child.runId))).toHaveLength(1);
      }
    }
    if (facts.arriving) {
      expect(
        getRequesterWakeCalls().map((call) =>
          children.flatMap((child, index) =>
            String(call.params?.message).includes(child.runId) ? [index] : [],
          ),
        ),
      ).toEqual(facts.stopped ? [[1, 2, 3, 4]] : [[0], [1, 2, 3, 4]]);
    } else if (facts.fails) {
      expect(getRequesterWakeCalls()[1]?.params?.idempotencyKey).toContain(children[0]!.runId);
    }
    if (scenario.wakes === 1) {
      expect(getRequesterWakeCalls()[0]?.params?.idempotencyKey).toContain(
        children.at(olderStarts ? 0 : -1)!.runId,
      );
    }
    if (facts.older === "cancelled") {
      expect(getRequesterWakeCalls()[1]?.params?.idempotencyKey).toBe(savedRunIds.get(olderRunId));
    }
    if (facts.older || (scenario.wakes === 1 && !olderStarts)) {
      for (const input of queued) {
        expect(await readPendingOwed(input)).toBeUndefined();
      }
      const message = getRequesterWakeCalls()[0]?.params?.message;
      expect(children.filter((child) => String(message).includes(child.runId))).toEqual(
        facts.older || facts.arriving ? children.slice(1) : children,
      );
    }
    const saved = loadSubagentRegistryFromSqlite();
    for (const [index, child] of children.entries()) {
      const isWaiting = Boolean(facts.nested && index === 1);
      expect(Boolean(saved.get(child.runId)?.requesterSettleWake)).toBe(isWaiting);
      expect(saved.get(child.runId)?.delivery?.status).toBe("delivered");
    }
  });

  it.each([false, true])(
    "settles an ended child's restart-aborted delivery without replay (consumed=%s)",
    async (consumed) => {
      const context = createGatewayContext();
      await registry.initSubagentRegistry();
      await registry.activateSubagentRegistry(() => context);
      const child = visibleChild("ended-before-shutdown");
      const sessionEntry = await prepareChildSession(child.childSessionKey, "sess-ended-child");
      const requester = {
        agentId: "main",
        sessionKey: requesterSessionKey,
        storePath: getFixture().sessionStorePath,
        sessionId: getFixture().sessionStore[requesterSessionKey]!.sessionId,
      };
      const entered = createDeferred();
      const aborted = createDeferred();
      const dispatch = callGatewayMock.getMockImplementation()!;
      let attempts = 0;
      let deliveries = 0;
      callGatewayMock.mockImplementation(async (request) => {
        if (request.method !== "agent") {
          return dispatch(request);
        }
        attempts++;
        if (consumed) {
          const committed = await appendSessionTranscriptReport(requester, {
            kind: "custom",
            customTypes: ["synthetic-child-input"],
            selectReport: () => ({
              customType: "synthetic-child-input",
              content: [
                String(request.params?.message),
                JSON.stringify(request.params?.internalEvents ?? []),
              ].join("\n"),
              display: false,
            }),
          });
          expect(committed.ok).toBe(true);
          const runId = request.params?.idempotencyKey;
          const input = [...sessionControllerMailboxes()]
            .flatMap((mailbox) => mailbox.entries)
            .find((entry) => entry.protocolRunId === runId);
          await expectDefined(input?.onTranscriptCommitted, "input commit callback")(String(runId));
          deliveries++;
        }
        entered.resolve();
        await aborted.promise;
        return { status: "timeout", stopReason: "restart" } as Response;
      });
      onTestFinished(() => {
        aborted.resolve();
        resetGatewayWorkAdmission();
        callGatewayMock.mockImplementation(dispatch);
      });
      await registry.registerSubagentRun(
        createSubagentRunParams({
          ...child,
          sessionEntry,
          requesterSessionKey,
          requesterAgentId: "main",
          cleanup: "keep",
          gatewayContextResolver: context.resolveGatewayContext,
        }),
      );
      getLifecycleHandler()!({
        stream: "lifecycle",
        runId: child.runId,
        seq: 1,
        ts: Date.now(),
        sessionKey: child.childSessionKey,
        data: {
          phase: "end",
          endedAt: Date.now(),
          terminalReply: {
            disposition: "visible",
            text: "SAVED_COMPLETED_CHILD_RESULT",
          },
        },
      });
      await entered.promise;
      expect(loadSubagentRegistryFromSqlite().get(child.runId)?.completion?.resultText).toBe(
        "SAVED_COMPLETED_CHILD_RESULT",
      );
      markGatewayRestartDraining();
      aborted.resolve();
      await flushOwnedWork();
      expect(loadSubagentRegistryFromSqlite().get(child.runId)?.delivery?.status).toBe("delivered");
      await registry.resetSubagentRegistryForTests({ persist: false });
      resetGatewayWorkAdmission();
      const restarted = createGatewayContext();
      await registry.initSubagentRegistry();
      await registry.activateSubagentRegistry(() => restarted);
      await resumeMarkedSessions({
        context: restarted,
        signal: new AbortController().signal,
        log: { warn: vi.fn() },
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await registry.testing.sweepOnceForTests();
      await flushOwnedWork();
      expect(loadSubagentRegistryFromSqlite().get(child.runId)?.delivery?.status).toBe("delivered");
      await registry.testing.sweepOnceForTests();
      await flushOwnedWork();
      expect(deliveries).toBe(consumed ? 1 : 0);
      expect(attempts).toBe(1);
      const events = await loadTranscriptEvents(requester);
      expect(
        events.filter((event) => isRecord(event) && event.customType === "synthetic-child-input"),
      ).toHaveLength(consumed ? 1 : 0);
      const statuses = events.filter(
        (event) => isRecord(event) && event.customType === "subagent-completion",
      );
      expect(statuses).toEqual(
        consumed
          ? []
          : [
              expect.objectContaining({
                display: false,
                content: expect.stringContaining("SAVED_COMPLETED_CHILD_RESULT"),
                details: expect.objectContaining({ childRunIds: [child.runId] }),
              }),
            ],
      );
      if (!consumed) {
        expect(statuses[0]).not.toHaveProperty("excludeFromContext");
      }
    },
  );

  it("settles consumed results across separate owner partitions without replay", async () => {
    const contexts = [createGatewayContext(), createGatewayContext()];
    await registry.initSubagentRegistry();
    await registry.activateSubagentRegistry(() => contexts[0]!);
    const batchRunIds = ["partition-alpha", "partition-beta"];
    for (const [index, runId] of batchRunIds.entries()) {
      const childSessionKey = `agent:main:subagent:${runId}`;
      const sessionEntry = await prepareChildSession(childSessionKey, `sess-${runId}`);
      await registry.addSubagentRunForTests({
        runId,
        childSessionKey,
        childAgentId: "main",
        childSessionIdentity: sessionEntry,
        requesterSessionKey,
        requesterAgentId: "main",
        expectsCompletionMessage: true,
        completionTarget: "parent",
        endedAt: Date.now(),
        outcome: { status: "ok" },
        completion: { required: true, resultText: `Saved answer from ${runId}` },
        delivery: {
          status: "pending",
          requesterDelivery: { state: "consumed", runId: "shared-requester", at: Date.now() },
        },
        requesterSettleWake: {
          status: "pending",
          attemptCount: 1,
          requesterYieldBatch: true,
          requesterRunId: "shared-requester",
          yieldedFinalDeliverable: true,
          batchRunIds,
          rearmGeneration: 1,
        },
      });
      bindGatewayContextResolver(subagentRuns.get(runId)!, contexts[index]!.resolveGatewayContext);
    }
    for (const runId of batchRunIds) {
      registry.resumeSubagentRun(runId);
      await flushOwnedWork();
      expect(loadSubagentRegistryFromSqlite().get(runId)?.delivery?.status).toBe("delivered");
    }
    expect(getRequesterWakeCalls()).toEqual([]);
    const events = await loadTranscriptEvents({
      agentId: "main",
      sessionKey: requesterSessionKey,
      storePath: getFixture().sessionStorePath,
      sessionId: getFixture().sessionStore[requesterSessionKey]!.sessionId,
    });
    const reports = events.filter(
      (event) => isRecord(event) && event.customType === "subagent-completion",
    );
    expect(reports).toEqual([]);
  });

  it.each([false, true])(
    "settles a live child at shutdown (pending Stop=%s)",
    async (pendingStop) => {
      const context = createGatewayContext();
      const resolver = expectDefined(context.resolveGatewayContext, "draining Gateway context");
      await registry.initSubagentRegistry();
      await registry.activateSubagentRegistry(resolver);
      const child = visibleChild("shutdown-stop");
      const sessionEntry = await prepareChildSession(child.childSessionKey, "sess-shutdown-stop");
      await registry.addSubagentRunForTests({
        ...child,
        childSessionIdentity: sessionEntry,
        requesterSessionKey,
        killIntent: pendingStop
          ? { requestedAt: Date.now(), reason: "operator requested Stop" }
          : undefined,
      });
      bindGatewayContextResolver(subagentRuns.get(child.runId)!, resolver);
      const claim = claimAgentRunContext(
        child.runId,
        { sessionKey: child.childSessionKey, sessionId: sessionEntry.sessionId },
        { trackOwner: true },
      );
      onTestFinished(() => releaseAgentRunContext(child.runId, claim));

      await registry.terminateLiveSubagentsForShutdown(resolver);

      const settled = loadSubagentRegistryFromSqlite().get(child.runId);
      expect(settled).toMatchObject({
        endedReason: pendingStop ? "subagent-killed" : "subagent-error",
        execution: {
          status: "terminal",
          outcome: {
            status: "error",
            error: pendingStop ? "operator requested Stop" : "Gateway stopped",
          },
        },
      });
      expect(settled?.killIntent).toBeUndefined();
    },
  );

  it.each(["yielded settle", "aborted announce", "aborted consumed announce"] as const)(
    "preserves a child outcome in model-visible history through spawn, drain, restart and %s",
    async (shape) => {
      const child = visibleChild(`drain-${shape.replaceAll(" ", "-")}`);
      const yielded = !shape.startsWith("aborted");
      const previousConfig = getRuntimeConfig();
      const cfg: OpenClawConfig = {
        ...previousConfig,
        commands: { ...previousConfig.commands, ownerAllowFrom: ["discord:111"] },
      };
      setRuntimeConfigSnapshot(cfg);
      vi.mocked(getRuntimeConfig).mockReturnValue(cfg);
      const context = createGatewayContext();
      const principal = expectDefined(
        decideChannelOwnerPrincipal(cfg, {
          channelId: "discord",
          accountId: "default",
          senderId: "111",
        }),
        "configured restart requester",
      );
      const operatorAuthority = captureChannelOperatorRunAuthority({
        ...principal,
        getRuntimeConfig: () => cfg,
      });
      const requesterOperatorSource = expectDefined(
        captureQueuedOperatorRecoverySource(operatorAuthority),
        "saved spawning requester",
      );
      expect(requesterOperatorSource.kind).toBe("channel-owner");
      await registry.initSubagentRegistry();
      await registry.activateSubagentRegistry(() => context);
      const sessionEntry = await prepareChildSession(child.childSessionKey, `sess-${child.runId}`);
      await withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, () =>
        withOperatorToolGatewayAuthority(
          {
            operatorRunAuthority: operatorAuthority,
            operatorRoleActor: { kind: "system" },
            scopes: operatorAuthority.scopes,
          },
          () =>
            registry.registerSubagentRun(
              createSubagentRunParams({
                ...child,
                sessionEntry,
                requesterSessionKey,
                requesterAgentId: "main",
                requesterTurnRunId: yielded ? "before-drain" : undefined,
                cleanup: "delete",
                gatewayContextResolver: context.resolveGatewayContext,
              }),
            ),
        ),
      );
      expect(loadSubagentRegistryFromSqlite().get(child.runId)?.requesterOperatorSource).toEqual(
        requesterOperatorSource,
      );
      const claim = claimAgentRunContext(
        child.runId,
        { sessionKey: child.childSessionKey, sessionId: sessionEntry.sessionId },
        { trackOwner: true },
      );
      onTestFinished(() => releaseAgentRunContext(child.runId, claim));
      if (yielded) {
        await createRequesterYieldTool(requesterSessionKey, "before-drain").execute("yield", {});
        await settleTurn("before-drain", [child]);
      }
      await registry.terminateLiveSubagentsForShutdown(
        expectDefined(context.resolveGatewayContext, "draining Gateway context"),
      );
      releaseAgentRunContext(child.runId, claim);
      await flushOwnedWork();
      expect(loadSubagentRegistryFromSqlite().get(child.runId)?.execution.outcome).toMatchObject({
        status: "error",
        error: "Gateway stopped",
      });
      await registry.resetSubagentRegistryForTests({ persist: false });

      const requester = {
        agentId: "main",
        sessionKey: requesterSessionKey,
        storePath: getFixture().sessionStorePath,
        sessionId: getFixture().sessionStore[requesterSessionKey]!.sessionId,
      };
      const dispatch = callGatewayMock.getMockImplementation()!;
      onTestFinished(() => {
        callGatewayMock.mockImplementation(dispatch);
      });
      let dispatchCount = 0;
      callGatewayMock.mockImplementation(async (request) => {
        if (request.method !== "agent") {
          return dispatch(request);
        }
        dispatchCount += 1;
        const runId = request.params?.idempotencyKey;
        const input = [...sessionControllerMailboxes()]
          .flatMap((mailbox) => mailbox.entries)
          .find((entry) => entry.protocolRunId === runId);
        if (yielded || shape === "aborted consumed announce") {
          expect(request.params?.inputProvenance).toMatchObject({
            sourceTool: yielded ? "subagent_settle" : "subagent_announce",
            sourceSessionKey: child.childSessionKey,
          });
          const committed = await appendSessionTranscriptReport(requester, {
            kind: "custom",
            customTypes: ["synthetic-child-input"],
            selectReport: () => ({
              customType: "synthetic-child-input",
              content: [
                String(request.params?.message),
                JSON.stringify(request.params?.internalEvents ?? []),
              ].join("\n"),
              display: false,
            }),
          });
          expect(committed.ok).toBe(true);
          await expectDefined(
            input?.onTranscriptCommitted,
            "completion input commit callback",
          )(String(runId));
        }
        return {
          status: "ok",
          result: {
            payloads: [],
            meta: { durationMs: 1, [yielded ? "yielded" : "aborted"]: true },
          },
        } as Response;
      });
      const restarted = createGatewayContext();
      await registry.initSubagentRegistry();
      await registry.activateSubagentRegistry(() => restarted);
      await resumeMarkedSessions({
        context: restarted,
        signal: new AbortController().signal,
        log: { warn: vi.fn() },
      });
      await registry.testing.sweepOnceForTests();
      await flushOwnedWork();
      expect(dispatchCount).toBeGreaterThan(0);
      const events = await loadTranscriptEvents(requester);
      const statuses = events.filter(
        (event) => isRecord(event) && event.customType === "subagent-completion",
      );
      const inputs = events.filter(
        (event) => isRecord(event) && event.customType === "synthetic-child-input",
      );
      const consumed = yielded || shape === "aborted consumed announce";
      expect(statuses).toHaveLength(consumed ? 0 : 1);
      expect(inputs).toHaveLength(consumed ? 1 : 0);
      const history = consumed ? inputs : statuses;
      expect(history[0]).toMatchObject({ type: "custom_message", display: false });
      expect(history[0]).not.toHaveProperty("excludeFromContext");
      const content = history.map((event) => (isRecord(event) ? event.content : "")).join("\n");
      if (!consumed) {
        expect(content).toContain(child.childSessionKey);
      }
      expect(content).toContain(child.runId);
      expect(content).toMatch(/Gateway stopped|Gateway restart/);
    },
  );

  it("wakes a yielded parent when startup fails its child's unreachable yield", async () => {
    const child = visibleChild("restart-lost-yield");
    const parentRunId = "parent-before-restart";
    await spawnVisibleChild({ ...child, requesterTurnRunId: parentRunId });
    await createRequesterYieldTool(requesterSessionKey, parentRunId).execute("yield", {});
    await settleTurn(parentRunId, [child]);
    const entry = getFixture().sessionStore[child.childSessionKey]!;
    getLifecycleHandler()!({
      stream: "lifecycle",
      runId: child.runId,
      seq: 1,
      ts: Date.now(),
      sessionKey: child.childSessionKey,
      data: { phase: "end", yielded: true },
    });
    await flushOwnedWork();
    expect(subagentRuns.get(child.runId)?.pauseReason).toBe("sessions_yield");
    const restartInput = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
    onTestFinished(() => restartInput.mockRestore());
    const parent = getFixture().sessionStore[requesterSessionKey]!;
    for (const data of [
      { phase: "start" },
      { phase: "end", yielded: true, livenessState: "paused", stopReason: "end_turn" },
    ]) {
      await persistGatewaySessionLifecycleEvent({
        sessionKey: requesterSessionKey,
        agentId: "main",
        event: { runId: parentRunId, sessionId: parent.sessionId, ts: Date.now(), data },
      });
    }
    for (const data of [
      { phase: "start" },
      { phase: "end", yielded: true, livenessState: "paused", stopReason: "end_turn" },
    ]) {
      await persistGatewaySessionLifecycleEvent({
        sessionKey: child.childSessionKey,
        agentId: "main",
        event: { runId: child.runId, sessionId: entry.sessionId, ts: Date.now(), data },
      });
    }
    await resumeMarkedSessions({
      context: createGatewayContext(),
      signal: new AbortController().signal,
      log: { warn: vi.fn() },
    });
    await flushOwnedWork();
    expect(
      loadExactSessionEntryReadOnly({
        agentId: "main",
        sessionKey: child.childSessionKey,
      })?.entry.status,
    ).toBe("failed");
    expect(
      loadExactSessionEntryReadOnly({ agentId: "main", sessionKey: requesterSessionKey })?.entry
        .status,
    ).not.toBe("failed");
    expect(restartInput).not.toHaveBeenCalled();
    expect(subagentRuns.get(child.runId)?.execution.outcome).toMatchObject({
      status: "error",
      error: expect.stringContaining("no registered continuation can resume it"),
    });
    expect(getRequesterWakeCalls()).toHaveLength(1);
    expect(getRequesterWakeCalls()[0]?.params).toMatchObject({
      inputProvenance: { kind: "inter_session", sourceTool: "subagent_settle" },
    });
    await waitForDeliveredCleanup(child.runId);
  });
}
