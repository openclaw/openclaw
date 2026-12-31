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
  const reportRoute = record?.reportRoute;
  return record?.visibility === "parent" &&
    (reportRoute === undefined || typeof reportRoute === "string")
    ? { visibility: "parent", reportRoute }
    : { visibility: "private" };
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
  const channel = asOptionalRecord(getSessionEventRuntimeConfig().channels?.[route.channel]);
  const account = resolveChannelAccountKey(
    asOptionalRecord(channel?.accounts),
    route.accountId,
    route.channel,
  );
  return JSON.stringify([channelRouteDedupeKey(route), account]);
}

export function captureExecExitDelivery(
  target: SessionEventTarget,
  route: DeliveryContext | undefined,
  replyOnExit: boolean,
  internal: boolean,
): ExecExitDelivery | undefined {
  if (target.deliver !== false) {
    return undefined;
  }
  if (internal || !target.privateParentCompletion) {
    return { visibility: "private" };
  }
  if (!replyOnExit || readSessionEventTargetScheduledOrigin(target)) {
    return { visibility: "parent" };
  }
  const original = reportRouteKey(bindReportAccount(target.deliveryContext));
  return {
    visibility: "parent",
    reportRoute: !route || reportRouteKey(bindReportAccount(route)) === original ? original : "",
  };
}

export function resolveExecExitDelivery(
  options: SessionEventOptions,
  target: SessionEventTarget,
  route: DeliveryContext | undefined,
) {
  const saved = options.execDelivery;
  const parent =
    options.source === "exec" &&
    options.execResultStored !== undefined &&
    !options.mcpTask &&
    !options.scheduledAutomation &&
    !readSessionEventTargetScheduledOrigin(target) &&
    options.deliver !== false &&
    (target.deliver === false
      ? target.privateParentCompletion === true
      : saved?.visibility === "parent") &&
    saved?.visibility !== "private";
  const marked = saved?.reportRoute !== undefined;
  const destination = marked && parent && saved.reportRoute ? bindReportAccount(route) : undefined;
  const report =
    destination !== undefined &&
    reportRouteKey(destination) === saved?.reportRoute &&
    reportRouteKey(bindReportAccount(target.deliveryContext)) === saved.reportRoute;
  // A private final need not be eligible for a report (for example, a Control UI chat).
  const restricted = target.deliver === false || saved !== undefined;
  const privateExit =
    options.source === "exec" && options.execResultStored !== undefined && restricted;
  const privateExecWake: "withheld" | "unmarked" | undefined =
    marked && !report ? "withheld" : privateExit && !marked ? "unmarked" : undefined;
  return {
    privateExecWake,
    parent,
    restricted,
    marked,
    report,
    destination: report ? destination : undefined,
  };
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
    { agentId, sessionKey, storePath, env: readSessionEventTargetEnvironment(target) },
    assertCurrent,
  );
  const cfg = getSessionEventRuntimeConfig();
  const route = bindReportAccount(deliveryContextFromSession(entry));
  const plugin = route?.channel && getLoadedChannelPluginForRead(route.channel);
  if (
    !route?.channel ||
    !route.accountId ||
    !plugin ||
    reportRouteKey(route) !== key ||
    !(await allowsExecReport(cfg, agentId, sessionKey, entry))
  ) {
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
  return Boolean(verified) && cfg === getSessionEventRuntimeConfig();
}
