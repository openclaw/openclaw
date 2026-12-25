import { afterAll, afterEach, expect, it, vi } from "vitest";
import { runActiveReplySteer } from "../auto-reply/reply/agent-runner-steer-adoption.js";
import { createSteerParams } from "../auto-reply/reply/agent-runner-steer-adoption.test-support.js";
import { withMessageInjectionAdmission } from "../auto-reply/reply/message-injection-authority.js";
import { getFollowupQueueDepth } from "../auto-reply/reply/queue.js";
import { clearFollowupQueue } from "../auto-reply/reply/queue/state.js";
import { prepareReplyRunToolAuthority } from "../auto-reply/reply/reply-tool-authority.js";
import { prepareSteeringDelivery } from "../auto-reply/reply/steering-delivery-preparation.js";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import {
  registerSubagentCompletionToolHandoff,
  consumeSubagentCompletionToolHandoff,
} from "../gateway/subagent-completion-tool-handoff.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { withSessionTurn } from "./session-controller.admission.js";
import { captureReplyExecutionSelection } from "./session-controller.execution-selection.js";
import { captureReplyMessageInjectionTarget } from "./session-controller.message-injection.js";
import {
  createMessageJoinIncumbent,
  injectPreparedCorrection,
  messageJoinCaller,
  prepareJoinSession,
  route,
} from "./session-controller.message-join.fixture.test-support.js";
import { prepareReplyMessageContinuation } from "./session-controller.message-join.js";
import { testing } from "./session-controller.test-support.js";

const dirs = useSessionStoreTempDirs(afterAll, "openclaw-continuation-handoff-");
const sessionId = "synthetic-handoff-parent";
const sessionKey = "agent:main:synthetic-handoff-parent";
const outcomes: Record<string, { status: string; reason?: string }> = {
  "optional-completion": { status: "rejected", reason: "reply_expectation_mismatch" },
  "late-cohort-revocation": { status: "failed" },
  "accepted-cohort-revocation": { status: "indeterminate" },
};
afterEach(() => {
  clearFollowupQueue(sessionKey, "reset");
  testing.resetSessionControllerForTest();
  clearRuntimeConfigSnapshot();
});
it.each([
  "plain-owner",
  "trusted-completion",
  "lower-scopes",
  "revoked-cohort",
  "other-profile",
  "peer-owner",
  "late-cohort-revocation",
  "accepted-cohort-revocation",
  "optional-completion",
] as const)(
  "joins a canonical completion execution without transferring its grant: %s",
  async (scenario) => {
    const { config, storePath } = await prepareJoinSession(dirs.make(), sessionKey, sessionId);
    const sourceSessionKeys = [
      "agent:main:subagent:synthetic-first",
      "agent:main:subagent:synthetic-second",
    ] as const;
    for (const key of sourceSessionKeys) {
      await replaceSessionEntry(
        { storePath, sessionKey: key },
        {
          sessionId: key + "-session",
          updatedAt: 1,
          spawnedBy: sessionKey,
          spawnDepth: 1,
          inheritedToolPolicyVersion: 1,
          inheritedToolAllow: ["read", "exec"],
          inheritedToolDeny: [],
        },
      );
    }
    let current = true;
    const registration = {
      sourceSessionKey: sourceSessionKeys[0],
      targetSessionKey: sessionKey,
      targetSessionId: sessionId,
      idempotencyKey: "synthetic-settle-batch",
      settleBatch: { sourceSessionKeys, isCurrent: () => current },
    };
    const trustedInternalHandoff = consumeSubagentCompletionToolHandoff({
      ...registration,
      handoffId: registerSubagentCompletionToolHandoff(registration),
      sourceTool: "subagent_settle",
      ...route,
    });
    expect(trustedInternalHandoff).toBeDefined();
    const inputProvenance = {
      kind: "inter_session" as const,
      sourceTool: "subagent_settle",
      sourceSessionKey: sourceSessionKeys[0],
    };
    const { incumbent, entry, authority } = createMessageJoinIncumbent({
      config,
      sessionId,
      sessionKey,
      senderId: "alice",
      prompt: "Synthetic completion work",
    });
    if (scenario !== "plain-owner") {
      Object.assign(incumbent.run, { inputProvenance, trustedInternalHandoff });
    }
    const frozenSelection = captureReplyExecutionSelection({
      run: incumbent.run,
      sessionEntry: entry,
    });
    await withSessionTurn(
      { sessionKey, sessionId, agentId: "main", storePath },
      async (operation) => {
        if (!operation) {
          throw new Error("Expected real handoff operation");
        }
        await operation.bindToolAuthoritySnapshotAsync(
          prepareReplyRunToolAuthority(incumbent, entry),
        );
        const fingerprint = await operation.bindToolAuthorityRouteAsync(incumbent.run);
        const sink = vi.fn();
        operation.attachBackend({
          kind: "embedded",
          toolAuthorityFingerprint: fingerprint,
          terminalReplyExpectation: scenario === "optional-completion" ? "optional" : "required",
          cancel() {},
          messageInjectionV2: {
            version: 2,
            isAvailable: () => true,
            async queueMessage() {
              throw new Error("Expected prepared owner admission");
            },
            async queueMessageAsync(text, options, preparation) {
              if (scenario === "late-cohort-revocation") {
                current = false;
              }
              await withMessageInjectionAdmission(preparation.prepareCurrent, () => {
                preparation.assertCurrent();
                sink(text);
                options?.onQueueAccepted?.(true);
              });
              if (scenario === "accepted-cohort-revocation") {
                current = false;
                await preparation.prepareCurrent();
              }
            },
          },
        });
        operation.setPhase("running");
        const target = captureReplyMessageInjectionTarget(operation);
        if (!target) {
          throw new Error("Expected exact captured handoff target");
        }
        const incoming: typeof incumbent = {
          ...incumbent,
          operatorAuthority: authority(
            scenario === "other-profile" ? "synthetic-other" : "synthetic-owner",
            scenario === "lower-scopes" ? ["operator.read"] : undefined,
          ),
          prompt: "Synthetic human correction",
          run: { ...incumbent.run, inputProvenance: undefined, trustedInternalHandoff: undefined },
        };
        if (scenario === "peer-owner") {
          incoming.run.inputProvenance = {
            kind: "inter_session",
            sourceTool: "sessions_send",
            sourceSessionKey: sourceSessionKeys[0],
          };
          const runFollowup = vi.fn(async () => {});
          await runActiveReplySteer(
            createSteerParams(sessionKey, incoming, operation, {
              runFollowup,
              steeringIntent: { kind: "continue-existing" },
              sessionEntry: entry,
              storePath,
              replyOperationRunState: {},
              sessionCtx: { InputProvenance: incoming.run.inputProvenance },
            }),
          );
          expect(sink).not.toHaveBeenCalled();
          expect(getFollowupQueueDepth(sessionKey)).toBe(1);
          expect(runFollowup).not.toHaveBeenCalled();
          expect(incoming.run.trustedInternalHandoff).toBeUndefined();
          expect(incoming.run.inputProvenance).toMatchObject({
            kind: "inter_session",
            sourceTool: "sessions_send",
          });
          return;
        }
        if (scenario === "revoked-cohort") {
          current = false;
        }
        const caller = messageJoinCaller(incoming);
        const delivery = prepareSteeringDelivery({
          agentId: "main",
          sessionKey,
          storePath,
          entry,
          assertCurrent: () => {},
        });
        const prepare = () =>
          prepareReplyMessageContinuation({
            target,
            delivery,
            assertCurrent: () => {},
            input: {
              kind: "continuation",
              caller,
              config,
              executionSelection: frozenSelection,
            },
          });
        try {
          const prepared = await prepare();
          if (["other-profile", "revoked-cohort"].includes(scenario)) {
            expect(prepared.kind).not.toBe("prepared");
            expect(sink).not.toHaveBeenCalled();
            return;
          }
          expect(prepared.kind).toBe("prepared");
          if (prepared.kind !== "prepared") {
            throw new Error("Expected owner-prepared completion join");
          }
          try {
            const injection = await injectPreparedCorrection(target, incoming.prompt, prepared);
            const result = await injection.outcome;
            const expected = outcomes[scenario] ?? { status: "accepted" };
            const accepted = ["accepted", "indeterminate"].includes(expected.status);
            expect(result).toMatchObject(expected);
            if (scenario === "late-cohort-revocation") {
              expect(result).toHaveProperty("error");
            }
            expect(await injection.acceptance).toBe(accepted);
            expect(sink).toHaveBeenCalledTimes(accepted ? 1 : 0);
            expect(incoming.run.inputProvenance).toBeUndefined();
            expect(incoming.run.trustedInternalHandoff).toBeUndefined();
            expect(operation.toolAuthorityFingerprint).toBe(fingerprint);
          } finally {
            prepared.release();
          }
        } finally {
          delivery.release();
        }
      },
    );
  },
);
