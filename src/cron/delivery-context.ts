import { requesterCreatorProfileId, type RequesterOrigin } from "../agents/requester-origin.js";
import { extractDeliveryInfo } from "../config/sessions/delivery-info.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readAgentDatabaseAdmissionRefusal } from "../state/agent-database-admission.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import {
  normalizeDeliveryContext,
  type DeliveryContext,
} from "../utils/delivery-context.shared.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isInternalNonDeliveryChannel,
} from "../utils/message-channel-constants.js";
import {
  cronDeliveryUsesDefaultDestination,
  resolveCronDefaultDeliveryDestination,
} from "./delivery-defaults.js";
import { readCronDeliveryTargetContexts } from "./isolated-agent/delivery-target-context.js";
import type { CronDelivery, CronMessageChannel } from "./types.js";

function isInternalDeliveryContext(context?: DeliveryContext): boolean {
  const channel = context?.channel?.trim().toLowerCase();
  return Boolean(
    channel && (channel === INTERNAL_MESSAGE_CHANNEL || isInternalNonDeliveryChannel(channel)),
  );
}

function cronDeliveryFromContext(context?: DeliveryContext): CronDelivery | null {
  const normalized = normalizeDeliveryContext(context);
  if (!normalized?.to) {
    return null;
  }
  if (isInternalDeliveryContext(normalized)) {
    return null;
  }
  const delivery: CronDelivery = {
    mode: "announce",
    to: normalized.to,
  };
  if (normalized.channel) {
    delivery.channel = normalized.channel as CronMessageChannel;
  }
  if (normalized.accountId) {
    delivery.accountId = normalized.accountId;
  }
  if (normalized.threadId != null) {
    delivery.threadId = normalized.threadId;
  }
  return delivery;
}

export async function resolveCronStoredDeliveryContext(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
  fallbackToMain?: true;
}): Promise<(DeliveryContext & { usedSharedMainFallback?: boolean }) | undefined> {
  const sessionKey = params.sessionKey?.trim();
  if (params.fallbackToMain) {
    const { agentId, cfg } = params;
    if (!agentId || readAgentDatabaseAdmissionRefusal(agentId)) {
      return undefined;
    }
    try {
      const [result] = await readCronDeliveryTargetContexts(cfg, [{ agentId, sessionKey }]);
      if (!result?.ok) {
        return undefined;
      }
      const context = deliveryContextFromSession(result.value.main);
      return context
        ? { ...context, usedSharedMainFallback: result.value.usedSharedMainFallback }
        : undefined;
    } catch {
      return undefined;
    }
  }
  if (!sessionKey) {
    return undefined;
  }
  const { deliveryContext, threadId } = await extractDeliveryInfo(sessionKey, {
    cfg: params.cfg,
    agentId: params.agentId,
  });
  if (deliveryContext && threadId) {
    return { ...deliveryContext, threadId };
  }
  return deliveryContext;
}

export async function resolveCronCreationDelivery(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  job?: { agentId?: unknown; delivery?: Record<string, unknown> };
  requesterOrigin?: RequesterOrigin;
  currentDeliveryContext?: DeliveryContext;
  agentSessionKey?: string;
}): Promise<CronDelivery | null> {
  const jobAgentId = typeof params.job?.agentId === "string" ? params.job.agentId.trim() : "";
  if (
    cronDeliveryUsesDefaultDestination({ delivery: params.job?.delivery }, "announce") &&
    resolveCronDefaultDeliveryDestination({
      cronConfig: params.cfg.cron,
      agentId: jobAgentId || params.agentId,
      creatorProfileId: requesterCreatorProfileId(params.requesterOrigin),
    })
  ) {
    return null;
  }
  if (isInternalDeliveryContext(params.currentDeliveryContext)) {
    return null;
  }
  return (
    cronDeliveryFromContext(params.currentDeliveryContext) ??
    cronDeliveryFromContext(
      await resolveCronStoredDeliveryContext({
        cfg: params.cfg,
        agentId: params.agentId,
        sessionKey: params.agentSessionKey,
      }),
    )
  );
}
