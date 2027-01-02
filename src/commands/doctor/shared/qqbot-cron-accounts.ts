import { tryResolveAmbientOwnerAgentId } from "../../../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { tryResolveCronJobEffectiveAgentId } from "../../../cron/agent-id.js";
import { resolveCronDeliveryAccountRoute } from "../../../cron/delivery-plan.js";
import { readCronDeliveryTargetContexts } from "../../../cron/isolated-agent/delivery-target-context.js";
import { resolveFailureAlert } from "../../../cron/service/failure-alerts.js";
import { resolveCronDeliverySessionKey } from "../../../cron/session-target.js";
import { loadCronJobsStore, saveCronJobsStoreChanges } from "../../../cron/store.js";
import { requireCronStoreSelection } from "../../../cron/store/paths.js";
import type { CronStoredJob } from "../../../cron/types.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { resolveSessionDeliveryTarget } from "../../../infra/outbound/targets-session.js";
import { resolveFirstBoundAccountId } from "../../../routing/bound-account-read.js";
import { readCronStoreSelectionForDoctor } from "../cron/default-store-selection.js";
import { namesQQBot } from "./legacy-config-migrations.qqbot-account.js";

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
  saved: CronStoredJob,
  accountId: string,
): Promise<boolean> {
  const defaultAgentId = tryResolveAmbientOwnerAgentId(cfg);
  const agentId = tryResolveCronJobEffectiveAgentId(saved, defaultAgentId);
  if (!agentId) {
    return false;
  }
  const job = structuredClone(saved);
  const { delivery, failureAlert } = job;
  for (const route of [delivery, delivery?.failureDestination, failureAlert || undefined]) {
    if (route?.to && namesQQBot(route.channel, route.to)) {
      route.channel = "qqbot";
    }
  }
  const unnamed = [];
  if (
    delivery?.to &&
    !delivery.accountId &&
    resolveCronDeliveryAccountRoute(job)?.channel === "qqbot" &&
    (await usesDefaultAccount(cfg, agentId, job))
  ) {
    delivery.accountId = accountId;
    unnamed.push(saved.delivery);
  }
  const alert = resolveFailureAlert({ deps: { cronConfig: cfg.cron, defaultAgentId } }, job);
  const notice =
    saved.failureAlert && saved.failureAlert.to
      ? saved.failureAlert
      : saved.delivery?.failureDestination;
  if (
    notice?.to &&
    alert?.mode === "announce" &&
    alert.channel === "qqbot" &&
    !alert.accountId &&
    (await usesDefaultAccount(cfg, agentId, { ...job, sourceConversation: undefined }))
  ) {
    unnamed.push(notice);
  }
  for (const route of unnamed) {
    Object.assign(route ?? {}, { accountId });
  }
  return unnamed.length > 0;
}

export async function repairQQBotCronAccounts(params: {
  cfg: OpenClawConfig;
  accountId: string;
}): Promise<{ changes: string[]; warnings: string[] }> {
  const { cfg, accountId } = params;
  const changes: string[] = [];
  const unresolved: string[] = [];
  try {
    const { storePath } = requireCronStoreSelection(await readCronStoreSelectionForDoctor(cfg));
    const store = await loadCronJobsStore(storePath);
    const repaired = structuredClone(store);
    let changed = 0;
    for (const job of repaired.jobs) {
      try {
        changed += Number(await nameDefaultAccount(cfg, job, accountId));
      } catch (error) {
        unresolved.push(`automation "${job.name}" (${formatErrorMessage(error)})`);
      }
    }
    await saveCronJobsStoreChanges(storePath, store, repaired);
    if (changed > 0) {
      changes.push(
        `Set QQBot account "${accountId}" on ${changed} automation(s) that named no account, so they keep using the same bot.`,
      );
    }
  } catch (error) {
    unresolved.push(`saved automations (${formatErrorMessage(error)})`);
  }
  const warnings =
    unresolved.length > 0
      ? [
          `QQBot automations that name no account may now use a different bot. To keep using "${accountId}", set it as the account in: ${unresolved.join(", ")}.`,
        ]
      : [];
  return { changes, warnings };
}
