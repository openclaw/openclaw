import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { getLoadedChannelPluginForRead } from "../../channels/plugins/registry-loaded.js";
import { isSameSessionOccurrence } from "../../config/sessions/session-archive-undo.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { type ExecReplyOrigin, outboundRouteBinding } from "../../infra/outbound/route-binding.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import { isDashboardSessionKey } from "../../sessions/session-key-utils.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import {
  isDeliverableMessageChannel,
  isInternalMessageChannel,
} from "../../utils/message-channel.js";
import type {
  ExecExitDelivery,
  SessionEventOptions,
  SessionEventTarget,
} from "./session-event-contract.js";
import {
  allowsExecReport,
  getSessionEventRuntimeConfig,
  readSessionEventTargetEnvironment,
  readSessionEventTargetScheduledOrigin,
} from "./session-event-target.js";

export function readExecExitDelivery(value: unknown): ExecExitDelivery | undefined {
  if (value === undefined) {
    return undefined;
  }
  const record = asOptionalRecord(value);
  const visibility = record?.visibility;
  const reportRoute = record?.reportRoute;
  if (
    (visibility !== "automatic" && visibility !== "parent" && visibility !== "private") ||
    (reportRoute !== undefined && typeof reportRoute !== "string")
  ) {
    return { visibility: "private" };
  }
  return { visibility, reportRoute };
}

export function requestsExecReply(delivery: ExecExitDelivery | undefined): boolean {
  return delivery?.visibility === "automatic" || delivery?.reportRoute !== undefined;
}

function bindReportAccount(
  route: DeliveryContext | undefined,
  cfg?: OpenClawConfig,
): DeliveryContext | undefined {
  if (!route?.channel || !route.to?.trim() || !isDeliverableMessageChannel(route.channel)) {
    return undefined;
  }
  if (route.accountId?.trim()) {
    return route;
  }
  const plugin = getLoadedChannelPluginForRead(route.channel);
  const accountId =
    plugin &&
    resolveChannelDefaultAccountId({ plugin, cfg: cfg ?? getSessionEventRuntimeConfig() });
  return accountId?.trim() ? { ...route, accountId } : undefined;
}

export function captureExecExitDelivery(
  target: SessionEventTarget,
  route: DeliveryContext | undefined,
  replyOnExit: boolean,
  internal: boolean,
): ExecExitDelivery | undefined {
  const visibility =
    target.deliver !== false ? "automatic" : target.privateParentCompletion ? "parent" : "private";
  const ignored =
    !replyOnExit || readSessionEventTargetScheduledOrigin(target) || target.visibleWorker;
  if (visibility === "automatic") {
    const channel = route?.channel ?? target.deliveryContext?.channel;
    return ignored ||
      internal ||
      target.execReportDisabled ||
      isInternalMessageChannel(channel) ||
      (!channel && isDashboardSessionKey(target.sessionKey))
      ? undefined
      : { visibility };
  }
  if (ignored) {
    return { visibility };
  }
  if (internal || target.execReportDisabled || visibility === "private") {
    return { visibility: "private" };
  }
  const original = bindReportAccount(target.deliveryContext);
  const routeKey = outboundRouteBinding(getSessionEventRuntimeConfig(), original, "private-parent");
  const reportRoute =
    original &&
    (!route || channelRouteDedupeKey(bindReportAccount(route)) === channelRouteDedupeKey(original))
      ? routeKey
      : "";
  return { visibility, reportRoute };
}

export function resolveExecExitDelivery(
  options: SessionEventOptions,
  target: SessionEventTarget,
  route: DeliveryContext | undefined,
) {
  const saved = options.execDelivery;
  const exit =
    options.source === "exec" &&
    options.execResultStored !== undefined &&
    !options.mcpTask &&
    !options.scheduledAutomation &&
    !readSessionEventTargetScheduledOrigin(target);
  const parent =
    exit &&
    options.deliver !== false &&
    !target.execReportDisabled &&
    (target.deliver === false
      ? target.privateParentCompletion === true
      : saved?.visibility === "parent") &&
    saved?.visibility !== "private";
  const restricted =
    target.deliver === false || (saved !== undefined && saved.visibility !== "automatic");
  const marked = saved?.reportRoute !== undefined;
  const destination = marked ? bindReportAccount(route) : undefined;
  const report =
    marked &&
    parent &&
    Boolean(saved.reportRoute) &&
    destination !== undefined &&
    outboundRouteBinding(getSessionEventRuntimeConfig(), destination) === saved.reportRoute &&
    channelRouteDedupeKey(bindReportAccount(target.deliveryContext)) ===
      channelRouteDedupeKey(destination);
  const requested =
    report ||
    (exit &&
      saved?.visibility === "automatic" &&
      !restricted &&
      !target.execReportDisabled &&
      options.deliver !== false);
  return {
    parent,
    restricted,
    marked,
    report,
    requested,
    destination: report ? destination : undefined,
  };
}

export async function checkExecReportRoute(
  target: SessionEventTarget | ChatRef,
  key: string,
  assertCurrent: () => void,
  recovery?: { cfg: OpenClawConfig; env: NodeJS.ProcessEnv; origin: ExecReplyOrigin },
) {
  const { agentId, sessionKey, storePath } = target;
  if (!agentId || !sessionKey || !storePath) {
    return false;
  }
  const { readSessionEntryReadOnlyInWorker } =
    await import("../../config/sessions/session-entry-read-runtime.js");
  const entry = await readSessionEntryReadOnlyInWorker(
    {
      agentId,
      sessionKey,
      storePath,
      env: "generation" in target ? readSessionEventTargetEnvironment(target) : recovery?.env,
    },
    assertCurrent,
  );
  if (recovery && (!entry || !isSameSessionOccurrence(recovery.origin, entry))) {
    return false;
  }
  const cfg = recovery?.cfg ?? getSessionEventRuntimeConfig();
  const route = bindReportAccount(deliveryContextFromSession(entry), cfg);
  if (
    !route?.channel ||
    !route.accountId ||
    !(await allowsExecReport(cfg, agentId, sessionKey, entry, true).catch((error: unknown) => {
      if (recovery) {
        throw error;
      }
      return false;
    }))
  ) {
    return false;
  }
  const plugin = getLoadedChannelPluginForRead(route.channel);
  if (!plugin) {
    return false;
  }
  const [{ validateExplicitMessageAccountSelection }, { MessageActionDeniedError }] =
    await Promise.all([
      import("../../infra/outbound/message-account-selection.js"),
      import("../../infra/outbound/message-action-denial.js"),
    ]);
  const verified = await validateExplicitMessageAccountSelection({
    cfg,
    plugin,
    channel: route.channel,
    accountId: route.accountId,
  }).catch((error: unknown) => {
    if (recovery && !(error instanceof MessageActionDeniedError)) {
      throw error;
    }
    return undefined;
  });
  assertCurrent();
  return Boolean(
    verified &&
    (recovery || cfg === getSessionEventRuntimeConfig()) &&
    outboundRouteBinding(cfg, route, recovery ? "recovery" : undefined) === key,
  );
}
