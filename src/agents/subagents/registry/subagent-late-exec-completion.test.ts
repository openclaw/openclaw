import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./subagent-registry.mocks.shared.js";
import "./subagent-registry.persistence.mocks.test-support.js";

// oxfmt-ignore
import { useSubagentPersistenceFixture } from "./subagent-registry.persistence-fixture.test-support.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { captureQueuedOperatorRecoverySource } from "../../../gateway/operator-run-recovery-source.js";
import {
  createOperatorRecoveryFixture,
  pairedOperator,
} from "../../../gateway/operator-run-recovery.test-support.js";
import { readOperatorToolGatewayAuthority } from "../../../gateway/operator-tool-gateway-authority.js";
import { createContext } from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { withSessionTurn } from "../../../sessions/session-controller.admission.js";
import { hasNetworkChildResult } from "../../../sessions/session-controller.child-result.js";
import { adoptSessionControllerSource } from "../../../sessions/session-controller.mailbox.js";
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db.js";
import { ensureGatewayOwnerProfile } from "../../../state/user-profiles.js";
import * as output from "../announce/subagent-announce-output.js";
import * as announceRuntime from "../announce/subagent-announce.runtime.js";
import {
  bindLateExecCompletion,
  deliverLateExecCompletion,
} from "./subagent-late-exec-completion.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "./subagent-registry-persistence.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import { createCanonicalSubagentRunFixture } from "./subagent-registry.persistence.test-support.js";
import { addSubagentRunForTests } from "./subagent-registry.test-helpers.js";

describe("late command completion", () => {
  const fixture = useSubagentPersistenceFixture();
  beforeEach(() => fixture.allocateStateDir());

  async function setup() {
    const person = ensureGatewayOwnerProfile("Synthetic late-result requester");
    const context = createContext();
    const requester = await createOperatorRecoveryFixture({
      stateDir: fixture.stateDir,
      profileId: person.id,
      context,
      config: {},
      device: pairedOperator(),
    });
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
        requesterDelivery: { state: "consumed", runId: "failure-review", at: Date.now() },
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
    await childState("C1", "waiting");
    await addSubagentRunForTests(run);
    const current = () => expectDefined(subagentRuns.get(run.runId), "original assignment");
    const persisted = () =>
      expectDefined(loadSubagentRegistryFromSqlite().get(run.runId), "saved assignment");
    const original = persisted();
    const bind = (
      continuationRunId: string,
      childSessionId = "child-session",
      sourceRunId = run.runId,
    ) =>
      bindLateExecCompletion({
        sourceRunId,
        continuationRunId,
        childSessionKey: run.childSessionKey,
        childSessionId,
        assertCurrent() {},
      });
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
      deliver,
    };
  }

  it.each([
    { sources: ["original-task", "C1"], failedFirst: undefined, restart: false },
    { sources: ["original-task", "original-task"], failedFirst: "failed" as const, restart: false },
    { sources: ["original-task", "C1", "C1"], failedFirst: "aborted" as const, restart: true },
  ])(
    "delivers network provenance (sources=$sources, intermediate=$failedFirst, restart=$restart)",
    async ({ sources, failedFirst, restart }) => {
      const f = await setup();
      const finalRunId = `C${sources.length}`;
      const answer = vi
        .spyOn(output, "readSubagentRunFinalAnswerEvidence")
        .mockImplementation(async (run) => {
          expect(run.runId).toBe(finalRunId);
          return { text: "Verified command result", turnTainted: true };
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

      await f.bind("C1", "replacement-child");
      expect(f.persisted().lateExecCompletion).toBeUndefined();
      await f.bind("C1");
      await f.deliver();
      expect(answer).not.toHaveBeenCalled();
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
        await f.childState(runId, "waiting");
        await f.bind(runId, "child-session", sources[index]);
        expect(f.persisted().lateExecCompletion?.runId).toBe(runId);
        await f.deliver();
        expect(dispatch).not.toHaveBeenCalled();
      }
      await f.childState(finalRunId, "done");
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

  it("does not borrow an unrelated latest answer or continue a superseded assignment", async () => {
    const f = await setup();
    const answer = vi.spyOn(output, "readSubagentRunFinalAnswerEvidence");
    const dispatch = vi.spyOn(announceRuntime, "dispatchGatewayMethodInProcess");
    await f.bind("C1");
    await f.childState("unrelated-latest-run", "done");
    await f.deliver();
    expect(answer).not.toHaveBeenCalled();
    await f.bind("unrelated-success", "child-session", "unrelated-latest-run");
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
