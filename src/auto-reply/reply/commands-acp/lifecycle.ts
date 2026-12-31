import { randomUUID } from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { getAcpSessionManager } from "../../../acp/control-plane/manager.js";
import {
  resolveAcpSessionResolutionError,
  resolveAcpSessionTarget,
} from "../../../acp/control-plane/manager.utils.js";
import { cleanupFailedAcpSpawn } from "../../../acp/control-plane/spawn.js";
import {
  isAcpEnabledByPolicy,
  resolveAcpAgentPolicyError,
  resolveAcpDispatchPolicyError,
  resolveAcpDispatchPolicyMessage,
} from "../../../acp/policy.js";
import { resolveSessionStorePathForAcp } from "../../../acp/runtime/session-meta.js";
import { createAcpTurnApprovals } from "../../../acp/turn-approvals.js";
import { createAcpTurnToolLoopback } from "../../../acp/turn-tool-loopback.js";
import {
  closeAdmittedRunDelegatedAuthority,
  getAdmittedRunDelegatedAuthority,
} from "../../../agents/admitted-run-context.js";
import { listAgentIds } from "../../../agents/agent-roster.js";
import { resolveConversationCapabilityPolicy } from "../../../agents/conversation-capability-profile.js";
import { resolveConversationToolPolicies } from "../../../agents/conversation-tool-policy-pipeline.js";
import {
  findAcpUnsupportedInheritedToolAllow,
  findAcpUnsupportedInheritedToolDeny,
  formatAcpInheritedToolAllowError,
  formatAcpInheritedToolDenyError,
} from "../../../agents/inherited-tool-deny.js";
import { resolveSpawnedWorkspaceInheritance } from "../../../agents/spawned-context.js";
import {
  resolveAcpSenderSpawnError,
  resolveAcpSpawnRuntimePolicyError,
} from "../../../agents/subagents/spawn/acp-spawn-policy.js";
import { resolveRuntimeCwdForAcpSpawn } from "../../../agents/subagents/spawn/acp-spawn-runtime.js";
import { withPreparedSessionCapabilityRead } from "../../../agents/subagents/spawn/subagent-session-store.js";
import { resolveStoredSessionPermissionPolicy } from "../../../agents/tool-fs-policy.js";
import {
  readChannelContextAdmissionEvidence,
  readChannelContextGatewayContextResolver,
} from "../../../channels/message-access/admission-evidence.js";
import { updateSessionEntry } from "../../../config/sessions/session-accessor.js";
import { getGatewayLocalUserIngress } from "../../../gateway/local-user-ingress.js";
import { admitOperatorAgent } from "../../../gateway/operator-admission.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { getSessionBindingService } from "../../../infra/outbound/session-binding-service.js";
import {
  bindGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
} from "../../../plugins/runtime/gateway-request-scope.js";
import {
  captureSessionTarget,
  runSessionMutation,
} from "../../../sessions/session-controller.lifecycle.js";
import {
  captureSessionControllerStop,
  stopSession,
} from "../../../sessions/session-controller.stop.js";
import { stopSubagentsForRequester } from "../abort-operation.js";
import { formatAbortReplyText, resolveAbortReplyOutcome } from "../abort.js";
import { resolveAcpChannelAnswerScope } from "../acp-channel-answer-scope.js";
import { createLazyAcpElicitationHandler } from "../acp-elicitation-handler-lazy.js";
import {
  isChatBoundToTargetSession,
  resolveChatOperatorAuthority,
} from "../acp-same-chat-authority.js";
import { prepareChannelRunAdmission } from "../channel-run-admission.js";
import { commandReply } from "../command-gates.js";
import type { CommandHandlerResult, HandleCommandsParams } from "../commands-types.js";
import {
  captureInboundRequesterOrigin,
  inboundRequesterRestrictsTools,
} from "../reply-tool-authority-inbound.js";
import {
  bindSpawnedAcpSession,
  resolveSpawnedAcpSessionBindingTarget,
  resolveBoundReplyPayload,
  type SpawnedAcpSessionBinding,
} from "./bindings.js";
import {
  ACP_STEER_OUTPUT_LIMIT,
  acpCommandErrorReply,
  parseSpawnInput,
  parseSteerInput,
  resolveCommandRequestId,
  withAcpCommandErrorBoundary,
} from "./shared.js";
import { resolveAcpTargetSessionKey } from "./targets.js";
async function persistSpawnedSessionLabel(params: {
  commandParams: HandleCommandsParams;
  sessionKey: string;
  agentId: string;
  label?: string;
}): Promise<void> {
  const label = normalizeOptionalString(params.label);
  if (!label) {
    return;
  }

  const now = Date.now();
  const { storePath, agentId } = resolveSessionStorePathForAcp({
    cfg: params.commandParams.cfg,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
  });

  if (params.commandParams.sessionStore && params.commandParams.storePath === storePath) {
    const existing = params.commandParams.sessionStore[params.sessionKey];
    if (existing) {
      params.commandParams.sessionStore[params.sessionKey] = {
        ...existing,
        label,
        updatedAt: now,
      };
    }
  }
  await updateSessionEntry(
    {
      storePath,
      agentId,
      sessionKey: params.sessionKey,
    },
    () => ({ label, updatedAt: now }),
  );
}

async function resolveCommandSpawnRestriction(
  params: HandleCommandsParams,
  targetAgentId: string,
  cwd?: string,
): Promise<string | undefined> {
  const entry = params.sessionEntry;
  const policy = await withPreparedSessionCapabilityRead(() =>
    resolveConversationCapabilityPolicy({
      config: params.cfg,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      preparedSessionEntry: entry ? { sessionKey: params.sessionKey, entry } : undefined,
      modelProvider: params.provider,
      modelId: params.model,
      requesterOrigin: captureInboundRequesterOrigin(
        params.ctx,
        params.sessionKey,
        params.command.senderId,
      ),
      conversationToolPolicy: params.ctx.ConversationToolPolicy,
      messageProvider: params.ctx.Provider,
      senderIsOwner: params.command.senderIsOwner,
    }),
  );
  const denied = findAcpUnsupportedInheritedToolDeny([
    ...policy.explicitToolDenylist,
    ...(entry?.inheritedToolDeny ?? []),
  ]);
  if (denied) {
    return formatAcpInheritedToolDenyError(denied);
  }
  const effective = resolveConversationToolPolicies({ capabilityProfile: { policy } });
  for (const restriction of [
    ...Object.values(effective),
    policy.inheritedToolPolicyForSpawn,
    { allow: entry?.inheritedToolAllow },
  ]) {
    const missing = findAcpUnsupportedInheritedToolAllow(restriction?.allow);
    if (missing) {
      return formatAcpInheritedToolAllowError(missing);
    }
  }
  return resolveAcpSenderSpawnError({
    requesterAgentId: params.agentId,
    targetAgentId,
    cwd,
    workspaceDir: params.workspaceDir,
    inheritedToolPolicySource: entry?.inheritedToolPolicySource ?? policy.inheritedToolPolicySource,
    sessionPermissionPolicy: resolveStoredSessionPermissionPolicy(entry, params.workspaceDir),
  });
}

export async function handleAcpSpawnAction(
  params: HandleCommandsParams,
  restTokens: string[],
): Promise<CommandHandlerResult> {
  if (!isAcpEnabledByPolicy(params.cfg)) {
    return commandReply("ACP is disabled by policy (`acp.enabled=false`).");
  }

  const parsed = parseSpawnInput(params, restTokens);
  if (!parsed.ok) {
    return commandReply(`⚠️ ${parsed.error}`);
  }

  const spawn = parsed.value;
  const runtimePolicyError = await resolveAcpSpawnRuntimePolicyError({
    cfg: params.cfg,
    requesterAgentId: params.agentId,
    requesterSessionKey: params.sessionKey,
  });
  if (runtimePolicyError) {
    return commandReply(`⚠️ ${runtimePolicyError}`);
  }
  const agentPolicyError = resolveAcpAgentPolicyError(params.cfg, spawn.agentId);
  if (agentPolicyError) {
    return acpCommandErrorReply(
      agentPolicyError,
      "ACP target agent is not allowed by policy.",
      "ACP_SESSION_INIT_FAILED",
    );
  }

  const restriction = await resolveCommandSpawnRestriction(params, spawn.agentId, spawn.cwd);
  if (restriction) {
    return commandReply(`⚠️ ${restriction}`);
  }

  const ownerAgentId = listAgentIds(params.cfg).includes(spawn.agentId)
    ? spawn.agentId
    : params.agentId;
  try {
    admitOperatorAgent(params.opts?.operatorAuthority, ownerAgentId);
  } catch (error) {
    return commandReply(`⚠️ ${formatErrorMessage(error)}`);
  }
  const acpManager = getAcpSessionManager();
  const sessionKey = `agent:${ownerAgentId}:acp:${randomUUID()}`;
  const resolvedCwd = resolveSpawnedWorkspaceInheritance({
    config: params.cfg,
    targetAgentId: ownerAgentId,
    requesterSessionKey: params.sessionKey,
    explicitWorkspaceDir: spawn.cwd,
  });
  let runtimeCwd: string | undefined;
  try {
    runtimeCwd = await resolveRuntimeCwdForAcpSpawn({
      resolvedCwd,
      explicitCwd: spawn.cwd,
    });
  } catch (error) {
    return acpCommandErrorReply(
      error,
      "Could not resolve ACP session workspace.",
      "ACP_SESSION_INIT_FAILED",
    );
  }

  const bindingTarget =
    spawn.bind !== "off" || spawn.thread !== "off"
      ? await resolveSpawnedAcpSessionBindingTarget({
          commandParams: params,
          mode:
            spawn.bind !== "off"
              ? "conversation"
              : spawn.thread === "here"
                ? "thread-here"
                : "thread-auto",
        })
      : undefined;
  if (bindingTarget && !bindingTarget.ok) {
    return commandReply(`⚠️ ${bindingTarget.error}`);
  }

  let initialized: Awaited<ReturnType<typeof acpManager.initializeSession>>;
  try {
    initialized = await acpManager.initializeSession({
      cfg: params.cfg,
      sessionKey,
      agentId: ownerAgentId,
      agent: spawn.agentId,
      mode: spawn.mode,
      cwd: runtimeCwd,
    });
  } catch (err) {
    return acpCommandErrorReply(
      err,
      "Could not initialize ACP session runtime.",
      "ACP_SESSION_INIT_FAILED",
    );
  }

  const { sessionEntry, closeRuntimeOnFailure, meta: initializedMeta } = initialized;
  const initializedBackend = initialized.handle.backend || initializedMeta.backend;
  const cleanupSpawn = () =>
    cleanupFailedAcpSpawn({
      cfg: params.cfg,
      sessionKey,
      agentId: ownerAgentId,
      sessionEntry,
      deleteTranscript: false,
      closeRuntimeOnFailure,
    });

  let boundSession: SpawnedAcpSessionBinding | undefined;
  if (bindingTarget) {
    const result = await bindSpawnedAcpSession({
      commandParams: params,
      target: bindingTarget.target,
      sessionKey,
      agentId: ownerAgentId,
      label: spawn.label ?? spawn.agentId,
      sessionMeta: initializedMeta,
    });
    if (!result.ok) {
      await cleanupSpawn();
      return commandReply(`⚠️ ${result.error}`);
    }
    boundSession = result.bound;
  }

  try {
    await persistSpawnedSessionLabel({
      commandParams: params,
      sessionKey,
      agentId: ownerAgentId,
      label: spawn.label,
    });
  } catch (err) {
    await cleanupSpawn();
    const message = formatErrorMessage(err);
    return commandReply(`⚠️ ACP spawn failed: ${message}`);
  }

  const parts = [
    `✅ Spawned ACP session ${sessionKey} (${spawn.mode}, backend ${initializedBackend}).`,
  ];
  if (boundSession) {
    const { binding, placement, labelNoun } = boundSession;
    const boundConversationId = binding.conversation.conversationId.trim();
    if (placement === "current") {
      parts.push(`Bound this ${labelNoun} to ${sessionKey}.`);
    } else {
      parts.push(`Created ${labelNoun} ${boundConversationId} and bound it to ${sessionKey}.`);
    }
    const boundReplyPayload = await resolveBoundReplyPayload({
      binding,
      placement,
    });
    if (boundReplyPayload) {
      return commandReply({ text: parts.join(" "), ...boundReplyPayload });
    }
  } else {
    parts.push(
      "Session is unbound (use /acp spawn ... --bind here to create a session bound to this conversation).",
    );
  }

  const dispatchNote = resolveAcpDispatchPolicyMessage(params.cfg);
  if (dispatchNote) {
    parts.push(`ℹ️ ${dispatchNote}`);
  }

  return commandReply(parts.join(" "));
}

async function withResolvedAcpSessionTarget(params: {
  commandParams: HandleCommandsParams;
  token?: string;
  run: (ctx: {
    acpManager: ReturnType<typeof getAcpSessionManager>;
    sessionKey: string;
    agentId: string;
  }) => Promise<CommandHandlerResult>;
}): Promise<CommandHandlerResult> {
  const acpManager = getAcpSessionManager();
  const target = await resolveAcpTargetSessionKey({
    commandParams: params.commandParams,
    token: params.token,
  });
  if (!target.ok) {
    return commandReply(`⚠️ ${target.error}`);
  }
  const resolved = await acpManager.resolveSessionAsync({
    cfg: params.commandParams.cfg,
    ...target,
  });
  const error = resolveAcpSessionResolutionError(resolved);
  if (error) {
    return acpCommandErrorReply(error, error.message, "ACP_SESSION_INIT_FAILED");
  }
  return await params.run({
    acpManager,
    ...target,
  });
}

export async function handleAcpCancelAction(
  params: HandleCommandsParams,
  restTokens: string[],
): Promise<CommandHandlerResult> {
  return await withResolvedAcpSessionTarget({
    commandParams: params,
    token: normalizeOptionalString(restTokens.join(" ")),
    run: async ({ acpManager, sessionKey, agentId }) =>
      await withAcpCommandErrorBoundary({
        run: async () => {
          const { storePath } = resolveSessionStorePathForAcp({
            cfg: params.cfg,
            sessionKey,
            agentId,
          });
          const target = captureSessionTarget({ storeScope: storePath, sessionKey, agentId });
          return await runSessionMutation({
            target,
            policy: "allow-live",
            run: async () => {
              const stop = stopSession({
                source: "client-session",
                capture: captureSessionControllerStop({
                  targets: [target],
                  resolveGatewayContext:
                    readChannelContextGatewayContextResolver(params.rootCtx ?? params.ctx) ??
                    getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
                }),
                hookContext: {
                  sessionKey,
                  commandSource: params.command.surface,
                  senderId: params.command.senderId,
                },
                stopChildren: (applyParentStop) =>
                  stopSubagentsForRequester({
                    cfg: params.cfg,
                    requesterSessionKey: sessionKey,
                    requesterAgentId: agentId,
                    beforeKill: async (sealRootSelection) => {
                      sealRootSelection();
                      return await applyParentStop();
                    },
                  }),
              });
              const outcome = await stop.completed;
              if (outcome.alreadyFinalizing && !outcome.aborted) {
                return commandReply(formatAbortReplyText(resolveAbortReplyOutcome(outcome)));
              }
              if (!outcome.aborted && outcome.queuedCancelled === 0) {
                await acpManager.cancelSession({
                  cfg: params.cfg,
                  sessionKey,
                  agentId,
                  reason: "manual-cancel",
                });
              }
              return commandReply(`✅ Cancel requested for ACP session ${sessionKey}.`);
            },
          });
        },
        fallbackMessage: "ACP cancel failed before completion.",
      }),
  });
}

export async function handleAcpSteerAction(
  params: HandleCommandsParams,
  _restTokens: string[],
  restText: string,
): Promise<CommandHandlerResult> {
  const dispatchPolicyError = resolveAcpDispatchPolicyError(params.cfg);
  if (dispatchPolicyError) {
    return acpCommandErrorReply(
      dispatchPolicyError,
      dispatchPolicyError.message,
      "ACP_DISPATCH_DISABLED",
    );
  }

  const parsed = parseSteerInput(restText);
  if (!parsed.ok) {
    return commandReply(`⚠️ ${parsed.error}`);
  }
  return await withResolvedAcpSessionTarget({
    commandParams: params,
    token: parsed.value.sessionToken,
    run: async ({ sessionKey, agentId }) =>
      withAcpCommandErrorBoundary({
        run: async () => {
          const requestId = `${resolveCommandRequestId(params)}:steer`;
          const steeringManager = getAcpSessionManager();
          let output = "";
          const ctx = params.rootCtx ?? params.ctx;
          const chatBoundToTarget = isChatBoundToTargetSession(ctx, (bound, boundAgentId) => {
            const target = resolveAcpSessionTarget({
              cfg: params.cfg,
              sessionKey: bound,
              agentId: boundAgentId,
            });
            return target.agentId === agentId && target.sessionKey === sessionKey;
          });
          const sameChatTarget = parsed.value.sessionToken === undefined && chatBoundToTarget;
          const admittedRunContext = await prepareChannelRunAdmission({
            cfg: params.cfg,
            runId: requestId,
            agentId,
            ingressKind: "acp",
            boundary: "acp.command.steer",
            evidence: readChannelContextAdmissionEvidence(ctx),
            gatewayLocalUserIngress: getGatewayLocalUserIngress(ctx),
            operatorAuthority: sameChatTarget
              ? resolveChatOperatorAuthority(ctx, params.opts?.operatorAuthority)
              : undefined,
            onAdmitted: (context) =>
              bindGatewayContextResolver(
                context,
                readChannelContextGatewayContextResolver(ctx) ??
                  getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
              ),
          }).admit("acp");
          const approvals = createAcpTurnApprovals({
            admittedRunContext,
            agentId,
            sessionKey,
            turnSource: {
              channel: ctx.OriginatingChannel ?? ctx.Surface ?? ctx.Provider,
              to: ctx.OriginatingTo ?? ctx.To,
              accountId: normalizeOptionalString(ctx.AccountId),
              threadId: ctx.MessageThreadId,
            },
            isActive: () => getAdmittedRunDelegatedAuthority(admittedRunContext) !== undefined,
            chatGrants: sameChatTarget,
          });
          const onBlockReply =
            chatBoundToTarget && params.opts?.questionPromptsHidden !== true
              ? params.opts?.onBlockReply
              : undefined;
          const onElicitation = onBlockReply
            ? createLazyAcpElicitationHandler({
                sourceSessionKey: sessionKey,
                targetSessionKey: sessionKey,
                outerRequestId: requestId,
                agentId,
                runId: requestId,
                delivery: {
                  channelAnswerScope: resolveAcpChannelAnswerScope(ctx),
                  onBlockReply,
                },
                isActive: () => getAdmittedRunDelegatedAuthority(admittedRunContext) !== undefined,
              })
            : undefined;
          const toolsDisabled =
            params.opts?.disableTools === true ||
            inboundRequesterRestrictsTools({
              ctx,
              config: params.cfg,
              sessionKey: params.sessionKey,
            });
          const toolLoopback = toolsDisabled
            ? undefined
            : createAcpTurnToolLoopback({
                admittedRunContext,
                runId: requestId,
                config: params.cfg,
                agentId,
                sessionKey,
                toolsAllow: params.opts?.toolsAllow,
                inputProvenance: ctx.InputProvenance,
                requester: {
                  channel: ctx.OriginatingChannel ?? ctx.Surface ?? ctx.Provider,
                  accountId: normalizeOptionalString(ctx.AccountId),
                  to: ctx.OriginatingTo ?? ctx.To,
                  threadId: ctx.MessageThreadId,
                  senderId: ctx.SenderId,
                },
                isActive: () => getAdmittedRunDelegatedAuthority(admittedRunContext) !== undefined,
              });
          try {
            await steeringManager.runTurn({
              admittedRunContext,
              approvals,
              toolLoopback,
              cfg: params.cfg,
              sessionKey,
              agentId,
              provenance: "agent",
              text: parsed.value.instruction,
              mode: "steer",
              requestId,
              ...(onElicitation
                ? {
                    onBeforePrompt: async () => {
                      await params.opts?.turnAdoptionLifecycle?.onAdopted();
                    },
                    onElicitation,
                  }
                : {}),
              onEvent: (event) => {
                if (event.type !== "text_delta" || (event.stream && event.stream !== "output")) {
                  return;
                }
                if (event.text) {
                  output += event.text;
                  if (output.length > ACP_STEER_OUTPUT_LIMIT) {
                    output = `${truncateUtf16Safe(output, ACP_STEER_OUTPUT_LIMIT)}…`;
                  }
                }
              },
            });
          } finally {
            closeAdmittedRunDelegatedAuthority(admittedRunContext);
          }
          const steerOutput = output.trim();
          return commandReply(
            `✅ ACP steer sent to ${sessionKey}.${steerOutput ? `\n${steerOutput}` : ""}`,
          );
        },
        fallbackMessage: "ACP steer failed before completion.",
      }),
  });
}

export async function handleAcpCloseAction(
  params: HandleCommandsParams,
  restTokens: string[],
): Promise<CommandHandlerResult> {
  return await withResolvedAcpSessionTarget({
    commandParams: params,
    token: normalizeOptionalString(restTokens.join(" ")),
    run: async ({ acpManager, sessionKey, agentId }) => {
      let runtimeNotice;
      try {
        const closed = await acpManager.closeSession({
          cfg: params.cfg,
          sessionKey,
          agentId,
          reason: "manual-close",
          allowBackendUnavailable: true,
          clearMeta: true,
        });
        runtimeNotice = closed.runtimeNotice ? ` (${closed.runtimeNotice})` : "";
      } catch (error) {
        return acpCommandErrorReply(error, "ACP close failed before completion.");
      }

      const removedBindings = await getSessionBindingService().unbind({
        targetSessionKey: sessionKey,
        reason: "manual",
      });

      return commandReply(
        `✅ Closed ACP session ${sessionKey}${runtimeNotice}. Removed ${removedBindings.length} binding${removedBindings.length === 1 ? "" : "s"}.`,
      );
    },
  });
}
