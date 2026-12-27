import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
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

export function captureExecExitDelivery(
  target: SessionEventTarget,
  route: DeliveryContext | undefined,
  replyOnExit: boolean,
  internal: boolean,
): ExecExitDelivery | undefined {
  const visibility =
    target.deliver !== false ? "automatic" : target.privateParentCompletion ? "parent" : "private";
  if (!replyOnExit) {
    return visibility === "automatic" ? undefined : { visibility };
  }
  if (internal || target.execReportDisabled || visibility === "private") {
    return { visibility: "private" };
  }
  const original = target.deliveryContext;
  const routeKey = channelRouteDedupeKey(original);
  const reportRoute =
    original?.channel &&
    isDeliverableMessageChannel(original.channel) &&
    original.to?.trim() &&
    (!route || channelRouteDedupeKey(route) === routeKey)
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
  const report =
    marked &&
    exit &&
    !target.execReportDisabled &&
    options.deliver !== false &&
    (!restricted || parent) &&
    Boolean(saved.reportRoute) &&
    channelRouteDedupeKey(route) === saved.reportRoute &&
    channelRouteDedupeKey(target.deliveryContext) === saved.reportRoute;
  return { parent, restricted, marked, report };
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
  const route = deliveryContextFromSession(entry);
  const cfg = getSessionEventRuntimeConfig();
  return Boolean(
    route?.channel &&
    channelRouteDedupeKey(route) === key &&
    (await allowsExecReport(cfg, sessionKey, entry)),
  );
}
