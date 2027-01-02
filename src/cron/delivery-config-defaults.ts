import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import type {
  CronConfig,
  CronDefaultDeliveryDestinationConfig,
  CronFailureDestinationConfig,
} from "../config/types.cron.js";

export type CronDeliveryDefaultsScope = {
  cronConfig?: Pick<CronConfig, "delivery" | "failureAlert" | "agents" | "creators">;
  agentId?: string;
  creatorProfileId?: string;
};

function resolveCreatorCronDefaults(scope: CronDeliveryDefaultsScope | undefined) {
  const creators = scope?.cronConfig?.creators;
  const profileId = scope?.creatorProfileId?.trim();
  return creators && profileId && Object.hasOwn(creators, profileId)
    ? creators[profileId]
    : undefined;
}

function resolveAgentCronDefaults(scope: CronDeliveryDefaultsScope | undefined) {
  const agents = scope?.cronConfig?.agents;
  const agentId = scope?.agentId?.trim();
  if (!agents || !agentId) {
    return undefined;
  }
  const normalized = normalizeAgentId(agentId);
  for (const [key, value] of Object.entries(agents)) {
    if (normalizeAgentId(key) === normalized) {
      return value;
    }
  }
  return undefined;
}

export function resolveCronDefaultDeliveryDestination(
  scope: CronDeliveryDefaultsScope | undefined,
): CronDefaultDeliveryDestinationConfig | undefined {
  return (
    resolveCreatorCronDefaults(scope)?.delivery ??
    resolveAgentCronDefaults(scope)?.delivery ??
    scope?.cronConfig?.delivery
  );
}

export function resolveCronFailureAlertDefaults(
  scope: CronDeliveryDefaultsScope | undefined,
): CronConfig["failureAlert"] {
  const global = scope?.cronConfig?.failureAlert;
  const agentRoute: CronFailureDestinationConfig | undefined =
    resolveCreatorCronDefaults(scope)?.failureAlert ??
    resolveAgentCronDefaults(scope)?.failureAlert;
  if (!agentRoute) {
    return global;
  }
  return {
    ...global,
    mode: agentRoute.mode,
    channel: agentRoute.channel,
    to: agentRoute.to,
    threadId: agentRoute.threadId,
    accountId: agentRoute.accountId,
  };
}
