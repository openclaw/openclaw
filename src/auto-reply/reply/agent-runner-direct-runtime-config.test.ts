import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAdmittedRunOperatorAuthority,
  createOperationalRunInstanceRef,
} from "../../agents/admitted-run-context.js";
import {
  capturePersonalReminderDelegation,
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { decideTurnGrant } from "../../gateway/operator-admission.js";
import {
  claimAgentRunDelegatedAuthority,
  clearAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { abortSessionControllerInput } from "../../sessions/session-controller.mailbox.js";
import { createDirectRuntimeReplyParams } from "./agent-runner-direct-runtime-config.test-fixtures.js";
import { createSettledExecution } from "./followup-delivery.test-helpers.js";
import {
  REPLY_OPERATION_RUN_STATE,
  type ReplyOperationRunState,
} from "./reply-operation-run-state.js";

const { resolveQueuedReplyExecutionConfigMock, enqueueFollowupRunMock, executeAgentTurnMock } =
  vi.hoisted(() => ({
    resolveQueuedReplyExecutionConfigMock: vi.fn(),
    enqueueFollowupRunMock: vi.fn(),
    executeAgentTurnMock: vi.fn(),
  }));

vi.mock("./agent-runner-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runner-utils.js")>()),
  resolveQueuedReplyExecutionConfig: resolveQueuedReplyExecutionConfigMock,
}));

vi.mock("./agent-runner-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runner-execution.js")>()),
  executeAgentTurn: executeAgentTurnMock,
}));

vi.mock("./queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./queue.js")>()),
  enqueueFollowupRun: enqueueFollowupRunMock,
}));

const { runReplyAgent } = await import("./agent-runner-run.js");

describe("runReplyAgent runtime config", () => {
  beforeEach(() => {
    resolveQueuedReplyExecutionConfigMock.mockReset();
    enqueueFollowupRunMock.mockReset();
    executeAgentTurnMock.mockReset();
  });

  it.each(["complete", "cancel"] as const)(
    "uses the real direct Telegram input cancellation fence after child admission (%s)",
    async (outcome) => {
      const { replyParams, followupRun } = createDirectRuntimeReplyParams();
      const runId = "direct-personal-reminder";
      const sessionKey = followupRun.run.sessionKey!;
      const instance = createOperationalRunInstanceRef(runId);
      registerAgentRunContext(runId, { agentId: "main", sessionKey });
      const authority = claimAgentRunDelegatedAuthority(instance);
      const operator = createAdmittedRunOperatorAuthority({
        profileId: "human-profile",
        canonicalIdentity: { profileId: "human-profile" },
        scopes: ["operator.write"],
        grant: decideTurnGrant(["operator.write"]),
      });
      const scope = createCronCreatorAuthorityCapability(
        runId,
        { kind: "external", channel: "telegram" },
        undefined,
        () => true,
        undefined,
        true,
        {
          personalReminder: {
            profileId: "human-profile",
            agentId: "main",
            sessionKey,
            sessionId: "session-1",
            accountId: "default",
            to: "12345",
          },
        },
      );
      expect(scope).toBeDefined();
      replyParams.opts = { runId };
      resolveQueuedReplyExecutionConfigMock.mockResolvedValue(followupRun.run.config);
      const captured: {
        child?: NonNullable<
          ReturnType<NonNullable<ReturnType<typeof capturePersonalReminderDelegation>>["claim"]>
        >;
      } = {};
      executeAgentTurnMock.mockImplementationOnce(async () => {
        const delegation = capturePersonalReminderDelegation(operator);
        expect(delegation).toBeDefined();
        captured.child = delegation?.claim();
        expect(captured.child?.isCurrent()).toBe(true);
        if (outcome === "cancel") {
          expect(followupRun.controllerInput).toBeDefined();
          expect(abortSessionControllerInput(followupRun.controllerInput!, "user cancelled")).toBe(
            true,
          );
          expect(captured.child?.isCurrent()).toBe(false);
        }
        return { ...createSettledExecution("done"), runId };
      });
      try {
        const run = runWithCronCreatorAuthorityCapability(scope!, () =>
          withGatewayToolCallerIdentity(
            {
              agentId: "main",
              sessionKey,
              operationalRunInstance: instance,
              approvalAuthority: authority,
            },
            () => runReplyAgent(replyParams),
          ),
        );
        if (outcome === "cancel") {
          await run.catch(() => undefined);
        } else {
          await run;
          expect(captured.child?.isCurrent()).toBe(true);
        }
        expect(executeAgentTurnMock).toHaveBeenCalledOnce();
      } finally {
        captured.child?.release();
        releaseAgentRunDelegatedAuthority(authority);
        clearAgentRunContext(runId);
      }
    },
  );

  it("does not resolve secrets before the enqueue-followup queue path", async () => {
    const { replyParams } = createDirectRuntimeReplyParams({
      shouldFollowup: true,
      isActive: true,
      queueMode: "followup",
    });
    const runState: ReplyOperationRunState = {};
    replyParams.opts = { [REPLY_OPERATION_RUN_STATE]: runState };
    enqueueFollowupRunMock.mockReturnValueOnce(true);

    await expect(runReplyAgent(replyParams)).resolves.toBeUndefined();

    expect(runState.admission).toEqual({ status: "accepted", mode: "followup" });
    expect(resolveQueuedReplyExecutionConfigMock).not.toHaveBeenCalled();
    expect(enqueueFollowupRunMock).toHaveBeenCalledOnce();
  });
});
