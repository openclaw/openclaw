import { withClaimingHookAdmission } from "../../plugins/hook-claim-admission.js";
import type { PluginHookReplyDispatchResult } from "../../plugins/hook-types.js";
import { bindReplyDispatchChatOperatorAuthority } from "./acp-same-chat-authority.js";
import { prepareAcpSubagentResult } from "./acp-subagent-result.js";
import { acpMediaTitleSources } from "./dispatch-acp-media-title.js";
import { runWithDispatchAbortSignal } from "./dispatch-from-config.abort.js";
import {
  admittedSessionSettingsRestrictRuntime,
  createReplyDispatchEvent,
} from "./dispatch-from-config.events.js";
import type { PrepareDispatchOperationReadyState } from "./dispatch-from-config.prepare-operation.js";
import { runWithReplyNativeSubagents } from "./dispatch-native-subagent.js";

export function runReplyDispatchHook(
  state: PrepareDispatchOperationReadyState,
  options: {
    shouldSendToolSummaries: () => boolean;
    shouldSendToolSummariesAsync: () => Promise<boolean>;
    isTailDispatch?: true;
  },
) {
  const { hookRunner, params } = state;
  const event = params.replyOptions?.internalEventExecution;
  const isResult =
    state.dispatchKind === "acp" && !options.isTailDispatch && Boolean(event?.subagentCompletions);
  if (
    (!state.allowInboundHandlers && !isResult) ||
    params.replyOptions?.exactToolGrant !== undefined ||
    (!isResult &&
      admittedSessionSettingsRestrictRuntime(params.replyOptions?.admittedSessionSettings)) ||
    !hookRunner?.hasHooks("reply_dispatch", { dispatchKind: state.dispatchKind })
  ) {
    return undefined;
  }
  const run = () =>
    state.runWithDispatchLifecycleAdmission(async () => {
      const signal = options.isTailDispatch
        ? state.getDispatchAbortSignal()
        : state.getPreDispatchAbortSignal();
      return await runWithDispatchAbortSignal(
        signal,
        async () => {
          const shouldSendFullToolDetails = await state.shouldEmitFullVerboseProgressAsync();
          state.assertProgressCurrent();
          const result = isResult ? await prepareAcpSubagentResult(state) : undefined;
          const publish = params.replyOptions?.onMediaTitleSource;
          let sources: WeakMap<PluginHookReplyDispatchResult, string> | undefined;
          const handled = await hookRunner.runReplyDispatch(
            createReplyDispatchEvent({
              ctx: state.ctx,
              runId: params.replyOptions?.runId,
              sessionKey: state.hookSessionKey,
              toolsAllow: result ? result.toolsAllow : params.replyOptions?.toolsAllow,
              images: params.replyOptions?.images,
              inboundAudio: state.inboundAudio,
              sessionTtsAuto: state.sessionTtsAuto,
              ttsChannel: state.deliveryChannel,
              suppressUserDelivery:
                state.suppressHookUserDelivery || event?.privateCompletion === true,
              suppressReplyLifecycle: state.suppressHookReplyLifecycle,
              sourceReplyDeliveryMode: state.sourceReplyDeliveryMode,
              shouldRouteToOriginating: state.shouldRouteToOriginating,
              originatingChannel: state.routeReplyChannel,
              originatingTo: state.routeReplyTo,
              originatingAccountId: state.replyContextAccountId,
              originatingThreadId: state.routeReplyThreadId,
              originatingChatType: state.replyRoute.chatType,
              shouldSendToolSummaries: options.shouldSendToolSummaries,
              shouldSendToolSummariesAsync: options.shouldSendToolSummariesAsync,
              shouldSendFullToolDetails,
              shouldSendFullToolDetailsAsync: state.shouldEmitFullVerboseProgressAsync,
              sendPolicy: state.sendPolicy,
              ...(options.isTailDispatch ? { isTailDispatch: true } : {}),
            }),
            bindReplyDispatchChatOperatorAuthority(
              withClaimingHookAdmission(
                {
                  cfg: state.cfg,
                  dispatchKind: state.dispatchKind,
                  dispatcher: state.dispatchHookDispatcher,
                  abortSignal:
                    state.getPreDispatchAbortSignal() ?? params.replyOptions?.abortSignal,
                  onReplyStart: params.replyOptions?.onReplyStart,
                  onAgentRunStart: params.replyOptions?.onAgentRunStart,
                  onPreparedAgentRunStart:
                    result?.onPreparedAgentRunStart ?? params.replyOptions?.onPreparedAgentRunStart,
                  turnAdoption: state.turnAdoption,
                  userTurnTranscriptRecorder: params.replyOptions?.userTurnTranscriptRecorder,
                  prepareAssistantTranscriptMessage:
                    result?.prepareAssistantTranscriptMessage ??
                    params.replyOptions?.prepareAssistantTranscriptMessage,
                  recordProcessed: result?.recordProcessed ?? state.recordProcessed,
                  markIdle: state.markIdle,
                },
                {
                  ...(!options.isTailDispatch ? { prepare: state.assertCurrentBindingRoute } : {}),
                  assertCurrent: state.turnAdoption?.assertCurrent,
                },
              ),
              state.ctx,
              params.replyOptions?.operatorAuthority,
            ),
            (invoke) => {
              if (!publish) {
                return runWithReplyNativeSubagents(state, invoke);
              }
              sources = new WeakMap();
              return acpMediaTitleSources.run(sources, () =>
                runWithReplyNativeSubagents(state, invoke),
              );
            },
          );
          await result?.settle();
          const source = handled?.handled && sources?.get(handled);
          if (source && !signal?.aborted && !params.replyOptions?.abortSignal?.aborted) {
            publish?.(source);
          }
          return handled;
        },
        state.trackDispatchLifecycleWork,
      );
    });
  return options.isTailDispatch ? run() : state.traceReplyPhase("reply.reply_dispatch_hooks", run);
}
