import type { Result } from "@openclaw/normalization-core/result";
import { tryResolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveOutboundChannelPlugin } from "../infra/outbound/channel-resolution.js";
import { getRuntimeVisibleChannelPlugin } from "../infra/outbound/runtime-visible-channels.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/account-id.js";
import { readAgentDatabaseAdmissionRefusal } from "../state/agent-database-admission.js";
import { SessionMetadataUnavailableError } from "../state/session-metadata-unavailable-error.js";
import {
  CRON_AGENT_SELECTION_REQUIRED_MESSAGE,
  resolveCronJobEffectiveAgentId,
  tryResolveCronJobEffectiveAgentId,
} from "./agent-id.js";
import { resolveCronDeliveryDefaultsScope } from "./delivery-defaults.js";
import { resolveCronDeliveryPlan } from "./delivery-plan.js";
import {
  cronChatTarget,
  type CronReportDestination,
  type CronReportSnapshotPlan,
  type CronDeliveryChannelRead,
  hasExplicitCronDeliveryTarget,
} from "./delivery-target-validation.js";
import type { CronDeliveryTargetContext } from "./isolated-agent/delivery-target-context.js";
import {
  prepareCronDeliveryTargetContexts,
  prepareCronDeliverySourceGenerations,
  resolveDeliveryTarget,
  requiresExternalCronDelivery,
  type DeliveryTargetResolution,
  type CronDeliverySourceGeneration,
} from "./isolated-agent/delivery-target.js";
import { resolveFailureAlert } from "./service/failure-alerts.js";
import {
  cronNotificationJob,
  resolveCronFailureAlertSessionRoute,
} from "./service/notification-intents.js";
import { resolveCronDeliverySessionKey } from "./session-target.js";
import {
  CRON_DELIVERY_REPAIR_REQUIRED_MESSAGE,
  hasCanonicalCronDeliveryMode,
} from "./store/delivery-codec.js";
import type { CronDeliveryPreview, CronStoredJob } from "./types.js";

type CronDeliveryPreviewJob = Pick<CronStoredJob, "delivery" | "payload" | "sessionTarget"> &
  Partial<Pick<CronStoredJob, "agentId" | "sessionKey" | "sourceConversation" | "createdActor">>;

export async function resolveCronReportDestination(params: {
  cfg: OpenClawConfig;
  defaultAgentId?: string;
  job: CronStoredJob;
  plan: CronReportSnapshotPlan;
}): Promise<CronReportDestination | null> {
  const agentId = tryResolveCronJobEffectiveAgentId(
    params.job,
    params.defaultAgentId ?? tryResolveAmbientOwnerAgentId(params.cfg),
  );
  if (!agentId) {
    throw new TypeError(CRON_AGENT_SELECTION_REQUIRED_MESSAGE);
  }
  const { onlyIfEmbedded, directPolicy: _directPolicy, ...plan } = params.plan;
  const destination = params.job.delivery?.failureDestination;
  const clearThread =
    destination && Object.hasOwn(destination, "threadId") && destination.threadId === undefined;
  const conversationFor = (channel: string, rawId: string) =>
    resolveOutboundChannelPlugin({
      cfg: params.cfg,
      channel,
      agentId,
      allowBootstrap: true,
    })?.messaging?.resolveSessionConversation?.({ kind: "group", rawId });
  if (
    onlyIfEmbedded &&
    (!plan.channel || !plan.to || !conversationFor(plan.channel, plan.to)?.threadId)
  ) {
    return null;
  }
  const resolved = await resolveDeliveryTarget(
    params.cfg,
    agentId,
    cronChatTarget(params.job, plan),
    { dryRun: true },
  );
  if (!resolved.ok) {
    throw new TypeError(
      "cron failure destination could not resolve the report chat: " +
        formatErrorMessage(resolved.error),
    );
  }
  const conversation =
    clearThread && resolved.threadId != null
      ? conversationFor(resolved.channel, resolved.to)
      : undefined;
  const base =
    conversation?.threadId && conversation.threadId === String(resolved.threadId)
      ? conversation.baseConversationId
      : undefined;
  if (onlyIfEmbedded && !base) {
    return null;
  }
  return {
    channel: resolved.channel,
    to: base ?? resolved.to,
    accountId: resolved.accountId ?? DEFAULT_ACCOUNT_ID,
    threadId: clearThread ? undefined : resolved.threadId,
  };
}

function formatTarget(channel?: string, to?: string | null, threadId?: string | number): string {
  if (!channel) {
    return "last";
  }
  if (to) {
    const display =
      threadId === undefined
        ? undefined
        : getRuntimeVisibleChannelPlugin(channel)?.messaging?.formatTargetDisplay?.({
            target: to,
            threadId,
          });
    return `${channel}:${display ?? to}`;
  }
  return channel;
}

type CronDeliveryPreviewResolution = CronDeliveryPreview & { failed?: true };

type CronDeliveryPreviewParams = {
  cfg: OpenClawConfig;
  defaultAgentId?: string;
  job: CronDeliveryPreviewJob;
  onChannelResolved?: (read: CronDeliveryChannelRead) => void;
};

function prepareCronDeliveryPreview(params: CronDeliveryPreviewParams) {
  if (!hasCanonicalCronDeliveryMode(params.job.delivery)) {
    return {
      preview: {
        label: "delivery requires review",
        detail: CRON_DELIVERY_REPAIR_REQUIRED_MESSAGE,
        failed: true as const,
      },
    };
  }
  const agentId = tryResolveCronJobEffectiveAgentId(
    params.job,
    params.defaultAgentId ?? tryResolveAmbientOwnerAgentId(params.cfg),
  );
  const refusal = agentId ? readAgentDatabaseAdmissionRefusal(agentId) : undefined;
  if (refusal) {
    return {
      preview: {
        label: `agent ${agentId} unavailable`,
        detail: `${refusal.reason}\n${refusal.repairHint}`,
        failed: true as const,
      },
    };
  }
  const plan = resolveCronDeliveryPlan(
    params.job,
    resolveCronDeliveryDefaultsScope(params.cfg.cron, params.job, agentId),
  );
  if (plan.mode === "none" && !hasExplicitCronDeliveryTarget(plan)) {
    return { preview: { label: "not requested", detail: "not requested" } };
  }
  if (plan.mode === "webhook") {
    const target = plan.to ? `webhook:${plan.to}` : "webhook";
    return {
      preview: {
        label: target,
        detail: plan.to ? "webhook" : "webhook target missing",
        ...(!plan.to ? { failed: true as const } : {}),
      },
    };
  }

  const requestedChannel = plan.channel ?? "last";
  if (!agentId) {
    return {
      preview: {
        label: `${plan.mode} -> unresolved owner`,
        detail: CRON_AGENT_SELECTION_REQUIRED_MESSAGE,
        failed: true as const,
      },
    };
  }
  const route = cronChatTarget(params.job, plan);
  if (params.job.sourceConversation) {
    route.sessionTarget = params.job.sessionTarget;
  }
  return { route, requestedChannel, agentId, onChannelResolved: params.onChannelResolved };
}

async function resolvePreparedCronDeliveryPreview(
  cfg: OpenClawConfig,
  prepared: ReturnType<typeof prepareCronDeliveryPreview>,
  sessionContext?: Result<CronDeliveryTargetContext, unknown>,
  sourceGeneration?: CronDeliverySourceGeneration,
): Promise<CronDeliveryPreviewResolution> {
  if (prepared.preview) {
    return prepared.preview;
  }
  const { route: plan, requestedChannel, agentId } = prepared;
  const { sessionTarget, sessionKey: deliverySessionKey, sourceConversation } = plan;
  let resolved: DeliveryTargetResolution;
  try {
    if (sessionContext && !sessionContext.ok) {
      throw sessionContext.error;
    }
    resolved = await resolveDeliveryTarget(cfg, agentId, plan, {
      dryRun: true,
      sourceGeneration,
      ...(sessionContext ? { sessionContext: sessionContext.value } : {}),
    });
  } catch (error) {
    if (!(error instanceof SessionMetadataUnavailableError)) {
      throw error;
    }
    prepared.onChannelResolved?.({ target: { agentId, route: plan } });
    return {
      label: `${plan.mode} -> ${formatTarget(requestedChannel, plan.to ?? null)}`,
      detail: `delivery preview unavailable: ${formatErrorMessage(error)}`,
    };
  }
  prepared.onChannelResolved?.({
    target: { agentId, route: plan },
    resolution: { ok: resolved.ok, channel: resolved.channel },
  });
  if (!resolved.ok) {
    if (
      (sessionTarget === "current" || sourceConversation !== undefined) &&
      plan.mode === "announce" &&
      !resolved.sourceConversationUnavailable &&
      !requiresExternalCronDelivery(plan, resolved)
    ) {
      return {
        label: `announce -> ${sessionTarget === "current" ? "current session" : "creating conversation"}`,
        detail: "commits to this conversation (no external channel route)",
      };
    }
    const detail =
      plan.mode === "none"
        ? `message tool target unresolved: ${resolved.error.message}`
        : `${plan.target === "owner" ? "owner has no route: " : requestedChannel === "last" ? "last -> no route, will be blocked: " : ""}${resolved.error.message}`;
    return {
      label: `${plan.mode} -> ${formatTarget(requestedChannel, plan.to ?? null)}`,
      detail:
        plan.mode === "none"
          ? detail
          : `${detail} Configure a channel and delivery target, or use delivery:{mode:"none"} for no automatic delivery.`,
      ...(plan.mode !== "none" ? { failed: true } : {}),
    };
  }
  return {
    label: `${plan.mode} -> ${formatTarget(resolved.channel, resolved.to, resolved.threadId)}`,
    detail:
      plan.mode === "announce"
        ? "commits to the destination conversation; sends one external notification"
        : plan.target === "owner"
          ? "resolved from configured owner"
          : requestedChannel !== "last"
            ? "explicit"
            : deliverySessionKey
              ? `resolved from last, session ${deliverySessionKey}`
              : "resolved from last, main session",
  };
}

export async function assertStandaloneDeliveryUnchanged(
  cfg: OpenClawConfig,
  previous: CronStoredJob,
  standalone: CronStoredJob,
  defaultAgentId?: string,
) {
  const failureRoute = (job: CronStoredJob) =>
    resolveFailureAlert({ deps: { cronConfig: cfg.cron, defaultAgentId } }, job);
  const resolve = (job: CronStoredJob, alert?: ReturnType<typeof failureRoute>) => {
    const agentId = resolveCronJobEffectiveAgentId(job, defaultAgentId);
    if (alert !== undefined) {
      if (alert?.mode !== "announce") {
        return undefined;
      }
      const session = resolveCronFailureAlertSessionRoute(cronNotificationJob(job), agentId, alert);
      return resolveDeliveryTarget(
        cfg,
        agentId,
        {
          ...alert,
          sessionTarget: job.sessionTarget,
          sessionKey: session.sessionKey,
          sourceConversation: session.sourceConversation,
        },
        {
          dryRun: true,
          boundConversationKey: session.conversationKey,
          inheritSessionThread: alert.alternateRoute ? false : undefined,
        },
      );
    }
    if (job.delivery?.mode !== "announce") {
      return undefined;
    }
    return resolveDeliveryTarget(
      cfg,
      agentId,
      {
        ...job.delivery,
        sessionTarget: job.sessionTarget,
        sessionKey: resolveCronDeliverySessionKey(job),
        sourceConversation: job.sourceConversation,
      },
      { dryRun: true },
    );
  };
  const compare = async (
    beforeAlert?: ReturnType<typeof failureRoute>,
    afterAlert?: ReturnType<typeof failureRoute>,
  ) => {
    const [before, after] = await Promise.all([
      resolve(previous, beforeAlert),
      resolve(standalone, afterAlert),
    ]);
    if (!before && !after) {
      return;
    }
    if (
      !before?.ok ||
      !after?.ok ||
      before.channel !== after.channel ||
      before.to !== after.to ||
      before.accountId !== after.accountId ||
      before.threadId !== after.threadId
    ) {
      throw new TypeError(
        "The destination could change without this conversation. Specify the delivery account, recipient, and any thread before detaching.",
      );
    }
  };
  await compare();
  const afterAlert = failureRoute(standalone);
  if (afterAlert?.mode === "announce") {
    await compare(failureRoute(previous), afterAlert);
  }
}

export async function resolveCronDeliveryPreview(
  params: CronDeliveryPreviewParams,
): Promise<CronDeliveryPreview> {
  const { failed: _failed, ...preview } = await resolvePreparedCronDeliveryPreview(
    params.cfg,
    prepareCronDeliveryPreview(params),
  );
  return preview;
}

export async function resolveCronDeliveryFailurePreview(
  params: CronDeliveryPreviewParams,
): Promise<CronDeliveryPreview | undefined> {
  const { failed, ...preview } = await resolvePreparedCronDeliveryPreview(
    params.cfg,
    prepareCronDeliveryPreview(params),
  );
  return failed ? preview : undefined;
}

export async function resolveCronDeliveryPreviews(params: {
  cfg: OpenClawConfig;
  defaultAgentId?: string;
  jobs: CronStoredJob[];
}): Promise<Record<string, CronDeliveryPreview>> {
  const prepared = params.jobs.map((job) => prepareCronDeliveryPreview({ ...params, job }));
  const targets = prepared.flatMap((preview, index) =>
    preview.preview
      ? []
      : [{ index, agentId: preview.agentId, sessionKey: preview.route.sessionKey }],
  );
  const contexts = await prepareCronDeliveryTargetContexts(params.cfg, targets);
  const contextByIndex = new Map(targets.map((target, index) => [target.index, contexts[index]!]));
  const sources = prepared.flatMap((preview, index) =>
    !preview.preview &&
    preview.route.sourceConversation &&
    !hasExplicitCronDeliveryTarget(preview.route) &&
    contextByIndex.get(index)?.ok
      ? [{ index, agentId: preview.agentId, sourceConversation: preview.route.sourceConversation }]
      : [],
  );
  const generations = await prepareCronDeliverySourceGenerations(params.cfg, sources);
  const generationByIndex = new Map(
    sources.map((source, index) => [source.index, generations[index]!]),
  );
  try {
    const entries = await Promise.allSettled(
      params.jobs.map(async (job, index) => {
        const context = contextByIndex.get(index);
        const { failed: _failed, ...preview } = await resolvePreparedCronDeliveryPreview(
          params.cfg,
          prepared[index]!,
          context,
          generationByIndex.get(index),
        );
        return [job.id, preview] as const;
      }),
    );
    return Object.fromEntries(
      entries.map((entry) => {
        if (entry.status === "rejected") {
          throw entry.reason;
        }
        return entry.value;
      }),
    );
  } finally {
    for (const generation of generations) {
      if (generation.ok) {
        generation.value.release();
      }
    }
  }
}
