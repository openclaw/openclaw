import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  missingScopeErrorShape,
  TALK_SESSION_CONTEXT_MAX_UTF8_BYTES,
  validateTalkDictationRecoveryParams,
  validateTalkSessionAcknowledgeMarkParams,
  validateTalkSessionAppendAudioParams,
  validateTalkSessionCancelOutputParams,
  validateTalkSessionCloseParams,
  validateTalkSessionCreateParams,
  validateTalkSessionSteerParams,
  validateTalkSessionSubmitToolResultParams,
} from "../../../../packages/gateway-protocol/src/index.js";
import { composeSessionSourceAssertion } from "../../../config/sessions/session-source-authority.js";
import { assertSecretOwnerAvailable } from "../../../secrets/runtime-degraded-state.js";
import { operatorScopeSatisfied } from "../../../shared/operator-scope-compat.js";
import { resolveSessionMethodScope } from "../../../shared/session-method-scopes-base.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL } from "../../../talk/agent-consult-tool.js";
import { REALTIME_VOICE_AGENT_CONTROL_TOOL } from "../../../talk/agent-run-control-shared.js";
import { ensureClientVoiceAgentSessionEntry } from "../../../talk/client-voice-session-write.js";
import {
  projectInternalRealtimeVoicePublicConfig,
  resolveInternalRealtimeVoiceGatewayRelayLaunchError,
} from "../../../talk/provider-internal.js";
import { resolveConfiguredRealtimeVoiceProviderAsync } from "../../../talk/provider-resolver.js";
import { admitOperatorTurnModel } from "../../operator-admission.js";
import { prepareGatewayOperatorRunAuthority } from "../../operator-run-authority.js";
import {
  ADMIN_SCOPE,
  TALK_CONTEXT_SCOPE,
  TALK_SCOPE,
  hasGatewayAdminScope,
} from "../../operator-scopes.js";
import { resolveSandboxedSessionCreation } from "../../operator-session-run.js";
import { readGatewayRequestMutationAuthority } from "../../server-methods/session-mutation-guards.js";
import type {
  GatewayRequestHandlerOptions,
  GatewayRequestHandlers,
  RespondFn,
} from "../../server-methods/types.js";
import { defineValidatedGatewayHandler } from "../../server-methods/validation.js";
import { resolveOperatorSessionCreation } from "../../session-creation-provenance.js";
import { getSessionRowProjection } from "../../session-row-projection-access.js";
import { withPreparedSessionResolve } from "../../sessions-resolve.js";
import { retainTalkClientRunAuthority } from "../client-run-authority.js";
import { resolveTalkAgentConsultAuthority } from "../client-tool-authority.js";
import { createTalkHandoff, getTalkHandoff, revokeTalkHandoff } from "../handoff.js";
import {
  acknowledgeTalkRealtimeRelayMark,
  cancelTalkRealtimeRelayTurn,
  sendTalkRealtimeRelayAudio,
  steerTalkRealtimeRelayAgentRun,
  stopTalkRealtimeRelaySession,
  submitTalkRealtimeRelayToolResult,
} from "../relay/operations.js";
import { createTalkRealtimeRelaySession } from "../relay/session-create.js";
import { talkRequestError } from "../request-error.js";
import {
  buildRealtimeInstructions,
  buildRealtimeVoiceLaunchOptions,
  buildTalkRealtimeConfig,
  buildTalkTranscriptionConfig,
  resolveConfiguredRealtimeTranscriptionProvider,
  resolveTalkRealtimeControl,
  resolveTalkRealtimeProviderInstructions,
} from "../session-config.js";
import {
  buildTalkRealtimeHistoryInstructions,
  readTalkRealtimeInitialItems,
} from "../session-history.js";
import {
  forgetUnifiedTalkSession,
  getUnifiedTalkSession,
  rememberUnifiedTalkSession,
  requireUnifiedTalkSessionConn,
} from "../session-registry.js";
import { restoreTalkSessionTarget } from "../session-start.js";
import { prepareTalkSessionTarget, requirePreparedTalkSessionTarget } from "../session-target.js";
import {
  createTalkTranscriptionRelaySession,
  readTalkDictationRecovery,
  sendTalkTranscriptionRelayAudio,
  stopTalkTranscriptionRelaySession,
} from "../transcription-relay.js";
import { prepareTalkVoiceReplacement } from "../voice-selection.js";

function respondInvalidRequest(respond: RespondFn, message: string) {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
}

const talkSessionError = (error: unknown) => talkRequestError(error, "session");

function respondOk(respond: RespondFn, payload: unknown = { ok: true }) {
  respond(true, payload, undefined);
}

function resolveDictationRecoveryBinding({
  client,
  sessionMutationAuthorization,
}: GatewayRequestHandlerOptions) {
  const target = sessionMutationAuthorization?.dictationRecoveryTarget;
  if (
    !client?.recoveryScope ||
    client.connect.client?.id !== GATEWAY_CLIENT_IDS.CONTROL_UI ||
    client.connect.client.mode !== GATEWAY_CLIENT_MODES.WEBCHAT ||
    !target
  ) {
    return undefined;
  }
  return {
    key: JSON.stringify([client.recoveryScope, target.identity]),
    assertCurrent: target.assertCurrent,
  };
}

export const talkSessionHandlers: GatewayRequestHandlers = {
  "talk.dictation.recovery": defineValidatedGatewayHandler(
    "talk.dictation.recovery",
    validateTalkDictationRecoveryParams,
    (request) => {
      const binding = resolveDictationRecoveryBinding(request);
      if (!binding) {
        return respondOk(request.respond, { status: "unavailable" });
      }
      readGatewayRequestMutationAuthority(request).assertCurrent();
      request.sessionMutationAuthorization?.assertCurrent();
      return respondOk(
        request.respond,
        readTalkDictationRecovery(request.context, binding.key, request.params.recordingId),
      );
    },
    talkSessionError,
  ),
  "talk.session.create": defineValidatedGatewayHandler(
    "talk.session.create",
    validateTalkSessionCreateParams,
    async (request) => {
      const {
        params,
        respond,
        context,
        client,
        sessionMutationAuthorization,
        sessionMutationCommitGuard,
        hasCurrentClientAuthority,
      } = request;
      const requester = readGatewayRequestMutationAuthority(request);
      const mode = params.mode ?? (params.transport === "managed-room" ? "stt-tts" : "realtime");
      const transport = params.transport ?? (mode === "stt-tts" ? "managed-room" : "gateway-relay");
      const brain = params.brain ?? (mode === "transcription" ? "none" : "agent-consult");
      if (
        !operatorScopeSatisfied("operator.talk", client?.connect.scopes ?? []) &&
        resolveSessionMethodScope("talk.session.create", params) !== "operator.sessions.write"
      ) {
        respondInvalidRequest(
          respond,
          "Session dictation requires a session target and configured transcription",
        );
        return;
      }

      if (transport === "webrtc" || transport === "provider-websocket") {
        respondInvalidRequest(
          respond,
          `talk.session.create is Gateway-managed; use talk.client.create for client transport "${transport}"`,
        );
        return;
      }
      sessionMutationAuthorization?.assertCurrent();
      if (params.voiceChangeId && (mode !== "realtime" || transport !== "gateway-relay")) {
        respondInvalidRequest(respond, "A voice replacement requires a realtime relay session");
        return;
      }
      if (params.sessionContext !== undefined) {
        if (!operatorScopeSatisfied(TALK_CONTEXT_SCOPE, client?.connect.scopes ?? [])) {
          respond(
            false,
            undefined,
            missingScopeErrorShape({
              missingScope: TALK_CONTEXT_SCOPE,
              requiredScopes: [TALK_SCOPE, TALK_CONTEXT_SCOPE],
            }),
          );
          return;
        }
        if (mode !== "realtime" || transport !== "gateway-relay") {
          respondInvalidRequest(respond, "Session context requires a realtime relay session");
          return;
        }
        if (
          Buffer.byteLength(params.sessionContext, "utf8") > TALK_SESSION_CONTEXT_MAX_UTF8_BYTES ||
          /(?![\t\n\r])\p{Cc}/u.test(params.sessionContext)
        ) {
          respondInvalidRequest(
            respond,
            `sessionContext must contain 1–${TALK_SESSION_CONTEXT_MAX_UTF8_BYTES} UTF-8 bytes of text without control characters`,
          );
          return;
        }
      }
      if (transport === "managed-room") {
        if (brain === "direct-tools" && !hasGatewayAdminScope(client)) {
          respondInvalidRequest(
            respond,
            `talk.session.create brain="direct-tools" requires gateway scope: ${ADMIN_SCOPE}`,
          );
          return;
        }
        const spawnedBy = normalizeOptionalString(params.spawnedBy);
        const requestedSessionKey = normalizeOptionalString(params.sessionKey);
        if (requestedSessionKey && !spawnedBy && !hasGatewayAdminScope(client)) {
          respondInvalidRequest(
            respond,
            `talk.session.create managed-room sessionKey requires spawnedBy or gateway scope: ${ADMIN_SCOPE}`,
          );
          return;
        }
        const target = requestedSessionKey
          ? requirePreparedTalkSessionTarget(sessionMutationAuthorization?.talkSessionTarget)
          : undefined;
        sessionMutationAuthorization?.assertCurrent();
        const projection = getSessionRowProjection(context);
        if (!projection) {
          respondInvalidRequest(respond, "Session rows are initializing; try again");
          return;
        }
        return await withPreparedSessionResolve(
          {
            projection,
            client,
            isCurrent: () => getSessionRowProjection(context) === projection,
            p: {
              key: target?.canonicalKey,
              ...(target ? { agentId: target.agentId } : {}),
              ...(spawnedBy ? { spawnedBy } : {}),
              includeGlobal: true,
              includeUnknown: true,
            },
          },
          (resolvedSession) => {
            if (!resolvedSession.ok) {
              respond(false, undefined, resolvedSession.error);
              return;
            }
            if ("missing" in resolvedSession || "ambiguous" in resolvedSession) {
              respondInvalidRequest(respond, `No session found: ${params.sessionKey}`);
              return;
            }
            sessionMutationCommitGuard?.();
            sessionMutationAuthorization?.assertCurrent();
            const handoff = createTalkHandoff({
              sessionKey: resolvedSession.key,
              provider: normalizeOptionalString(params.provider),
              model: normalizeOptionalString(params.model),
              voice: normalizeOptionalString(params.voice),
              mode,
              transport,
              brain,
              ttlMs: params.ttlMs,
            });
            rememberUnifiedTalkSession(handoff.id, {
              kind: "managed-room",
              handoffId: handoff.id,
              roomId: handoff.roomId,
            });
            return respondOk(respond, {
              sessionId: handoff.id,
              provider: handoff.provider,
              mode: handoff.mode,
              transport: handoff.transport,
              brain: handoff.brain,
              handoffId: handoff.id,
              roomId: handoff.roomId,
              roomUrl: handoff.roomUrl,
              token: handoff.token,
              model: handoff.model,
              voice: handoff.voice,
              expiresAt: handoff.expiresAt,
            });
          },
        );
      }

      const connId = client?.connId;
      if (!connId) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "Talk session unavailable"));
        return;
      }

      if (mode === "realtime") {
        if (transport !== "gateway-relay" || brain === "direct-tools") {
          return respondInvalidRequest(
            respond,
            'realtime talk.session.create requires transport="gateway-relay" and brain="agent-consult" or "none"',
          );
        }
        const replacement = prepareTalkVoiceReplacement({
          voiceChangeId: params.voiceChangeId,
          connId,
          sessionKey: params.sessionKey,
        });
        const requested = replacement ? { ...params, ...replacement.launch } : params;
        const runtimeConfig = context.getRuntimeConfig();
        const realtimeConfig = await buildTalkRealtimeConfig(
          runtimeConfig,
          requested.provider,
          requested.model,
        );
        const launchOptions = buildRealtimeVoiceLaunchOptions({
          requested,
          defaults: realtimeConfig,
        });
        const target = requirePreparedTalkSessionTarget(
          sessionMutationAuthorization?.talkSessionTarget,
        );
        replacement?.assertCurrent(target);
        const { agentId } = target;
        const assertCommitAllowed = composeSessionSourceAssertion(
          [sessionMutationCommitGuard, sessionMutationAuthorization?.assertCurrent],
          (assertSources) => {
            assertSources();
            replacement?.assertCurrent(target);
          },
        );
        assertCommitAllowed();
        assertSecretOwnerAvailable("capability", "talk:realtime");
        const resolution = await resolveConfiguredRealtimeVoiceProviderAsync({
          configuredProviderId: realtimeConfig.provider,
          providerConfigs: realtimeConfig.providers,
          providerConfigOverrides: launchOptions.model ? { model: launchOptions.model } : {},
          cfg: runtimeConfig,
          agentId,
          defaultModel: realtimeConfig.model,
          surface: "gateway-relay",
          autoRespondToAudio: realtimeConfig.consultRouting !== "force-agent-consult",
        });
        const forceAgentConsultOnFinalTranscript =
          realtimeConfig.consultRouting === "force-agent-consult";
        const { model: _model, ...overrides } = launchOptions;
        const providerConfig =
          Object.keys(overrides).length > 0
            ? { ...resolution.providerConfig, ...overrides }
            : resolution.providerConfig;
        const launchError = resolveInternalRealtimeVoiceGatewayRelayLaunchError({
          provider: resolution.provider,
          cfg: runtimeConfig,
          providerConfig,
          model: launchOptions.model,
          autoRespondToAudio: !forceAgentConsultOnFinalTranscript,
        });
        if (launchError) {
          // GPT-Live delegates natively; forced transcript consults are a GA-model mode.
          return respondInvalidRequest(respond, launchError);
        }
        const capabilities = resolution.capabilities;
        // Shipped clients request agent-consult even for direct providers.
        const { brain: effectiveBrain, controlSource } = resolveTalkRealtimeControl(
          capabilities,
          "gateway-relay",
        );
        if (brain === "none" && effectiveBrain !== "none") {
          return respondInvalidRequest(
            respond,
            'This realtime provider requires brain="agent-consult"',
          );
        }
        if (effectiveBrain === "none" && forceAgentConsultOnFinalTranscript) {
          return respondInvalidRequest(
            respond,
            "This realtime provider does not support forced agent consult routing",
          );
        }
        if (params.sessionContext !== undefined && capabilities?.supportsAgentConsult === false) {
          return respondInvalidRequest(
            respond,
            "This realtime model does not accept session context; omit sessionContext and retry to use this model",
          );
        }
        const providerInstructions = await resolveTalkRealtimeProviderInstructions({
          config: runtimeConfig,
          agentId,
          configuredInstructions: realtimeConfig.instructions,
          sessionContext: params.sessionContext,
          sessionKey: target.canonicalKey,
          warn: (message) => context.logGateway.warn(`talk realtime context: ${message}`),
        });
        assertCommitAllowed();
        await restoreTalkSessionTarget(request, target, replacement?.source(target).assertCurrent);
        const ensuredSessionId = await ensureClientVoiceAgentSessionEntry({
          agentId,
          sessionKey: target.canonicalKey,
          storePath: target.storePath,
          creation:
            resolveSandboxedSessionCreation(client, runtimeConfig) ??
            resolveOperatorSessionCreation(client),
          requester: composeSessionSourceAssertion([
            requester.assertCurrent,
            replacement?.source(target).assertCurrent,
          ]),
          source: sessionMutationAuthorization?.assertCurrent,
          prepareWorkerGrant: sessionMutationAuthorization?.prepareWorkerGrant,
          followRegistration: (change) =>
            sessionMutationAuthorization?.followRegistration?.(
              { agentId, sessionKey: target.canonicalKey },
              change,
            ),
          assertCurrent: requester.assertPreparationCurrent,
          onCommittedSource: (readSource, entry) =>
            sessionMutationAuthorization?.recordCreatedSession?.({
              agentId,
              sessionKey: target.canonicalKey,
              storePath: target.storePath,
              sessionId: entry.sessionId,
              entry,
              lifecycleRevision: entry.lifecycleRevision,
              readSource,
            }),
        });
        const assertEnsuredTargetCurrent = () => {
          sessionMutationCommitGuard?.();
          sessionMutationAuthorization?.assertTargetCurrent({
            agentId,
            sessionKey: target.canonicalKey,
            ensuredSessionId,
          });
          replacement?.assertCurrent(target);
        };
        const initialItems = await readTalkRealtimeInitialItems(target, assertEnsuredTargetCurrent);
        assertEnsuredTargetCurrent();
        const model =
          normalizeOptionalString(providerConfig.model) ?? resolution.provider.defaultModel;
        const voices = [
          ...(capabilities?.voices ??
            (model ? capabilities?.voicesByModel?.[model] : undefined) ??
            resolution.provider.voices ??
            []),
        ];
        const session = await retainTalkClientRunAuthority({
          client,
          context,
          hasCurrentClientAuthority,
        }).then((runAuthority) => {
          try {
            // The realtime model runs on the Gateway's provider credential under the caller's role.
            if (runAuthority.operatorAuthority?.modelPolicy) {
              admitOperatorTurnModel(
                runAuthority.operatorAuthority,
                model
                  ? {
                      provider: resolution.provider.id,
                      model,
                      configuredDefault: !requested.provider?.trim() && !requested.model?.trim(),
                    }
                  : undefined,
              );
            }
            assertEnsuredTargetCurrent();
            runAuthority.accept();
            return createTalkRealtimeRelaySession({
              runAuthority,
              context,
              connId,
              cfg: runtimeConfig,
              consultAuthority: resolveTalkAgentConsultAuthority(client),
              provider: resolution.provider,
              providerConfig,
              controlSource,
              capabilities,
              clientCapabilities: params.capabilities,
              voiceChangeId: params.voiceChangeId,
              initialItems,
              voiceSelectionVoices: voices,
              instructions:
                (controlSource !== "transcript"
                  ? (providerInstructions ?? "")
                  : buildRealtimeInstructions(providerInstructions)) +
                buildTalkRealtimeHistoryInstructions(initialItems),
              tools:
                controlSource !== "transcript"
                  ? []
                  : [REALTIME_VOICE_AGENT_CONSULT_TOOL, REALTIME_VOICE_AGENT_CONTROL_TOOL],
              model: launchOptions.model,
              sessionTarget: target,
              voice: launchOptions.voice,
              language: params.language,
              forceAgentConsultOnFinalTranscript,
            });
          } catch (error) {
            runAuthority.release();
            throw error;
          }
        });
        rememberUnifiedTalkSession(session.relaySessionId, {
          kind: "realtime-relay",
          connId,
          relaySessionId: session.relaySessionId,
          sessionTarget: target,
        });
        const publicSession = projectInternalRealtimeVoicePublicConfig({
          provider: resolution.provider,
          providerConfig,
          config: session,
        });
        return respondOk(respond, {
          ...publicSession,
          sessionId: session.relaySessionId,
          voiceSessionId: session.relaySessionId,
          mode,
          brain: effectiveBrain,
        });
      }

      if (mode === "transcription") {
        if (transport !== "gateway-relay" || brain !== "none") {
          respondInvalidRequest(
            respond,
            `transcription talk.session.create requires transport="gateway-relay" and brain="none"`,
          );
          return;
        }
        const runtimeConfig = context.getRuntimeConfig();
        const sessionKey = normalizeOptionalString(params.sessionKey);
        const target =
          sessionMutationAuthorization?.talkSessionTarget ??
          (sessionKey && hasGatewayAdminScope(client)
            ? await prepareTalkSessionTarget(runtimeConfig, sessionKey)
            : undefined);
        if (sessionKey) {
          requirePreparedTalkSessionTarget(target);
        }
        const assertCurrent = () => {
          requester.assertCurrent();
          // Retain the admitted session authority, not only its routing facts:
          // provider callbacks can arrive after deletion, replacement, or revocation.
          sessionMutationAuthorization?.assertCurrent();
          if (target) {
            target.assertCurrent(context.getRuntimeConfig());
          }
        };
        const transcriptionConfig = await buildTalkTranscriptionConfig(
          runtimeConfig,
          params.provider,
          params.model,
          target?.agentId,
        );
        if (
          transcriptionConfig.source === "media-understanding" &&
          !transcriptionConfig.file?.ready
        ) {
          throw new Error(
            "No configured audio transcription provider is available; check tools.media.models",
          );
        }
        const resolution = transcriptionConfig.file
          ? { file: transcriptionConfig.file }
          : await resolveConfiguredRealtimeTranscriptionProvider({
              config: runtimeConfig,
              configuredProviderId: transcriptionConfig.provider,
              providerConfigs: transcriptionConfig.providers,
              requestedModel: normalizeOptionalString(params.model),
              defaultModel: transcriptionConfig.model,
            });
        // The streaming transcription model runs on the Gateway's provider credential under the caller's role.
        if ("provider" in resolution) {
          const runAuthority = await retainTalkClientRunAuthority({
            client,
            context,
            hasCurrentClientAuthority,
          });
          try {
            if (runAuthority.operatorAuthority?.modelPolicy) {
              const model =
                normalizeOptionalString(resolution.providerConfig.model) ??
                resolution.provider.defaultModel;
              admitOperatorTurnModel(
                runAuthority.operatorAuthority,
                model
                  ? {
                      provider: resolution.provider.id,
                      model,
                      configuredDefault: !params.provider?.trim() && !params.model?.trim(),
                    }
                  : undefined,
              );
            }
          } finally {
            runAuthority.release();
          }
        }
        assertCurrent();
        const recovery = params.recoverDraft ? resolveDictationRecoveryBinding(request) : undefined;
        const releaseAuthority = sessionMutationAuthorization?.retain?.();
        let session: ReturnType<typeof createTalkTranscriptionRelaySession>;
        try {
          session = createTalkTranscriptionRelaySession({
            context,
            connId,
            assertCurrent: recovery
              ? () => {
                  requester.assertLifetimeCurrent();
                  recovery.assertCurrent();
                }
              : assertCurrent,
            releaseAuthority,
            recoveryKey: recovery?.key,
            signal: recovery ? request.signal : undefined,
            ...(target ? { sessionKey: target.canonicalKey } : {}),
            ...resolution,
          });
        } catch (error) {
          releaseAuthority?.();
          throw error;
        }
        rememberUnifiedTalkSession(session.transcriptionSessionId, {
          kind: "transcription-relay",
          connId,
          transcriptionSessionId: session.transcriptionSessionId,
          ...(target ? { sessionTarget: target } : {}),
        });
        respondOk(respond, {
          ...session,
          sessionId: session.transcriptionSessionId,
          brain,
          ...(recovery ? { recoverDraft: true } : {}),
        });
        return;
      }

      respondInvalidRequest(
        respond,
        `stt-tts talk.session.create requires transport="managed-room"`,
      );
    },
    talkSessionError,
  ),
  "talk.session.appendAudio": defineValidatedGatewayHandler(
    "talk.session.appendAudio",
    validateTalkSessionAppendAudioParams,
    async ({ params, respond, client }) => {
      const session = getUnifiedTalkSession(params.sessionId);
      if (
        !operatorScopeSatisfied("operator.talk", client?.connect.scopes ?? []) &&
        (session.kind !== "transcription-relay" || !session.sessionTarget)
      ) {
        respondInvalidRequest(respond, "Session dictation cannot control a Talk session");
        return;
      }
      if (session.kind === "realtime-relay") {
        const connId = requireUnifiedTalkSessionConn(session, client?.connId);
        await sendTalkRealtimeRelayAudio({
          relaySessionId: session.relaySessionId,
          connId,
          audioBase64: params.audioBase64,
          timestamp: params.timestamp,
        });
      } else if (session.kind === "transcription-relay") {
        const connId = requireUnifiedTalkSessionConn(session, client?.connId);
        sendTalkTranscriptionRelayAudio({
          transcriptionSessionId: session.transcriptionSessionId,
          connId,
          audioBase64: params.audioBase64,
        });
      } else {
        respondInvalidRequest(
          respond,
          "talk.session.appendAudio is not supported for managed-room sessions",
        );
        return;
      }
      respondOk(respond);
    },
    talkSessionError,
  ),
  "talk.session.cancelOutput": defineValidatedGatewayHandler(
    "talk.session.cancelOutput",
    validateTalkSessionCancelOutputParams,
    async ({ params, respond, client }) => {
      const session = getUnifiedTalkSession(params.sessionId);
      if (session.kind !== "realtime-relay") {
        respondInvalidRequest(respond, "talk.session.cancelOutput requires realtime relay");
        return;
      }
      const connId = requireUnifiedTalkSessionConn(session, client?.connId);
      const result = await cancelTalkRealtimeRelayTurn({
        relaySessionId: session.relaySessionId,
        connId,
        reason: normalizeOptionalString(params.reason) ?? "output-cancelled",
        turnId: normalizeOptionalString(params.turnId),
      });
      respondOk(respond, { ok: true, ...result });
    },
    talkSessionError,
  ),
  "talk.session.acknowledgeMark": defineValidatedGatewayHandler(
    "talk.session.acknowledgeMark",
    validateTalkSessionAcknowledgeMarkParams,
    ({ params, respond, client }) => {
      const session = getUnifiedTalkSession(params.sessionId);
      if (session.kind !== "realtime-relay") {
        respondInvalidRequest(respond, "talk.session.acknowledgeMark requires realtime relay");
        return;
      }
      acknowledgeTalkRealtimeRelayMark({
        relaySessionId: session.relaySessionId,
        connId: requireUnifiedTalkSessionConn(session, client?.connId),
        markName: params.markName,
      });
      respondOk(respond);
    },
    (error) => talkRequestError(error, "legacy-relay"),
  ),
  "talk.session.submitToolResult": defineValidatedGatewayHandler(
    "talk.session.submitToolResult",
    validateTalkSessionSubmitToolResultParams,
    async ({ params, respond, client }) => {
      const session = getUnifiedTalkSession(params.sessionId);
      if (session.kind !== "realtime-relay") {
        respondInvalidRequest(
          respond,
          "talk.session.submitToolResult is only supported for realtime relay sessions",
        );
        return;
      }
      const connId = requireUnifiedTalkSessionConn(session, client?.connId);
      await submitTalkRealtimeRelayToolResult({
        relaySessionId: session.relaySessionId,
        connId,
        callId: params.callId,
        result: params.result,
        options: params.options,
      });
      respondOk(respond);
    },
    talkSessionError,
  ),
  "talk.session.steer": defineValidatedGatewayHandler(
    "talk.session.steer",
    validateTalkSessionSteerParams,
    async ({
      params,
      respond,
      client,
      context,
      hasCurrentClientAuthority,
      sessionMutationAuthorization,
    }) => {
      const session = getUnifiedTalkSession(params.sessionId);
      if (session.kind === "realtime-relay") {
        const connId = requireUnifiedTalkSessionConn(session, client?.connId);
        const assertCurrent = () => {
          sessionMutationAuthorization?.assertCurrent();
          if (
            getUnifiedTalkSession(params.sessionId) !== session ||
            (sessionMutationAuthorization?.talkSessionTarget &&
              sessionMutationAuthorization.talkSessionTarget !== session.sessionTarget)
          ) {
            throw new Error("Talk session changed while steering the agent run");
          }
        };
        assertCurrent();
        const captured = await prepareGatewayOperatorRunAuthority({
          client: client ?? null,
          context,
          hasCurrentClientAuthority,
        });
        try {
          const result = await steerTalkRealtimeRelayAgentRun({
            relaySessionId: session.relaySessionId,
            connId,
            authority: {
              ...resolveTalkAgentConsultAuthority(client),
              operatorAuthority: captured?.authority,
            },
            sessionKey: normalizeOptionalString(params.sessionKey),
            text: params.text,
            mode: params.mode,
            assertCurrent,
          });
          respondOk(respond, result);
        } finally {
          captured?.release();
        }
        return;
      }
      if (session.kind === "transcription-relay") {
        respondInvalidRequest(respond, "talk.session.steer requires an agent-backed Talk session");
        return;
      }
      // Managed rooms have no client admission route; creating a handoff grants no run authority.
      if (client?.connId) {
        getTalkHandoff(session.handoffId);
      }
      respondInvalidRequest(
        respond,
        "talk.session.steer requires the active managed-room connection",
      );
    },
    talkSessionError,
  ),
  "talk.session.close": defineValidatedGatewayHandler(
    "talk.session.close",
    validateTalkSessionCloseParams,
    async ({ params, respond, client }) => {
      const session = getUnifiedTalkSession(params.sessionId);
      if (
        !operatorScopeSatisfied("operator.talk", client?.connect.scopes ?? []) &&
        (session.kind !== "transcription-relay" || !session.sessionTarget)
      ) {
        respondInvalidRequest(respond, "Session dictation cannot control a Talk session");
        return;
      }
      if (session.kind === "realtime-relay") {
        const connId = requireUnifiedTalkSessionConn(session, client?.connId);
        await stopTalkRealtimeRelaySession({
          relaySessionId: session.relaySessionId,
          connId,
          disposition: params.disposition,
        });
      } else if (session.kind === "transcription-relay") {
        const connId = requireUnifiedTalkSessionConn(session, client?.connId);
        await stopTalkTranscriptionRelaySession({
          transcriptionSessionId: session.transcriptionSessionId,
          connId,
          discard: params.discard,
        });
      } else {
        getTalkHandoff(session.handoffId);
        revokeTalkHandoff(session.handoffId);
      }
      // Transcription owns its final drain and accepts discard until that drain ends.
      if (session.kind !== "transcription-relay") {
        forgetUnifiedTalkSession(params.sessionId);
      }
      respondOk(respond);
    },
    talkSessionError,
  ),
};
