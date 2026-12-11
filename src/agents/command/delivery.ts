import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import {
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../../agents/agent-scope-config.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import {
  copyReplyPayloadMetadata,
  type ReplyPayload,
  formatBtwTextForExternalDelivery,
} from "../../auto-reply/reply-payload.js";
import { attachMcpConnectChannelAction } from "../../auto-reply/reply/mcp-channel-actions.js";
import {
  normalizeReplyPayloadOutcome,
  type NormalizeReplyOutcome,
  type NormalizeReplySkipReason,
} from "../../auto-reply/reply/normalize-reply.js";
import { resolvePendingFinalDeliveryCompletion } from "../../auto-reply/reply/pending-final-delivery.js";
import { createReplyMediaPathNormalizer } from "../../auto-reply/reply/reply-media-paths.js";
import {
  filterMessagingToolMediaDuplicates,
  hasEnabledDeliveryOperation,
  resolveMessagingToolPayloadDedupe,
} from "../../auto-reply/reply/reply-payloads-dedupe.js";
import { resolveResponsePrefixTemplate } from "../../auto-reply/reply/response-prefix-template.js";
import { createChannelReplyTransform } from "../../channels/message/reply-transform.js";
import { sendDurableMessageBatchCore } from "../../channels/message/runtime.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { getChannelPlugin, normalizeChannelId } from "../../channels/plugins/index.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import { createReplyPrefixContext } from "../../channels/reply-prefix.js";
import { formatUnknownChannelMessage } from "../../cli/error-format.js";
import { createOutboundSendDeps, type CliDeps } from "../../cli/outbound-send-deps.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { toErrorObject } from "../../infra/errors.js";
import {
  resolveAgentDeliveryPlanWithSessionRoute,
  resolveAgentOutboundTarget,
} from "../../infra/outbound/agent-delivery.js";
import { resolveMessageChannelSelection } from "../../infra/outbound/channel-selection.js";
import { resolveAgentOutboundIdentity } from "../../infra/outbound/identity.js";
import {
  createOutboundPayloadPlan,
  formatOutboundPayloadLog,
  type NormalizedOutboundPayload,
  projectOutboundPayloadPlanForDelivery,
  projectOutboundPayloadPlanForJson,
  projectOutboundPayloadPlanForOutbound,
} from "../../infra/outbound/payloads.js";
import type { OutboundSessionContext } from "../../infra/outbound/session-context.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { getResolvedLoggerSettings } from "../../logging/logger.js";
import { type RuntimeEnv, writeRuntimeJson, writeRuntimeStdout } from "../../runtime.js";
import { stripAssistantActivityRecapText } from "../../utils/directive-tags-batch.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { normalizeAgentRunTerminalReplySnapshot } from "../agent-run-terminal-reply.js";
import { normalizeSentMediaUrlsForDelivery } from "../delivery-evidence-values.js";
import { isNestedAgentLane } from "../lanes.js";
import {
  createAgentCommandDeliveryGuard,
  createRestartOnlyAbortSignal,
} from "./delivery-authority.js";
import {
  buildDeliveryResult,
  deliveryStatusFromDurableSend,
  selectSourceDeliverablePayloads,
  noVisiblePayloadStatus,
  preDeliveryFailureStatus,
  type AgentCommandDeliveryResult,
  type AgentCommandDeliveryStatus,
} from "./delivery-result.js";
import type { AgentCommandOpts } from "./types.js";

type RunResult = Awaited<ReturnType<(typeof import("../embedded-agent.js"))["runEmbeddedAgent"]>>;
type DurableSendResult = Awaited<ReturnType<typeof sendDurableMessageBatchCore>>;

type FreshSessionEntryForDeliveryResolver = () => Promise<SessionEntry | undefined>;

type FreshSessionDeliveryRefreshParams =
  | {
      expectedSessionIdForFreshDelivery: string;
      resolveFreshSessionEntryForDelivery: FreshSessionEntryForDeliveryResolver;
    }
  | {
      expectedSessionIdForFreshDelivery?: string;
      resolveFreshSessionEntryForDelivery?: undefined;
    };

type DeliverAgentCommandResultParams = {
  cfg: OpenClawConfig;
  deps: CliDeps;
  runtime: RuntimeEnv;
  opts: AgentCommandOpts;
  outboundSession: OutboundSessionContext | undefined;
  sessionEntry: SessionEntry | undefined;
  result: RunResult;
  payloads: ReplyPayload[] | undefined;
  /** Channel plugin already selected and bootstrapped by the caller. */
  preparedPlugin?: ChannelPlugin;
  assertDeliveryCurrent?: SessionSourceAssertion;
  onDeliveryResult?: (result: AgentCommandDeliveryResult, payloads: ReplyPayload[]) => void;
} & FreshSessionDeliveryRefreshParams;

const UNRESOLVED_RESPONSE_PREFIX_VAR_PATTERN = /\{[a-zA-Z][a-zA-Z0-9.]*\}/;

const GATEWAY_LOG_ADVICE =
  /(?:For details, open|If it continues, open) Settings → Logs in the OpenClaw app or run `openclaw logs --follow`(?: in your terminal)?\.$/u;

function publicRunMeta(meta: RunResult["meta"]): RunResult["meta"] {
  const raw = meta.finalAssistantRawText;
  const message = meta.finalAssistantMessageRawText;
  const finalAssistantRawText =
    raw === undefined
      ? undefined
      : (meta.terminalReply?.publicRawText?.answer ?? stripAssistantActivityRecapText(raw));
  const finalAssistantMessageRawText =
    message === undefined
      ? undefined
      : (meta.terminalReply?.publicRawText?.message ?? stripAssistantActivityRecapText(message));
  if (
    !meta.terminalReply &&
    raw === finalAssistantRawText &&
    message === finalAssistantMessageRawText
  ) {
    return meta;
  }
  return {
    ...meta,
    ...(meta.terminalReply
      ? { terminalReply: normalizeAgentRunTerminalReplySnapshot(meta.terminalReply) }
      : {}),
    ...(raw !== undefined ? { finalAssistantRawText } : {}),
    ...(message !== undefined ? { finalAssistantMessageRawText } : {}),
  };
}

/** The `openclaw agent --local --json` document for a turn. */
export function formatAgentCommandJsonEnvelope(result: AgentCommandDeliveryResult) {
  return {
    payloads: [...result.payloads],
    ...(result.meta ? { meta: publicRunMeta(result.meta) } : {}),
    ...(result.deliveryStatus ? { deliveryStatus: result.deliveryStatus } : {}),
  };
}

export async function deliverAgentCommandResult(
  params: DeliverAgentCommandResultParams,
): Promise<AgentCommandDeliveryResult> {
  params.assertDeliveryCurrent?.();
  const { cfg, deps, runtime, opts, outboundSession, sessionEntry, result } = params;
  const effectiveSessionKey = outboundSession?.key ?? opts.sessionKey;
  const deliveryAgentId =
    outboundSession?.agentId ??
    resolveSessionAgentId({
      sessionKey: effectiveSessionKey,
      config: cfg,
    }) ??
    resolveDefaultAgentId(cfg);
  const deliveryRequested = opts.deliver === true;
  const sourcePayloads =
    deliveryRequested && params.payloads
      ? selectSourceDeliverablePayloads(params.payloads, opts)
      : params.payloads;
  const suppressAutomaticDelivery =
    deliveryRequested &&
    opts.sourceReplyDeliveryMode === "message_tool_only" &&
    !sourcePayloads?.length;
  // Host-owned diagnostics/media retain their explicit source-suppression grant.
  // A mixed result must not carry ordinary model text along with that grant.
  const basePayloads = suppressAutomaticDelivery ? params.payloads : sourcePayloads;
  // The sign-in address reaches the human as the reply's Connect button, never model text.
  const payloads =
    basePayloads &&
    attachMcpConnectChannelAction({
      payloads: basePayloads,
      action: result.latestMcpConnectAction,
    });
  const deliver = deliveryRequested && !suppressAutomaticDelivery;
  const bestEffortDeliver = opts.bestEffortDeliver === true;
  const turnSourceChannel = opts.runContext?.messageChannel ?? opts.messageChannel;
  const turnSourceTo = opts.runContext?.currentChannelId ?? opts.to;
  const turnSourceAccountId = opts.runContext?.accountId ?? opts.accountId;
  const turnSourceThreadId = opts.runContext?.currentThreadTs ?? opts.threadId;
  const explicitChannelHint = (opts.replyChannel ?? opts.channel)?.trim();
  const resolveDeliveryRouting = async (candidateSessionEntry: SessionEntry | undefined) => {
    const deliveryPlan = await resolveAgentDeliveryPlanWithSessionRoute({
      cfg,
      agentId: deliveryAgentId,
      currentSessionKey: effectiveSessionKey,
      sessionEntry: candidateSessionEntry,
      requestedChannel: opts.replyChannel ?? opts.channel,
      explicitTo: opts.replyTo ?? opts.to,
      explicitThreadId: opts.threadId,
      accountId: opts.replyAccountId ?? opts.accountId,
      wantsDelivery: deliver,
      preparedPlugin: params.preparedPlugin,
      turnSourceChannel,
      turnSourceTo,
      turnSourceAccountId,
      turnSourceThreadId,
    });
    params.assertDeliveryCurrent?.();
    let deliveryChannel = deliveryPlan.resolvedChannel;
    let preparedPlugin = deliveryPlan.plugin;
    if (deliver && isInternalMessageChannel(deliveryChannel) && !explicitChannelHint) {
      try {
        const selection = await resolveMessageChannelSelection({ cfg });
        params.assertDeliveryCurrent?.();
        deliveryChannel = selection.channel;
        preparedPlugin = selection.plugin;
      } catch {
        // Keep the internal channel marker; error handling below reports the failure.
      }
    }
    // Bundled/setup channels may be dockable before they appear in the registered
    // deliverable-id list. Resolve only when upstream planning prepared no plugin.
    const deliveryPlugin =
      deliver && !isInternalMessageChannel(deliveryChannel)
        ? (preparedPlugin ??
          getChannelPlugin(normalizeChannelId(deliveryChannel) ?? deliveryChannel))
        : undefined;
    const isDeliveryChannelKnown =
      isInternalMessageChannel(deliveryChannel) || Boolean(deliveryPlugin);
    const targetMode =
      opts.deliveryTargetMode ??
      deliveryPlan.deliveryTargetMode ??
      (opts.to ? "explicit" : "implicit");
    const defaultAccountId =
      !deliveryPlan.resolvedAccountId && deliveryPlugin?.config?.listAccountIds
        ? resolveChannelDefaultAccountId({ plugin: deliveryPlugin, cfg })
        : undefined;
    const resolvedAccountId = deliveryPlan.resolvedAccountId ?? defaultAccountId;
    const resolved =
      deliver && isDeliveryChannelKnown && deliveryChannel
        ? await resolveAgentOutboundTarget({
            cfg,
            plan: {
              ...deliveryPlan,
              resolvedChannel: deliveryChannel,
              plugin: deliveryPlugin ?? preparedPlugin,
              resolvedAccountId,
            },
            targetMode,
            validateExplicitTarget: true,
          })
        : {
            resolvedTarget: null,
            resolvedTo: deliveryPlan.resolvedTo,
            targetMode,
          };
    const resolvedThreadId = deliveryPlan.resolvedThreadId ?? opts.threadId;
    const replyTransport =
      deliveryPlugin?.threading?.resolveReplyTransport?.({
        cfg,
        accountId: resolvedAccountId,
        threadId: resolvedThreadId,
      }) ?? null;
    return {
      deliveryChannel,
      deliveryPlugin,
      isDeliveryChannelKnown,
      defaultAccountId,
      resolvedAccountId,
      resolvedTarget: resolved.resolvedTarget,
      deliveryTarget: resolved.resolvedTo,
      resolvedReplyToId: replyTransport?.replyToId ?? undefined,
      resolvedThreadTarget:
        replyTransport && Object.hasOwn(replyTransport, "threadId")
          ? (replyTransport.threadId ?? null)
          : (resolvedThreadId ?? null),
    };
  };
  const deliveryRoutingFailureReason = (
    route: Awaited<ReturnType<typeof resolveDeliveryRouting>>,
  ): string | undefined => {
    if (!deliver) {
      return undefined;
    }
    if (isInternalMessageChannel(route.deliveryChannel)) {
      return "channel_resolved_to_internal";
    }
    if (!route.isDeliveryChannelKnown) {
      return "unknown_channel";
    }
    if (route.resolvedTarget && !route.resolvedTarget.ok) {
      return "invalid_delivery_target";
    }
    if (!route.deliveryTarget) {
      return "no_delivery_target";
    }
    return undefined;
  };
  let deliveryRouting = await resolveDeliveryRouting(sessionEntry);
  params.assertDeliveryCurrent?.();
  const routingFailure = deliveryRoutingFailureReason(deliveryRouting);
  if (routingFailure && routingFailure !== "unknown_channel") {
    const freshSessionEntry = await params.resolveFreshSessionEntryForDelivery?.();
    params.assertDeliveryCurrent?.();
    const expectedFreshSessionId = (
      params.expectedSessionIdForFreshDelivery ?? sessionEntry?.sessionId
    )?.trim();
    if (
      freshSessionEntry &&
      freshSessionEntry !== sessionEntry &&
      expectedFreshSessionId &&
      freshSessionEntry.sessionId === expectedFreshSessionId
    ) {
      const freshRouting = await resolveDeliveryRouting(freshSessionEntry);
      params.assertDeliveryCurrent?.();
      if (!deliveryRoutingFailureReason(freshRouting)) {
        if (!opts.json) {
          runtime.log(
            `[delivery] refreshed session routing before final delivery (session=${effectiveSessionKey ?? "unknown"} channel=${freshRouting.deliveryChannel})`,
          );
        }
        deliveryRouting = freshRouting;
      }
    }
  }
  const {
    deliveryChannel,
    isDeliveryChannelKnown,
    defaultAccountId,
    resolvedAccountId,
    resolvedTarget,
    deliveryTarget,
    resolvedReplyToId,
    resolvedThreadTarget,
    deliveryPlugin,
  } = deliveryRouting;

  let deliveryLoggedError = false;
  const logDeliveryError = (err: unknown) => {
    deliveryLoggedError = true;
    const message = `Delivery failed (${deliveryChannel}${deliveryTarget ? ` to ${deliveryTarget}` : ""}): ${String(err)}`;
    runtime.error(message);
  };
  let strictPreDeliveryError: unknown;
  let deliveryStatus: AgentCommandDeliveryStatus | undefined;
  const handlePreDeliveryError = (err: unknown, reason: string) => {
    deliveryStatus = preDeliveryFailureStatus(reason);
    if (!bestEffortDeliver) {
      if (opts.json) {
        strictPreDeliveryError = err;
        return;
      }
      throw err;
    }
    logDeliveryError(err);
  };

  if (deliver) {
    if (isInternalMessageChannel(deliveryChannel)) {
      const err = new Error(
        "delivery channel is required: pass --channel/--reply-channel or use a main session with a previous channel",
      );
      handlePreDeliveryError(err, "channel_resolved_to_internal");
    } else if (!isDeliveryChannelKnown) {
      const err = new Error(formatUnknownChannelMessage({ channel: deliveryChannel }));
      handlePreDeliveryError(err, "unknown_channel");
    } else if (resolvedTarget && !resolvedTarget.ok) {
      handlePreDeliveryError(resolvedTarget.error, "invalid_delivery_target");
    }
  }

  const normalizeReplyPayloads = (
    replyPayloads: ReplyPayload[] | undefined,
    includeRunModelContext = true,
  ): NormalizeReplyOutcome<ReplyPayload[]> => {
    const inputPayloads = replyPayloads ?? [];
    if (inputPayloads.length === 0) {
      return { kind: "suppress", reason: "empty" };
    }
    const channel =
      deliveryChannel && !isInternalMessageChannel(deliveryChannel)
        ? (normalizeChannelId(deliveryChannel) ?? deliveryChannel)
        : undefined;
    if (!channel) {
      return { kind: "deliver", payload: inputPayloads };
    }
    const normalizationPlugin = deliver ? deliveryPlugin : undefined;

    const sessionKey = outboundSession?.key ?? opts.sessionKey;
    const agentId =
      outboundSession?.agentId ??
      resolveSessionAgentId({
        sessionKey,
        config: cfg,
      });
    const replyPrefix = createReplyPrefixContext({
      cfg,
      agentId,
      channel,
      accountId: resolvedAccountId,
    });
    const modelUsed = result.meta.agentMeta?.model;
    const providerUsed = result.meta.agentMeta?.provider;
    if (includeRunModelContext && providerUsed && modelUsed) {
      replyPrefix.onModelSelected({
        provider: providerUsed,
        model: modelUsed,
        thinkLevel: undefined,
      });
    }
    const responsePrefixContext = replyPrefix.responsePrefixContextProvider();
    const resolvedResponsePrefix = resolveResponsePrefixTemplate(
      replyPrefix.responsePrefix,
      responsePrefixContext,
    );
    const responsePrefix =
      !includeRunModelContext &&
      resolvedResponsePrefix &&
      UNRESOLVED_RESPONSE_PREFIX_VAR_PATTERN.test(resolvedResponsePrefix)
        ? undefined
        : replyPrefix.responsePrefix;
    const deliveryMessaging = normalizationPlugin?.messaging;
    const transformReplyPayload = createChannelReplyTransform({
      messaging: deliveryMessaging,
      cfg,
      accountId: resolvedAccountId,
    });

    const normalizedReplies: ReplyPayload[] = [];
    let suppressionReason: NormalizeReplySkipReason | undefined;
    for (const payload of inputPayloads) {
      const outcome = normalizeReplyPayloadOutcome(payload, {
        responsePrefix,
        applyChannelTransforms: deliver,
        responsePrefixContext,
        transformReplyPayload,
      });
      if (outcome.kind === "deliver") {
        normalizedReplies.push(outcome.payload);
      } else if (suppressionReason === undefined || outcome.reason === "channel_transform") {
        suppressionReason = outcome.reason;
      }
    }
    return normalizedReplies.length > 0
      ? { kind: "deliver", payload: normalizedReplies }
      : { kind: "suppress", reason: suppressionReason ?? "empty" };
  };
  const replyNormalization = normalizeReplyPayloads(payloads);
  const normalizedReplyPayloads =
    replyNormalization.kind === "deliver" ? replyNormalization.payload : [];
  const canonicalReplyPayloads = projectOutboundPayloadPlanForDelivery(
    createOutboundPayloadPlan(normalizedReplyPayloads),
  );
  const shouldFilterDeliveredPayloads =
    deliver &&
    !deliveryStatus &&
    Boolean(deliveryTarget) &&
    !isInternalMessageChannel(deliveryChannel);
  const normalizeSentTexts = (sentTexts: readonly string[]) => {
    const outcome = normalizeReplyPayloads(
      sentTexts.map((text) => ({ text })),
      false,
    );
    return (outcome.kind === "deliver" ? outcome.payload : []).flatMap((payload) =>
      payload.text?.trim() ? [payload.text] : [],
    );
  };
  const filterDeliveredPayloads = async (
    replyPayloads: ReplyPayload[],
    normalizeMediaPaths?: (payload: ReplyPayload) => Promise<ReplyPayload>,
  ): Promise<ReplyPayload[]> => {
    if (!shouldFilterDeliveredPayloads || !deliveryTarget) {
      return replyPayloads;
    }
    const sentTexts = result.messagingToolSentTexts ?? [];
    const sentMediaUrls = result.messagingToolSentMediaUrls ?? [];
    // The message tool injects the run account after telemetry captures its
    // original args. Preserve that source route before falling back to default.
    const implicitToolAccountId = turnSourceAccountId ?? defaultAccountId;
    const sentTargets = (result.messagingToolSentTargets ?? []).flatMap((target) => {
      if (target.accountId || !resolvedAccountId) {
        return [target];
      }
      return implicitToolAccountId ? [{ ...target, accountId: implicitToolAccountId }] : [];
    });
    if (sentTexts.length === 0 && sentMediaUrls.length === 0 && sentTargets.length === 0) {
      return replyPayloads;
    }

    const decision = resolveMessagingToolPayloadDedupe({
      config: cfg,
      messageProvider: deliveryChannel,
      messagingToolSentTargets: sentTargets,
      originatingTo: deliveryTarget,
      // Command delivery projects payloads onto one batch route below, so
      // per-payload reply metadata does not change the destination here.
      originatingThreadId: resolvedThreadTarget ?? resolvedReplyToId ?? undefined,
      accountId: resolvedAccountId,
    });
    if (!decision.matchingRoute) {
      return replyPayloads;
    }
    const routeSentMediaUrls = decision.useGlobalSentMediaUrlEvidenceFallback
      ? sentMediaUrls
      : decision.routeSentMediaUrls;
    const rawRouteSentTexts = decision.useGlobalSentTextEvidenceFallback
      ? sentTexts
      : decision.routeSentTexts;
    const routeSentTexts = normalizeSentTexts(rawRouteSentTexts);
    const exactRouteSentTexts = new Set(routeSentTexts.map((text) => text.trim()).filter(Boolean));
    const normalizedSentMediaUrls = await normalizeSentMediaUrlsForDelivery({
      sentMediaUrls: routeSentMediaUrls,
      normalizeMediaPaths,
    });
    const mediaFiltered = filterMessagingToolMediaDuplicates({
      payloads: replyPayloads,
      sentMediaUrls: normalizedSentMediaUrls,
    });

    return mediaFiltered.flatMap((candidate) => {
      if (hasEnabledDeliveryOperation(candidate)) {
        return [candidate];
      }
      const effectiveCandidateText =
        formatBtwTextForExternalDelivery(candidate) ?? candidate.text ?? "";
      if (!exactRouteSentTexts.has(effectiveCandidateText.trim())) {
        return [candidate];
      }
      const withoutDuplicateText = copyReplyPayloadMetadata(candidate, {
        ...candidate,
        text: undefined,
      });
      return hasReplyPayloadContent(withoutDuplicateText, {
        trimText: true,
        extraContent: withoutDuplicateText.location != null,
      })
        ? [withoutDuplicateText]
        : [];
    });
  };
  // Remove exact raw media matches before blocked-path normalization can turn
  // a successful message-tool send into a false media failure warning.
  const rawFilteredReplyPayloads = await filterDeliveredPayloads(canonicalReplyPayloads);
  // Auto-reply-style media-path normalization must also run for the CLI
  // `--deliver` path. Without it, relative reply media paths reach the
  // outbound loader unresolved and `assertLocalMediaAllowed` fails with
  // "Local media path is not under an allowed directory". Mirrors the
  // normalizer wiring in `src/auto-reply/reply/agent-runner.ts`.
  const mediaNormalization: {
    payloads: ReplyPayload[];
    normalizeMediaPaths?: (payload: ReplyPayload) => Promise<ReplyPayload>;
  } = { payloads: rawFilteredReplyPayloads };
  if (
    deliver &&
    !deliveryStatus &&
    !isInternalMessageChannel(deliveryChannel) &&
    rawFilteredReplyPayloads.length > 0
  ) {
    const agentId =
      outboundSession?.agentId ??
      resolveSessionAgentId({ sessionKey: effectiveSessionKey, config: cfg });
    const workspaceDir = agentId ? resolveAgentWorkspaceDir(cfg, agentId) : undefined;
    if (workspaceDir) {
      const normalizeMediaPaths = createReplyMediaPathNormalizer({
        cfg,
        sessionKey: opts.runtimePolicySessionKey ?? effectiveSessionKey,
        agentId,
        workspaceDir,
        messageProvider: deliveryChannel,
        accountId: resolvedAccountId,
      });
      const normalizedMediaPayloads: ReplyPayload[] = [];
      for (const payload of rawFilteredReplyPayloads) {
        normalizedMediaPayloads.push(await normalizeMediaPaths(payload));
      }
      mediaNormalization.payloads = normalizedMediaPayloads;
      mediaNormalization.normalizeMediaPaths = normalizeMediaPaths;
    }
  }
  const mediaNormalizedReplyPayloads = await filterDeliveredPayloads(
    mediaNormalization.payloads,
    mediaNormalization.normalizeMediaPaths,
  );
  params.assertDeliveryCurrent?.();
  const outboundPayloadPlan = createOutboundPayloadPlan(mediaNormalizedReplyPayloads);
  const normalizedPayloads = projectOutboundPayloadPlanForJson(outboundPayloadPlan);
  // Only the terminal gets the filesystem path, never a delivered message or transcript.
  const localErrorText = new Map<string, string>();
  if (opts.local) {
    const errors = normalizedPayloads.filter((p) => p.isError && GATEWAY_LOG_ADVICE.test(p.text));
    if (errors.length) {
      const { level, file } = await getResolvedLoggerSettings();
      const hint =
        level === "silent"
          ? "File logging is off."
          : file
            ? terminalText`For details, open the local log: ${file}`
            : "The local log file is unavailable.";
      for (const payload of errors) {
        const text = payload.text.replace(GATEWAY_LOG_ADVICE, () => hint);
        localErrorText.set(payload.text, text);
        payload.text = text;
      }
    }
  }
  const completeDelivery = (
    status?: AgentCommandDeliveryStatus,
    deliverySucceeded?: boolean,
    strictFailure = false,
  ): AgentCommandDeliveryResult => {
    if (!opts.json && result.meta.requestShaping?.thinkingClamp) {
      runtime.log(result.meta.requestShaping.thinkingClamp);
    }
    const deliveryResult = buildDeliveryResult({
      payloads: normalizedPayloads,
      meta: publicRunMeta(result.meta),
      result: {
        ...result,
        messagingToolSourceReplyPayloads: result.messagingToolSourceReplyPayloads?.map(
          ({ terminalReply: _terminalReply, ...payload }) => payload,
        ),
        messagingToolSentTargets: result.messagingToolSentTargets?.map(
          ({ terminalReply: _terminalReply, ...target }) => target,
        ),
      },
      deliverySucceeded,
      deliveryStatus: status,
    });
    // A completed delivery's document is the CLI's to write, after the run's outcome is known.
    // A strict delivery failure throws instead, so its document is written here.
    if (opts.json && strictFailure) {
      writeRuntimeJson(runtime, formatAgentCommandJsonEnvelope(deliveryResult));
    }
    params.onDeliveryResult?.(
      deliveryResult,
      projectOutboundPayloadPlanForDelivery(outboundPayloadPlan),
    );
    return deliveryResult;
  };
  if (strictPreDeliveryError) {
    completeDelivery(deliveryStatus, undefined, true);
    throw toErrorObject(strictPreDeliveryError, "Non-Error thrown");
  }

  const deliveryPayloads = projectOutboundPayloadPlanForOutbound(outboundPayloadPlan);
  if (deliveryPayloads.length === 0) {
    deliveryStatus = deliveryRequested
      ? (deliveryStatus ??
        noVisiblePayloadStatus(
          replyNormalization.kind === "suppress" ? replyNormalization.reason : undefined,
        ))
      : undefined;
    return completeDelivery(deliveryStatus, deliveryStatus?.succeeded === true ? true : undefined);
  }

  let deliverySucceeded = false;
  const printPayload = (payload: NormalizedOutboundPayload) => {
    if (opts.json || isNestedAgentLane(opts.lane)) {
      return;
    }
    const text = localErrorText.get(payload.text);
    const output = formatOutboundPayloadLog(text ? { ...payload, text } : payload);
    if (!output) {
      return;
    }
    writeRuntimeStdout(runtime, output);
  };
  if (!deliver) {
    for (const payload of deliveryPayloads) {
      printPayload(payload);
    }
    // Retain the final in the transcript/result, but do not cross the transport
    // boundary. This receipt distinguishes policy suppression from an empty or
    // failed turn so completion owners do not generate another reply.
    return deliveryRequested && suppressAutomaticDelivery
      ? completeDelivery(
          {
            ...noVisiblePayloadStatus(),
            reason: "message_tool_only",
          },
          true,
        )
      : completeDelivery();
  }
  if (deliveryChannel && !isInternalMessageChannel(deliveryChannel)) {
    if (deliveryTarget && !deliveryStatus) {
      params.assertDeliveryCurrent?.();
      // The outbound projection contains transport data, not private payload metadata.
      const completion = resolvePendingFinalDeliveryCompletion(payloads);
      const assertPlatformSendCurrent = createAgentCommandDeliveryGuard(params, completion);
      const restartAbort = createRestartOnlyAbortSignal(opts.abortSignal);
      let send: DurableSendResult;
      try {
        send = await sendDurableMessageBatchCore({
          cfg,
          channel: deliveryChannel,
          to: deliveryTarget,
          accountId: resolvedAccountId,
          payloads: deliveryPayloads,
          ...(completion
            ? {
                deliveryCompletion: completion,
                deliveryIntentId: completion.deliveryId,
              }
            : {}),
          session: outboundSession,
          identity: resolveAgentOutboundIdentity(cfg, deliveryAgentId),
          replyPayloadSendingHook: {
            kind: "final",
            channel: deliveryChannel,
            ...(effectiveSessionKey ? { sessionKey: effectiveSessionKey } : {}),
            ...(opts.runId ? { runId: opts.runId } : {}),
            context: {
              channelId: deliveryChannel,
              ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
              conversationId: deliveryTarget,
              ...(effectiveSessionKey ? { sessionKey: effectiveSessionKey } : {}),
              ...(opts.runId ? { runId: opts.runId } : {}),
            },
          },
          replyToId: resolvedReplyToId ?? null,
          threadId: resolvedThreadTarget ?? null,
          bestEffort: bestEffortDeliver,
          durability: bestEffortDeliver ? "best_effort" : "required",
          signal: restartAbort.signal,
          onDeliveryIntent: restartAbort.dispose,
          onPlatformSendDispatch: assertPlatformSendCurrent.prepare,
          assertDirectAdapterHandoff: assertPlatformSendCurrent,
          onError: logDeliveryError,
          onPayload: printPayload,
          deps: createOutboundSendDeps(deps),
        });
      } finally {
        restartAbort.dispose();
        await assertPlatformSendCurrent.release();
      }
      if (restartAbort.signal?.aborted && send.status === "failed") {
        throw restartAbort.signal.reason;
      }
      deliveryStatus = deliveryStatusFromDurableSend(send);
      if (!bestEffortDeliver && (send.status === "failed" || send.status === "partial_failed")) {
        completeDelivery(deliveryStatus, false, true);
        throw send.error;
      }
      deliverySucceeded = send.status === "sent" || send.status === "suppressed";
    }
  }
  if (!deliveryStatus) {
    deliveryStatus = preDeliveryFailureStatus("no_delivery_target");
  }
  if (!deliverySucceeded && !opts.json && !deliveryLoggedError) {
    const message =
      `[delivery] delivery requested but not completed: ${deliveryStatus?.status ?? "unknown"} ` +
      `(reason=${deliveryStatus?.reason ?? "none"} session=${effectiveSessionKey ?? "unknown"} ` +
      `channel=${deliveryChannel ?? "none"} target=${deliveryTarget ?? "none"} ` +
      `payloads=${deliveryPayloads.length})`;
    runtime.error(message);
  }

  return completeDelivery(deliveryStatus, deliverySucceeded);
}
