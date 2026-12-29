import type {
  AdmittedRunContext,
  OperationalRunInstanceRef,
} from "../../agents/admitted-run-context.js";
import type { AgentCommandGatewayIngressOpts } from "../../agents/command/types.js";
import { SessionTranscriptWriterClaimReboundError } from "../../config/sessions/transcript-write-context.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { drainAgentRunTerminalWrites } from "../../infra/agent-run-terminal-writes.js";
import { adoptExecRequestSession } from "../../infra/exec-request-context.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { bindGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  updateRpcSourceSessionId,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import {
  buildRunUserTurnIdempotencyKey,
  createUserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import type { AgentRunFinalMediaDelivery } from "../agent-turn/agent-run-final-media.js";
import type { GatewayContextResolver } from "../server-methods/types.js";
import type { TalkClientRunAuthority } from "./client-run-authority.js";
import { isTalkConsultSourceCurrent } from "./run-ownership.js";

const talkLog = createSubsystemLogger("gateway/talk");

const loadTalkAgentExecution = createLazyRuntimeModule(async () => {
  const [
    agentCommand,
    admission,
    admissionFacts,
    runtime,
    { withTalkConsultPublishedRuntime },
    { createAgentRunMediaCustody, resolveAgentRunMediaRequesterContext },
    { isIncognitoAgentRun },
  ] = await Promise.all([
    import("../../agents/agent-command.js"),
    import("../../agents/admitted-run-context.js"),
    import("../../agents/agent-command-admission-facts.js"),
    import("../../runtime.js"),
    import("./client-agent-runtime-dispatch.js"),
    import("../agent-turn/agent-run-media.js"),
    import("../agent-turn/agent-run-diagnostics.js"),
  ]);
  return {
    agentCommandFromGatewayIngress: agentCommand.agentCommandFromGatewayIngress,
    createAgentRunMediaCustody,
    isIncognitoAgentRun,
    resolveAgentRunMediaRequesterContext,
    attachAgentCommandAdmissionFacts: admissionFacts.attachAgentCommandAdmissionFacts,
    closeAdmittedRunDelegatedAuthority: admission.closeAdmittedRunDelegatedAuthority,
    createOperationalRunInstanceRef: admission.createOperationalRunInstanceRef,
    defaultRuntime: runtime.defaultRuntime,
    withTalkConsultPublishedRuntime,
  };
});

export function createTalkClientAgentRuntime(params: {
  config: OpenClawConfig;
  getPreparedSessionEntry?: () => SessionEntry | undefined;
  resolveGatewayContext?: GatewayContextResolver;
  rawSourceRef?: string;
  getRegisteredSource?: () => RpcSourceRef | undefined;
  runAuthority?: TalkClientRunAuthority;
  assertCurrent?: () => void;
  bindOperationalRunInstance?: (instance: OperationalRunInstanceRef) => void;
  onSessionIdChanged?: (sessionId: string) => void;
  onCommandCompleted?: (instance: OperationalRunInstanceRef) => void;
  onChatMediaDelivered?: (runId: string, delivery: AgentRunFinalMediaDelivery) => void;
}) {
  const agentRuntime = createPluginRuntime().agent;
  if (params.assertCurrent) {
    const assertCurrent = params.assertCurrent;
    const preparePatch = agentRuntime.session.prepareSessionEntryPatch;
    agentRuntime.session.prepareSessionEntryPatch = (request) => {
      const authority = request.authority;
      return preparePatch({
        ...request,
        authority:
          authority?.kind === "host"
            ? {
                kind: "host",
                assertCurrent: () => {
                  assertCurrent();
                  authority.assertCurrent();
                },
              }
            : authority,
      });
    };
  }
  let sourceAcquired = false;
  const runEmbeddedAgent: typeof agentRuntime.runEmbeddedAgent = async (requestedParams) => {
    const { agentId, sessionId, sessionKey, storePath } = requestedParams.sessionTarget ?? {};
    if (!agentId || !sessionId || !sessionKey || !storePath) {
      throw new Error("Talk consult requires its prepared transcript target");
    }
    if (params.getRegisteredSource && sourceAcquired) {
      throw new Error("Talk consultation source has already been acquired");
    }
    const source = params.getRegisteredSource?.();
    if ((params.getRegisteredSource || params.rawSourceRef) && !source) {
      throw new Error("Talk consultation source registration is unavailable");
    }
    let currentSessionId = sessionId;
    const lifecycleGeneration = source && getRpcSourceLifecycleGeneration(source);
    const assertSourceCurrent = () => {
      if (!source) {
        return;
      }
      const identity = getRpcSourceIdentity(source);
      if (
        params.getRegisteredSource?.() !== source ||
        source.input.protocolRunId !== requestedParams.runId ||
        getRpcSourceForGateway(requestedParams.runId, params.resolveGatewayContext) !== source ||
        source.input.target?.storeScope !== storePath ||
        identity.agentId !== agentId ||
        !params.rawSourceRef ||
        !isTalkConsultSourceCurrent({
          entry: source,
          connectionId: params.rawSourceRef,
          sessionId: currentSessionId,
          sessionKey,
          lifecycleGeneration,
          phase: "active",
        })
      ) {
        throw new Error("Talk consultation source registration is no longer current");
      }
      source.adapter.authority?.assertCurrent?.();
    };
    params.assertCurrent?.();
    assertSourceCurrent();
    sourceAcquired = params.getRegisteredSource !== undefined;
    return await withSessionTurn(
      {
        sessionKey,
        sessionId,
        agentId,
        storePath,
        controllerInput: source?.input,
        abortSignal: requestedParams.abortSignal,
      },
      async (_operation, abortSignal) => {
        const runParams = { ...requestedParams, abortSignal };
        runParams.abortSignal?.throwIfAborted();
        const config = runParams.config ?? params.config;
        params.assertCurrent?.();
        assertSourceCurrent();
        const retained = await params.runAuthority?.retainRun(runParams.runId);
        try {
          runParams.abortSignal?.throwIfAborted();
          const execution = await loadTalkAgentExecution();
          runParams.abortSignal?.throwIfAborted();
          assertSourceCurrent();
          const operationalRunInstance = execution.createOperationalRunInstanceRef(runParams.runId);
          retained?.assertSourceCurrent();
          params.bindOperationalRunInstance?.(operationalRunInstance);
          const runContext = {
            messageChannel: runParams.messageProvider,
            accountId: runParams.agentAccountId,
            currentChannelId: runParams.currentChannelId,
            currentThreadTs: runParams.currentThreadTs,
            senderId: runParams.senderId,
          };
          execution.attachAgentCommandAdmissionFacts(runContext, {
            ingress: {
              kind: "gateway-client",
              boundary: "talk-agent-consult",
              state: "present",
              ...(params.rawSourceRef ? { rawSourceRef: params.rawSourceRef } : {}),
            },
          });
          let admitted: AdmittedRunContext | undefined;
          const revoke = () => {
            if (admitted) {
              execution.closeAdmittedRunDelegatedAuthority(admitted);
            }
          };
          runParams.abortSignal?.addEventListener("abort", revoke, { once: true });
          try {
            runParams.abortSignal?.throwIfAborted();
            const commandOptions: AgentCommandGatewayIngressOpts = {
              message: runParams.prompt,
              agentId,
              sessionKey,
              sessionId,
              runId: runParams.runId,
              workspaceDir: runParams.workspaceDir,
              cwd: runParams.cwd,
              lane: runParams.lane,
              extraSystemPrompt: runParams.extraSystemPrompt,
              thinkingOnce: runParams.thinkLevel,
              normalizeThinkingLevelOverride: runParams.thinkLevel !== undefined,
              fastMode: runParams.fastMode,
              timeout: String(Math.max(1, Math.ceil(runParams.timeoutMs / 1000))),
              deliver: false,
              bestEffortDeliver: false,
              allowModelOverride: false,
              messageChannel: runParams.messageProvider,
              messageProvider: runParams.messageProvider,
              senderIsOwner: runParams.senderIsOwner,
              toolsAllow: runParams.toolsAllow,
              toolBindings: runParams.toolBindings,
              clientCaps: runParams.clientCaps,
              gatewayUiCommandTarget: runParams.gatewayUiCommandTarget,
              approvalReviewerDeviceId: runParams.approvalReviewerDeviceId,
              bashElevated: runParams.bashElevated,
              runContext,
              abortSignal: runParams.abortSignal,
              operationalRunInstance,
              operatorAuthority: retained?.authority,
              assertSourceCurrent: retained?.assertSourceCurrent,
              onSessionIdChanged: (nextSessionId) => {
                runParams.abortSignal?.throwIfAborted();
                if (source) {
                  const identity = getRpcSourceIdentity(source);
                  if (
                    params.getRegisteredSource?.() !== source ||
                    getRpcSourceForGateway(runParams.runId, params.resolveGatewayContext) !==
                      source ||
                    source.input.target?.storeScope !== storePath ||
                    identity.agentId !== agentId ||
                    !params.rawSourceRef ||
                    !isTalkConsultSourceCurrent({
                      entry: source,
                      connectionId: params.rawSourceRef,
                      sessionId: identity.sessionId,
                      sessionKey,
                      lifecycleGeneration,
                      phase: "active",
                    })
                  ) {
                    throw new Error("Talk consultation source registration is no longer current");
                  }
                  source.adapter.authority?.assertCurrent?.();
                  updateRpcSourceSessionId(source, nextSessionId);
                }
                adoptExecRequestSession({
                  runId: runParams.runId,
                  previousSessionId: currentSessionId,
                  sessionId: nextSessionId,
                });
                currentSessionId = nextSessionId;
                params.onSessionIdChanged?.(nextSessionId);
              },
              onAdmittedRunContext: (context) => {
                admitted = context;
                bindGatewayContextResolver(context, params.resolveGatewayContext);
                if (runParams.abortSignal?.aborted) {
                  revoke();
                }
              },
              userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
                sessionLifecyclePatch: { lastInteractionAt: Date.now() },
                input: {
                  text: runParams.prompt,
                  display: false,
                  idempotencyKey: buildRunUserTurnIdempotencyKey(runParams.runId),
                },
                target: {
                  agentId,
                  sessionId,
                  sessionKey,
                  storePath,
                  expectedSessionId: sessionId,
                  sessionEntry: undefined,
                  config,
                  cwd: runParams.workspaceDir,
                },
              }),
            };
            const isMediaCurrent = () => {
              try {
                params.assertCurrent?.();
                assertSourceCurrent();
                return runParams.abortSignal?.aborted !== true;
              } catch {
                return false;
              }
            };
            const media = execution.isIncognitoAgentRun(
              sessionKey,
              params.getPreparedSessionEntry?.()?.incognito,
            )
              ? undefined
              : await execution.createAgentRunMediaCustody({
                  options: commandOptions,
                  prepareAssistantTranscriptMessage:
                    commandOptions.prepareAssistantTranscriptMessage,
                  incognito: false,
                  session: {
                    agentId,
                    cfg: config,
                    storePath,
                    sessionKey,
                    sessionLoadOptions: { agentId },
                  },
                  requesterContext: execution.resolveAgentRunMediaRequesterContext({
                    operatorAuthority: commandOptions.operatorAuthority,
                    runContext: {
                      ...runContext,
                      senderName: runParams.senderName,
                      senderUsername: runParams.senderUsername,
                      senderE164: runParams.senderE164,
                      groupChannel: runParams.groupChannel,
                      groupSpace: runParams.groupSpace,
                    },
                  }),
                  accountId: runParams.agentAccountId,
                  getRunId: () => runParams.runId,
                  isCurrent: isMediaCurrent,
                  abortSignal: runParams.abortSignal,
                  logGateway: talkLog,
                });
            const finalizeMedia: NonNullable<typeof media>["finalize"] = async (reply) => {
              try {
                await media?.finalize(reply);
              } catch (error) {
                if (losesTalkMediaAuthority(error) || !isMediaCurrent()) {
                  throw error;
                }
                talkLog.warn(
                  `Talk consult reply media was not attached to the chat: ${error instanceof Error ? error.name : "unknown error"}`,
                );
              }
            };
            const result = await execution.withTalkConsultPublishedRuntime(
              {
                agentId,
                sessionKey,
                sessionEntry: params.getPreparedSessionEntry?.(),
                workspaceDir: runParams.workspaceDir,
                abortSignal: runParams.abortSignal,
              },
              (runtimeContext) => {
                const runCommand = () =>
                  execution.agentCommandFromGatewayIngress(
                    media
                      ? {
                          ...commandOptions,
                          prepareAssistantTranscriptMessage:
                            media.prepareAssistantTranscriptMessage,
                          beforeTerminalDelivery: finalizeMedia,
                        }
                      : commandOptions,
                    execution.defaultRuntime,
                    undefined,
                    runtimeContext,
                  );
                return media ? media.run(runCommand) : runCommand();
              },
            );
            if (!result) {
              throw new Error("Talk consult produced no agent result");
            }
            await drainAgentRunTerminalWrites(operationalRunInstance);
            runParams.abortSignal?.throwIfAborted();
            if (
              !result.meta.aborted &&
              !result.meta.error &&
              result.meta.stopReason !== "error" &&
              (result.meta.yielded === true || result.meta.terminalReply?.disposition === "visible")
            ) {
              params.onCommandCompleted?.(operationalRunInstance);
            }
            const mediaDelivery = media?.finalMediaDelivery();
            if (mediaDelivery) {
              params.onChatMediaDelivered?.(runParams.runId, mediaDelivery);
            }
            // SAFETY: the command owner returns the embedded run result shape (payloads + meta) it received from the runner.
            return result as Awaited<ReturnType<typeof agentRuntime.runEmbeddedAgent>>;
          } finally {
            try {
              await drainAgentRunTerminalWrites(operationalRunInstance);
            } finally {
              runParams.abortSignal?.removeEventListener("abort", revoke);
            }
          }
        } finally {
          retained?.release();
        }
      },
    );
  };
  Object.defineProperty(agentRuntime, "runEmbeddedAgent", {
    configurable: true,
    enumerable: true,
    value: runEmbeddedAgent,
  });
  return agentRuntime;
}

function losesTalkMediaAuthority(error: unknown): boolean {
  return (
    error instanceof SessionTranscriptWriterClaimReboundError ||
    (error instanceof AggregateError && error.errors.some(losesTalkMediaAuthority))
  );
}
