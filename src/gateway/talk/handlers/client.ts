import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  validateTalkClientCloseParams,
  validateTalkClientSayParams,
  validateTalkClientSteerParams,
  validateTalkClientToolCallParams,
  validateTalkClientTranscriptParams,
  type ErrorShape,
} from "../../../../packages/gateway-protocol/src/index.js";
import {
  getCommandSenderAuthority,
  withCommandSenderAuthority,
} from "../../../auto-reply/command-sender-authority.js";
import {
  prepareSessionSourceAuthority,
  releaseSessionSourceAuthorities,
} from "../../../config/sessions/session-source-authority.js";
import { createPluginRuntime } from "../../../plugins/runtime/index.js";
import { captureSessionTarget } from "../../../sessions/session-controller.lifecycle.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  isRpcSourceRegistered,
} from "../../../sessions/session-controller.rpc-sources.js";
import { readOpenClawAgentDatabaseIdentity } from "../../../state/openclaw-agent-db-identity.js";
import { withOpenClawAgentDatabaseRuntime } from "../../../state/openclaw-agent-db.js";
import { runOpenClawAgentWriteAdmission } from "../../../state/openclaw-agent-write-admission.js";
import {
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
  parseRealtimeVoiceAgentConsultArgs,
  buildRealtimeVoiceAgentConsultChatMessage,
} from "../../../talk/agent-consult-tool.js";
import { controlTalkAgentRun } from "../../../talk/agent-run-control.js";
import {
  assertClientVoiceSessionOpen,
  resolveOpenClientVoiceSessionId,
} from "../../../talk/client-voice-session-read.js";
import {
  captureClientVoiceSessionSourceOptions,
  createClientVoiceSessionSource,
  type ClientVoiceSessionSource,
} from "../../../talk/client-voice-session-source.js";
import { ensureClientVoiceAgentSessionEntry } from "../../../talk/client-voice-session-write.js";
import {
  closeClientVoiceSession,
  createOrResumeClientVoiceSession,
  registerClientVoiceConsultRun,
} from "../../../talk/client-voice-session.js";
import { abortChatRunById } from "../../chat-abort.js";
import { transferGatewayLocalUserIngress } from "../../local-user-ingress.js";
import {
  prepareGatewayOperatorRunAuthority,
  transferGatewayOperatorSourceIdentity,
} from "../../operator-run-authority.js";
import { resolveSandboxedSessionCreation } from "../../operator-session-run.js";
import { handleTrustedInternalChatSend } from "../../server-methods/chat-send-handler.js";
import { gatewayClientSessionCreator } from "../../server-methods/gateway-client-identity.js";
import { readGatewayRequestMutationAuthority } from "../../server-methods/session-mutation-guards.js";
import type {
  GatewayRequestHandlers,
  GatewayRequestHandlerOptions,
} from "../../server-methods/types.js";
import { defineValidatedGatewayHandler } from "../../server-methods/validation.js";
import { formatForLog } from "../../ws-log.js";
import { prepareTalkAgentConsultTranscript } from "../agent-consult-transcript.js";
import { prepareTalkClientControlAuthority } from "../client-agent-consult.js";
import {
  assertTalkClientVoiceConsultSupported,
  closeTalkClientGatewayControlSession,
  sendTalkClientGatewayControlSpeech,
} from "../client-gateway-control.js";
import { resolveTalkAgentConsultAuthority } from "../client-tool-authority.js";
import { appendTalkClientTranscript } from "../client-transcript.js";
import { createTalkRunCancel } from "../realtime-run-control.js";
import {
  ensureTalkRealtimeRelayVoiceSession,
  flushTalkRealtimeRelayVoiceWrites,
  registerTalkRealtimeRelayAgentRun,
} from "../relay/operations.js";
import type { RelayAgentRunRegistration } from "../relay/state.js";
import { talkRequestError } from "../request-error.js";
import { resolveOwnedActiveTalkRunTarget } from "../run-ownership.js";
import { prepareTalkSessionTarget, requirePreparedTalkSessionTarget } from "../session-target.js";
import { unregisterTalkVoiceSession } from "../voice-selection.js";
import { createTalkClient } from "./client-create.js";
import {
  forgetLegacyVoiceBinding,
  readLegacyVoiceBinding,
  rememberLegacyVoiceBinding,
} from "./client-legacy-voice-bindings.js";

function terminalTalkChatSendAckError(result: unknown): ErrorShape | undefined {
  const status = asNullableRecord(result)?.status;
  const message =
    status === "timeout"
      ? "Realtime agent consult ended before the run started."
      : status === "error"
        ? "Realtime agent consult failed before the run started."
        : status === "ok"
          ? "Realtime agent consult completed before the tool result subscription started."
          : undefined;
  return message ? errorShape(ErrorCodes.UNAVAILABLE, message) : undefined;
}

const clientMutationError = (error: unknown) =>
  errorShape(ErrorCodes.INVALID_REQUEST, formatForLog(error));

export const talkClientHandlers: GatewayRequestHandlers = {
  "talk.client.create": createTalkClient,
  "talk.client.say": defineValidatedGatewayHandler(
    "talk.client.say",
    validateTalkClientSayParams,
    (request) => {
      const { params, respond } = request;
      if (!params.text.trim() || Buffer.byteLength(params.text, "utf8") > 1024) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "text must contain 1–1024 UTF-8 bytes of speech"),
        );
        return;
      }
      const target = requirePreparedTalkSessionTarget(
        request.sessionMutationAuthorization?.talkSessionTarget,
      );
      request.sessionMutationAuthorization?.assertCurrent();
      readGatewayRequestMutationAuthority(request).assertCurrent();
      target.assertCurrent(request.context.getRuntimeConfig());
      sendTalkClientGatewayControlSpeech({
        voiceSessionId: params.voiceSessionId,
        sessionTarget: target,
        connId: request.client?.connId,
        text: params.text,
      });
      respond(true, { accepted: true }, undefined);
    },
    talkRequestError,
  ),
  "talk.client.toolCall": defineValidatedGatewayHandler(
    "talk.client.toolCall",
    validateTalkClientToolCallParams,
    async (request) => {
      const { params, respond } = request;
      if (params.name !== REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `unsupported realtime Talk tool: ${params.name}`),
        );
        return;
      }

      const config = request.context.getRuntimeConfig();
      const target = requirePreparedTalkSessionTarget(
        request.sessionMutationAuthorization?.talkSessionTarget,
      );
      const { agentId } = target;
      request.sessionMutationAuthorization?.assertCurrent();
      const relaySessionId = normalizeOptionalString(params.relaySessionId);
      const connId = normalizeOptionalString(request.client?.connId);
      const explicitVoiceSessionId = normalizeOptionalString(params.voiceSessionId);
      if (relaySessionId && explicitVoiceSessionId && explicitVoiceSessionId !== relaySessionId) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "relaySessionId and voiceSessionId must match"),
        );
        return;
      }
      const voiceOptions = captureClientVoiceSessionSourceOptions(agentId);
      const prepareVoiceSession = async (assertStoreCurrent?: () => void) => {
        const requester = readGatewayRequestMutationAuthority(request);
        const preparedRequester = await prepareSessionSourceAuthority(requester.assertCurrent);
        const borrowedRequester = Object.assign(() => requester.assertCurrent(), {
          prepareSessionSource: async () => ({ ...preparedRequester, release: undefined }),
        });
        const errors: unknown[] = [];
        try {
          const assertPreparationCurrent = () => {
            assertStoreCurrent?.();
            requester.assertPreparationCurrent();
            if (preparedRequester.assertPreparedCurrent) {
              preparedRequester.assertPreparedCurrent();
            } else if (!preparedRequester.nativeSource) {
              preparedRequester.assertCurrent();
            }
          };
          // SDK callbacks may read SQLite; keep them outside the worker admission grants.
          if (preparedRequester.opaqueCommitGuard) {
            requester.assertCurrent();
          }
          const physicalSource = await withOpenClawAgentDatabaseRuntime(
            voiceOptions,
            (database) => {
              const identity = readOpenClawAgentDatabaseIdentity(database);
              if (typeof identity.identity !== "string") {
                throw new Error("Voice metadata requires its admitted persistent database");
              }
              return createClientVoiceSessionSource(voiceOptions, {
                key: `file:${identity.identity}`,
                canonicalPath: identity.canonicalPath,
                birthtime: identity.birthtime,
              });
            },
            assertPreparationCurrent,
            request.signal,
            (change) =>
              request.sessionMutationAuthorization?.followRegistration?.(
                { agentId, sessionKey: target.canonicalKey },
                change,
              ),
          );
          if (preparedRequester.opaqueCommitGuard) {
            requester.assertCurrent();
          }
          physicalSource.assertCurrent();
          assertStoreCurrent?.();
          request.sessionMutationAuthorization?.assertCurrent();
          // Shipped clients may consult without ever creating a voice session (old app,
          // restarted gateway, ambiguous open records). Implicitly create one instead of
          // erroring so voice identity and mutation evidence stay always-on.
          let selectedVoiceSessionId =
            explicitVoiceSessionId ??
            relaySessionId ??
            (connId ? readLegacyVoiceBinding(connId, params.sessionKey) : undefined);
          if (selectedVoiceSessionId === undefined) {
            const inferred = await resolveOpenClientVoiceSessionId(
              { agentId, sessionKey: params.sessionKey },
              physicalSource.options,
            );
            physicalSource.assertCurrent();
            // Another consult may have created and bound this connection during the read.
            selectedVoiceSessionId =
              (connId ? readLegacyVoiceBinding(connId, params.sessionKey) : undefined) ?? inferred;
          }
          if (!relaySessionId) {
            assertStoreCurrent?.();
            request.sessionMutationAuthorization?.assertCurrent();
          }
          const voiceSessionId =
            selectedVoiceSessionId ??
            (await createOrResumeClientVoiceSession({
              agentId,
              sessionKey: params.sessionKey,
              origin: "client",
              physicalSource,
              requester: borrowedRequester,
              source: {
                storePath: target.storePath,
                assertCurrent: request.sessionMutationAuthorization?.assertCurrent ?? (() => {}),
              },
              assertCurrent: () => {
                assertStoreCurrent?.();
                readGatewayRequestMutationAuthority(request).assertPreparationCurrent();
              },
            }));
          if (relaySessionId && connId) {
            await ensureClientVoiceAgentSessionEntry({
              agentId,
              sessionKey: target.canonicalKey,
              storePath: target.storePath,
              creation: resolveSandboxedSessionCreation(request.client, config),
              requester: borrowedRequester,
              source: request.sessionMutationAuthorization?.assertCurrent,
              prepareWorkerGrant: request.sessionMutationAuthorization?.prepareWorkerGrant,
              assertCurrent: () => {
                assertStoreCurrent?.();
                readGatewayRequestMutationAuthority(request).assertPreparationCurrent();
              },
              onCommittedSource: (readSource, entry) =>
                request.sessionMutationAuthorization?.recordCreatedSession?.({
                  agentId,
                  sessionKey: target.canonicalKey,
                  storePath: target.storePath,
                  sessionId: entry.sessionId,
                  entry,
                  lifecycleRevision: entry.lifecycleRevision,
                  readSource,
                }),
            });
            assertStoreCurrent?.();
            request.sessionMutationAuthorization?.assertCurrent();
            await ensureTalkRealtimeRelayVoiceSession({
              relaySessionId,
              connId,
              sessionKey: params.sessionKey,
            });
            await flushTalkRealtimeRelayVoiceWrites({ relaySessionId, connId });
          }
          assertStoreCurrent?.();
          request.sessionMutationAuthorization?.assertCurrent();
          parseRealtimeVoiceAgentConsultArgs(params.args ?? {});
          const origin = await assertClientVoiceSessionOpen(
            { agentId, sessionKey: params.sessionKey, voiceSessionId },
            physicalSource,
          );
          if (origin === "client") {
            assertTalkClientVoiceConsultSupported(voiceSessionId);
          } else if (!relaySessionId || !connId) {
            throw new Error(
              "relay-owned voice sessions require relaySessionId and connection ownership",
            );
          }
          // Only validated calls may replace the legacy client's connection binding.
          if (connId && !relaySessionId) {
            physicalSource.assertCurrent();
            rememberLegacyVoiceBinding({ connId, sessionKey: params.sessionKey, voiceSessionId });
          }
          return { voiceSessionId, physicalSource };
        } catch (error) {
          errors.push(error);
          throw error;
        } finally {
          await releaseSessionSourceAuthorities([preparedRequester], errors);
        }
      };
      let preparedVoiceSession: Awaited<ReturnType<typeof prepareVoiceSession>>;
      try {
        // Legacy selection and publication share the writer FIFO; relay flushes cannot hold it.
        preparedVoiceSession = relaySessionId
          ? await prepareVoiceSession()
          : await runOpenClawAgentWriteAdmission(voiceOptions, (_identity, assertCurrent) =>
              prepareVoiceSession(assertCurrent),
            );
      } catch (err) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, formatForLog(err)));
        return;
      }
      const { voiceSessionId } = preparedVoiceSession;

      const onRunStarted = async (
        runId: string,
        {
          assertWorkAdmissionCurrent,
          physicalSource,
          onRegistered,
        }: {
          assertWorkAdmissionCurrent: () => void;
          physicalSource?: ClientVoiceSessionSource;
          onRegistered?: (release: () => void) => void;
        },
      ): Promise<() => void> => {
        const release = await registerClientVoiceConsultRun({
          agentId,
          sessionKey: params.sessionKey,
          voiceSessionId,
          runId,
          config: request.context.getRuntimeConfig(),
          physicalSource: physicalSource ?? preparedVoiceSession.physicalSource,
          onRegistered,
          requester: readGatewayRequestMutationAuthority(request).assertCurrent,
          source: {
            storePath: target.storePath,
            assertCurrent: request.sessionMutationAuthorization?.assertCurrent ?? (() => {}),
            prepareWorkerGrant: request.sessionMutationAuthorization?.prepareWorkerGrant,
          },
          assertCurrent: () => {
            assertWorkAdmissionCurrent();
            readGatewayRequestMutationAuthority(request).assertPreparationCurrent();
          },
        });
        try {
          assertWorkAdmissionCurrent();
          request.sessionMutationAuthorization?.assertCurrent();
          return release;
        } catch (error) {
          if (!onRegistered) {
            release();
          }
          throw error;
        }
      };
      const result = await (async (): Promise<
        { ok: true; runId: string; idempotencyKey: string } | { ok: false; error: ErrorShape }
      > => {
        let message: string;
        try {
          message = buildRealtimeVoiceAgentConsultChatMessage(params.args ?? {});
        } catch (err) {
          return { ok: false, error: errorShape(ErrorCodes.INVALID_REQUEST, formatForLog(err)) };
        }
        const normalizedTalk = request.context.getRuntimeConfig().talk;
        const authority = resolveTalkAgentConsultAuthority(
          request.client?.connect?.scopes,
          request.client,
        );
        // Only an explicitly requested voice ID scopes replay. An implicit record
        // may be regenerated after close/reconnect; chat still owns that call's replay.
        const idempotencyKey =
          "talk-" +
          sha256Hex(
            JSON.stringify([
              gatewayClientSessionCreator(request.client)?.id ??
                request.client?.authenticatedUserId,
              authority.replyCaller?.ApprovalReviewerDeviceId,
              target.agentId,
              target.canonicalKey,
              explicitVoiceSessionId ?? relaySessionId,
              params.callId,
            ]),
          );
        const unavailable = (errorMessage: string): { ok: false; error: ErrorShape } => ({
          ok: false,
          error: errorShape(ErrorCodes.UNAVAILABLE, errorMessage),
        });
        let relayRegistration: RelayAgentRunRegistration | undefined;
        return await new Promise<
          { ok: true; runId: string; idempotencyKey: string } | { ok: false; error: ErrorShape }
        >((resolve) => {
          let acknowledged = false;
          const chatSendOptions = {
            ...request,
            client:
              request.client && authority.replyCaller
                ? withCommandSenderAuthority(
                    {
                      ...request.client,
                      connect: {
                        ...request.client.connect,
                        caps: authority.replyCaller.GatewayClientCaps,
                      },
                    },
                    getCommandSenderAuthority(authority.replyCaller),
                  )
                : request.client,
            req: {
              type: "req",
              id: `${request.req.id}:talk-tool-call`,
              method: "chat.send",
            },
            params: {
              sessionKey: target.canonicalKey,
              agentId: target.agentId,
              message,
              idempotencyKey,
              suppressCommandInterpretation: true,
              systemInputProvenance: {
                kind: "internal_system",
                sourceTool: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
              },
              ...(normalizedTalk?.consultThinkingLevel
                ? { thinking: normalizedTalk.consultThinkingLevel }
                : {}),
              ...(typeof normalizedTalk?.consultFastMode === "boolean"
                ? { fastMode: normalizedTalk.consultFastMode }
                : {}),
            },
            respond: (ok: boolean, chatResult?: unknown, error?: ErrorShape) => {
              acknowledged = true;
              const ackError = ok
                ? terminalTalkChatSendAckError(chatResult)
                : (error ?? errorShape(ErrorCodes.UNAVAILABLE, "chat.send failed without error"));
              if (ackError) {
                resolve({ ok: false, error: ackError });
                return;
              }
              const candidateRunId = asNullableRecord(chatResult)?.runId;
              const runId = typeof candidateRunId === "string" ? candidateRunId : idempotencyKey;
              resolve(
                runId
                  ? { ok: true, runId, idempotencyKey }
                  : unavailable("chat.send did not acknowledge an active run"),
              );
            },
          } satisfies GatewayRequestHandlerOptions;
          if (request.client && chatSendOptions.client) {
            // Capability projection does not create a new authenticated principal.
            transferGatewayLocalUserIngress(request.client, chatSendOptions.client);
            transferGatewayOperatorSourceIdentity(request.client, chatSendOptions.client);
          }
          // Speech owns normal history; detached transports leave the accepted answer to Chat.
          // Hide the generated prompt from chat, but retain it in model history after dispatch
          // so later requests preserve the session prefix (as native consults already do).
          const chatSendResult = handleTrustedInternalChatSend(chatSendOptions, undefined, {
            toolsAllow: authority.toolsAllow,
            transcript: { display: false },
            prepareAssistantTranscriptMessage: (assistantMessage, sourceText) =>
              (relayRegistration?.prepareTranscript ?? prepareTalkAgentConsultTranscript)(
                assistantMessage,
                sourceText,
              ),
            beforeDispatch: async ({ runId, assertCurrent, assertWorkAdmissionCurrent }) => {
              let releaseClient: void | (() => void);
              const hasRelay = Boolean(relaySessionId && connId);
              const chat = getRpcSourceForGateway(
                runId,
                request.context.resolveGatewayContext,
                captureSessionTarget({
                  storeScope: target.storePath,
                  sessionKey: target.canonicalKey,
                  agentId: target.agentId,
                }),
              );
              const release = () => {
                releaseClient?.();
                relayRegistration?.release();
              };
              try {
                assertCurrent();
                if (relaySessionId && connId) {
                  if (!chat) {
                    throw new Error("Realtime relay agent run is not registered");
                  }
                  relayRegistration = await registerTalkRealtimeRelayAgentRun({
                    relaySessionId,
                    connId,
                    sessionKey: target.canonicalKey,
                    runId,
                    callId: params.callId,
                    transcriptSessionId: getRpcSourceIdentity(chat).sessionId,
                    assertCurrent: assertWorkAdmissionCurrent,
                    registerVoice: async (assertRelayCurrent, physicalSource, onRegistered) => {
                      await onRunStarted(runId, {
                        assertWorkAdmissionCurrent: assertRelayCurrent,
                        physicalSource,
                        onRegistered,
                      });
                    },
                  });
                } else {
                  releaseClient = await onRunStarted(runId, { assertWorkAdmissionCurrent });
                }
                assertCurrent();
                if (relayRegistration && !relayRegistration.isCurrent()) {
                  throw new Error("Realtime relay run registration changed while waiting");
                }
                return release;
              } catch (error) {
                relayRegistration?.abortIfCurrent();
                if (!hasRelay && chat && isRpcSourceRegistered(chat)) {
                  abortChatRunById(request.context, {
                    runId,
                    sessionKey: target.canonicalKey,
                    expectedEntry: chat,
                    stopReason: "voice session binding failed",
                  });
                }
                release();
                throw error;
              }
            },
          });
          void Promise.resolve(chatSendResult).then(
            () => {
              if (!acknowledged) {
                resolve(unavailable("chat.send did not return a realtime tool result"));
              }
            },
            (error: unknown) => {
              if (acknowledged) {
                request.context.logGateway.warn(
                  `realtime Talk agent consult failed after acknowledgement: ${formatForLog(error)}`,
                );
                return;
              }
              resolve(unavailable(formatForLog(error)));
            },
          );
        });
      })();
      if (!result.ok) {
        respond(false, undefined, result.error);
        return;
      }
      respond(
        true,
        {
          runId: result.runId,
          idempotencyKey: result.idempotencyKey,
          agentId,
          agentSessionKey: target.canonicalKey,
        },
        undefined,
      );
    },
  ),
  "talk.client.transcript": defineValidatedGatewayHandler(
    "talk.client.transcript",
    validateTalkClientTranscriptParams,
    async ({ params, respond, context, sessionMutationAuthorization }) => {
      const config = context.getRuntimeConfig();
      const target =
        sessionMutationAuthorization?.talkSessionTarget ??
        (await prepareTalkSessionTarget(config, params.sessionKey));
      sessionMutationAuthorization?.assertCurrent();
      await appendTalkClientTranscript(
        {
          agentId: target.agentId,
          sessionKey: target.sessionKey,
          sessionTarget: { sessionKey: target.canonicalKey, storePath: target.storePath },
          voiceSessionId: params.voiceSessionId,
          entryId: params.entryId,
          role: params.role,
          text: params.text,
          ...(params.timestamp !== undefined ? { timestamp: params.timestamp } : {}),
          config,
        },
        context,
      );
      respond(true, { ok: true }, undefined);
    },
    clientMutationError,
  ),
  "talk.client.close": defineValidatedGatewayHandler(
    "talk.client.close",
    validateTalkClientCloseParams,
    async ({ params, respond, context, client, sessionMutationAuthorization }) => {
      if (
        await closeTalkClientGatewayControlSession({
          voiceSessionId: params.voiceSessionId,
          sessionKey: params.sessionKey,
          connId: normalizeOptionalString(client?.connId),
        })
      ) {
        respond(true, { ok: true }, undefined);
        return;
      }
      const config = context.getRuntimeConfig();
      const { agentId } =
        sessionMutationAuthorization?.talkSessionTarget ??
        (await prepareTalkSessionTarget(config, params.sessionKey));
      sessionMutationAuthorization?.assertCurrent();
      await closeClientVoiceSession({
        agentId,
        sessionKey: params.sessionKey,
        voiceSessionId: params.voiceSessionId,
        config,
        expectedOrigin: "client",
      });
      const connId = normalizeOptionalString(client?.connId);
      if (connId) {
        unregisterTalkVoiceSession(params.voiceSessionId, connId, agentId);
        forgetLegacyVoiceBinding(connId, params.sessionKey, params.voiceSessionId);
      }
      respond(true, { ok: true }, undefined);
    },
    clientMutationError,
  ),
  "talk.client.steer": defineValidatedGatewayHandler(
    "talk.client.steer",
    validateTalkClientSteerParams,
    async ({
      params,
      respond,
      client,
      context,
      sessionMutationAuthorization,
      hasCurrentClientAuthority,
    }) => {
      const target =
        sessionMutationAuthorization?.talkSessionTarget ??
        (await prepareTalkSessionTarget(context.getRuntimeConfig(), params.sessionKey));
      const runTarget = resolveOwnedActiveTalkRunTarget({
        clientConnId: client?.connId,
        sessionTarget: target,
        scope: { kind: "session" },
        assertCurrent: sessionMutationAuthorization?.assertCurrent,
      });
      if (runTarget === null) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "talk.client.steer requires an active browser-owned Talk run",
          ),
        );
        return;
      }
      const captured = await prepareGatewayOperatorRunAuthority({
        client: client ?? null,
        context,
        hasCurrentClientAuthority,
      });
      try {
        const result = await controlTalkAgentRun({
          sessionKey: target.canonicalKey,
          runTarget,
          getToolAuthorityOverlayAsync: () =>
            prepareTalkClientControlAuthority({
              config: context.getRuntimeConfig(),
              agentRuntime: createPluginRuntime().agent,
              sessionTarget: target,
              source: runTarget.toolAuthoritySource,
              authority: {
                ...resolveTalkAgentConsultAuthority(client?.connect?.scopes, client),
                operatorAuthority: captured?.authority,
              },
            }),
          text: params.text,
          mode: params.mode,
          cancelRun: createTalkRunCancel({
            context,
            sessionTarget: target,
            connId: client?.connId ?? "",
            assertCurrent: sessionMutationAuthorization?.assertCurrent,
          }),
        });
        respond(true, result, undefined);
      } finally {
        captured?.release();
      }
    },
    talkRequestError,
  ),
};
