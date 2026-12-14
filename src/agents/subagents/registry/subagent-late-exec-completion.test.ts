import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./subagent-registry.mocks.shared.js";
import "./subagent-registry.persistence.mocks.test-support.js";

// oxfmt-ignore
import { useSubagentPersistenceFixture } from "./subagent-registry.persistence-fixture.test-support.js";
import { captureCompletedLateExecResult } from "../../../auto-reply/reply/agent-runner-execution-outcome.js";
import {
  appendTranscriptMessage,
  replaceSessionEntry,
  updateSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { decideChannelOwnerPrincipal } from "../../../gateway/operator-admission.js";
import { captureChannelOperatorRunAuthority } from "../../../gateway/operator-run-authority.js";
import { captureQueuedOperatorRecoverySource } from "../../../gateway/operator-run-recovery-source.js";
import * as recovery from "../../../gateway/operator-run-recovery.js";
import {
  createOperatorRecoveryFixture,
  pairedOperator,
} from "../../../gateway/operator-run-recovery.test-support.js";
import { readOperatorToolGatewayAuthority } from "../../../gateway/operator-tool-gateway-authority.js";
import { handleChatAbortRequestWithLifecycle } from "../../../gateway/server-methods/chat-abort-handler.js";
import {
  createChatAbortContext,
  invokeChatAbortHandler,
} from "../../../gateway/server-methods/chat.abort.test-helpers.js";
import { createContext } from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { GatewayOperatorAccessUnavailableError } from "../../../infra/operator-authority-error.js";
import { chatRef } from "../../../sessions/chat-ref.js";
import { withSessionTurn } from "../../../sessions/session-controller.admission.js";
import { hasNetworkChildResult } from "../../../sessions/session-controller.child-result.js";
import { adoptSessionControllerSource } from "../../../sessions/session-controller.mailbox.js";
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db.js";
import { ensureGatewayOwnerProfile } from "../../../state/user-profiles.js";
import type { EmbeddedAgentRunResult } from "../../embedded-agent-runner/types.js";
import * as output from "../announce/subagent-announce-output.js";
import * as announceRuntime from "../announce/subagent-announce.runtime.js";
import {
  bindLateExecCompletion,
  deliverLateExecCompletion,
} from "./subagent-late-exec-completion.js";
import { SESSION_DELIVERY_DEADLINE_MS } from "./subagent-registry-helpers.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "./subagent-registry-persistence.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import { createCanonicalSubagentRunFixture } from "./subagent-registry.persistence.test-support.js";
import {
  addSubagentRunForTests,
  activateSubagentRegistry,
  testing,
} from "./subagent-registry.test-helpers.js";

describe("late command completion", () => {
  const fixture = useSubagentPersistenceFixture();
  beforeEach(() => fixture.allocateStateDir());

  async function setup(consumed = true) {
    const person = ensureGatewayOwnerProfile("Synthetic late-result requester");
    const context = createContext();
    context.resolveGatewayContext = () => context;
    const requester = await createOperatorRecoveryFixture({
      stateDir: fixture.stateDir,
      profileId: person.id,
      context,
      config: {},
      device: pairedOperator(),
    });
    await updateSessionEntry(requester.target, () => ({ updatedAt: Date.now() }));
    const run = createCanonicalSubagentRunFixture({
      runId: "original-task",
      generation: 1,
      childAgentId: "main",
      childSessionKey: "agent:main:subagent:late-result",
      childSessionIdentity: { sessionId: "child-session", lifecycleRevision: "child-revision" },
      requesterAgentId: "main",
      requesterSessionKey: requester.target.sessionKey,
      requesterStorePath: requester.target.storePath,
      requesterDisplayKey: "requester",
      requesterOrigin: { channel: "webchat" },
      requesterOperatorSource: expectDefined(
        captureQueuedOperatorRecoverySource(requester.sourceAuthority),
        "durable requester",
      ),
      completionRequesterSessionId: requester.target.sessionId,
      completionRequesterLifecycleRevision: "original-lifecycle",
      completionTarget: "parent",
      watchdogStopped: true,
      cleanup: "keep",
      createdAt: Date.now() - 100,
      endedAt: Date.now(),
      outcome: { status: "error", error: "run stalled" },
      cleanupCompletedAt: Date.now(),
      task: "Retained original assignment ".repeat(20),
      delivery: {
        status: "delivered",
        requesterDelivery: {
          state: consumed ? "consumed" : "waiting",
          runId: "failure-review",
          at: Date.now(),
        },
      },
    });
    const childState = (lastRunId: string, status: SessionEntry["status"]) =>
      replaceSessionEntry(
        { agentId: "main", sessionKey: run.childSessionKey, storePath: requester.target.storePath },
        {
          sessionId: "child-session",
          lifecycleRevision: "child-revision",
          updatedAt: Date.now(),
          lastRunId,
          status,
        },
      );
    await childState("C1", undefined);
    await addSubagentRunForTests(run);
    const current = () => expectDefined(subagentRuns.get(run.runId), "original assignment");
    const persisted = () =>
      expectDefined(loadSubagentRegistryFromSqlite().get(run.runId), "saved assignment");
    const original = persisted();
    const completions = new Map<
      string,
      NonNullable<Awaited<ReturnType<typeof bindLateExecCompletion>>>
    >();
    const bind = async (continuationRunId: string, sourceRunId = run.runId) => {
      const complete = await bindLateExecCompletion({
        sourceRunId,
        continuationRunId,
        child: chatRef({
          agentId: "main",
          sessionKey: run.childSessionKey,
          storePath: requester.target.storePath,
        }),
        assertCurrent() {},
      });
      if (complete) {
        completions.set(continuationRunId, complete);
      }
    };
    const finish = async (
      runId: string,
      result: EmbeddedAgentRunResult = {
        meta: {
          durationMs: 0,
          terminalReply: { disposition: "visible", text: "Confirmed result" },
        },
      },
      status: "ok" | "failed" = "ok",
    ) =>
      captureCompletedLateExecResult(
        {
          runId,
          outcome: {
            kind: "settled",
            status,
            result,
            resolved: { provider: "test", model: "test" },
            fallback: { exhausted: false, attempts: [] },
            autoCompactionCount: 0,
          },
        },
        expectDefined(completions.get(runId), "bound continuation"),
      );
    const deliver = () => deliverLateExecCompletion(current(), () => context);
    return {
      person,
      context,
      requester,
      run,
      childState,
      current,
      persisted,
      original,
      bind,
      finish,
      deliver,
    };
  }

  it.each([
    { sources: ["original-task", "C1"], failedFirst: undefined, restart: false },
    { sources: ["original-task", "original-task"], failedFirst: "failed" as const, restart: false },
    { sources: ["original-task", "C1", "C1"], failedFirst: "interrupted" as const, restart: true },
  ])(
    "delivers network provenance (sources=$sources, intermediate=$failedFirst, restart=$restart)",
    async ({ sources, failedFirst, restart }) => {
      const f = await setup();
      const finalRunId = `C${sources.length}`;
      let completed = false;
      const answer = vi
        .spyOn(output, "readSubagentRunFinalAnswerEvidence")
        .mockImplementation(async (run) => {
          return completed && run.runId === finalRunId
            ? { text: "Verified command result", turnTainted: true }
            : undefined;
        });
      let consumed = false;
      const messages: unknown[] = [];
      const dispatch = vi
        .spyOn(announceRuntime, "dispatchGatewayMethodInProcess")
        .mockImplementation(async function <T>(
          ...[method, params, options]: Parameters<
            typeof announceRuntime.dispatchGatewayMethodInProcess
          >
        ) {
          expect(method).toBe("agent");
          expect(params).toMatchObject({
            sessionKey: f.run.requesterSessionKey,
            deliver: false,
            channel: "webchat",
            inputProvenance: {
              sourceTool: "subagent_settle",
              sourceSessionKey: f.run.childSessionKey,
            },
          });
          expect(params.to).toBeUndefined();
          expect(options?.privateCompletion).toBe(true);
          expect(readOperatorToolGatewayAuthority()?.operatorRunAuthority?.profileId).toBe(
            f.person.id,
          );
          const input = expectDefined(options?.controllerInput, "owned correction input");
          expect(hasNetworkChildResult(input)).toBe(true);
          messages.push(params);
          adoptSessionControllerSource(input, {
            protocolRunId: String(params.idempotencyKey),
            target: expectDefined(input.target, "requester target"),
            policy: input.policy,
            adapter: {},
          });
          return await withSessionTurn(
            {
              sessionKey: f.run.requesterSessionKey,
              sessionId: f.requester.target.sessionId,
              target: expectDefined(input.target, "requester target"),
              controllerInput: input,
            },
            async (operation) => {
              expect(hasNetworkChildResult(expectDefined(operation, "receiving operation"))).toBe(
                true,
              );
              return {
                status: "ok",
                inputProcessingCompleted: consumed,
                result: { payloads: [] },
              } as T;
            },
          );
        });

      await replaceSessionEntry(
        {
          agentId: "main",
          sessionKey: f.run.childSessionKey,
          storePath: f.requester.target.storePath,
        },
        { sessionId: "replacement-child", updatedAt: Date.now() },
      );
      await f.bind("C1");
      expect(f.persisted().lateExecCompletion).toBeUndefined();
      await f.childState("C1", undefined);
      await f.bind("C1");
      await f.deliver();
      expect(dispatch).not.toHaveBeenCalled();

      if (failedFirst) {
        await f.childState("C1", failedFirst);
        await f.deliver();
        expect(f.persisted().lateExecCompletion?.settled).not.toBe(true);
      }
      for (let index = 1; index < sources.length; index++) {
        if (restart) {
          await closeOpenClawStateDatabaseAsync();
          subagentRuns.clear();
          await restoreSubagentRunsFromDisk({ runs: subagentRuns });
        }
        const runId = `C${index + 1}`;
        await f.childState(runId, undefined);
        await f.bind(runId, sources[index]);
        expect(f.persisted().lateExecCompletion?.runId).toBe(runId);
        await f.deliver();
        expect(dispatch).not.toHaveBeenCalled();
      }
      completed = true;
      await f.childState(finalRunId, "done");
      await f.finish(finalRunId);
      await f.deliver();
      expect(dispatch).toHaveBeenCalledOnce();
      const frozen = f.persisted().lateExecCompletion;
      expect(frozen).toMatchObject({ runId: finalRunId, turnTainted: true });
      expect(frozen?.pendingMessage).toContain("Verified command result");
      expect(frozen).not.toHaveProperty("previousRunIds");
      await f.bind("C3");
      expect(f.persisted().lateExecCompletion).toEqual(frozen);

      if (restart) {
        await closeOpenClawStateDatabaseAsync();
        subagentRuns.clear();
        await restoreSubagentRunsFromDisk({ runs: subagentRuns });
      }
      answer.mockClear().mockResolvedValue({ text: "Unrelated clean result" });
      consumed = true;
      await f.deliver();
      expect(answer).not.toHaveBeenCalled();
      expect(messages[1]).toEqual(messages[0]);
      expect(f.persisted().lateExecCompletion).toEqual({ runId: finalRunId, settled: true });
      await f.bind("C4");
      await f.deliver();
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(f.persisted().execution).toEqual(f.original.execution);
      expect(f.persisted().delivery).toEqual(f.original.delivery);
      expect(f.persisted().task).toBe(f.original.task);
    },
  );

  it("keeps a correction through policy outage but retires a removed channel owner", async () => {
    const f = await setup();
    const sender = { channelId: "discord", accountId: "default", senderId: "123456789012345678" };
    const config = { commands: { ownerAllowFrom: [`discord:${sender.senderId}`] } };
    f.requester.setConfig(config);
    const principal = expectDefined(
      decideChannelOwnerPrincipal(config, sender),
      "listed channel owner",
    );
    const original = captureChannelOperatorRunAuthority({
      ...principal,
      getRuntimeConfig: f.context.getRuntimeConfig,
    });
    const source = expectDefined(
      captureQueuedOperatorRecoverySource(original),
      "saved owner source",
    );
    expect(source.kind).toBe("channel-owner");
    const accepted = await recovery.restoreGatewayQueuedOperatorRecovery({
      source,
      context: f.context,
      assertCurrent() {},
    });
    accepted.release();
    await addSubagentRunForTests({ ...f.current(), requesterOperatorSource: source });
    await f.bind("C1");
    await f.childState("C1", "done");
    vi.spyOn(output, "readSubagentRunFinalAnswerEvidence").mockResolvedValue({
      text: "Confirmed task result",
      turnTainted: true,
    });
    const dispatch = vi.spyOn(announceRuntime, "dispatchGatewayMethodInProcess");
    await f.finish("C1");
    const getConfig = f.context.getRuntimeConfig;
    let unavailable = true;
    f.context.getRuntimeConfig = () => {
      if (unavailable) {
        throw new GatewayOperatorAccessUnavailableError();
      }
      return getConfig();
    };
    await f.deliver();
    expect(f.persisted().lateExecCompletion?.pendingMessage).toContain("Confirmed task result");
    expect(f.persisted().lateExecCompletion?.settled).not.toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
    unavailable = false;
    f.requester.setConfig({ commands: { ownerAllowFrom: [] } });
    await expect(
      recovery.restoreGatewayQueuedOperatorRecovery({
        source,
        context: f.context,
        assertCurrent() {},
      }),
    ).rejects.toMatchObject({ refusal: "owner-removed" });
    await f.deliver();
    expect(f.persisted().lateExecCompletion).toEqual({ runId: "C1", settled: true });
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.persisted().execution).toEqual(f.original.execution);
    expect(f.persisted().delivery).toEqual(f.original.delivery);
  });

  it("parent Stop retires a correction held by temporary admission failure", async () => {
    const f = await setup();
    await f.bind("C1");
    await f.childState("C1", "done");
    vi.spyOn(output, "readSubagentRunFinalAnswerEvidence").mockResolvedValue({
      text: "Late successful result",
      turnTainted: true,
    });
    await f.finish("C1");
    const admission = vi
      .spyOn(recovery, "restoreGatewayQueuedOperatorRecovery")
      .mockRejectedValue(new GatewayOperatorAccessUnavailableError());
    const dispatch = vi
      .spyOn(announceRuntime, "dispatchGatewayMethodInProcess")
      .mockResolvedValue({ status: "ok", inputProcessingCompleted: true });
    await f.deliver();
    expect(f.persisted().lateExecCompletion?.pendingMessage).toContain("Late successful result");
    expect(dispatch).not.toHaveBeenCalled();
    const failure = f.persisted();
    const respond = await invokeChatAbortHandler({
      handler: (request) =>
        handleChatAbortRequestWithLifecycle(request, { cascadeDescendants: true }),
      context: createChatAbortContext(),
      request: { sessionKey: f.run.requesterSessionKey, agentId: "main" },
      client: { connId: "requester", connect: { scopes: ["operator.write"] } },
    });
    expect(respond.mock.calls.at(-1)?.[0]).toBe(true);
    expect(respond.mock.calls.at(-1)?.[1]).toMatchObject({ aborted: true });
    expect(f.persisted().lateExecCompletion?.settled).toBe(true);
    admission.mockRestore();
    await activateSubagentRegistry(() => f.context);
    await testing.sweepOnceForTests();
    await f.deliver();
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.persisted().execution).toEqual(failure.execution);
    expect(f.persisted().delivery).toEqual(failure.delivery);
  });

  it.each([false, true])(
    "retains a linked terminal success until failure consumption or its existing deadline (expired=%s)",
    async (expired) => {
      const f = await setup(false);
      await f.bind("C1");
      await f.childState("C1", "done");
      const answer = vi
        .spyOn(output, "readSubagentRunFinalAnswerEvidence")
        .mockImplementation(async (run) =>
          run.runId === "C1"
            ? { text: "Retained successful C1 result", turnTainted: true }
            : { text: "Failed C2 progress" },
        );
      const dispatch = vi
        .spyOn(announceRuntime, "dispatchGatewayMethodInProcess")
        .mockResolvedValue({ status: "ok", inputProcessingCompleted: true });
      await f.finish("C1");
      await f.bind("C2", "C1");
      await f.childState("C2", "failed");
      await f.deliver();
      expect(dispatch).not.toHaveBeenCalled();
      expect(f.persisted().lateExecCompletion).toMatchObject({ runId: "C1", turnTainted: true });
      if (expired) {
        const clock = vi
          .spyOn(Date, "now")
          .mockReturnValue(f.original.execution.endedAt! + SESSION_DELIVERY_DEADLINE_MS);
        try {
          await f.deliver();
          expect(f.persisted().lateExecCompletion).toEqual({ runId: "C1", settled: true });
          expect(dispatch).not.toHaveBeenCalled();
          expect(f.persisted().execution).toEqual(f.original.execution);
          expect(f.persisted().delivery).toEqual(f.original.delivery);
        } finally {
          clock.mockRestore();
        }
        return;
      }
      await closeOpenClawStateDatabaseAsync();
      subagentRuns.clear();
      await restoreSubagentRunsFromDisk({ runs: subagentRuns });
      const deliveredFailure = {
        status: "delivered" as const,
        requesterDelivery: { state: "consumed" as const, runId: "failure-review", at: Date.now() },
      };
      await addSubagentRunForTests({ ...f.current(), delivery: deliveredFailure });
      await f.deliver();
      expect(dispatch).toHaveBeenCalledOnce();
      expect(dispatch.mock.calls[0]?.[1]).toMatchObject({
        message: expect.stringContaining("Retained successful C1 result"),
        idempotencyKey: expect.stringContaining(":C1"),
      });
      expect(JSON.stringify(dispatch.mock.calls)).not.toContain("Failed C2 progress");
      expect(answer).toHaveBeenCalledWith(expect.objectContaining({ runId: "C1" }));
      expect(f.persisted().execution).toEqual(f.original.execution);
      expect(f.persisted().delivery).toEqual(deliveredFailure);
    },
  );

  it.each(["yielded", "continuationPending"] as const)(
    "does not promote a marked attempt rejected by the execution owner (%s)",
    async (pending) => {
      const f = await setup();
      const target = {
        agentId: "main",
        storePath: f.requester.target.storePath,
        sessionKey: f.run.childSessionKey,
        sessionId: "child-session",
      };
      await addSubagentRunForTests({
        ...f.current(),
        execution: { ...f.current().execution, transcriptTarget: target },
      });
      const original = f.persisted();
      const append = async (runId: string, text: string) => {
        const timestamp = Date.now();
        await appendTranscriptMessage(target, {
          message: {
            role: "assistant",
            content: text,
            stopReason: "stop",
            timestamp,
            __openclaw: { runId, runTerminal: true, turnTainted: true },
          },
        });
        await expect(
          output.readSubagentRunFinalAnswerEvidence({ ...f.current(), runId }),
        ).resolves.toMatchObject({ text, completedAt: timestamp, turnTainted: true });
      };
      const reopen = async () => {
        await fixture.settle();
        await closeOpenClawStateDatabaseAsync();
        subagentRuns.clear();
        await restoreSubagentRunsFromDisk({ runs: subagentRuns });
      };
      const dispatch = vi
        .spyOn(announceRuntime, "dispatchGatewayMethodInProcess")
        .mockResolvedValue({ status: "ok", inputProcessingCompleted: true });
      await f.bind("C1");
      await append("C1", "Checkpoint: more work remains.");
      await f.finish("C1", {
        meta: {
          durationMs: 0,
          [pending]: true,
          terminalReply: { disposition: "visible", text: "Checkpoint: more work remains." },
        },
      });
      expect(f.persisted().lateExecCompletion).toEqual({ runId: "C1" });
      await activateSubagentRegistry(() => f.context);
      await testing.sweepOnceForTests();
      await fixture.settle();
      const beforeRestart = f.persisted().lateExecCompletion;
      await reopen();
      await testing.sweepOnceForTests();
      await fixture.settle();
      expect(dispatch.mock.calls.map(([, params]) => params.message)).toEqual([]);
      expect([beforeRestart, f.persisted().lateExecCompletion]).toEqual([
        { runId: "C1" },
        { runId: "C1" },
      ]);

      await f.childState("C2", "done");
      await f.bind("C2", "C1");
      await append("C2", "Confirmed complete result.");
      await f.finish("C2");
      await fixture.settle();
      await testing.sweepOnceForTests();
      await fixture.settle();
      await reopen();
      await testing.sweepOnceForTests();
      await fixture.settle();
      expect(dispatch.mock.calls.map(([, params]) => params.message)).toEqual([
        expect.stringContaining("Confirmed complete result."),
      ]);
      expect(JSON.stringify(dispatch.mock.calls)).not.toContain("Checkpoint: more work remains.");
      expect(f.persisted().lateExecCompletion).toEqual({ runId: "C2", settled: true });
      expect(f.persisted().execution).toEqual(original.execution);
      expect(f.persisted().delivery).toEqual(original.delivery);
    },
  );

  it("does not borrow an unrelated latest answer or continue a superseded assignment", async () => {
    const f = await setup();
    const answer = vi
      .spyOn(output, "readSubagentRunFinalAnswerEvidence")
      .mockResolvedValue({ text: "Nonterminal C1 progress" });
    const dispatch = vi.spyOn(announceRuntime, "dispatchGatewayMethodInProcess");
    await f.bind("C1");
    for (const result of [
      {
        meta: {
          durationMs: 0,
          yielded: true,
          terminalReply: { disposition: "visible" as const, text: "Checkpoint" },
        },
      },
      {
        meta: {
          durationMs: 0,
          continuationPending: true as const,
          terminalReply: { disposition: "visible" as const, text: "Checkpoint" },
        },
      },
      {
        meta: {
          durationMs: 0,
          terminalReply: { disposition: "visible" as const, text: "Failed progress" },
        },
      },
    ]) {
      await f.finish(
        "C1",
        result,
        result.meta.yielded || result.meta.continuationPending ? "ok" : "failed",
      );
      expect(f.persisted().lateExecCompletion?.pendingMessage).toBeUndefined();
    }
    await f.childState("unrelated-latest-run", "done");
    await f.deliver();
    expect(f.persisted().lateExecCompletion).toEqual({ runId: "C1" });
    expect(dispatch).not.toHaveBeenCalled();
    answer.mockClear();
    await f.bind("unrelated-success", "unrelated-latest-run");
    expect(f.persisted().lateExecCompletion?.runId).toBe("C1");

    const other = {
      ...f.run,
      runId: "new-assignment",
      taskRunId: "new-assignment",
      generation: 2,
      task: "An unrelated assignment",
      watchdogStopped: undefined,
      execution: { ...f.run.execution, outcome: { status: "ok" as const } },
    };
    await addSubagentRunForTests(other);
    const otherBefore = loadSubagentRegistryFromSqlite().get(other.runId);
    await f.bind("late-original-command");
    expect(f.persisted().lateExecCompletion?.runId).toBe("C1");
    await f.deliver();
    expect(answer).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(loadSubagentRegistryFromSqlite().get(other.runId)).toEqual(otherBefore);
    expect(f.persisted().execution).toEqual(f.original.execution);
    expect(f.persisted().delivery).toEqual(f.original.delivery);
  });
});
