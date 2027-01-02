import type { AgentCommandGatewayIngressOpts } from "../../agents/command/types.js";
import { isRpcSourceRegistered } from "../../sessions/session-controller.rpc-sources.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { WebchatReplyMediaRequesterContext } from "../server-methods/chat-reply-media.js";
import { resolveChatSendCallerContext } from "../server-methods/gateway-client-identity.js";
import { dispatchAgentRunFromGateway } from "./agent-run-dispatch.js";
import type { StartAgentRunExecutionParams } from "./agent-run-execution-types.js";
import type { AgentRunFinalMediaDelivery } from "./agent-run-final-media.js";

export function dispatchAgentRunWithMedia(
  dispatch: Parameters<typeof dispatchAgentRunFromGateway>[0],
  params: Pick<
    StartAgentRunExecutionParams,
    "cfg" | "client" | "activeSessionAgentId" | "sessionEntry"
  > & {
    prepared: Pick<
      StartAgentRunExecutionParams["prepared"],
      "lifecycleStorePath" | "imageUnderstandingModel" | "replyDispatchRuntime"
    >;
  },
) {
  const { ingressOpts, admittedRunEntry, abortController } = dispatch;
  const sessionKey = ingressOpts.sessionKey;
  if (!sessionKey && !params.prepared.imageUnderstandingModel) {
    return dispatchAgentRunFromGateway(dispatch);
  }
  const caller: WebchatReplyMediaRequesterContext | undefined = params.client
    ? resolveChatSendCallerContext(params.client)
    : undefined;
  const runContext = ingressOpts.runContext;
  dispatch.loadMedia = async () => {
    const cfg = dispatch.commandRuntimeContext?.config ?? params.cfg;
    if (params.prepared.imageUnderstandingModel) {
      const { prepareAgentImageUnderstanding } = await import("./agent-image-understanding.js");
      const runtime = params.prepared.replyDispatchRuntime;
      dispatch.assertCurrent?.();
      const input = await prepareAgentImageUnderstanding({
        message: ingressOpts.message,
        media: ingressOpts.media ?? [],
        cfg,
        agentId: params.activeSessionAgentId,
        agentDir: runtime.agentDir,
        workspaceDir: ingressOpts.workspaceDir ?? runtime.workspaceDir,
        sessionKey,
        channel: runContext?.messageChannel ?? ingressOpts.messageChannel,
        chatType: params.sessionEntry?.chatType,
        activeModel: params.prepared.imageUnderstandingModel,
        inputProvenance: ingressOpts.inputProvenance,
        execution: {
          signal: abortController.signal,
          assertCurrent: () => dispatch.assertCurrent?.(),
        },
      });
      dispatch.assertCurrent?.();
      Object.assign(ingressOpts, input, { imageOrder: [] });
    }
    if (!sessionKey) {
      return undefined;
    }
    const worker = params.client?.internal?.agentToolCaller?.workerMessageOwner;
    return await createAgentRunMediaCustody({
      prepareAssistantTranscriptMessage: ingressOpts.prepareAssistantTranscriptMessage,
      options: ingressOpts,
      // Media is set up before admission. The run owns its ceiling by the time it produces output.
      get workerPermissions() {
        return worker
          ? {
              permissionMode:
                admittedRunEntry?.adapter.permissionCeiling ?? params.sessionEntry?.permissionMode,
            }
          : undefined;
      },
      incognito: dispatch.isIncognito === true,
      session: {
        agentId: params.activeSessionAgentId,
        cfg,
        storePath: params.prepared.lifecycleStorePath,
        sessionKey,
        sessionLoadOptions: { agentId: params.activeSessionAgentId },
      },
      requesterContext: resolveAgentRunMediaRequesterContext(ingressOpts, caller),
      accountId: ingressOpts.accountId,
      getRunId: () => dispatch.runId,
      isCurrent: () => {
        try {
          dispatch.assertCurrent?.();
          return (
            admittedRunEntry !== undefined &&
            isRpcSourceRegistered(admittedRunEntry) &&
            admittedRunEntry.input.abortSignal === abortController.signal &&
            !admittedRunEntry.input.retirementRequested &&
            !abortController.signal.aborted
          );
        } catch {
          return false;
        }
      },
      abortSignal: abortController.signal,
      logGateway: dispatch.context.logGateway,
    });
  };
  return dispatchAgentRunFromGateway(dispatch);
}

export function resolveAgentRunMediaRequesterContext(
  options: Pick<
    AgentCommandGatewayIngressOpts,
    "runContext" | "messageChannel" | "groupChannel" | "groupSpace" | "operatorAuthority"
  >,
  caller?: WebchatReplyMediaRequesterContext,
): WebchatReplyMediaRequesterContext {
  const runContext = options.runContext;
  return {
    ...caller,
    participationCeiling: options.operatorAuthority?.participationCeiling,
    SenderId: runContext?.senderId ?? caller?.SenderId,
    SenderName: runContext?.senderName ?? caller?.SenderName,
    SenderUsername: runContext?.senderUsername ?? caller?.SenderUsername,
    SenderE164: runContext?.senderE164 ?? caller?.SenderE164,
    GroupChannel: runContext?.groupChannel ?? options.groupChannel ?? caller?.GroupChannel,
    GroupSpace: runContext?.groupSpace ?? options.groupSpace ?? caller?.GroupSpace,
    Provider: runContext?.messageChannel ?? options.messageChannel ?? caller?.Provider,
    Surface: runContext?.messageChannel ?? options.messageChannel ?? caller?.Surface,
  };
}

type AgentRunMediaCustodyParams = Parameters<
  typeof import("../server-methods/chat-send-commentary-media.js").createAssistantCommentaryMediaCustody
>[0] & {
  options: AgentCommandGatewayIngressOpts;
  incognito: boolean;
  assertSettlementCurrent?: () => void;
};

async function createAgentRunMediaCustody(mediaParams: AgentRunMediaCustodyParams) {
  const { createAssistantCommentaryMediaCustody } =
    await import("../server-methods/chat-send-commentary-media.js");
  const commentary = createAssistantCommentaryMediaCustody(mediaParams);
  return {
    run: commentary.run,
    prepareAssistantTranscriptMessage: commentary.prepareAssistantTranscriptMessage,
    ...createAgentRunFinalMedia(mediaParams),
  };
}

export function createAgentRunFinalMedia(mediaParams: AgentRunMediaCustodyParams) {
  const { options } = mediaParams;
  let finalMediaDelivery: AgentRunFinalMediaDelivery | undefined;
  return {
    finalMediaDelivery: () => finalMediaDelivery,
    finalize: async (
      reply: Parameters<NonNullable<AgentCommandGatewayIngressOpts["beforeTerminalDelivery"]>>[0],
    ) => {
      if (!reply) {
        return;
      }
      finalMediaDelivery = undefined;
      if (
        mediaParams.incognito ||
        options.privateCompletion ||
        options.sessionEffects === "internal" ||
        options.deliver === true ||
        !isInternalMessageChannel(options.channel ?? options.messageChannel)
      ) {
        return;
      }
      const { createOutboundPayloadPlan } = await import("../../infra/outbound/payloads.js");
      const plan = createOutboundPayloadPlan(reply.payloads).filter(
        ({ payload }) => payload.sensitiveMedia !== true,
      );
      if (!plan.some(({ parts }) => parts.mediaUrls.length > 0)) {
        return;
      }
      const { finalizeAgentRunMedia } = await import("./agent-run-final-media.js");
      await finalizeAgentRunMedia(mediaParams, reply, plan, (delivery) => {
        finalMediaDelivery = delivery;
      });
    },
  };
}
