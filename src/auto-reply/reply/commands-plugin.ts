import { resolveReplyCompletion } from "../../agents/reply-completion.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import { formatSqliteSessionFileMarker } from "../../config/sessions/legacy-sqlite-marker.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { sessionEntryViewPrecondition } from "../../config/sessions/session-entry-view.js";
import {
  preparePhysicalSessionStorePath,
  resolveSessionStorePathForScope,
} from "../../config/sessions/session-store-path.js";
import { createCommandDevicePairing } from "../../gateway/device-pairing-command.js";
import { getGatewayLocalUserIngress } from "../../gateway/local-user-ingress.js";
import { dispatchGatewayMethodInProcess } from "../../gateway/server-plugin-in-process-dispatch.js";
import {
  createPluginCommandRuntime,
  executePluginCommandDispatch,
  matchPluginCommandInvocationWithOriginal,
  PLUGIN_COMMAND_DISPATCH,
  pluginCommandResultContinuesAgent,
  takeContinuedPluginCommandResult,
  type PluginCommandExecutionReplyOptions,
} from "../../plugins/plugin-command-runtime.js";
import { createPluginRequesterModels } from "../../plugins/requester-models.js";
import { captureGatewayContextResolver } from "../../plugins/runtime/gateway-context-binding.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import { applyCommandTextToParams } from "./command-context-rewrite.js";
import { handleCompactCommand } from "./commands-compact.js";
import { buildPluginCommandContext, resolveOriginalCommandInvocation } from "./commands-context.js";
import type { CommandHandler } from "./commands-types.js";
import { resolveReplyOperationRunState } from "./reply-operation-run-state.js";

const CONSUMED_PLUGIN_COMMAND = Object.freeze({ kind: "non-plugin" as const });

export const handlePluginCommand: CommandHandler = async (params, allowTextCommands) => {
  const { command, cfg, agentId: targetAgentId } = params;
  if (!allowTextCommands) {
    return null;
  }

  const planned = (params.opts as PluginCommandExecutionReplyOptions | undefined)?.[
    PLUGIN_COMMAND_DISPATCH
  ];
  if (planned === CONSUMED_PLUGIN_COMMAND) {
    return { shouldContinue: true };
  }
  if (planned?.kind === "non-plugin") {
    return null;
  }
  if (!planned && !command.commandBodyNormalized.trim().startsWith("/")) {
    return null;
  }
  const originalCommandBody = resolveOriginalCommandInvocation(
    params.rootCtx ?? params.ctx,
    command.commandBodyNormalized,
    cfg,
    params.agentId,
  );
  const dispatch =
    planned?.kind === "plugin"
      ? planned
      : matchPluginCommandInvocationWithOriginal(
          createPluginCommandRuntime(),
          command.commandBodyNormalized,
          originalCommandBody,
          {
            channel: command.channel,
          },
        )?.dispatch;
  if (!dispatch) {
    return null;
  }

  const targetSessionEntry = structuredClone(
    params.sessionStore?.[params.sessionKey] ?? params.sessionEntry,
  );
  const sessionTarget = targetSessionEntry?.sessionId
    ? {
        agentId: targetAgentId,
        sessionId: targetSessionEntry.sessionId,
        sessionKey: params.sessionKey,
        storePath: resolveSessionStorePathForScope({
          agentId: targetAgentId,
          sessionKey: params.sessionKey,
          storePath:
            params.storePath ??
            resolveSessionStorePathCore(cfg.session?.store, { agentId: targetAgentId }),
        }),
      }
    : undefined;

  const suppliedAuthority = params.opts?.operatorAuthority;
  const authorityContext = params.rootCtx ?? params.ctx;
  const channelAuthority = getCommandOwnerAuthority(authorityContext)?.operatorAuthority;
  const operatorAuthority = channelAuthority
    ? !suppliedAuthority || suppliedAuthority === channelAuthority
      ? channelAuthority
      : undefined
    : getGatewayLocalUserIngress(authorityContext)
      ? suppliedAuthority
      : undefined;
  const resolveGatewayContext = captureGatewayContextResolver(
    readChannelContextGatewayContextResolver(authorityContext) ??
      getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
  );
  const invocation = {
    ...buildPluginCommandContext(params),
    sessionId: targetSessionEntry?.sessionId,
    sessionTarget,
    sessionFile: sessionTarget ? formatSqliteSessionFileMarker(sessionTarget) : undefined,
    authProfileId: targetSessionEntry?.authProfileOverride,
    commandBody: originalCommandBody,
  };
  const execute = async (
    createSubagents?: import("../../plugins/runtime/native-subagent-context.js").NativeSubagentCommandFactory,
  ) =>
    await executePluginCommandDispatch(dispatch, {
      ...invocation,
      runtimeContext: {
        createDevicePairing: (assertCurrent) =>
          createCommandDevicePairing({
            operatorAuthority,
            channelOwner:
              invocation.senderIsOwner &&
              invocation.gatewayClientScopes === undefined &&
              invocation.channel !== "webchat",
            resolveGatewayContext,
            assertCurrent,
          }),
        ...(sessionTarget
          ? {
              createSubagents,
              ...(operatorAuthority && resolveGatewayContext
                ? {
                    setPermissionModeV1: async (
                      request: {
                        permissionMode:
                          | NonNullable<typeof targetSessionEntry>["permissionMode"]
                          | null;
                      },
                      signal: AbortSignal,
                    ) => {
                      const expectedSessionMutationTarget = {
                        ...sessionTarget,
                        storePath: await preparePhysicalSessionStorePath(sessionTarget, cfg),
                      };
                      await withGatewayToolCallerIdentity(
                        {
                          agentId: targetAgentId,
                          sessionKey: params.sessionKey,
                          operatorAuthority,
                          permissionSelectionSessionId: sessionTarget.sessionId,
                          gatewayContextResolver: resolveGatewayContext,
                        },
                        () =>
                          dispatchGatewayMethodInProcess(
                            "sessions.patch",
                            {
                              key: params.sessionKey,
                              agentId: targetAgentId,
                              ...sessionEntryViewPrecondition({
                                sessionId: sessionTarget.sessionId,
                                lifecycleRevision: targetSessionEntry?.lifecycleRevision,
                              }),
                              permissionMode: request.permissionMode,
                            },
                            {
                              forceSyntheticClient: true,
                              expectedSessionMutationTarget,
                              syntheticScopes: [...operatorAuthority.scopes],
                              syntheticScopeMode: "exact",
                              resolveGatewayContext,
                              signal: params.opts?.abortSignal
                                ? AbortSignal.any([signal, params.opts.abortSignal])
                                : signal,
                            },
                          ),
                      );
                    },
                  }
                : {}),
              createModels: ({ signal, assertCurrent }) =>
                createPluginRequesterModels({
                  config: cfg,
                  agentId: targetAgentId,
                  sessionKey: params.sessionKey,
                  sessionId: targetSessionEntry?.sessionId,
                  authority: params.opts?.operatorAuthority,
                  signal: params.opts?.abortSignal
                    ? AbortSignal.any([signal, params.opts.abortSignal])
                    : signal,
                  assertCurrent,
                }),
              withIdleSession: async (run, signal, assertCurrent) => {
                const { captureSessionTarget, runSessionMutation } =
                  await import("../../sessions/session-controller.lifecycle.js");
                const mutationSignal = params.opts?.abortSignal
                  ? AbortSignal.any([signal, params.opts.abortSignal])
                  : signal;
                const assertMutationCurrent = () => {
                  mutationSignal.throwIfAborted();
                  assertCurrent();
                };
                return await runSessionMutation({
                  target: captureSessionTarget({
                    agentId: sessionTarget.agentId,
                    sessionKey: sessionTarget.sessionKey,
                    incarnation: sessionTarget.sessionId,
                    storeScope: sessionTarget.storePath,
                  }),
                  requiredSessionId: sessionTarget.sessionId,
                  policy: "wait",
                  signal: mutationSignal,
                  assertCurrent: assertMutationCurrent,
                  run: () => run(assertMutationCurrent),
                });
              },
              compactCurrent: async (invocationSignal, assertOwnerCurrent) => {
                if (!params.command.isAuthorizedSender) {
                  return { compacted: false, reason: "compaction requires authorization" };
                }
                const compaction = await handleCompactCommand(
                  {
                    ...params,
                    command: { ...params.command, commandBodyNormalized: "/compact" },
                    commandInvocationSignal: invocationSignal,
                    compactionSessionEntry: targetSessionEntry,
                    opts: {
                      ...params.opts,
                      abortSignal:
                        invocationSignal && params.opts?.abortSignal
                          ? AbortSignal.any([invocationSignal, params.opts.abortSignal])
                          : (invocationSignal ?? params.opts?.abortSignal),
                    },
                  },
                  true,
                  assertOwnerCurrent,
                );
                return (
                  compaction?.sessionCompaction ?? {
                    compacted: false,
                    reason: "compaction unavailable",
                  }
                );
              },
            }
          : {}),
      },
    });
  const withNative = params.opts?.withCommandNativeSubagents;
  const result =
    (await takeContinuedPluginCommandResult(dispatch, invocation)) ??
    (withNative && targetSessionEntry?.sessionId
      ? await withNative(
          {
            agentId: targetAgentId,
            sessionKey: params.sessionKey,
            entry: targetSessionEntry,
            storePath: sessionTarget?.storePath,
            commandBody: originalCommandBody,
          },
          execute,
        )
      : await execute());
  const { continueAgent: continuation, suppressReply, ...reply } = result;
  const prompt = typeof continuation === "object" ? continuation?.prompt : undefined;
  const continueAgent = pluginCommandResultContinuesAgent(result);
  if (prompt !== undefined) {
    applyCommandTextToParams(params, prompt);
  }
  if (continueAgent && params.opts) {
    Object.assign(params.opts, { [PLUGIN_COMMAND_DISPATCH]: CONSUMED_PLUGIN_COMMAND });
  }
  if (suppressReply === true) {
    const runState = resolveReplyOperationRunState(params.opts);
    if (runState && !continueAgent && runState.replyCompletion?.outcome !== "blocked") {
      runState.replyCompletion = resolveReplyCompletion(
        runState.replyCompletion?.expectation ?? "optional",
        "silent",
      );
    }
    return { shouldContinue: continueAgent, reply: undefined };
  }

  return {
    shouldContinue: continueAgent,
    reply: Object.keys(reply).length > 0 ? reply : undefined,
  };
};
