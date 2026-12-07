import { resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import { resolveMattermostInteractionReplyRootId } from "./monitor-context.js";
import type { MattermostEventPlan } from "./monitor-event-plan.js";
import { createMattermostPreviewTurn } from "./monitor-preview-turn.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import { deliverMattermostReplyPayload } from "./reply-delivery.js";
import type { ReplyPayload } from "./runtime-api.js";
import { sendMessageMattermost } from "./send.js";

export async function dispatchMattermostInteractionReply(
  monitor: MattermostMonitorContext,
  eventPlan: MattermostEventPlan,
  params: {
    ctxPayload: ReturnType<MattermostEventPlan["buildContext"]>;
    interactionMessageSid: string;
    sourcePostId: string;
    kind: "button-click" | "model picker";
  },
) {
  const { account, cfg, core, runtime } = monitor;
  const { channelId, kind, route, thread, to } = eventPlan;
  const { replyOptions, replyPipeline, tableMode, textLimit } = eventPlan.createReplyPlan();
  const isModelPicker = params.kind === "model picker";
  const deliverReply = async (payload: ReplyPayload, tableModeForReply: typeof tableMode) => {
    const result = await deliverMattermostReplyPayload({
      core,
      cfg,
      payload,
      channelId,
      accountId: account.accountId,
      agentId: route.agentId,
      replyToId: resolveMattermostInteractionReplyRootId({
        kind,
        threadRootId: thread.effectiveReplyToId,
        replyToId: payload.replyToId,
        interactionMessageSid: params.interactionMessageSid,
        sourcePostId: params.sourcePostId,
      }),
      textLimit,
      tableMode: tableModeForReply,
      sendMessage: sendMessageMattermost,
    });
    if (!isModelPicker && result.visibleReplySent) {
      runtime.log?.(`delivered button-click reply to ${to}`);
    }
    return result;
  };
  // Button-started agent turns share the typed-message preview lifecycle, so progress mode
  // shows the same live progress. Picker confirmations are immediate and never stream.
  const preview = isModelPicker
    ? undefined
    : createMattermostPreviewTurn({
        monitor,
        eventPlan,
        tableMode,
        textLimit,
        baseDisableBlockStreaming: replyOptions.disableBlockStreaming,
        deliverPayload: (payload) => deliverReply(payload, tableMode),
      });
  try {
    await core.channel.inbound.dispatch({
      cfg,
      channel: "mattermost",
      accountId: account.accountId,
      route: { agentId: route.agentId, dmScope: route.dmScope, sessionKey: thread.sessionKey },
      ctxPayload: params.ctxPayload,
      delivery: {
        observeMessageSent: true,
        deliver:
          preview?.deliver ??
          (async (payload) =>
            // Picker confirmations preserve their immediate, pre-trimmed text path.
            await deliverReply(
              {
                ...payload,
                text: core.channel.text.convertMarkdownTables(payload.text ?? "", tableMode).trim(),
              },
              "off",
            )),
        onError: (err, info) => {
          runtime.error?.(`mattermost ${params.kind} ${info.kind} reply failed: ${String(err)}`);
        },
      },
      replyPipeline,
      ...(!isModelPicker
        ? { dispatcherOptions: { humanDelay: resolveHumanDelayConfig(cfg, route.agentId) } }
        : {}),
      replyOptions: preview ? { ...replyOptions, ...preview.replyOptions } : replyOptions,
    });
  } finally {
    await preview?.cleanup();
  }
}
