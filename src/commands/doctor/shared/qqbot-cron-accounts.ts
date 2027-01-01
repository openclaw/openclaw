import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { tryResolveAmbientOwnerAgentId } from "../../../agents/agent-scope-config.js";
import { getRecord } from "../../../config/legacy.shared.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { tryResolveCronJobEffectiveAgentId } from "../../../cron/agent-id.js";
import { readCronDeliveryTargetContexts } from "../../../cron/isolated-agent/delivery-target-context.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { resolveTargetPrefixedChannel } from "../../../infra/outbound/channel-target-prefix.js";
import { resolveSessionDeliveryTarget } from "../../../infra/outbound/targets-session.js";
import type { PluginDoctorCronChange } from "../../../plugins/doctor-contract-module.js";
import { resolveFirstBoundAccountId } from "../../../routing/bound-account-read.js";
import { getOpenClawDatabaseMaintenanceScope } from "../../../state/openclaw-state-db-async-lifecycle.js";
import { resolveOpenClawStateSqlitePath } from "../../../state/openclaw-state-db.paths.js";
import { inspectCronJobsForDoctor, repairCronJobsForDoctor } from "../cron/store-repair.js";

function usesDefaultAccount(
  route: Record<string, unknown> | null,
  primary: Record<string, unknown> | null,
): route is Record<string, unknown> {
  const to = normalizeOptionalString(route?.to);
  const channel = normalizeOptionalString(route?.channel) ?? resolveTargetPrefixedChannel(to);
  const inheritsAccount = primary?.accountId && normalizeOptionalString(primary.to) === to;
  return Boolean(
    to && channel === "qqbot" && route?.mode !== "webhook" && !route?.accountId && !inheritsAccount,
  );
}

export async function repairQQBotCronAccounts(params: {
  cfg: OpenClawConfig;
  accountId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ changes: string[]; warnings: string[] }> {
  const { cfg, accountId } = params;
  const env = params.env ?? process.env;
  try {
    const inventory = await inspectCronJobsForDoctor({ env });
    const requested: PluginDoctorCronChange[] = [];
    for (const job of inventory.jobs) {
      const definition = structuredClone(job.definition);
      const delivery = getRecord(definition?.delivery);
      const routes = [
        delivery,
        getRecord(delivery?.failureDestination),
        getRecord(definition?.failureAlert),
      ].filter((route) => usesDefaultAccount(route, delivery));
      if (!definition || routes.length === 0) {
        continue;
      }
      const sessionKey = normalizeOptionalString(definition.sessionKey);
      const agentId = tryResolveCronJobEffectiveAgentId(
        { agentId: normalizeOptionalString(definition.agentId), sessionKey },
        tryResolveAmbientOwnerAgentId(cfg),
      );
      if (!agentId) {
        continue;
      }
      const [context] = await readCronDeliveryTargetContexts(cfg, [{ agentId, sessionKey }]);
      if (!context?.ok) {
        throw context?.error;
      }
      const chat = resolveSessionDeliveryTarget({
        entry: context.value.main,
        requestedChannel: "qqbot",
      });
      if (chat.accountId || resolveFirstBoundAccountId({ cfg, channelId: "qqbot", agentId })) {
        continue;
      }
      for (const route of routes) {
        route.accountId = accountId;
      }
      requested.push({ job, definition });
    }
    if (requested.length === 0) {
      return { changes: [], warnings: [] };
    }
    const assertCurrent = () => {
      const maintenance = getOpenClawDatabaseMaintenanceScope();
      if (!maintenance?.ownsSchemaMaintenance) {
        throw new Error('Run "openclaw doctor --fix" while the Gateway is stopped.');
      }
      maintenance.assertDatabaseAccess(resolveOpenClawStateSqlitePath(env));
    };
    const result = await repairCronJobsForDoctor(
      { env },
      { assertCurrent, assertOwnedInTransaction: assertCurrent },
      inventory,
      requested,
    );
    return {
      changes: [
        `Set QQBot account "${accountId}" on ${result.changed} automation(s) that named no account, so they keep using the same bot.`,
      ],
      warnings: result.warnings ?? [],
    };
  } catch (error) {
    return {
      changes: [],
      warnings: [
        `QQBot automations that name no account may now use a different bot. Set the account to "${accountId}" on the ones that should keep using it: ${formatErrorMessage(error)}`,
      ],
    };
  }
}
