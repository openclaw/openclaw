import path from "node:path";
import { expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { prepareOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import { attachSteerBackend } from "../../auto-reply/reply/agent-runner-steer-adoption.test-support.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import {
  prepareReplyRunToolAuthority,
  prepareReplyToolAuthority,
} from "../../auto-reply/reply/reply-tool-authority.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.entry.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { captureCurrentReplyMessageInjectionTarget } from "../../sessions/session-controller.message-injection.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createChatSendMessageInjectionStarter } from "./chat-send-message-injection.js";

type Injection = Parameters<typeof attachSteerBackend>[2];

it.each([
  ...(["compatible", "restricted", "different profile"] as const).flatMap((caller) =>
    [false, true].map((image) => ({ caller, image, replacement: false, asyncAnswer: false })),
  ),
  { caller: "compatible", image: false, replacement: true, asyncAnswer: false },
  { caller: "compatible", image: false, replacement: false, asyncAnswer: true },
  { caller: "compatible", image: false, replacement: true, asyncAnswer: true },
])(
  "projects Gateway caller authority before question settlement (caller=$caller, image=$image, replacement=$replacement, asyncAnswer=$asyncAnswer)",
  async ({ caller, image, replacement, asyncAnswer }) => {
    const compatible = caller === "compatible";
    const visible = replacement || asyncAnswer;
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const sessionKey = "agent:main:gateway-hidden-question";
      const sessionId = "gateway-hidden-question-session";
      const runId = "gateway-hidden-question-owner";
      const text = "Green";
      const storePath = path.join(state.sessionsDir(), "sessions.json");
      await replaceSessionEntry(
        { agentId: "main", sessionKey, storePath },
        { sessionId, updatedAt: 1 },
      );
      const owner = createQueueTestRun({ prompt: "child coordination" });
      owner.run = {
        ...owner.run,
        agentId: "main",
        agentDir: state.agentDir(),
        sessionKey,
        sessionId,
        workspaceDir: state.workspaceDir,
        permissionMode: "full",
        senderIsOwner: true,
        messageProvider: "webchat",
        traceAuthorized: true,
        clientCaps: ["tool-events"],
        approvalReviewerDeviceId: "browser-device",
        inputProvenance: {
          kind: "inter_session",
          sourceTool: "sessions_send",
          sourceRole: "subagent",
          sourceSessionKey: "agent:main:subagent:worker",
        },
      };
      const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
      owner.operatorAuthority = createTestOperatorAuthority({
        profileId: "question-owner",
        scopes: ["operator.admin"],
        gatewayAccessGrant: null,
        modelPolicy: prepareOperatorModelPolicy({
          cfg: {},
          policy: { allow: [`${owner.run.provider}/${owner.run.model}`] },
        }),
      });
      const incomingAuthority =
        caller === "different profile"
          ? createTestOperatorAuthority({
              ...owner.operatorAuthority,
              profileId: "question-participant",
            })
          : owner.operatorAuthority;
      if (visible) {
        owner.run.inputProvenance = undefined;
      }
      await operation.bindToolAuthoritySnapshotAsync(
        visible ? prepareReplyRunToolAuthority(owner, undefined) : prepareReplyToolAuthority(owner),
      );
      const fingerprint = await operation.bindToolAuthorityRouteAsync({
        provider: owner.run.provider,
        model: owner.run.model,
      });
      const replaceQuestion = vi.fn<() => void>();
      const queueMessage = vi.fn<Injection["queueMessage"]>(
        async (_text, options, assertCurrent) => {
          assertCurrent();
          expect(options?.allowPendingUserInputAnswer).toBe(false);
          expect(replaceQuestion).not.toHaveBeenCalled();
          options?.onQueueAccepted?.(true);
        },
      );
      const claim = vi.fn<NonNullable<Injection["claimPendingUserInputAnswer"]>>(
        async (_text, options, assertCurrent, authorityKind) => {
          expect(options?.toolAuthorityFingerprint).toBe(fingerprint);
          expect(options).not.toHaveProperty("toolAuthorityOverlay");
          expect(authorityKind).toBe("source-bound");
          assertCurrent();
          return true;
        },
      );
      const cancel = vi.fn<NonNullable<Injection["cancelPendingUserInput"]>>(
        async (_resolvedBy, assertCurrent, authorityKind) => {
          expect(authorityKind).toBe("source-bound");
          assertCurrent();
          return true;
        },
      );
      attachSteerBackend(operation, fingerprint, {
        runId,
        queueMessage,
        claimPendingUserInputAnswer: claim,
        cancelPendingUserInput: cancel,
      });
      registerAgentRunContext(runId, {
        isControlUiVisible: visible,
        projectSessionMessages: visible,
      });
      try {
        const target = captureCurrentReplyMessageInjectionTarget(sessionKey);
        expect(target).toBeDefined();
        const adapter = { sessionKey, sessionId, scope: storePath };
        const input = reserveSessionControllerSource(sessionKey, {
          adapter,
          policy: { mode: "steer" },
          target: captureSessionTarget({
            storeScope: storePath,
            sessionKey,
            incarnation: sessionId,
          }),
        });
        const injection: Parameters<typeof createChatSendMessageInjectionStarter>[0] = {
          sourceRef: { input, adapter },
          target,
          abortSignal: operation.abortSignal,
          operatorAuthority: incomingAuthority,
          assertCurrent: () => operation.abortSignal.throwIfAborted(),
          request: {
            p: { sessionKey, message: text, idempotencyKey: "gateway-question-answer" },
            rawMessage: text,
            supportsTaskSuggestions: false,
          },
          session: {
            agentId: "main",
            cfg: { messages: { queue: { allowCollaborativeSteering: true } } },
            entry: undefined,
            sessionKey,
            storePath,
            clientRunId: "answer-run",
          },
          admittedSessionSettings: { permissionMode: caller === "restricted" ? "guarded" : "full" },
          turn: {
            ctx: {
              Provider: "webchat",
              SessionKey: sessionKey,
              Body: text,
              GatewayClientScopes: ["operator.admin"],
              GatewayClientCaps: ["tool-events"],
              ApprovalReviewerDeviceId: "browser-device",
            },
            isInternalTextSlashCommandTurn: false,
            replyOptionImages: image
              ? [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }]
              : [],
            replyOptionMedia: [],
          },
          imageOrder: [],
          userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
            input: { text },
            target: createTestUserTurnTranscriptTarget({ sessionKey, sessionId, storePath }),
          }),
          logGateway: createSubsystemLogger("gateway/question-test"),
          ...(replacement ? { replaceQuestion } : {}),
          replyContext: Promise.resolve(asyncAnswer ? { answersAsyncQuestion: true as const } : {}),
        };
        if (asyncAnswer) {
          const startUntargeted = createChatSendMessageInjectionStarter({
            ...injection,
            target: undefined,
          });
          expect(await startUntargeted()).toBeUndefined();
          expect(input.steer?.allowPendingUserInputAnswer).toBe(false);
        }
        const attempt = await createChatSendMessageInjectionStarter(injection)();
        expect(attempt).toBeDefined();
        await expect(attempt!.outcome).resolves.toMatchObject(
          compatible && !image
            ? { status: "accepted" }
            : { status: "rejected", reason: "input_visibility_mismatch" },
        );
        expect(claim).toHaveBeenCalledTimes(compatible && !image && !visible ? 1 : 0);
        expect(cancel).toHaveBeenCalledTimes(compatible && image ? 1 : 0);
        expect(queueMessage).toHaveBeenCalledTimes(visible ? 1 : 0);
        expect(replaceQuestion).toHaveBeenCalledTimes(replacement && !asyncAnswer ? 1 : 0);
        retireSessionControllerInput(input);
      } finally {
        clearAgentRunContext(runId);
        operation.complete();
      }
    });
  },
);
