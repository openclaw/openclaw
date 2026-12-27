import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { getLoadedChannelPluginForRead } from "../../channels/plugins/registry-loaded.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
import { resolveChannelAccountKey } from "../../routing/account-lookup.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { isDeliverableMessageChannel } from "../../utils/message-channel.js";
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

function bindReportAccount(route: DeliveryContext | undefined): DeliveryContext | undefined {
  if (!route?.channel || !route.to?.trim() || !isDeliverableMessageChannel(route.channel)) {
    return undefined;
  }
  if (route.accountId?.trim()) {
    return route;
  }
  const plugin = getLoadedChannelPluginForRead(route.channel);
  const accountId =
    plugin && resolveChannelDefaultAccountId({ plugin, cfg: getSessionEventRuntimeConfig() });
  return accountId?.trim() ? { ...route, accountId } : undefined;
}

function reportRouteKey(route: DeliveryContext | undefined): string {
  if (!route?.channel || !route.accountId) {
    return "";
  }
  const cfg = getSessionEventRuntimeConfig();
  const channel = asOptionalRecord(cfg.channels?.[route.channel]);
  const sender = resolveChannelAccountKey(
    asOptionalRecord(channel?.accounts),
    route.accountId,
    route.channel,
  );
  const adapter = getLoadedChannelPluginForRead(route.channel)?.config;
  const binding = [channelRouteDedupeKey(route), sender];
  if (adapter?.resolveOutboundSenderId) {
    try {
      const id = adapter.resolveOutboundSenderId(cfg, route.accountId);
      if (!id) {
        return "";
      }
      binding.push(id);
    } catch {
      return "";
    }
  }
  return JSON.stringify(binding);
}

export function captureExecExitDelivery(
  target: SessionEventTarget,
  route: DeliveryContext | undefined,
  replyOnExit: boolean,
  internal: boolean,
): ExecExitDelivery | undefined {
  const visibility =
    target.deliver !== false ? "automatic" : target.privateParentCompletion ? "parent" : "private";
  if (!replyOnExit || readSessionEventTargetScheduledOrigin(target)) {
    return visibility === "automatic" ? undefined : { visibility };
  }
  if (internal || target.execReportDisabled || visibility === "private") {
    return { visibility: "private" };
  }
  const original = bindReportAccount(target.deliveryContext);
  const routeKey = reportRouteKey(original);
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
    exit &&
    !target.execReportDisabled &&
    options.deliver !== false &&
    (!restricted || parent) &&
    Boolean(saved.reportRoute) &&
    destination !== undefined &&
    reportRouteKey(destination) === saved.reportRoute &&
    channelRouteDedupeKey(bindReportAccount(target.deliveryContext)) ===
      channelRouteDedupeKey(destination);
  return { parent, restricted, marked, report, destination: report ? destination : undefined };
}

export async function checkExecReportRoute(
  target: SessionEventTarget,
  key: string,
  assertCurrent: () => void,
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
      env: readSessionEventTargetEnvironment(target),
    },
    assertCurrent,
  );
  const route = bindReportAccount(deliveryContextFromSession(entry));
  const cfg = getSessionEventRuntimeConfig();
  if (
    !route?.channel ||
    !route.accountId ||
    reportRouteKey(route) !== key ||
    !(await allowsExecReport(cfg, sessionKey, entry))
  ) {
    return false;
  }
  const plugin = getLoadedChannelPluginForRead(route.channel);
  if (!plugin) {
    return false;
  }
  const { validateExplicitMessageAccountSelection } =
    await import("../../infra/outbound/message-account-selection.js");
  const verified = await validateExplicitMessageAccountSelection({
    cfg,
    plugin,
    channel: route.channel,
    accountId: route.accountId,
  }).catch(() => undefined);
  assertCurrent();
  return Boolean(verified && cfg === getSessionEventRuntimeConfig());
}
