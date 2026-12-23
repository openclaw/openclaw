import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Context } from "openclaw/plugin-sdk/llm";
import { describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { normalizeMessagesForLlmBoundary } from "../../agents/embedded-agent-runner/run/attempt-llm-boundary.js";
import { steerActiveSessionWithOptionalDeliveryWait } from "../../agents/embedded-agent-runner/run/attempt-queue-message.js";
import { buildRuntimeContextCustomMessage } from "../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import type { CurrentInboundPromptContext } from "../../agents/internal-runtime-context.js";
import { guardSessionManager } from "../../agents/session-tool-result-guard-wrapper.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  holdAssistantResponse,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import { agentSessionQueuePromptContext } from "../../agents/sessions/agent-session-prompting.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { resolveCommandAuthorization } from "../../auto-reply/command-auth.js";
import type { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import { prepareReplyRunContext } from "../../auto-reply/reply/get-reply-run-context.js";
import { baseParams } from "../../auto-reply/reply/get-reply-run.test-support.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { readReplySourceInput } from "../../auto-reply/reply/reply-source-binding.js";
import {
  prepareReplyRunToolAuthority,
  prepareReplyToolAuthority,
} from "../../auto-reply/reply/reply-tool-authority.js";
import {
  listSessionPendingInputs,
  loadSessionEntry,
  loadTranscriptEventsSync,
  patchSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { assertNoRetainedSessionSharingReads } from "../../config/sessions/session-accessor.sqlite-diagnostics.test-support.js";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import { registerAgentRunContext, clearAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  areDiagnosticsEnabledForProcess,
  onTrustedInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../../infra/diagnostic-events.js";
import type { ReplyBackendMessageInjectionV2 } from "../../sessions/session-controller.contracts.js";
import {
  claimSessionControllerTask,
  releaseSessionControllerClaim,
  type SessionControllerMailboxClaim,
} from "../../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { getRpcSourceForGateway } from "../../sessions/session-controller.rpc-sources.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../../state/user-profiles.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../../talk/agent-consult-tool.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { gatewayRequest } from "../request-frame.test-support.js";
import { dispatchProfile } from "../server/client-fixtures.test-support.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
} from "../server/ws-connection/authenticated-request-dispatch.test-support.js";
import { prepareGatewayConnectOperatorAccess } from "../server/ws-connection/connect-operator-access.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { bindSteeringTools } from "./chat-send-authority.test-support.js";
import { handleChatSend, handleTrustedInternalChatSend } from "./chat-send-handler.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";
import { registerChatSteeringCommitCases } from "./chat-send-steering-commit.test-support.js";
import { resolveChatSendCallerContext } from "./gateway-client-identity.js";
installGatewayTestHooks();
registerAgentSessionLoopTestLifecycle();
const createBrowserFollowupFixture = useBrowserFollowupFixture();

describe("steering input custody", () => {
  it("returns a steered Talk answer without finishing the original run or changing typed acknowledgments", async ({
    signal,
  }) => {
    await using fixture = await createBrowserFollowupFixture({ preserveContent: true });
    fixture.params.queueMode = "steer";
    const operation = expectDefined(fixture.activeRun, "original reply operation");
    const reply = createDeferred<{ text: string; terminal: boolean }>();
    const accepted = createDeferred();
    const fallback = createDeferred();
    const failure = createDeferred<never>();
    void failure.promise.catch(() => {});
    const spokenFinal = createDeferred<Record<string, unknown>>();
    const typedFinal = createDeferred<Record<string, unknown>>();
    const finals: string[] = [];
    const dispatch = expectDefined(
      dispatchInboundMessageMock.getMockImplementation(),
      "fallback dispatcher",
    );
    dispatchInboundMessageMock.mockImplementation(async (params) => {
      fallback.resolve();
      return dispatch(params);
    });
    const fingerprint = "steered-voice-tools";
    bindSteeringTools(operation, fingerprint);
    operation.setPhase("running");
    operation.attachBackend({
      kind: "embedded",
      runId: "original-reply-run",
      toolAuthorityFingerprint: fingerprint,
      supportsTranscriptCommitWait: true,
      cancel: vi.fn(),
      messageInjectionV2: {
        version: 2,
        isAvailable: () => true,
        queueMessage: async (_text, options, assertCurrent) => {
          assertCurrent();
          options?.onQueueAccepted?.(true);
          accepted.resolve();
          return options?.waitForReply ? { reply: reply.promise } : undefined;
        },
      },
    });
    vi.mocked(fixture.context.broadcast).mockImplementation((event, payload) => {
      if (event !== "chat" || !isRecord(payload)) {
        return;
      }
      if (
        (payload.runId === "spoken-question" || payload.runId === "typed-question") &&
        (payload.state === "error" || payload.state === "aborted")
      ) {
        failure.reject(
          new Error(
            typeof payload.errorMessage === "string" ? payload.errorMessage : payload.state,
          ),
        );
      }
      if (payload.state !== "final") {
        return;
      }
      if (payload.runId === "spoken-question") {
        finals.push(payload.runId);
        spokenFinal.resolve(payload);
      } else if (payload.runId === "typed-question") {
        finals.push(payload.runId);
        typedFinal.resolve(payload);
      }
    });
    try {
      const talkParams = {
        ...fixture.params,
        idempotencyKey: "spoken-question",
        systemInputProvenance: {
          kind: "internal_system" as const,
          sourceTool: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
        },
      };
      const ack = await fixture.send(undefined, undefined, talkParams, (request) =>
        handleTrustedInternalChatSend(request),
      );
      expect(ack).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ runId: "spoken-question", status: "started" }),
        undefined,
        expect.anything(),
      );
      await withinTest(
        Promise.race([
          accepted.promise,
          failure.promise,
          fallback.promise.then(() => {
            throw new Error("The voice request used fallback dispatch instead of active steering.");
          }),
        ]),
        signal,
      );
      const source = getRpcSourceForGateway(
        talkParams.idempotencyKey,
        fixture.context.resolveGatewayContext,
      );
      const sourceSettled = source?.input.settlement.promise ?? Promise.resolve();
      reply.resolve({ text: "The requested number is forty-two.", terminal: false });
      expect(
        await withinTest(
          Promise.race([
            spokenFinal.promise,
            failure.promise,
            sourceSettled.then(() => {
              throw new Error("The voice source settled without publishing its final frame.");
            }),
          ]),
          signal,
        ),
        "The steered voice message must carry forty-two.",
      ).toMatchObject({
        message: {
          content: [{ type: "text", text: "The requested number is forty-two." }],
          openclawDisplayContent: [],
        },
      });
      expect(operation.result).toBeNull();
      await fixture.send(undefined, undefined, {
        ...fixture.params,
        idempotencyKey: "typed-question",
      });
      expect(
        (await withinTest(Promise.race([typedFinal.promise, failure.promise]), signal)).message,
      ).toBeUndefined();
      expect(operation.result).toBeNull();
      expect(finals).toEqual(["spoken-question", "typed-question"]);
    } finally {
      reply.resolve({ text: "The requested number is forty-two.", terminal: false });
    }
  });

  it.each([true, false])(
    "attributes pre-ACK persistence waits with an active run=%s",
    async (active) => {
      await using fixture = await createBrowserFollowupFixture({ active });
      const previous = areDiagnosticsEnabledForProcess();
      const phases: DiagnosticEventPayload[] = [];
      setDiagnosticsEnabledForProcess(true);
      const stop = onTrustedInternalDiagnosticEvent((event) => phases.push(event), {
        include: ["diagnostic.phase.completed"],
      });
      try {
        expect(await fixture.send()).toHaveBeenCalledWith(
          true,
          expect.objectContaining({ status: "started" }),
          undefined,
          expect.anything(),
        );
        await waitForDiagnosticEventsDrained();
        const names = phases.flatMap((event) =>
          event.type === "diagnostic.phase.completed" && event.details?.stage === "request"
            ? [event.name]
            : [],
        );
        expect(names).toEqual(
          expect.arrayContaining(
            (active
              ? ["persist.stage.read", "persist.stage.authority", "persist.stage.commit"]
              : [
                  "persist.transcript.target",
                  "persist.transcript.commit",
                  "persist.transcript.publication",
                ]
            ).map((phase) => `chat.send.detail.${phase}`),
          ),
        );
        if (active) {
          expect(names).toContain("chat.send.detail.session.actor.command.queue");
          expect(names).toContain("chat.send.detail.session.actor.command.execute");
        }
      } finally {
        stop();
        setDiagnosticsEnabledForProcess(previous);
      }
    },
  );

  it.for([
    ...(
      [
        "shared-secret owner",
        "same grant",
        "changed grant",
        "same permissions across profiles",
        "no native admission across profiles",
      ] as const
    ).map((scenario) => ({
      scenario,
      allowCollaborativeSteering: scenario === "no native admission across profiles",
    })),
    { scenario: "same requester protocol metadata drift", allowCollaborativeSteering: false },
    { scenario: "same requester protocol metadata drift", allowCollaborativeSteering: true },
    { scenario: "same requester binding drift", allowCollaborativeSteering: true },
    { scenario: "same requester sandboxed session writer", allowCollaborativeSteering: false },
    {
      scenario: "same requester sandboxed revoked after acceptance",
      allowCollaborativeSteering: false,
    },
    { scenario: "sandboxed same permissions across profiles", allowCollaborativeSteering: false },
    { scenario: "different scopes across profiles", allowCollaborativeSteering: undefined },
    { scenario: "different role session caps across profiles", allowCollaborativeSteering: true },
    { scenario: "owner into loop", allowCollaborativeSteering: false },
    { scenario: "owner into cron", allowCollaborativeSteering: false },
    { scenario: "owner into subagent", allowCollaborativeSteering: false },
    { scenario: "owner into loop revoked after acceptance", allowCollaborativeSteering: false },
    { scenario: "nonowner into loop", allowCollaborativeSteering: false },
  ])(
    "preserves authenticated chat.send steering authority across callers ($scenario, collaboration: $allowCollaborativeSteering)",
    async ({ scenario, allowCollaborativeSteering }, { signal }) => {
      const startOwnerTurn = scenario === "same permissions across profiles";
      const background = scenario.includes(" into ");
      const subagent = scenario === "owner into subagent";
      const nonowner = scenario === "nonowner into loop";
      const continuation = scenario.startsWith("same requester ") || background;
      const sandboxedSessionWriter = scenario.includes("sandboxed");
      const revokeAfterAcceptance = scenario.endsWith("revoked after acceptance");
      const sharedSecretOwner = scenario === "shared-secret owner";
      const profile = sharedSecretOwner
        ? ensureGatewayOwnerProfile("Gateway Owner")
        : ensureProfileForEmail("reconnect-steering@example.test");
      const acrossProfiles = scenario.endsWith("across profiles");
      const withRoles = scenario.includes("role");
      const incomingProfile = acrossProfiles
        ? ensureProfileForEmail("other-steering@example.test")
        : profile;
      const fixture = await createBrowserFollowupFixture({
        sessionKey:
          scenario === "owner into cron"
            ? "agent:main:cron:steering-automation"
            : `agent:main:${subagent ? "subagent" : "dashboard"}:steering-collaboration`,
        preserveContent: true,
        active: !startOwnerTurn,
        ...(withRoles
          ? { createdActor: { type: "human", source: "profile", id: incomingProfile.id } as const }
          : {}),
      });
      await patchSessionEntryCore(fixture.scope, () => ({ displayName: "Steering custody" }));
      const initialConfig = fixture.context.getRuntimeConfig();
      const initialQueue = { ...initialConfig.messages?.queue };
      delete initialQueue.allowCollaborativeSteering;
      const steeringConfig: typeof initialConfig = {
        ...initialConfig,
        agents: {
          ...initialConfig.agents,
          defaults: {
            ...initialConfig.agents?.defaults,
            model: { primary: "openai/gpt-test" },
          },
        },
        messages: {
          ...initialConfig.messages,
          queue: {
            ...initialQueue,
            collaborativeSteeringFallback: "reject",
            ...(allowCollaborativeSteering !== undefined ? { allowCollaborativeSteering } : {}),
          },
        },
      };
      fixture.context.getRuntimeConfig = () => steeringConfig;
      if (withRoles) {
        const role: GatewayOperatorRoleDefinition = {
          scopes: ["operator.read", "operator.write"],
          sessions: { others: "write" },
          agents: ["main", "other"],
          modelPolicy: { allow: ["openai/gpt-test"] },
        };
        steeringConfig.gateway = {
          ...steeringConfig.gateway,
          roles: {
            default: "participant",
            definitions: {
              writer: role,
              participant: { ...role, sessions: { others: "view" } },
            },
          },
        };
        fixture.client.connect.scopes = role.scopes;
        setUserProfileRole(profile.id, "writer");
        setUserProfileRole(incomingProfile.id, "participant");
      }
      if (sandboxedSessionWriter) {
        steeringConfig.agents!.defaults!.sandbox = { mode: "all" };
        fixture.client.connect.scopes = ["operator.read", "operator.write"];
      }
      const collaborative = allowCollaborativeSteering === true && acrossProfiles;
      const accepted =
        sharedSecretOwner ||
        scenario === "same grant" ||
        (continuation && !nonowner) ||
        (collaborative && scenario !== "no native admission across profiles");
      const refused = acrossProfiles && allowCollaborativeSteering !== true;
      const originalGrant = new AbortController();
      const incomingGrant = new AbortController();
      const client = (connId: string, controller: AbortController, grantId: string) => ({
        ...createOperatorWsClient({ connId, scopes: fixture.client.connect.scopes }),
        usesSharedGatewayAuth: sharedSecretOwner,
        authenticatedUserId: sharedSecretOwner ? undefined : "reconnect-steering@example.test",
        authenticatedUserProfile: dispatchProfile(profile.id, {
          avatarRevision: "synthetic-avatar",
          updatedAt: profile.updatedAt,
        }),
        connect: { ...fixture.client.connect, caps: ["ui-commands"] },
        internal: sharedSecretOwner
          ? { authenticatedOperator: true as const, operatorRoleActor: { kind: "system" as const } }
          : {
              operatorAccessAuthority: {
                gatewayAccessGrant: { pluginId: "test-access-policy", grantId },
                signal: controller.signal,
                assertCurrent: () => controller.signal.throwIfAborted(),
              },
            },
      });
      const originalClient = client("original-browser", originalGrant, "original-grant");
      const reconnectedClient = client(
        "reconnected-browser",
        incomingGrant,
        scenario === "changed grant" ? "replacement-grant" : "original-grant",
      );
      if (nonowner) {
        reconnectedClient.connect.scopes = ["operator.read", "operator.write"];
      }
      if (acrossProfiles) {
        reconnectedClient.authenticatedUserId = "other-steering@example.test";
        reconnectedClient.authenticatedUserProfile = {
          ...reconnectedClient.authenticatedUserProfile,
          profileId: incomingProfile.id,
          updatedAt: incomingProfile.updatedAt,
        };
        if (scenario === "different scopes across profiles") {
          reconnectedClient.connect.scopes = ["operator.read", "operator.write"];
        }
      }
      if (sharedSecretOwner || acrossProfiles) {
        for (const connection of [originalClient, reconnectedClient]) {
          prepareGatewayConnectOperatorAccess(connection);
          expect(connection.internal.operatorAccessAuthority).toBe(
            sharedSecretOwner ? undefined : null,
          );
        }
      }
      let captured: Awaited<ReturnType<typeof prepareGatewayOperatorRunAuthority>>;
      let operation = fixture.activeRun;
      let ownerClaim: SessionControllerMailboxClaim | undefined;
      let ownerContext: CurrentInboundPromptContext | undefined;
      let cleanupOwnerContext = () => {};
      let backingRun: Promise<void> | undefined;
      let releaseProvider = () => {};
      try {
        if (startOwnerTurn) {
          const ownerDispatch = createDispatchTestHarness({
            connId: originalClient.connId,
            buildRequestContext: () => fixture.context,
            extraHandlers: { "chat.send": handleChatSend },
          });
          await ownerDispatch.dispatcher.dispatch(
            gatewayRequest("owner-input", "chat.send", {
              ...fixture.params,
              message: "Continue the original work",
              idempotencyKey: "owner-input",
            }),
            originalClient,
          );
          await fixture.dispatchedRecorder;
          const ownerDispatchParams = dispatchInboundMessageMock.mock.calls[0]![0] as Parameters<
            typeof dispatchInboundMessage
          >[0];
          const ownerCtx = ownerDispatchParams.ctx;
          expect(ownerCtx).not.toHaveProperty("SenderId");
          const prepared = await prepareReplyRunContext(
            baseParams({
              ...fixture.scope,
              ctx: ownerCtx,
              sessionCtx: ownerCtx,
              cfg: fixture.context.getRuntimeConfig(),
              isNewSession: false,
              provider: "openai",
              model: "gpt-test",
              opts: ownerDispatchParams.replyOptions,
              commandAuthorized: ownerCtx.CommandAuthorized === true,
            }),
          );
          if (prepared.kind !== "ready") {
            throw new Error("Expected prepared owner reply context");
          }
          ownerContext = prepared.buildPromptBodies({}).currentInboundContext;
          dispatchInboundMessageMock.mockClear();
          const ownerInput = readReplySourceInput(ownerDispatchParams.replyOptions);
          if (!ownerInput) {
            throw new Error("Expected original RPC source");
          }
          ownerClaim = await claimSessionControllerTask(ownerInput, (claim) => {
            operation = createReplyOperation({
              ...fixture.scope,
              resetTriggered: false,
              mailboxClaim: claim,
              target: ownerInput.mailbox.owner.target,
            });
          });
        }
        captured = await prepareGatewayOperatorRunAuthority({
          client: originalClient,
          context: fixture.context,
        });
        if (!captured || !operation) {
          throw new Error("Expected original operator and active run ownership");
        }
        if (acrossProfiles) {
          expect(captured.authority.gatewayAccessGrant).toBeNull();
          expect(incomingProfile.id).not.toBe(captured.authority.profileId);
        }
        const run = createQueueTestRun({
          prompt: "Continue the original work",
          originatingChannel: "webchat",
        });
        const cfg = fixture.context.getRuntimeConfig();
        run.operatorAuthority = captured.authority;
        run.run = {
          ...run.run,
          config: cfg,
          agentId: fixture.scope.agentId,
          sessionId: fixture.scope.sessionId,
          sessionKey: fixture.scope.sessionKey,
          gitContributorProfileId: profile.id,
          messageProvider: "webchat",
          chatType: "direct",
          clientCaps:
            scenario === "same requester protocol metadata drift"
              ? ["ui-commands", "usage-refreshing"]
              : ["ui-commands"],
          ...(scenario === "same requester binding drift"
            ? { toolBindings: { synthetic: "original-binding" } }
            : {}),
          gatewayUiCommandTarget: { connId: originalClient.connId, profileId: profile.id },
          traceAuthorized: !withRoles,
          senderIsOwner: resolveCommandAuthorization({
            cfg,
            ctx: resolveChatSendCallerContext(originalClient),
            commandAuthorized: true,
          }).senderIsOwner,
        };
        if (background) {
          run.operatorAuthority = undefined;
          run.originatingChannel = undefined;
          run.run.messageProvider = "internal";
          run.run.spawnedBy = subagent ? "agent:main:dashboard:steering-parent" : undefined;
          run.run.inputProvenance = subagent
            ? undefined
            : {
                kind: "internal_system",
                sourceTool: scenario === "owner into cron" ? "cron" : "cron_execution",
              };
          if (scenario === "owner into cron") {
            run.run.scheduledToolPolicy = { version: 1, mode: "trusted" };
          }
        }
        const toolAuthority = continuation
          ? prepareReplyRunToolAuthority(run, loadSessionEntry(fixture.scope))
          : prepareReplyToolAuthority(run);
        const activeOperation = operation;
        const fingerprint = await withGatewayToolCallerIdentity(
          {
            agentId: fixture.scope.agentId,
            sessionKey: fixture.scope.sessionKey,
            operatorAuthority: captured.authority,
          },
          async () => {
            await toolAuthority.fingerprintAsync(run.run);
            activeOperation.bindToolAuthoritySnapshot(toolAuthority);
            return activeOperation.bindToolAuthorityRoute(run.run);
          },
        );
        const requesterPrincipalKey = operation.requesterPrincipalKey;
        if (sharedSecretOwner) {
          const incoming = await prepareGatewayOperatorRunAuthority({
            client: reconnectedClient,
            context: fixture.context,
          });
          if (!incoming) {
            throw new Error("Expected authenticated owner authority");
          }
          const incomingTools = prepareReplyToolAuthority({
            ...run,
            operatorAuthority: incoming.authority,
          });
          try {
            expect(incoming.authority.source).not.toBe(captured.authority.source);
            expect(await incomingTools.fingerprintAsync(run.run)).toBe(fingerprint);
          } finally {
            incomingTools.close();
            incoming.release();
          }
        }
        operation.setPhase("running");
        const sessionManager = SessionManager.open(
          fixture.scope,
          path.dirname(fixture.scope.storePath),
        );
        guardSessionManager(sessionManager, { ...fixture.scope, runId: "original-backing-run" });
        const { session } = await createTestSession({ sessionManager });
        const convertToLlm = session.agent.convertToLlm.bind(session.agent);
        session.agent.convertToLlm = (messages) =>
          convertToLlm(
            normalizeMessagesForLlmBoundary(messages, {
              sessionVersion: sessionManager.getHeader()?.version,
            }),
          );
        const providerStarted = createDeferred();
        const provider = holdAssistantResponse("Original work");
        const providerInputs: string[] = [];
        streamMocks.streamSimple
          .mockImplementationOnce((_model, context) => {
            providerInputs.push(JSON.stringify(context.messages));
            providerStarted.resolve();
            return provider.response;
          })
          .mockImplementation((model, context) => {
            providerInputs.push(JSON.stringify(context.messages));
            return createAssistantResultStream(
              createAssistant(model, [{ type: "text", text: "Steering consumed" }]),
            );
          });
        releaseProvider = provider.release;
        const ownerCarrier = buildRuntimeContextCustomMessage(
          ownerContext?.text,
          ownerContext?.fragments,
        );
        if (ownerCarrier) {
          cleanupOwnerContext = session[agentSessionQueuePromptContext](ownerCarrier);
        }
        backingRun = session.prompt("Continue the original work", {
          persistedUserIdempotencyKey: startOwnerTurn ? "owner-input:user" : undefined,
        });
        await providerStarted.promise;
        if (startOwnerTurn) {
          const firstContext = streamMocks.streamSimple.mock.calls[0]![1] as Context;
          const ownerUserContext = JSON.stringify(
            firstContext.messages
              .filter((message) => message.role === "user")
              .map((message) => message.content),
          );
          expect(ownerUserContext).toContain("requester_profile");
          expect(ownerUserContext).toContain(profile.id);
          expect(ownerUserContext).not.toContain(incomingProfile.id);
        }
        fixture.beforeApprove.mockClear();
        const steeringAccepted = createTestCheckpoint();
        const queueMessage = vi.fn<
          NonNullable<ReplyBackendMessageInjectionV2["queueMessageAsync"]>
        >(async (text, options, preparation, authorityKind) =>
          steerActiveSessionWithOptionalDeliveryWait(
            session,
            text,
            {
              ...options,
              onQueueAccepted: (nativeAccepted) => {
                options?.onQueueAccepted?.(nativeAccepted);
                if (nativeAccepted) {
                  steeringAccepted.resolve();
                }
              },
            },
            fixture.scope.sessionKey,
            () => {
              preparation.assertCurrent();
              return true;
            },
            {
              kind: authorityKind,
              assertCurrent: preparation.assertCurrent,
              toolAuthorityPreparation: preparation,
            },
            preparation.prepareCurrent,
          ),
        );
        if (scenario === "sandboxed same permissions across profiles") {
          registerAgentRunContext("original-backing-run", {
            cronRunsByJobId: new Map([["scheduled", { nextCheckEnabled: false }]]),
          });
        }
        operation.attachBackend({
          kind: "embedded",
          supportsTranscriptCommitWait: true,
          runId: "original-backing-run",
          toolAuthorityFingerprint: fingerprint,
          supportsCrossProfileSteering:
            scenario !== "same grant" && scenario !== "no native admission across profiles",
          cancel: vi.fn(),
          messageInjectionV2: {
            version: 2,
            isAvailable: () => true,
            queueMessage: async () => {
              throw new Error("Expected the current prepared embedded steering boundary");
            },
            queueMessageAsync: queueMessage,
          },
        });
        const dispatch = createDispatchTestHarness({
          connId: reconnectedClient.connId,
          buildRequestContext: () => fixture.context,
          extraHandlers: { "chat.send": handleChatSend },
        });
        const followupDispatched = createDeferred();
        const dispatchInput = dispatchInboundMessageMock.getMockImplementation();
        if (!dispatchInput) {
          throw new Error("Expected the fixture to own input dispatch");
        }
        dispatchInboundMessageMock.mockImplementationOnce(async (params) => {
          followupDispatched.resolve();
          return await dispatchInput(params);
        });
        await dispatch.dispatcher.dispatch(
          gatewayRequest("reconnected-input", "chat.send", {
            ...fixture.params,
            queueMode: "steer",
          }),
          reconnectedClient,
        );
        expect(dispatch.send).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
        if (accepted) {
          await steeringAccepted.waitBefore(
            followupDispatched.promise,
            "Compatible requester input was dispatched as a separate turn",
            signal,
          );
          expect(
            session.getSteeringMessages(),
            JSON.stringify(vi.mocked(fixture.context.logGateway.warn).mock.calls),
          ).toEqual([expect.stringContaining(fixture.params.message)]);
          expect(queueMessage).toHaveBeenCalledOnce();
          expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
        } else {
          expect(session.getSteeringMessages()).toEqual([]);
          expect(queueMessage).not.toHaveBeenCalled();
          await withinTest(followupDispatched.promise, signal);
          expect(operation.personalToolParticipants?.resolve()?.profileId).toBe(
            background ? undefined : profile.id,
          );
          expect(operation.result).toBeNull();
          expect(provider.isReleased()).toBe(false);
          expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
          expect(dispatchInboundMessageMock.mock.calls[0]?.[0]).toMatchObject({
            replyOptions: {
              messageInjectionDisposition: refused ? "collaborative-steering-disabled" : "rejected",
              operatorAuthority: { profileId: incomingProfile.id },
            },
          });
          expect(await listSessionPendingInputs(fixture.scope)).toMatchObject({
            total: 1,
            items: [
              {
                runId: fixture.params.idempotencyKey,
                state: "queued",
                message: {
                  __openclaw: { requesterOrigin: { operatorProfileId: incomingProfile.id } },
                },
              },
            ],
          });
        }
        expect(operation.toolAuthorityFingerprint).toBe(fingerprint);
        expect(operation.requesterPrincipalKey).toBe(requesterPrincipalKey);
        expect(
          operation.personalToolParticipants?.resolve(undefined, { allowTurnOwner: () => true })
            ?.operatorAuthority,
        ).toBe(background ? undefined : captured.authority);
        if (accepted && acrossProfiles) {
          const participants = operation.personalToolParticipants;
          expect(participants?.resolve(incomingProfile.id)?.profileId).toBe(incomingProfile.id);
          expect(() => participants?.resolve()).toThrow("Several people have steered this turn");
          expect(queueMessage.mock.calls[0]?.[1]?.isInboundUserMessage).toBe(false);
        }
        if (revokeAfterAcceptance) {
          incomingGrant.abort(new Error("Access grant ended after steering acceptance"));
        }
        releaseProvider();
        await backingRun;
        if (ownerClaim) {
          operation.complete();
          releaseSessionControllerClaim(ownerClaim);
        }
        await fixture.finishDispatch();
        const input = loadTranscriptEventsSync(fixture.scope).find(
          (event) =>
            isRecord(event) &&
            isRecord(event.message) &&
            event.message.idempotencyKey === `${fixture.params.idempotencyKey}:user`,
        );
        expect(providerInputs.some((messages) => messages.includes(fixture.params.message))).toBe(
          accepted,
        );
        if (accepted) {
          expect(input).toMatchObject({
            message: {
              content: fixture.params.message,
              __openclaw: { steerTargetRunId: "original-backing-run" },
            },
          });
          if (acrossProfiles || background) {
            expect(input).toHaveProperty(
              "message.__openclaw.requesterOrigin.operatorProfileId",
              incomingProfile.id,
            );
          }
          expect(streamMocks.streamSimple).toHaveBeenCalledTimes(2);
        } else {
          expect(input).toMatchObject({ message: { content: fixture.params.message } });
          expect(input).not.toHaveProperty("message.__openclaw.steerTargetRunId");
          expect(streamMocks.streamSimple).toHaveBeenCalledOnce();
        }
      } finally {
        if (scenario === "sandboxed same permissions across profiles") {
          clearAgentRunContext("original-backing-run");
        }
        try {
          releaseProvider();
          await backingRun;
        } finally {
          cleanupOwnerContext();
          operation?.complete();
          if (ownerClaim) {
            releaseSessionControllerClaim(ownerClaim);
          }
          try {
            await fixture.cleanup();
          } finally {
            captured?.release();
          }
        }
      }
      assertNoRetainedSessionSharingReads();
    },
  );

  registerChatSteeringCommitCases(createBrowserFollowupFixture);
});
