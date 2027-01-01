import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { tryResolveAmbientOwnerAgentId } from "../../../agents/agent-scope-config.js";
import { getRecord } from "../../../config/legacy.shared.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { tryResolveCronJobEffectiveAgentId } from "../../../cron/agent-id.js";
import { resolveCronDeliveryAccountRoute } from "../../../cron/delivery-plan.js";
import { readCronDeliveryTargetContexts } from "../../../cron/isolated-agent/delivery-target-context.js";
import { resolveFailureAlert } from "../../../cron/service/failure-alerts.js";
import { resolveCronDeliverySessionKey } from "../../../cron/session-target.js";
import { loadCronJobsStoreWithConfigJobsReadOnly } from "../../../cron/store.js";
import { requireCronStoreSelection } from "../../../cron/store/paths.js";
import type { CronStoredJob } from "../../../cron/types.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { resolveSessionDeliveryTarget } from "../../../infra/outbound/targets-session.js";
import type { PluginDoctorCronChange } from "../../../plugins/doctor-contract-module.js";
import { resolveFirstBoundAccountId } from "../../../routing/bound-account-read.js";
import { getOpenClawDatabaseMaintenanceScope } from "../../../state/openclaw-state-db-async-lifecycle.js";
import { resolveOpenClawStateSqlitePath } from "../../../state/openclaw-state-db.paths.js";
import { readCronStoreSelectionForDoctor } from "../cron/default-store-selection.js";
import { inspectCronJobsForDoctor, repairCronJobsForDoctor } from "../cron/store-repair.js";

function namesQQBot(channel: string | undefined, to: string): boolean {
  return channel === "qqbot" || ((channel ?? "last") === "last" && /^\s*qqbot:/iu.test(to));
}

function listUnnamedCronDefaults(cfg: OpenClawConfig): string[] {
  const cron = getRecord(cfg.cron);
  const scopes = ["agents", "creators"].flatMap((group) =>
    Object.entries(getRecord(cron?.[group]) ?? {}).map(
      ([id, value]) => [`cron.${group}.${id}`, value] as const,
    ),
  );
  return [["cron", cron] as const, ...scopes].flatMap(([path, scope]) =>
    ["delivery", "failureAlert"].flatMap((field) => {
      const route = getRecord(getRecord(scope)?.[field]);
      const to = normalizeOptionalString(route?.to);
      const unnamed =
        to &&
        namesQQBot(normalizeOptionalString(route?.channel), to) &&
        route?.mode !== "webhook" &&
        !route?.accountId;
      return unnamed ? [`${path}.${field}`] : [];
    }),
  );
}

async function usesDefaultAccount(
  cfg: OpenClawConfig,
  agentId: string,
  job: Pick<CronStoredJob, "sessionKey" | "sessionTarget" | "sourceConversation">,
): Promise<boolean> {
  const [context] = await readCronDeliveryTargetContexts(cfg, [
    { agentId, sessionKey: resolveCronDeliverySessionKey(job) },
  ]);
  if (!context?.ok) {
    throw context?.error;
  }
  const ownChat = job.sessionTarget === "current" || job.sourceConversation !== undefined;
  const chat = resolveSessionDeliveryTarget({
    entry: ownChat && context.value.usedSharedMainFallback ? undefined : context.value.main,
    requestedChannel: "qqbot",
  });
  return !chat.accountId && !resolveFirstBoundAccountId({ cfg, channelId: "qqbot", agentId });
}

async function nameDefaultAccount(
  cfg: OpenClawConfig,
  job: CronStoredJob,
  definition: Record<string, unknown>,
  accountId: string,
): Promise<void> {
  const defaultAgentId = tryResolveAmbientOwnerAgentId(cfg);
  const agentId = tryResolveCronJobEffectiveAgentId(job, defaultAgentId);
  if (!agentId) {
    return;
  }
  const { delivery, failureAlert } = job;
  for (const route of [delivery, delivery?.failureDestination, failureAlert || undefined]) {
    if (route?.to && namesQQBot(route.channel, route.to)) {
      route.channel = "qqbot";
    }
  }
  const saved = getRecord(definition.delivery);
  if (
    delivery?.to &&
    !delivery.accountId &&
    saved &&
    resolveCronDeliveryAccountRoute(job)?.channel === "qqbot" &&
    (await usesDefaultAccount(cfg, agentId, job))
  ) {
    delivery.accountId = accountId;
    saved.accountId = accountId;
  }
  const notices = [
    [delivery?.failureDestination, getRecord(saved?.failureDestination), undefined],
    [failureAlert || undefined, getRecord(definition.failureAlert), failureAlert],
  ] as const;
  for (const [route, savedRoute, jobAlert] of notices) {
    if (!route?.to || !savedRoute) {
      continue;
    }
    const alert = resolveFailureAlert(
      { deps: { cronConfig: cfg.cron, defaultAgentId } },
      { ...job, failureAlert: jobAlert },
    );
    if (
      alert?.mode === "announce" &&
      alert.channel === "qqbot" &&
      !alert.accountId &&
      (await usesDefaultAccount(cfg, agentId, { ...job, sourceConversation: undefined }))
    ) {
      route.accountId = accountId;
      savedRoute.accountId = accountId;
    }
  }
}

export async function repairQQBotCronAccounts(params: {
  cfg: OpenClawConfig;
  accountId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ changes: string[]; warnings: string[] }> {
  const { cfg, accountId } = params;
  const env = params.env ?? process.env;
  const changes: string[] = [];
  const warnings: string[] = [];
  const unresolved = listUnnamedCronDefaults(cfg);
  try {
    const selection = requireCronStoreSelection(await readCronStoreSelectionForDoctor(cfg, env));
    const inventory = await inspectCronJobsForDoctor({ env });
    const { store } = await loadCronJobsStoreWithConfigJobsReadOnly(selection.storePath, env);
    const requested: PluginDoctorCronChange[] = [];
    for (const job of store.jobs) {
      const row = inventory.jobs.find(
        ({ id, storeKey }) => id === job.id && storeKey === selection.storeKey,
      );
      const definition = structuredClone(row?.definition);
      if (!row || !definition) {
        continue;
      }
      try {
        await nameDefaultAccount(cfg, job, definition, accountId);
        requested.push({ job: row, definition });
      } catch (error) {
        unresolved.push(`automation "${job.name}" (${formatErrorMessage(error)})`);
      }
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
    warnings.push(...(result.warnings ?? []));
    if (result.changed > 0) {
      changes.push(
        `Set QQBot account "${accountId}" on ${result.changed} automation(s) that named no account, so they keep using the same bot.`,
      );
    }
  } catch (error) {
    unresolved.push(`saved automations (${formatErrorMessage(error)})`);
  }
  if (unresolved.length > 0) {
    warnings.push(
      `QQBot automations that name no account may now use a different bot. To keep using "${accountId}", set it as the account in: ${unresolved.join(", ")}.`,
    );
  }
  return { changes, warnings };
}
