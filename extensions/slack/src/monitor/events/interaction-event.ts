import { isDeepStrictEqual } from "node:util";
import type { PluginRuntime } from "openclaw/plugin-sdk/channel-core";
import { isAcpSessionKey, normalizeAccountId } from "openclaw/plugin-sdk/routing";
import type { ChannelInteractionBindingV1 } from "openclaw/plugin-sdk/session-binding-runtime";
import { normalizeSessionKeyForComparison } from "openclaw/plugin-sdk/session-key-runtime";
import { asOptionalObjectRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  listSlackAccountIds,
  resolveSlackAccount,
  resolveSlackOperationToken,
  type ResolvedSlackAccount,
} from "../../accounts.js";
import { resolveSlackGroupToolSenderKeys } from "../../group-policy.js";
import { getSlackRuntime } from "../../runtime.js";
import { truncateSlackText } from "../../truncate.js";
import {
  authorizeSlackSystemEventSender,
  resolveSlackCommandIngress,
  resolveSlackEffectiveAllowFrom,
} from "../auth.js";
import { resolveSlackChatType } from "../channel-type.js";
import type { SlackMonitorContext } from "../context.js";
import { resolveSlackDeferredActionTarget } from "../deferred-action-routing.js";
import type { SlackEventScope } from "../event-scope.js";
import type { SlackThreadBinding } from "../system-event-session.js";

const SLACK_INTERACTION_EVENT_PREFIX = "Slack interaction: ";
const REDACTED_INTERACTION_VALUE = "[redacted]";
const SLACK_INTERACTION_EVENT_MAX_CHARS = 2400;
const SLACK_INTERACTION_STRING_MAX_CHARS = 160;
const SLACK_INTERACTION_ARRAY_MAX_ITEMS = 64;
const SLACK_INTERACTION_COMPACT_INPUTS_MAX_ITEMS = 3;
const SLACK_INTERACTION_REDACTED_KEYS = new Set([
  "triggerId",
  "responseUrl",
  "workflowTriggerUrl",
  "privateMetadata",
  "viewHash",
]);

function sanitizeSlackInteractionPayloadValue(value: unknown, key?: string): unknown {
  if (value === undefined) {
    return undefined;
  }
  if (key && SLACK_INTERACTION_REDACTED_KEYS.has(key)) {
    if (typeof value !== "string" || value.trim().length === 0) {
      return undefined;
    }
    return REDACTED_INTERACTION_VALUE;
  }
  if (typeof value === "string") {
    return truncateSlackText(value, SLACK_INTERACTION_STRING_MAX_CHARS);
  }
  if (Array.isArray(value)) {
    const sanitized = value
      .slice(0, SLACK_INTERACTION_ARRAY_MAX_ITEMS)
      .map((entry) => sanitizeSlackInteractionPayloadValue(entry))
      .filter((entry) => entry !== undefined);
    if (value.length > SLACK_INTERACTION_ARRAY_MAX_ITEMS) {
      sanitized.push(`…+${value.length - SLACK_INTERACTION_ARRAY_MAX_ITEMS} more`);
    }
    return sanitized;
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const output: Record<string, unknown> = {};
  for (const [entryKey, entryValue] of Object.entries(value)) {
    const sanitized = sanitizeSlackInteractionPayloadValue(entryValue, entryKey);
    if (sanitized === undefined) {
      continue;
    }
    if (typeof sanitized === "string" && sanitized.length === 0) {
      continue;
    }
    if (Array.isArray(sanitized) && sanitized.length === 0) {
      continue;
    }
    output[entryKey] = sanitized;
  }
  return output;
}

function buildCompactSlackInteractionPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const rawInputs = Array.isArray(payload.inputs) ? payload.inputs : [];
  const compactInputs = rawInputs
    .slice(0, SLACK_INTERACTION_COMPACT_INPUTS_MAX_ITEMS)
    .flatMap((entry) => {
      const typed = asOptionalObjectRecord(entry);
      if (!typed) {
        return [];
      }
      return [
        {
          actionId: typed.actionId,
          blockId: typed.blockId,
          actionType: typed.actionType,
          inputKind: typed.inputKind,
          selectedValues: typed.selectedValues,
          selectedLabels: typed.selectedLabels,
          inputValue: typed.inputValue,
          inputNumber: typed.inputNumber,
          selectedDate: typed.selectedDate,
          selectedTime: typed.selectedTime,
          selectedDateTime: typed.selectedDateTime,
          richTextPreview: typed.richTextPreview,
        },
      ];
    });

  return {
    interactionType: payload.interactionType,
    actionId: payload.actionId,
    callbackId: payload.callbackId,
    actionType: payload.actionType,
    actionTs: payload.actionTs,
    userId: payload.userId,
    teamId: payload.teamId,
    channelId: payload.channelId ?? payload.routedChannelId,
    messageTs: payload.messageTs,
    threadTs: payload.threadTs,
    messageUserId: payload.messageUserId,
    messageText: payload.messageText,
    viewId: payload.viewId,
    isCleared: payload.isCleared,
    selectedValues: payload.selectedValues,
    selectedLabels: payload.selectedLabels,
    selectedDate: payload.selectedDate,
    selectedTime: payload.selectedTime,
    selectedDateTime: payload.selectedDateTime,
    workflowId: payload.workflowId,
    routedChannelType: payload.routedChannelType,
    pluginHandled: payload.pluginHandled,
    pluginNamespace: payload.pluginNamespace,
    pluginDuplicate: payload.pluginDuplicate,
    pluginSystemEvent: payload.pluginSystemEvent,
    inputs: compactInputs.length > 0 ? compactInputs : undefined,
    inputsOmitted:
      rawInputs.length > SLACK_INTERACTION_COMPACT_INPUTS_MAX_ITEMS
        ? rawInputs.length - SLACK_INTERACTION_COMPACT_INPUTS_MAX_ITEMS
        : undefined,
    payloadTruncated: true,
  };
}

function formatSlackInteractionSystemEvent(payload: Record<string, unknown>): string {
  const toEventText = (value: Record<string, unknown>): string =>
    `${SLACK_INTERACTION_EVENT_PREFIX}${JSON.stringify(value)}`;

  const sanitizedPayload =
    // SAFETY: All event callers supply object literals; sanitizing their fields returns a record.
    (sanitizeSlackInteractionPayloadValue(payload) as Record<string, unknown> | undefined) ?? {};
  let eventText = toEventText(sanitizedPayload);
  if (eventText.length <= SLACK_INTERACTION_EVENT_MAX_CHARS) {
    return eventText;
  }

  const compactPayload = sanitizeSlackInteractionPayloadValue(
    buildCompactSlackInteractionPayload(sanitizedPayload),
    // SAFETY: The compact builder returns an object literal, so the sanitizer returns a record.
  ) as Record<string, unknown>;
  eventText = toEventText(compactPayload);
  if (eventText.length <= SLACK_INTERACTION_EVENT_MAX_CHARS) {
    return eventText;
  }

  return toEventText({
    interactionType: sanitizedPayload.interactionType,
    actionId: sanitizedPayload.actionId ?? "unknown",
    userId: sanitizedPayload.userId,
    channelId: sanitizedPayload.channelId ?? sanitizedPayload.routedChannelId,
    payloadTruncated: true,
  });
}

type SessionEventOptions = Parameters<PluginRuntime["system"]["enqueueSessionEvent"]>[1];
type Interaction = Parameters<ChannelInteractionBindingV1["captureChannelInteractionTargetV1"]>[2];
type ReportRefusal = () => Promise<void>;
export type SlackInteractionEventRoute = {
  target: Pick<SessionEventOptions, "agentId" | "sessionKey"> &
    Required<Pick<SessionEventOptions, "expectedTarget" | "deliveryContext">>;
  onNotStarted: ReportRefusal;
};

function interactionInstallation(account: ResolvedSlackAccount) {
  const mode = account.config.mode ?? "socket";
  return {
    identity: account.identity,
    bot: account.identity === "bot" ? account.botToken : undefined,
    read: resolveSlackOperationToken(account, "read"),
    write: resolveSlackOperationToken(account, "write"),
    mode,
    transport:
      mode === "http"
        ? account.config.signingSecret
        : mode === "relay"
          ? account.config.relay
          : account.appToken,
  };
}

export function bindSlackInteractionCapture(ctx: SlackMonitorContext) {
  const runtime = getSlackRuntime();
  const system: PluginRuntime["system"] & Partial<ChannelInteractionBindingV1> = runtime.system;
  const capture = system?.captureChannelInteractionTargetV1;
  const canReport = system?.canReportChannelInteractionRefusalV1;
  const captureRoute = captureSlackInteractionEventRoute.bind(
    undefined,
    capture ? { runtime, capture, canReport } : undefined,
    bindSlackInteractionPolicyReader(ctx),
  );
  return {
    captureRoute,
    canUseRoomFallback: (bindingPluginId: string) => {
      try {
        if (capture && canReport?.({})) {
          return canReport({ bindingPluginId });
        }
      } catch {
        ctx.runtime.log?.("slack:interaction could not confirm the current room owner");
      }
      return undefined;
    },
  };
}

export type SlackInteractionCapture = ReturnType<
  typeof bindSlackInteractionCapture
>["captureRoute"];

export async function resolveSlackInteractionDestination(
  ctx: SlackMonitorContext,
  auth: Extract<Awaited<ReturnType<typeof authorizeSlackSystemEventSender>>, { allowed: true }>,
  event: Omit<Parameters<SlackMonitorContext["resolveSlackSystemEventRoute"]>[0], "channelType">,
  expectedThread?: SlackThreadBinding,
) {
  if (auth.missingProfileScope && event.interaction === "capture") {
    return undefined;
  }
  try {
    const { agentId, sessionKey, bindingPluginId, threadBinding } =
      await ctx.resolveSlackSystemEventRoute({
        ...event,
        channelType: auth.channelType,
      });
    if (expectedThread && !isDeepStrictEqual(expectedThread, threadBinding)) {
      return undefined;
    }
    return { agentId, sessionKey, bindingPluginId, auth, expectedThread };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "AGENT_SELECTION_REQUIRED") {
      return "unassigned" as const;
    }
    ctx.runtime.log?.("slack:interaction could not confirm the current conversation binding");
    return undefined;
  }
}

function bindSlackInteractionPolicyReader(ctx: SlackMonitorContext) {
  const { accountId, readRuntimeContext } = ctx;
  const installation = interactionInstallation(resolveSlackAccount({ cfg: ctx.cfg, accountId }));
  return async (identity: SlackMonitorContext["installationIdentity"]) => {
    if (!ctx.isInstallationCurrent()) {
      return undefined;
    }
    const current = await readRuntimeContext();
    if (
      current.accountId !== accountId ||
      current.installationIdentity !== identity ||
      !listSlackAccountIds(current.cfg).some((id) => normalizeAccountId(id) === accountId)
    ) {
      return undefined;
    }
    const account = resolveSlackAccount({ cfg: current.cfg, accountId });
    if (!account.enabled || !isDeepStrictEqual(installation, interactionInstallation(account))) {
      return undefined;
    }
    return current;
  };
}

async function captureSlackInteractionEventRoute(
  binding:
    | {
        runtime: PluginRuntime;
        capture: ChannelInteractionBindingV1["captureChannelInteractionTargetV1"];
        canReport: ChannelInteractionBindingV1["canReportChannelInteractionRefusalV1"] | undefined;
      }
    | undefined,
  readCurrent: ReturnType<typeof bindSlackInteractionPolicyReader>,
  route: Awaited<ReturnType<typeof resolveSlackInteractionDestination>>,
  source: {
    ctx: SlackMonitorContext;
    eventScope?: SlackEventScope;
    senderId: string;
    senderAuthentication: "verified" | "asserted";
    sessionOnly?: boolean;
    hasPrivateResponse?: boolean;
    onNotStarted?: ReportRefusal;
    deferCaptureRefusal?: (report: ReportRefusal) => void;
    channelId?: string;
    threadTs?: string;
  },
): Promise<SlackInteractionEventRoute | undefined> {
  if (!route || route === "unassigned") {
    return undefined;
  }
  const { ctx, eventScope, senderId, threadTs, channelId } = source;
  const { senderName, channelType, channelName, missingProfileScope } = route.auth;
  const { agentId, sessionKey } = route;
  const resolvedKey = normalizeSessionKeyForComparison(sessionKey);
  const { accountId, installationIdentity } = ctx;
  const teamId = eventScope?.teamId ?? ctx.teamId;
  const kind = channelType === "im" ? "user" : "channel";
  const id = source.sessionOnly ? undefined : kind === "user" ? senderId : channelId;
  const to = id ? resolveSlackDeferredActionTarget({ eventScope, kind, id }).target : undefined;
  const ingressChannelType = channelType ?? "channel";
  const chatType = resolveSlackChatType(ingressChannelType);
  const conversationId = channelId ?? senderId;
  let profileRefusal: "missing-profile-scope" | "denied" | undefined = missingProfileScope
    ? "missing-profile-scope"
    : undefined;
  const checkAccess = async (
    refreshSender: true | "missing-profile-scope",
  ): ReturnType<Interaction["reauthorize"]> => {
    const current = await readCurrent(installationIdentity);
    if (!current) {
      return false;
    }
    const auth = await authorizeSlackSystemEventSender({
      ctx: current,
      eventScope,
      senderId,
      channelId,
      channelType,
      expectedSenderId: senderId,
      interactiveEvent: true,
      refreshSender,
    });
    if (!auth.allowed) {
      if (auth.reason === "missing-profile-scope") {
        profileRefusal = auth.reason;
      } else if (auth.reason === "sender-lookup-failed" || auth.reason === "inactive-sender") {
        profileRefusal = "denied";
      }
      return false;
    }
    if (
      auth.channelType !== channelType ||
      (current.allowNameMatching && auth.channelName !== channelName)
    ) {
      return false;
    }
    const destination = await current.resolveSlackSystemEventRoute({
      channelId,
      channelType,
      senderId,
      threadTs,
      eventScope,
      interaction: "revalidate",
    });
    if (
      destination.agentId !== agentId ||
      normalizeSessionKeyForComparison(destination.sessionKey) !== resolvedKey ||
      (route.expectedThread &&
        !isDeepStrictEqual(route.expectedThread, destination.threadBinding)) ||
      !ctx.isInstallationCurrent() ||
      !current.isRuntimePolicyCurrent()
    ) {
      return false;
    }
    const bindingPluginId = destination.bindingPluginId;
    if (auth.profileUnavailable) {
      return {
        bindingPluginId,
        unavailableProfile: {
          conversationSenderKeys:
            chatType === "direct"
              ? []
              : resolveSlackGroupToolSenderKeys({
                  cfg: current.cfg,
                  accountId,
                  sessionKey,
                  groupId: conversationId,
                  groupSpace: teamId,
                  groupChannel: channelName,
                }),
        },
      };
    }
    return { senderName: auth.senderName, bindingPluginId };
  };
  const reauthorize: Interaction["reauthorize"] = async () => !profileRefusal && checkAccess(true);
  const notify = source.onNotStarted;
  const reportRefusal = async (requireProfile = false) => {
    if (!notify) {
      return;
    }
    try {
      let current = await reauthorize();
      if (
        !current &&
        profileRefusal === "missing-profile-scope" &&
        source.senderAuthentication === "verified" &&
        source.hasPrivateResponse &&
        binding?.canReport
      ) {
        current = await checkAccess(profileRefusal);
      }
      if (
        !current ||
        current.bindingPluginId !== route.bindingPluginId ||
        (requireProfile && current.unavailableProfile)
      ) {
        return;
      }
      const { bindingPluginId } = current;
      if (binding?.canReport ? binding.canReport({ bindingPluginId }) : !bindingPluginId) {
        await notify();
      }
    } catch {
      ctx.runtime.log?.("slack:interaction could not report follow-up status");
    }
  };
  const reportCaptureRefusal = async () => {
    if (!source.deferCaptureRefusal) {
      await reportRefusal();
    } else if (source.senderAuthentication === "verified") {
      source.deferCaptureRefusal(() => reportRefusal(true));
    }
  };
  if (missingProfileScope) {
    if (source.senderAuthentication === "verified") {
      await reportCaptureRefusal();
    }
    return undefined;
  }
  try {
    if (isAcpSessionKey(sessionKey)) {
      throw new Error("Cannot start an ACP turn. Send a message in the conversation instead.");
    }
    if (!binding) {
      throw new Error(
        "Only a registered Slack channel can capture interaction follow-ups. Check that the bundled or trusted official Slack plugin is active.",
      );
    }
    const channelIngress = await resolveSlackCommandIngress({
      ctx,
      senderId,
      senderName,
      teamId,
      senderAuthentication: source.senderAuthentication,
      channelId: conversationId,
      channelType: ingressChannelType,
      threadId: threadTs,
      eventKind: "button",
      ownerAllowFromLower: await resolveSlackEffectiveAllowFrom(ctx, {
        eventScope,
        includePairingStore: chatType === "direct",
      }),
      allowTextCommands: false,
      hasControlCommand: false,
      contextBinding: {
        agentId,
        sessionKey,
        nativeChannelId: channelId,
        inboundEventKind: "user_request",
      },
    });
    const context = binding.runtime.channel.inbound.buildContext({
      channelIngress,
      channel: "slack",
      accountId,
      from: chatType === "direct" ? `slack:${senderId}` : `slack:${chatType}:${channelId}`,
      sender: { id: senderId, name: senderName },
      conversation: {
        kind: chatType,
        id: conversationId,
        nativeChannelId: channelId,
        spaceId: teamId,
        threadId: threadTs,
        label: channelName,
      },
      route: { agentId, routeSessionKey: sessionKey },
      reply: { to: to ?? "" },
      message: { rawBody: "" },
    });
    const expectedTarget = await binding.capture(agentId, sessionKey, {
      context,
      bindingPluginId: route.bindingPluginId,
      reauthorize,
    });
    return {
      target: {
        agentId,
        sessionKey,
        expectedTarget,
        deliveryContext: { channel: "slack", accountId, to, threadId: threadTs },
      },
      onNotStarted: reportRefusal,
    };
  } catch (error) {
    ctx.runtime.log?.(`slack:interaction follow-up capture refused: ${String(error)}`);
    await reportCaptureRefusal();
    return undefined;
  }
}

export async function enqueueSlackInteractionEvent(
  payload: Record<string, unknown> | string,
  route: SlackInteractionEventRoute,
  contextKey: string,
  log?: (message: string) => void,
  onNotStarted?: ReportRefusal,
): Promise<boolean> {
  let receipt: ReturnType<PluginRuntime["system"]["enqueueSessionEvent"]> | undefined;
  try {
    receipt = getSlackRuntime().system.enqueueSessionEvent(
      typeof payload === "string" ? payload : formatSlackInteractionSystemEvent(payload),
      {
        contextKey,
        createIfMissing: true,
        ...route.target,
      },
    );
    const accepted = await receipt.accepted;
    if (!accepted.ok) {
      log?.(`slack:interaction follow-up refused: ${accepted.error}`);
    }
    void receipt.settled
      .then(async (outcome) => {
        if (accepted.ok && outcome.status !== "completed") {
          log?.(`slack:interaction follow-up ${outcome.status}: ${outcome.error ?? "cancelled"}`);
        }
        if (
          outcome.status === "failed" &&
          !outcome.executionStarted &&
          !outcome.delivered &&
          !outcome.deliveryAttempted &&
          !outcome.deliveryAmbiguous &&
          !outcome.previouslyCommitted &&
          !outcome.conversationResultCommitted
        ) {
          await onNotStarted?.();
        }
      })
      .catch(() => {
        log?.("slack:interaction could not report follow-up status");
      });
    return accepted.ok;
  } catch (error) {
    log?.(`slack:interaction follow-up refused: ${String(error)}`);
    if (!receipt && error instanceof Error && error.name === "SystemEventQueueFullError") {
      await onNotStarted?.().catch(() => {
        log?.("slack:interaction could not report follow-up status");
      });
    }
    return false;
  }
}
