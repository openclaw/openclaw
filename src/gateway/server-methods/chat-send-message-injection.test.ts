import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { steerActiveSessionWithOptionalDeliveryWait } from "../../agents/embedded-agent-runner/run/attempt-queue-message.js";
import {
  hydratePromptMediaMessages,
  materializeProviderContext,
} from "../../agents/embedded-agent-runner/run/images.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { runAgentHarnessGatewayQuestion } from "../../agents/harness/gateway-question.js";
import { withQuestionGateway } from "../../agents/harness/gateway-question.test-support.js";
import { bindReplyInputChannel } from "../../agents/harness/host-private-capabilities.js";
import { restoreOperatorModelPolicySnapshot } from "../../agents/operator-model-policy.js";
import {
  captureRequesterOrigin,
  resolveRequesterPrincipalKey,
} from "../../agents/requester-origin.js";
import { createTestSession } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import { resolveCurrentTurnImages } from "../../auto-reply/reply/current-turn-images.js";
import { emitInboundMessageAuditTerminal } from "../../auto-reply/reply/dispatch-from-config.audit.js";
import { buildPersistedMediaImageLayout } from "../../auto-reply/reply/get-reply-run-helpers.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { resolveInboundReplyToolAuthorityOverlay } from "../../auto-reply/reply/reply-tool-authority.js";
import {
  bindRequesterProfile,
  transferRequesterProfile,
} from "../../auto-reply/requester-profile.js";
import type { RuntimeMsgContext } from "../../auto-reply/templating.js";
import {
  recordSessionParticipant,
  updateSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { logMessageProcessed } from "../../logging/diagnostic.js";
import { saveMediaBuffer } from "../../media/store.js";
import {
  replyMessageInjectionTargetOwner,
  type ReplyBackendMessageInjectionV2,
} from "../../sessions/session-controller.contracts.js";
import {
  beginReplyMessageInjectionTarget,
  createReplyOperation,
  bindSessionControllerSourceTurnId,
  captureReplyMessageInjectionTarget,
  type ReplyMessageInjectionAttempt,
} from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  bindSessionControllerSource,
  captureSessionControllerSourceSettlement,
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { prepareReplyMessageContinuation } from "../../sessions/session-controller.message-join.js";
import type { RpcSourceRef } from "../../sessions/session-controller.rpc-sources.js";
import { prepareSessionParticipantInput } from "../../sessions/session-participant-input.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { expectPartialCall } from "../../test-utils/expect-partial-call.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { setGatewayDedupeEntry } from "../agent-turn/agent-job.js";
import type { ChatImageContent } from "../chat-attachments.js";
import { broadcastChatError, broadcastChatFinal } from "./chat-broadcast.js";
import {
  createChatSendMessageInjectionStarter,
  finalizeAcceptedChatSendMessageInjection,
} from "./chat-send-message-injection.js";
import type { GatewayRequestContext } from "./types.js";

vi.mock("../../auto-reply/reply/dispatch-from-config.audit.js", () => ({
  emitInboundMessageAuditTerminal: vi.fn(),
}));
vi.mock(
  import("../../sessions/session-controller.message-injection.js"),
  async (importOriginal) => {
    const actual = await importOriginal();
    return {
      ...actual,
      beginReplyMessageInjectionTarget: vi.fn<typeof actual.beginReplyMessageInjectionTarget>(),
    };
  },
);
// mock-isolation: a prepared same-requester join needs a full continuation

vi.mock(import("../../sessions/session-controller.message-join.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    prepareReplyMessageContinuation: vi.fn(actual.prepareReplyMessageContinuation),
  };
});
vi.mock("../../auto-reply/reply/message-received-hooks.js", () => ({
  emitMessageReceivedHooks: vi.fn(),
}));
vi.mock("../../config/sessions/session-accessor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/session-accessor.js")>()),
  updateSessionEntry: vi.fn(async () => undefined),
  recordSessionParticipant: vi.fn(async () => null),
}));
vi.mock("../../logging/diagnostic.js", () => ({
  logMessageProcessed: vi.fn(),
  logMessageReceived: vi.fn(),
}));
vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => undefined),
}));
vi.mock("./chat-broadcast.js", () => ({
  broadcastChatFinal: vi.fn(),
  broadcastChatError: vi.fn(),
}));
vi.mock(import("../agent-turn/agent-job.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  setGatewayDedupeEntry: vi.fn(),
}));
vi.mock("../../auto-reply/reply/queue/settings-runtime.js", () => ({
  resolveQueueSettings: vi.fn(() => ({})),
}));
// mock-isolation: Injection fixtures provide owner authority without command-owner database admission.
vi.mock("../../auto-reply/command-auth.js", () => ({
  resolveCommandAuthorizationAsync: vi.fn(() => ({ senderIsOwner: true })),
}));
vi.mock("../../auto-reply/reply/reply-tool-authority.js", () => ({
  resolveInboundReplyToolAuthorityOverlay: vi.fn(() => ({})),
}));

const { beginReplyMessageInjectionTarget: beginActualReplyMessageInjectionTarget } =
  await vi.importActual<typeof import("../../sessions/session-controller.message-injection.js")>(
    "../../sessions/session-controller.message-injection.js",
  );
const actualToolAuthority = await vi.importActual<
  typeof import("../../auto-reply/reply/reply-tool-authority.js")
>("../../auto-reply/reply/reply-tool-authority.js");

function reserveTestSource(
  sessionKey: string,
  sessionId: string,
  storeScope = "/synthetic/chat-injection",
): RpcSourceRef {
  const adapter = { scope: storeScope };
  const input = reserveSessionControllerSource(sessionKey, {
    adapter,
    policy: { mode: "steer" },
    target: captureSessionTarget({
      storeScope,
      agentId: "main",
      sessionKey,
      incarnation: sessionId,
    }),
  });
  onTestFinished(() => retireSessionControllerInput(input));
  return { input, adapter };
}

function makeStarterParams(params?: { entry?: unknown; sessionKey?: string; storePath?: string }) {
  const sessionKey = params?.sessionKey ?? "agent:main:dashboard:s";
  return {
    sourceRef: reserveTestSource(sessionKey, "session-1", params?.storePath),
    target: {
      runId: "run-1",
      [replyMessageInjectionTargetOwner]: {
        toolAuthorityFingerprint: undefined,
        recordAccepted() {},
      },
    },
    request: {
      p: {},
      rawMessage: "steer",
      supportsTaskSuggestions: false,
    },
    session: {
      agentId: "main",
      cfg: {},
      clientRunId: "run-1",
      entry: params?.entry as never,
      sessionKey,
      storePath: params?.storePath ?? "",
    },
    turn: {
      ctx: { Provider: "dashboard", From: "user", To: "user", Body: "steer" },
      isInternalTextSlashCommandTurn: false,
      replyOptionImages: [],
      replyOptionMedia: [],
    },
    imageOrder: [],
    abortSignal: new AbortController().signal,
    userTurnTranscriptRecorder: {},
    logGateway: { warn: vi.fn() },
  } as unknown as Parameters<typeof createChatSendMessageInjectionStarter>[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(beginReplyMessageInjectionTarget).mockImplementation(async (target, _text, options) => {
    const admitted = options?.canAdmit?.() !== false;
    return {
      targetRunId: target.runId,
      acceptance: Promise.resolve(admitted),
      outcome: Promise.resolve(
        admitted ? { status: "accepted" } : { status: "rejected", reason: "injection_unavailable" },
      ),
    };
  });
});

describe("createChatSendMessageInjectionStarter admission fence", () => {
  it.each([
    { mode: "gateway", legacy: false, delivery: undefined },
    { mode: undefined, legacy: false, delivery: undefined },
    { mode: "gateway", legacy: true, delivery: undefined },
    { mode: "gateway", legacy: false, delivery: "missing" },
    { mode: "gateway", legacy: false, delivery: "unreadable" },
    { mode: "gateway", legacy: false, delivery: undefined, modelMismatch: true },
    { mode: "gateway", legacy: false, delivery: undefined, modelMismatch: true, grant: "allows" },
    { mode: "gateway", legacy: false, delivery: undefined, modelMismatch: true, grant: "denies" },
  ] as const)(
    "retains the incumbent task surface ($mode, legacy=$legacy, delivery=$delivery, modelMismatch=$modelMismatch, grant=$grant)",
    async (scenario) => {
      const { mode, legacy, delivery } = scenario;
      const modelMismatch = "modelMismatch" in scenario;
      const grant = "grant" in scenario ? scenario.grant : undefined;
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const entry = { sessionId: "session-1", updatedAt: 1 };
        const sessionKey = "agent:main:dashboard:task-surface";
        const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
        await upsertSessionEntryCore({ agentId: "main", sessionKey, storePath }, entry);
        const operation = createReplyOperation({
          sessionKey,
          sessionId: entry.sessionId,
          resetTriggered: false,
          target: captureSessionTarget({
            storeScope: storePath,
            sessionKey,
            incarnation: entry.sessionId,
            agentId: "main",
          }),
        });
        onTestFinished(() => operation.complete());
        const params = makeStarterParams({ entry, sessionKey, storePath });
        params.request.supportsTaskSuggestions = mode !== "gateway";
        Object.assign(params.turn.ctx, {
          Provider: legacy || !mode || grant ? "webchat" : "telegram",
          SessionKey: sessionKey,
          SenderId: "owner",
          ChatId: "owner-chat",
        });
        if (!grant) {
          bindRequesterProfile(params.turn.ctx, {
            id: "task-owner",
            displayName: null,
            isCurrent: () => true,
          });
        }
        const run = createQueueTestRun(
          { prompt: "original work" },
          {
            agentId: "main",
            agentDir: state.agentDir(),
            workspaceDir: state.workspaceDir,
            sessionKey,
            sessionId: entry.sessionId,
            messageProvider: mode ? "webchat" : "telegram",
            conversationId: "owner-chat",
            senderId: "owner",
            senderIsOwner: true,
            traceAuthorized: true,
            gitContributorProfileId: "task-owner",
            taskSuggestionDeliveryMode: mode,
          },
        );
        const activeRoute = {
          provider: run.run.provider,
          model: modelMismatch ? "fallback-model" : run.run.model,
        };
        if (grant) {
          run.operatorAuthority = createTestOperatorAuthority({
            profileId: "task-owner",
            scopes: ["operator.write"],
            gatewayAccessGrant: null,
          });
          const modelKey = JSON.stringify([activeRoute.provider, activeRoute.model]);
          const modelPolicy = restoreOperatorModelPolicySnapshot({
            models: [activeRoute],
            allowed: { exact: [modelKey], wildcards: [] },
            denied: { exact: grant === "denies" ? [modelKey] : [], wildcards: [] },
          });
          expect(modelPolicy.allows(activeRoute)).toBe(grant === "allows");
          params.operatorAuthority = createTestOperatorAuthority({
            profileId: "task-owner",
            scopes: ["operator.write"],
            gatewayAccessGrant: null,
            modelPolicy,
          });
        } else {
          transferRequesterProfile(params.turn.ctx, run);
        }
        bindReplyInputChannel(run.run, run.run.messageProvider);
        await operation.bindToolAuthoritySnapshotAsync(
          legacy
            ? actualToolAuthority.prepareReplyToolAuthority(run)
            : actualToolAuthority.prepareReplyRunToolAuthority(run, entry),
        );
        const fingerprint = await operation.bindToolAuthorityRouteAsync(activeRoute);
        if (modelMismatch) {
          operation.setAutomaticFallbackRoute(activeRoute);
        }
        const requester = operation.requesterPrincipalKey;
        const queueMessage = vi.fn<ReplyBackendMessageInjectionV2["queueMessage"]>(
          async (_text, options, assertCurrent) => {
            assertCurrent();
            options?.onQueueAccepted?.(true);
          },
        );
        operation.attachBackend({
          kind: "embedded",
          runId: "task-owner-run",
          toolAuthorityFingerprint: fingerprint,
          taskSuggestionDeliveryMode: mode,
          supportsTranscriptCommitWait: true,
          cancel() {},
          messageInjectionV2: { version: 2, isAvailable: () => true, queueMessage },
        });
        operation.setPhase("running");
        params.target = expectDefined(
          captureReplyMessageInjectionTarget(operation),
          "active target",
        );
        onTestFinished(() => {
          vi.mocked(resolveInboundReplyToolAuthorityOverlay).mockReset().mockReturnValue({
            senderIsOwner: true,
            disableTools: false,
            traceAuthorized: false,
          });
          vi.mocked(beginReplyMessageInjectionTarget).mockReset();
        });
        vi.mocked(resolveInboundReplyToolAuthorityOverlay).mockImplementationOnce(
          actualToolAuthority.resolveInboundReplyToolAuthorityOverlay,
        );
        vi.mocked(beginReplyMessageInjectionTarget).mockImplementationOnce(
          beginActualReplyMessageInjectionTarget,
        );
        if (modelMismatch) {
          const queued = createQueueTestRun(
            { prompt: "Steer the current reply" },
            { provider: "anthropic", model: "other-model" },
          );
          bindSessionControllerSource(params.sourceRef.input, queued);
          createChatSendMessageInjectionStarter(params);
          const result = await expectDefined(
            params.sourceRef.input.steer,
            "retained starter",
          ).retry(params.target, () => {});
          if (grant === "denies") {
            expect(result).toEqual({ status: "rejected", reason: "incompatible" });
            expect(params.logGateway.warn).toHaveBeenCalledWith(
              expect.any(String),
              expect.objectContaining({ reason: "tool_authority_mismatch" }),
            );
            expect(queueMessage).not.toHaveBeenCalled();
            expect(queued.run).toMatchObject({ provider: "anthropic", model: "other-model" });
            return;
          }
          if (!result || !("outcome" in result)) {
            throw new Error("Expected a queued steering attempt", { cause: result });
          }
          await expect(result.outcome).resolves.toMatchObject({ status: "accepted" });
          expect(queueMessage).toHaveBeenCalledOnce();
          expect(queueMessage.mock.calls[0]?.[0]).toBe(queued.prompt);
          expect(operation.toolAuthorityRoute).toEqual(activeRoute);
          expect(queued.run).toMatchObject({ provider: "anthropic", model: "other-model" });
          return;
        }
        const attempt = expectDefined(
          await createChatSendMessageInjectionStarter(params)(),
          "attempt",
        );
        await expect(attempt.outcome).resolves.toEqual(
          legacy
            ? { status: "rejected", reason: "task_suggestion_delivery_mode_mismatch" }
            : { status: "accepted" },
        );
        expect(queueMessage).toHaveBeenCalledTimes(legacy ? 0 : 1);
        expect(operation.requesterPrincipalKey).toBe(requester);
        expect(operation.toolAuthorityFingerprint).toBe(fingerprint);
        if (delivery) {
          await expect(
            vi.mocked(prepareReplyMessageContinuation).mock.results.at(-1)?.value,
          ).resolves.toMatchObject({ kind: "prepared" });
          const failedStore = state.statePath(
            "delivery",
            "agents/main/agent/openclaw-agent.sqlite",
          );
          if (delivery === "unreadable") {
            await state.writeText(
              "delivery/agents/main/agent/openclaw-agent.sqlite",
              "unreadable session database",
            );
          }
          const failedParams = {
            ...params,
            sourceRef: reserveTestSource(sessionKey, entry.sessionId, failedStore),
            session: { ...params.session, storePath: failedStore },
          };
          bindSessionControllerSource(failedParams.sourceRef.input, run);
          vi.mocked(resolveInboundReplyToolAuthorityOverlay).mockImplementation(
            actualToolAuthority.resolveInboundReplyToolAuthorityOverlay,
          );
          const start = createChatSendMessageInjectionStarter(failedParams);
          const ordinary = start();
          if (delivery === "unreadable") {
            await expect(ordinary).rejects.toThrow();
          } else {
            await expect(ordinary).resolves.toBeUndefined();
            await expect(
              vi.mocked(prepareReplyMessageContinuation).mock.results.at(-1)?.value,
            ).resolves.toMatchObject({
              kind: "deferred",
              reason: "reply-owner-ended",
              errorMessage: "Steering session source is unavailable",
            });
          }
          const result = await expectDefined(failedParams.sourceRef.input.steer, "retained starter")
            .retry(expectDefined(params.target, "captured target"), () => {})
            .catch((error: unknown) => ({ error }));
          expect(queueMessage).toHaveBeenCalledOnce();
          expect(beginReplyMessageInjectionTarget).toHaveBeenCalledOnce();
          expect(
            result,
            "real continuation delivery failure must retain a delivery refusal",
          ).toMatchObject({ status: "rejected", reason: "delivery_unavailable" });
        }
      });
    },
  );

  it.for(["normal", "source canceled", "backend unavailable", "backend replaced"] as const)(
    "rechecks collaborative admission after awaited projection: %s",
    async (change, { signal }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const initial = { sessionId: "session-1", updatedAt: 1 };
        const sessionKey = `agent:main:dashboard:projection-${change.replaceAll(" ", "-")}`;
        const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
        const scope = { agentId: "main", sessionKey, storePath };
        await upsertSessionEntryCore(scope, initial);
        const refusal = new Error("source canceled during projection");
        const source = new AbortController();
        let available = true;
        const entered = createTestCheckpoint();
        const resume = createDeferred();
        const operation = createReplyOperation({
          sessionKey,
          sessionId: initial.sessionId,
          target: captureSessionTarget({
            storeScope: storePath,
            sessionKey,
            incarnation: initial.sessionId,
            agentId: "main",
          }),
          resetTriggered: false,
        });
        const params = makeStarterParams({ entry: initial, sessionKey, storePath });
        params.session.cfg = { messages: { queue: { allowCollaborativeSteering: true } } };
        params.abortSignal = source.signal;
        const ownerAuthority = createTestOperatorAuthority({
          profileId: "projection-owner",
          scopes: ["operator.write"],
          gatewayAccessGrant: null,
        });
        params.operatorAuthority = createTestOperatorAuthority({
          ...ownerAuthority,
          profileId: "projection-participant",
        });
        vi.mocked(resolveInboundReplyToolAuthorityOverlay).mockReturnValueOnce({
          operatorAuthority: params.operatorAuthority,
          senderIsOwner: true,
          disableTools: false,
          traceAuthorized: false,
        });
        operation.bindToolAuthoritySnapshot({
          requesterPrincipalKey: resolveRequesterPrincipalKey({
            operatorAuthority: ownerAuthority,
          }),
          fingerprint: () => "authority",
          project: (caller) => (caller.allowCollaborativeSteering ? "authority" : "caller-policy"),
          projectAsync: async (caller) => {
            entered.resolve();
            await withinTest(resume.promise, signal);
            return caller.allowCollaborativeSteering ? "authority" : "caller-policy";
          },
        });
        operation.bindToolAuthorityRoute({ provider: "test", model: "test" });
        const queueMessage = vi.fn<ReplyBackendMessageInjectionV2["queueMessage"]>(
          async (_text, options, assertCurrent) => {
            assertCurrent();
            expect(options?.isInboundUserMessage).toBe(false);
          },
        );
        operation.attachBackend({
          kind: "embedded",
          runId: "active-run",
          supportsTranscriptCommitWait: true,
          toolAuthorityFingerprint: "authority",
          cancel() {},
          messageInjectionV2: { version: 2, isAvailable: () => available, queueMessage },
        });
        operation.setPhase("running");
        bindSessionControllerSourceTurnId(operation, "source-1");
        params.target = expectDefined(
          captureReplyMessageInjectionTarget(operation),
          "active injection target",
        );
        vi.mocked(beginReplyMessageInjectionTarget).mockImplementationOnce(
          beginActualReplyMessageInjectionTarget,
        );
        const sql = observeMainThreadSql();
        const starting = createChatSendMessageInjectionStarter(params)();
        const outcome = starting.then(
          (attempt) => ({ attempt }),
          (error: unknown) => ({ error }),
        );
        try {
          await entered.waitBefore(starting, "Projection did not await", signal);
          expect(queueMessage).not.toHaveBeenCalled();
          if (change === "source canceled") {
            source.abort(refusal);
          } else if (change === "backend unavailable") {
            available = false;
          } else if (change === "backend replaced") {
            operation.attachBackend({
              kind: "embedded",
              runId: "replacement-run",
              toolAuthorityFingerprint: "authority",
              cancel() {},
              messageInjectionV2: { version: 2, isAvailable: () => true, queueMessage },
            });
          }
          resume.resolve();
          const result = await outcome;
          sql.expectIdle();
          if (change === "source canceled") {
            expect(result).toEqual({ error: refusal });
            expect(queueMessage).not.toHaveBeenCalled();
          } else if (change === "normal") {
            if (!("attempt" in result) || !result.attempt) {
              throw new Error("Expected current authority to admit steering", {
                cause: result,
              });
            }
            await expect(result.attempt.outcome).resolves.toMatchObject({ status: "accepted" });
            expect(queueMessage).toHaveBeenCalledOnce();
          } else if (change === "backend unavailable" || change === "backend replaced") {
            if (!("attempt" in result) || !result.attempt) {
              throw new Error("Expected a rejected stale-target attempt", { cause: result });
            }
            await expect(result.attempt.acceptance).resolves.toBe(false);
            await expect(result.attempt.outcome).resolves.toEqual({
              status: "rejected",
              reason: change === "backend replaced" ? "no_active_run" : "injection_unavailable",
              ...(change === "backend unavailable" ? { runtimeReason: "turn_not_steerable" } : {}),
            });
            expect(queueMessage).not.toHaveBeenCalled();
          }
        } finally {
          resume.resolve();
          const result = await outcome;
          if ("attempt" in result) {
            await result.attempt?.outcome;
          }
          sql.restore();
          operation.complete();
        }
      });
    },
  );

  it("keeps ordinary and retried inputs queued when session execution metadata is unreadable", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const storePath = await state.writeText(
        "agents/main/agent/openclaw-agent.sqlite",
        "unreadable session database",
      );
      const params = makeStarterParams({
        entry: { sessionId: "session-1", updatedAt: 1 },
        storePath,
      });

      const start = createChatSendMessageInjectionStarter(params);
      await expect(start()).resolves.toBeUndefined();
      expect(params.logGateway.warn).toHaveBeenCalledWith(
        "chat steering rejected; falling back to follow-up dispatch",
        expect.objectContaining({ reason: "terminal-delivery-unavailable" }),
      );
      bindSessionControllerSource(
        params.sourceRef.input,
        createQueueTestRun({ prompt: "Keep my input" }),
      );
      const steer = expectDefined(params.sourceRef.input.steer, "retained starter");
      await expect(
        steer.retry(expectDefined(params.target, "original target"), () => {}),
      ).resolves.toMatchObject({
        status: "rejected",
        reason: "delivery_unavailable",
      });
      expect(beginReplyMessageInjectionTarget).not.toHaveBeenCalled();
    });
  });
});

describe("gateway steer contract after the injection-start fence", () => {
  it.each([
    { mode: undefined, queued: false },
    { mode: "steer", queued: false },
    { mode: "followup", queued: true },
  ] as const)(
    "keeps after-tool timing for Control UI queue mode $mode (steered from the queue=$queued)",
    async ({ mode, queued }) => {
      const operation = createReplyOperation({
        sessionKey: "agent:main:dashboard:s",
        sessionId: "session-1",
        target: captureSessionTarget({
          storeScope: "/synthetic/chat-injection",
          sessionKey: "agent:main:dashboard:s",
          incarnation: "session-1",
          agentId: "main",
        }),
        resetTriggered: false,
      });
      onTestFinished(() => operation.complete());
      const starter = makeStarterParams();
      starter.request.clientInfo = {
        id: "openclaw-control-ui",
        mode: "ui",
        version: "test",
        platform: "test",
      };
      starter.request.p.queueMode = mode;
      operation.bindToolAuthoritySnapshot({
        fingerprint: () => "steer-authority",
        project: () => "steer-authority",
      });
      operation.bindToolAuthorityRoute({ provider: "test", model: "test" });
      const queueMessage = vi.fn<ReplyBackendMessageInjectionV2["queueMessage"]>(
        async (_text, options, assertCurrent) => {
          assertCurrent();
          options?.onQueueAccepted?.(true);
        },
      );
      operation.attachBackend({
        kind: "embedded",
        runId: "backing-run",
        supportsTranscriptCommitWait: true,
        toolAuthorityFingerprint: "steer-authority",
        cancel() {},
        messageInjectionV2: { version: 2, isAvailable: () => true, queueMessage },
      });
      operation.setPhase("running");
      starter.target = expectDefined(
        captureReplyMessageInjectionTarget(operation),
        "active target",
      );
      vi.mocked(beginReplyMessageInjectionTarget).mockImplementationOnce(
        beginActualReplyMessageInjectionTarget,
      );
      const start = createChatSendMessageInjectionStarter(starter);
      const { input } = starter.sourceRef;
      if (queued) {
        bindSessionControllerSource(input, createQueueTestRun({ prompt: "Use the correction" }));
      }
      const attempt = queued
        ? await expectDefined(input.steer, "retained starter").retry(starter.target, () => {})
        : await start();
      if (!attempt || "status" in attempt) {
        throw new Error("The correction was not admitted");
      }
      await expect(attempt.outcome).resolves.toEqual({ status: "accepted" });
      expect(queueMessage).toHaveBeenCalledOnce();
      expect(queueMessage.mock.calls[0]?.[1]?.steeringTiming).toBe("after-tool");
    },
  );
  it.each(["ordinary", "progress", "prepared", "unsupported"] as const)(
    "preserves the incumbent task surface and audits steering outcomes (%s)",
    async (scenario) => {
      const prepared = scenario === "prepared";
      const browser = prepared || scenario === "unsupported";
      const statusOnly = scenario === "progress";
      const operation = createReplyOperation({
        sessionKey: "agent:main:dashboard:s",
        sessionId: "session-1",
        target: captureSessionTarget({
          storeScope: "/synthetic/chat-injection",
          sessionKey: "agent:main:dashboard:s",
          incarnation: "session-1",
          agentId: "main",
        }),
        resetTriggered: false,
      });
      onTestFinished(() => operation.complete());
      const starter = makeStarterParams();
      if (statusOnly) {
        starter.turn.ctx.InputProvenance = {
          kind: "internal_system",
          sourceTool: "progress_card_refresh",
        };
      }
      starter.request.supportsTaskSuggestions = browser;
      if (browser) {
        vi.mocked(prepareReplyMessageContinuation).mockResolvedValueOnce(
          prepared
            ? {
                kind: "prepared",
                fingerprint: "steer-authority",
                continuationKind: undefined,
                allowPendingUserInputAnswer: undefined,
                read: () => "steer-authority",
                prepareCurrent: async () => {},
                release() {},
              }
            : { kind: "unsupported" },
        );
      }
      const cancel = vi.fn();
      operation.bindToolAuthoritySnapshot({
        fingerprint: () => "steer-authority",
        project: () => "steer-authority",
      });
      operation.bindToolAuthorityRoute({ provider: "test", model: "test" });
      const errorMessage = "Steering receipt unavailable; do not replay this input.";
      const queueMessage = vi.fn<ReplyBackendMessageInjectionV2["queueMessage"]>(
        async (_text, options, assertCurrent) => {
          assertCurrent();
          options?.onQueueAccepted?.(true);
          return browser ? undefined : { transcriptCommit: "unconfirmed", errorMessage };
        },
      );
      operation.attachBackend({
        kind: "embedded",
        runId: "backing-run",
        supportsTranscriptCommitWait: true,
        toolAuthorityFingerprint: "steer-authority",
        cancel,
        messageInjectionV2: { version: 2, isAvailable: () => true, queueMessage },
      });
      operation.setPhase("running");
      starter.target = expectDefined(
        captureReplyMessageInjectionTarget(operation),
        "active steering target",
      );
      vi.mocked(beginReplyMessageInjectionTarget).mockImplementationOnce(
        beginActualReplyMessageInjectionTarget,
      );
      const attempt = expectDefined(
        await createChatSendMessageInjectionStarter(starter)(),
        "steering attempt",
      );
      if (scenario === "unsupported") {
        await expect(attempt.outcome).resolves.toEqual({
          status: "rejected",
          reason: "task_suggestion_delivery_mode_mismatch",
        });
        expect(queueMessage).not.toHaveBeenCalled();
        return;
      }
      const entry = Object.freeze({ sessionId: "session-1", updatedAt: 1 });
      const ctx = starter.turn.ctx;
      if (prepared) {
        await expect(attempt.outcome).resolves.toEqual({ status: "accepted" });
        starter.session.entry = entry;
        prepareSessionParticipantInput(ctx, { type: "profile", id: "profile-steerer" }, 42);
      } else {
        await expect(attempt.outcome).resolves.toMatchObject({
          status: "indeterminate",
          errorMessage,
        });
        await expect(attempt.acceptance).resolves.toBe(true);
      }
      const persistUserTurnTranscriptBestEffort = vi.fn(async () => undefined);
      await expect(
        finalizeAcceptedChatSendMessageInjection({
          context: {
            logGateway: starter.logGateway,
            chatRunState: { hasAbortMarker: () => prepared },
            dedupe: new Map(),
          } as unknown as GatewayRequestContext,
          ctx,
          attempt,
          target: starter.target,
          session: starter.session,
          persistUserTurnTranscriptBestEffort,
          startedAt: Date.now(),
        }),
      ).resolves.toBe(true);
      expect(queueMessage).toHaveBeenCalledOnce();
      if (prepared) {
        expect(recordSessionParticipant).toHaveBeenCalledOnce();
        expect(recordSessionParticipant).toHaveBeenCalledWith(expect.anything(), {
          identity: { type: "profile", id: "profile-steerer" },
          promptedAt: 42,
          sessionAgentId: "main",
        });

        expect(logMessageProcessed).toHaveBeenCalledWith(
          expect.objectContaining({ outcome: "completed", reason: "active_run_injected" }),
        );
        expectPartialCall(emitInboundMessageAuditTerminal, {
          terminal: { outcome: "completed", options: { reason: "active_run_injected" } },
        });
        expect(updateSessionEntry).toHaveBeenCalledOnce();
        expect(entry.updatedAt).toBe(1);
        expect(starter.session.entry?.updatedAt).toBeGreaterThan(1);
        return;
      }
      if (scenario === "ordinary") {
        expectPartialCall(emitInboundMessageAuditTerminal, {
          terminal: {
            outcome: "error",
            options: { reason: "question_response_indeterminate", error: errorMessage },
          },
        });
      }
      expect(cancel).not.toHaveBeenCalled();
      expect(operation.abortSignal.aborted).toBe(false);
      expect(operation.phase).toBe("running");
      expect(persistUserTurnTranscriptBestEffort).toHaveBeenCalledOnce();
      expect(broadcastChatError).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "run-1", errorMessage }),
      );
      expect(broadcastChatFinal).not.toHaveBeenCalled();
      expect(starter.logGateway.warn).not.toHaveBeenCalled();
      expect(setGatewayDedupeEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          key: "chat:run-1",
          entry: expect.objectContaining({
            ok: statusOnly,
            payload: expect.objectContaining({ status: statusOnly ? "accepted" : "error" }),
          }),
        }),
      );
    },
  );
});

describe("createChatSendMessageInjectionStarter", () => {
  function makeSteerStarterParams(params?: {
    body?: string;
    rawMessage?: string;
    media?: RuntimeMsgContext["media"];
    documentContext?: Parameters<
      typeof createChatSendMessageInjectionStarter
    >[0]["documentContext"];
    replyOptionImages?: ChatImageContent[];
    isInternalTextSlashCommandTurn?: boolean;
  }): Parameters<typeof createChatSendMessageInjectionStarter>[0] {
    const starter = makeStarterParams();
    const rawMessage = params?.rawMessage ?? params?.body ?? "raw steer";
    starter.request = {
      p: {
        sessionKey: starter.session.sessionKey,
        message: rawMessage,
        idempotencyKey: "steer-input",
      },
      rawMessage,
      supportsTaskSuggestions: false,
    };
    starter.turn = {
      ctx: { Provider: "dashboard", Body: params?.body, media: params?.media },
      isInternalTextSlashCommandTurn: params?.isInternalTextSlashCommandTurn ?? false,
      replyOptionImages: params?.replyOptionImages ?? [],
      replyOptionMedia: [],
    };
    starter.documentContext = params?.documentContext;
    starter.userTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
      input: { text: params?.body ?? rawMessage, media: params?.media },
      target: createTestUserTurnTranscriptTarget({
        sessionKey: starter.session.sessionKey,
        sessionId: "session-1",
      }),
    });
    return starter;
  }

  async function expectSteer(
    params: Parameters<typeof createChatSendMessageInjectionStarter>[0],
    text: string,
    options: Record<string, unknown> = { isInboundUserMessage: true },
  ) {
    const originalContext = structuredClone(params.turn.ctx);
    const attempt = await createChatSendMessageInjectionStarter(params)();
    await expect(attempt?.acceptance).resolves.toBe(true);
    expect(beginReplyMessageInjectionTarget).toHaveBeenCalledOnce();
    expect(beginReplyMessageInjectionTarget).toHaveBeenCalledWith(
      params.target,
      text,
      expect.objectContaining(options),
    );
    expect(params.turn.ctx).toEqual(originalContext);
  }

  it.for(["answer", "denied", "progress"] as const)(
    "uses the queued target's question policy: %s",
    async (policy, { signal }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        const params = makeSteerStarterParams({ body: "Keep the direction." });
        params.replaceQuestion = vi.fn();
        if (policy === "progress") {
          params.turn.ctx.InputProvenance = {
            kind: "internal_system",
            sourceTool: "progress_card_refresh",
          };
        }
        vi.mocked(prepareReplyMessageContinuation).mockResolvedValueOnce({
          kind: "prepared",
          fingerprint: "selected-target",
          continuationKind: undefined,
          allowPendingUserInputAnswer: policy === "denied" ? false : undefined,
          read: () => "selected-target",
          prepareCurrent: async () => {},
          release() {},
        });
        bindSessionControllerSource(
          params.sourceRef.input,
          createQueueTestRun({ prompt: "Keep the direction." }),
        );
        createChatSendMessageInjectionStarter(params);
        await expectDefined(params.sourceRef.input.steer, "retained starter").retry(
          { ...expectDefined(params.target, "original target"), runId: "later-target" },
          () => {},
        );
        const [, text, options] = expectDefined(
          vi.mocked(beginReplyMessageInjectionTarget).mock.calls[0],
          "prepared retry",
        );
        const { session } = await createTestSession();
        onTestFinished(() => session.dispose());
        await withQuestionGateway(async (questions) => {
          const abort = new AbortController();
          const question = runAgentHarnessGatewayQuestion({
            questionId: "selected-question",
            sessionKey: params.session.sessionKey,
            questions: [
              {
                id: "direction",
                header: "Direction",
                question: "Which direction?",
                options: [],
                isOther: true,
              },
            ],
            timeoutMs: 60_000,
            signal: abort.signal,
            delivery: { onBlockReply: async () => undefined },
          });
          try {
            await withinTest(questions.waitStarted, signal);
            await steerActiveSessionWithOptionalDeliveryWait(
              session,
              text,
              { ...options, waitForTranscriptCommit: undefined, onQueueSettled: undefined },
              params.session.sessionKey,
              () => true,
            );
            expect(questions.manager.get("selected-question")?.status).toBe(
              policy === "answer" ? "answered" : "pending",
            );
            if (policy === "answer") {
              await expect(question).resolves.toMatchObject({
                status: "answered",
                answers: { answers: { direction: ["Keep the direction."] } },
              });
            }
            expect(params.replaceQuestion).not.toHaveBeenCalled();
          } finally {
            abort.abort();
            await question.catch(() => undefined);
          }
        });
      });
    },
  );

  it.each([true, false])(
    "preserves the original image and recording order through an accepted steer (image first: %s)",
    async (imageFirst) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const { session } = await createTestSession();
        onTestFinished(() => session.dispose());
        const admission = vi.spyOn(session.agent, "admitSteeringMessage");
        const png = createSolidPngBuffer(2, 2, { r: 32, g: 64, b: 96 });
        const wav = Buffer.from(
          "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
          "hex",
        );
        const image = {
          type: "image" as const,
          mimeType: "image/png",
          data: png.toString("base64"),
        };
        const audio = {
          type: "audio" as const,
          mimeType: "audio/wav",
          data: wav.toString("base64"),
        };
        const clip = {
          path: (await saveMediaBuffer(wav, "audio/wav", "inbound")).path,
          contentType: "audio/wav",
          nativeAudio: true as const,
        };
        const photo = {
          path: (await saveMediaBuffer(png, "image/png", "inbound")).path,
          contentType: "image/png",
        };
        const recorder = createUserTurnTranscriptRecorder({
          input: {
            text: "Listen",
            media: imageFirst ? [photo, clip] : [clip, photo],
            mediaImageLayout: { slots: [{ kind: "inline", factIndex: imageFirst ? 0 : 1 }] },
          },
          target: createTestUserTurnTranscriptTarget({
            sessionKey: "agent:main:steer",
            sessionId: "session-1",
          }),
        });
        await session.steer("Listen", [image], recorder, [clip], ["inline"]);
        const message = expectDefined(admission.mock.calls[0]?.[0], "accepted steer");
        if (message.role !== "user") {
          throw new Error("Expected a user steer");
        }
        const provider = await materializeProviderContext({
          context: { messages: [message], systemPrompt: "system", tools: [] },
          workspaceDir: state.workspaceDir,
          supportsNativeAudio: true,
        });
        expect(provider.messages[0]?.content).toEqual([
          { type: "text", text: "Listen" },
          ...(imageFirst ? [image, audio] : [audio, image]),
        ]);
      });
    },
  );

  it("retains the original queued image through native hydration", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const image = {
        type: "image" as const,
        mimeType: "image/png",
        data: createSolidPngBuffer(2, 2, { r: 32, g: 64, b: 96 }).toString("base64"),
      };
      const media = [
        { kind: "image" as const, contentType: "image/png", hydrationSuppressed: true },
      ];
      const params = makeSteerStarterParams({
        body: "Keep this image",
        media,
        replyOptionImages: [image],
      });
      params.userTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
        input: {
          text: "Keep this image",
          media,
          mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
        },
        target: createTestUserTurnTranscriptTarget({
          sessionKey: params.session.sessionKey,
          sessionId: "session-1",
        }),
      });
      const prepared = await resolveCurrentTurnImages({
        ctx: params.turn.ctx,
        cfg: {},
        images: [image],
      });
      bindSessionControllerSource(
        params.sourceRef.input,
        createQueueTestRun({
          prompt: "Keep this image",
          images: prepared.images,
          imageOrder: prepared.imageOrder,
          media,
          mediaImageLayout: buildPersistedMediaImageLayout({
            ctx: params.turn.ctx,
            media,
            ctxMediaCount: media.length,
            imageOrder: prepared.imageOrder,
            imageSourceIndexes: prepared.imageSourceIndexes,
          }),
        }),
      );
      createChatSendMessageInjectionStarter(params);
      const attempt = await expectDefined(params.sourceRef.input.steer, "retained starter").retry(
        expectDefined(params.target, "injection target"),
        () => {},
      );
      if (!attempt || "status" in attempt) {
        throw new Error("The original queued image was not admitted");
      }
      await expect(attempt.outcome).resolves.toMatchObject({ status: "accepted" });
      const [, text, options] = expectDefined(
        vi.mocked(beginReplyMessageInjectionTarget).mock.calls[0],
        "injected input",
      );
      const { session } = await createTestSession();
      onTestFinished(() => session.dispose());
      const admission = vi.spyOn(session.agent, "admitSteeringMessage");
      await session.steer(
        text,
        options?.images,
        options?.userTurnTranscriptRecorder,
        options?.media,
        options?.imageOrder,
      );
      const [hydrated] = await hydratePromptMediaMessages(
        [expectDefined(admission.mock.calls[0]?.[0], "native input")],
        {
          workspaceDir: state.workspaceDir,
          model: { input: ["text", "image"] },
        },
      );
      expect(hydrated?.role).toBe("user");
      const content = hydrated && "content" in hydrated ? hydrated.content : undefined;
      expect(
        Array.isArray(content) ? content.filter((block) => block.type === "image") : [],
      ).toEqual([image]);
    });
  });

  it.each([
    {
      caption: "see attached",
      label: "captioned",
      expectedText:
        '[media attached: media://inbound/note.txt (text/plain) "note.txt"]\n\nsee attached\n\n<file name="note.txt" mime="text/plain">doc body</file>',
    },
    {
      caption: "",
      label: "blank-caption",
      expectedText:
        '[media attached: media://inbound/note.txt (text/plain) "note.txt"]\n\n<file name="note.txt" mime="text/plain">doc body</file>',
    },
  ])("retains marker and document text for a $label steer", async ({ caption, expectedText }) => {
    const documentText = '<file name="note.txt" mime="text/plain">doc body</file>';
    const params = makeSteerStarterParams({
      body: caption,
      rawMessage: caption,
      media: [
        {
          path: "media://inbound/note.txt",
          contentType: "text/plain",
          kind: "document",
          fileName: "note.txt",
        },
      ],
      documentContext: { status: "rendered", text: documentText, images: [] },
    });
    await expectSteer(params, expectedText);
  });

  it("keeps the attachment note when document rendering fails", async () => {
    const params = makeSteerStarterParams({
      body: "read the attachment",
      media: [{ path: "media://inbound/note.txt", contentType: "text/plain" }],
      documentContext: { status: "failed" },
    });
    await expectSteer(
      params,
      "[media attached: media://inbound/note.txt (text/plain)]\n\nread the attachment",
    );
  });

  it("keeps the base text untouched when no document context was rendered", async () => {
    await createChatSendMessageInjectionStarter(makeSteerStarterParams({ body: "plain steer" }))();

    expect(beginReplyMessageInjectionTarget).toHaveBeenCalledWith(
      expect.anything(),
      "plain steer",
      expect.anything(),
    );
  });

  it("merges extracted page images after the prepared inbound images", async () => {
    const params = makeSteerStarterParams({
      body: "see attached",
      media: [
        { path: "media://inbound/photo.png", contentType: "image/png" },
        {
          path: "media://inbound/scan.pdf",
          contentType: "application/pdf",
          kind: "document",
        },
      ],
      replyOptionImages: [{ type: "image", data: "inbound-photo", mimeType: "image/png" }],
      documentContext: {
        status: "rendered",
        text: "[PDF content rendered to images]",
        images: [
          { type: "image", data: "page-1", mimeType: "image/png", attachmentIndex: 1 },
          { type: "image", data: "page-2", mimeType: "image/png", attachmentIndex: 1 },
        ],
      },
    });
    await expectSteer(
      params,
      "[media attached: 2 files]\n" +
        "[media attached 1/2: media://inbound/photo.png (image/png)]\n" +
        "[media attached 2/2: media://inbound/scan.pdf (application/pdf)]\n\n" +
        "see attached\n\n[PDF content rendered to images]",
      {
        images: [
          { type: "image", data: "inbound-photo", mimeType: "image/png" },
          { type: "image", data: "page-1", mimeType: "image/png" },
          { type: "image", data: "page-2", mimeType: "image/png" },
        ],
      },
    );
  });

  it("injects extracted page images when the steer carries no inbound images", async () => {
    await createChatSendMessageInjectionStarter(
      makeSteerStarterParams({
        body: "scan attached",
        documentContext: {
          status: "rendered",
          text: "[PDF content rendered to images]",
          images: [{ type: "image", data: "page-1", mimeType: "image/png", attachmentIndex: 0 }],
        },
      }),
    )();

    expect(beginReplyMessageInjectionTarget).toHaveBeenCalledWith(
      expect.anything(),
      "scan attached\n\n[PDF content rendered to images]",
      expect.objectContaining({
        images: [{ type: "image", data: "page-1", mimeType: "image/png" }],
      }),
    );
  });

  it("returns undefined for internal slash-command turns even with a target", async () => {
    expect(
      await createChatSendMessageInjectionStarter(
        makeSteerStarterParams({ isInternalTextSlashCommandTurn: true }),
      )(),
    ).toBeUndefined();
    expect(beginReplyMessageInjectionTarget).not.toHaveBeenCalled();
  });

  it.each([
    { label: "names an unnamed caller", captured: {}, expected: "owner" },
    {
      label: "keeps a named caller",
      named: "channel-user",
      captured: {},
      expected: "channel-user",
    },
    { label: "another channel stays unnamed", captured: { messageProvider: "telegram" } },
    { label: "another account stays unnamed", captured: { agentAccountId: "second" } },
    { label: "a signed-in operator stays unnamed", captured: { operatorProfileId: "person" } },
  ])("captured requester: $label", async ({ named, captured, expected }) => {
    const params = makeSteerStarterParams({ body: "plain steer" });
    Object.assign(params.turn.ctx, {
      Provider: "webchat",
      OriginatingChannel: "webchat",
      SenderId: named,
    });
    params.ownerRequesterOrigin = captureRequesterOrigin({
      sessionKey: params.session.sessionKey,
      messageProvider: "webchat",
      senderId: "owner",
      ...captured,
    });
    vi.mocked(resolveInboundReplyToolAuthorityOverlay).mockImplementationOnce(
      actualToolAuthority.resolveInboundReplyToolAuthorityOverlay,
    );

    await createChatSendMessageInjectionStarter(params)();

    expect(prepareReplyMessageContinuation).toHaveBeenCalledOnce();
    const [{ input }] = vi.mocked(prepareReplyMessageContinuation).mock.calls[0]!;
    expect(input.caller.senderId).toBe(expected);
  });
});

it("retains failed-acknowledgment steering custody until its native outcome actually settles", async () => {
  const params = makeStarterParams();
  const acknowledgment = createDeferredCore<boolean>();
  const nativeOutcome = createDeferredCore<Awaited<ReplyMessageInjectionAttempt["outcome"]>>();
  vi.mocked(beginReplyMessageInjectionTarget).mockResolvedValueOnce({
    targetRunId: "target",
    acceptance: acknowledgment.promise,
    outcome: nativeOutcome.promise,
  });
  const attempt = await createChatSendMessageInjectionStarter(params)();
  expect(attempt).toBeDefined();
  const receipt = captureSessionControllerSourceSettlement(params.sourceRef.input);
  let settled = false;
  void receipt.then(() => {
    settled = true;
  });
  const failure = new Error("acknowledgment transport failed");
  acknowledgment.reject(failure);
  await expect(attempt!.acceptance).rejects.toBe(failure);
  await Promise.resolve();
  expect(settled).toBe(false);
  nativeOutcome.resolve({ status: "rejected", reason: "runtime_rejected" });
  await expect(attempt!.outcome).rejects.toBe(failure);
  await receipt;
  expect(settled).toBe(true);
});
