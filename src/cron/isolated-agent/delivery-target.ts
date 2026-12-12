/** Resolves isolated cron delivery requests into concrete outbound targets. */
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { resolveChannelAllowFrom } from "../../channels/account-resolution.js";
import { resolveSessionConversationRef } from "../../channels/plugins/session-conversation.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  stripOutboundTargetKindPrefix,
  stripTargetProviderPrefix,
} from "../../infra/outbound/channel-target-prefix.js";
import type { OutboundSessionRoute } from "../../infra/outbound/outbound-session.js";
import { isReservedTargetLiteralError } from "../../infra/outbound/target-errors.js";
import type { ResolvedMessagingTarget } from "../../infra/outbound/target-resolver.js";
import { tryResolveLoadedOutboundTarget } from "../../infra/outbound/targets-loaded.js";
import { resolveSessionDeliveryTarget } from "../../infra/outbound/targets-session.js";
import {
  buildAgentMainSessionKey,
  normalizeAccountId,
  parseSessionDeliveryRoute,
} from "../../routing/session-key.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { CronDeliveryPlan } from "../delivery-plan.js";
import { hasExplicitCronDeliveryTarget } from "../delivery-target-validation.js";
import type { CronStoredJob } from "../types.js";
import { selectCronRouteCurrentSessionKey } from "./delivery-route-session-key.js";
import {
  readCronDeliveryTargetContexts,
  type CronDeliveryContextRequest,
  type CronDeliveryTargetContext,
} from "./delivery-target-context.js";

/** Result of resolving a cron job delivery request into a sendable outbound channel target. */
export type DeliveryTargetResolution =
  | {
      ok: true;
      channel: string;
      to: string;
      accountId?: string;
      threadId?: string | number;
      mode: "explicit" | "implicit";
      sessionRoute?: OutboundSessionRoute;
    }
  | {
      ok: false;
      channel?: string;
      to?: string;
      accountId?: string;
      threadId?: string | number;
      mode: "explicit" | "implicit";
      error: Error;
      sourceConversationUnavailable?: true;
      deliverySuppressionReason?: "channel_transform";
    };

// Explicit destinations remain owed when channel selection fails; remembered
// external routes remain owed when their plugin is unavailable.
export function requiresExternalCronDelivery(
  plan: CronDeliveryPlan,
  resolution: DeliveryTargetResolution,
): boolean {
  return (
    hasExplicitCronDeliveryTarget(plan) ||
    (resolution.channel !== undefined && resolution.channel !== INTERNAL_MESSAGE_CHANNEL)
  );
}

const targetsRuntimeLoader = createLazyImportLoader(
  () => import("../../infra/outbound/targets.runtime.js"),
);

async function resolveOutboundTargetWithRuntime(
  params: Parameters<typeof tryResolveLoadedOutboundTarget>[0],
) {
  try {
    const loaded = await tryResolveLoadedOutboundTarget(params);
    if (loaded) {
      return loaded;
    }
    const { resolveOutboundTarget } = await targetsRuntimeLoader.load();
    return await resolveOutboundTarget({ ...params, allowBootstrap: true });
  } catch (err) {
    return {
      ok: false as const,
      error: new Error(`Invalid delivery target: ${formatErrorMessage(err)}`),
    };
  }
}

const channelSelectionRuntimeLoader = createLazyImportLoader(
  () => import("../../infra/outbound/channel-selection.runtime.js"),
);
const deliveryTargetRuntimeLoader = createLazyImportLoader(
  () => import("./delivery-target.runtime.js"),
);
const sessionGenerationRuntimeLoader = createLazyImportLoader(
  () => import("../../config/sessions/session-delivery-generation.js"),
);

export type CronDeliverySourceGeneration = Awaited<
  ReturnType<
    typeof import("../../config/sessions/session-delivery-generation.js").prepareChatLeaseBatch
  >
>[number];

/** Prepare preview source leases together; callers release every successful preparation. */
export async function prepareCronDeliverySourceGenerations(
  cfg: OpenClawConfig,
  requests: readonly {
    agentId: string;
    sourceConversation: NonNullable<CronStoredJob["sourceConversation"]>;
  }[],
) {
  if (requests.length === 0) {
    return [];
  }
  const { prepareChatLeaseBatch } = await sessionGenerationRuntimeLoader.load();
  // The creating conversation is linked by key; edits, resets and compaction keep it.
  return prepareChatLeaseBatch(
    requests.map(({ agentId, sourceConversation }) =>
      chatRef({
        agentId,
        storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
        sessionKey: sourceConversation.sessionKey,
      }),
    ),
  );
}

/** Read one preview batch after runtime loading, then release all source read ownership. */
export async function prepareCronDeliveryTargetContexts(
  cfg: OpenClawConfig,
  requests: readonly CronDeliveryContextRequest[],
) {
  if (requests.length === 0) {
    return [];
  }
  await deliveryTargetRuntimeLoader.load();
  return readCronDeliveryTargetContexts(cfg, requests);
}

function isNonEmptyThreadId(value: string | number | undefined | null): value is string | number {
  return value != null && value !== "";
}

function routesSharePeer(left?: OutboundSessionRoute | null, right?: OutboundSessionRoute | null) {
  return Boolean(
    left &&
    right &&
    left.baseSessionKey === right.baseSessionKey &&
    left.peer.kind === right.peer.kind &&
    left.peer.id === right.peer.id,
  );
}

function stripSelectedProviderPrefix(params: { channel: string; to?: string }): string | undefined {
  const trimmed = params.to?.trim();
  if (!trimmed) {
    return undefined;
  }
  const stripped = stripTargetProviderPrefix(trimmed, params.channel).trim();
  return stripped || undefined;
}

/** Resolves cron delivery config into a concrete channel target and optional thread/account. */
export async function resolveDeliveryTarget(
  cfg: OpenClawConfig,
  agentId: string,
  jobPayload: Pick<
    CronDeliveryPlan,
    "target" | "directPolicy" | "channel" | "to" | "threadId" | "accountId"
  > &
    Partial<Pick<CronStoredJob, "sessionKey" | "sessionTarget" | "sourceConversation">>,
  options?: {
    dryRun?: boolean;
    /** Keep an implicit notice in its bound conversation when it has no native route. */
    boundConversationKey?: string;
    inheritSessionThread?: boolean;
    sessionContext?: CronDeliveryTargetContext;
    sourceGeneration?: CronDeliverySourceGeneration;
  },
): Promise<DeliveryTargetResolution> {
  const requestedChannel = typeof jobPayload.channel === "string" ? jobPayload.channel : "last";
  const explicitTo = typeof jobPayload.to === "string" ? jobPayload.to : undefined;
  const allowMismatchedLastTo = requestedChannel === "last";
  const deliveryTargetRuntime = await deliveryTargetRuntimeLoader.load();
  const source = jobPayload.sourceConversation;
  if (source && !hasExplicitCronDeliveryTarget(jobPayload)) {
    try {
      const preparedGeneration = options?.sourceGeneration;
      if (preparedGeneration && !preparedGeneration.ok) {
        throw preparedGeneration.error;
      }
      const generation =
        preparedGeneration?.value ??
        (await (
          await sessionGenerationRuntimeLoader.load()
        ).prepareChatLease(
          chatRef({
            agentId,
            storePath: resolveSessionStorePathCore(cfg.session?.store, {
              agentId,
            }),
            sessionKey: source.sessionKey,
          }),
        ));
      try {
        generation.assertCurrent();
      } finally {
        if (!preparedGeneration) {
          generation.release();
        }
      }
    } catch (error) {
      return {
        ok: false,
        mode: "implicit",
        sourceConversationUnavailable: true,
        error: new Error(`Creating conversation unavailable: ${formatErrorMessage(error)}`),
      };
    }
  }

  const sessionContext =
    options?.sessionContext ??
    (await (async () => {
      const result = (
        await readCronDeliveryTargetContexts(cfg, [
          {
            agentId,
            sessionKey: jobPayload.sessionKey,
            boundConversationKey: options?.boundConversationKey,
          },
        ])
      )[0]!;
      if (!result.ok) {
        throw result.error;
      }
      return result.value;
    })());
  const { rawSessionKey, threadSessionKey, usedSharedMainFallback } = sessionContext;
  const hasConversationCompletion =
    options?.boundConversationKey ||
    jobPayload.sessionTarget === "current" ||
    jobPayload.sourceConversation !== undefined;
  const effectiveSessionKey = threadSessionKey ?? rawSessionKey;
  const sourceHasNativeRoute = Boolean(
    effectiveSessionKey && parseSessionDeliveryRoute(effectiveSessionKey),
  );
  // A conversation-bound job without an explicit external target completes in its
  // creating conversation and must not inherit unrelated external routes from session history.
  const main =
    hasConversationCompletion &&
    (usedSharedMainFallback ||
      (!hasExplicitCronDeliveryTarget(jobPayload) && !sourceHasNativeRoute))
      ? undefined
      : sessionContext.main;

  if (jobPayload.target === "owner") {
    const resolved = await deliveryTargetRuntime.resolveProactiveDeliveryTargetWithSessionRoute({
      cfg,
      agentId,
      entry: main,
      currentSessionKey: threadSessionKey,
      policy: {
        target: "owner",
        channel: requestedChannel === "last" ? undefined : requestedChannel,
        accountId: jobPayload.accountId,
        directPolicy: jobPayload.directPolicy,
      },
    });
    const to = stripSelectedProviderPrefix({
      channel: resolved.channel,
      to: resolved.to,
    });
    return resolved.channel !== "none" && to
      ? {
          ok: true,
          channel: resolved.channel,
          to,
          accountId: resolved.accountId,
          threadId: resolved.threadId,
          mode: "explicit",
        }
      : {
          ok: false,
          channel: resolved.channel,
          accountId: resolved.accountId,
          mode: "explicit",
          ...(resolved.reason === "dm-blocked"
            ? { deliverySuppressionReason: "channel_transform" as const }
            : {}),
          error: new Error(
            `Owner delivery unavailable (${resolved.reason ?? "no-route"}); configure an authorized owner DM or edit this automation's delivery`,
          ),
        };
  }

  const preliminary = resolveSessionDeliveryTarget({
    entry: main,
    requestedChannel,
    explicitTo,
    explicitThreadId: jobPayload.threadId,
    allowMismatchedLastTo,
  });

  let fallbackChannel: string | undefined;
  let channelResolutionError: Error | undefined;
  if (!preliminary.channel) {
    if (preliminary.lastChannel) {
      fallbackChannel = preliminary.lastChannel;
    } else if (!hasConversationCompletion || hasExplicitCronDeliveryTarget(jobPayload)) {
      // Bound jobs without an external source route complete in their creating
      // conversation; an unrelated configured channel cannot create a delivery obligation.
      try {
        const { resolveMessageChannelSelection } = await channelSelectionRuntimeLoader.load();
        const selection = await resolveMessageChannelSelection({ cfg });
        fallbackChannel = selection.channel;
      } catch (err) {
        const detail = formatErrorMessage(err);
        channelResolutionError = new Error(
          `${detail} Set delivery.channel explicitly or use a main session with a previous channel.`,
        );
      }
    }
  }

  const resolved = fallbackChannel
    ? resolveSessionDeliveryTarget({
        entry: main,
        requestedChannel,
        explicitTo,
        explicitThreadId: jobPayload.threadId,
        fallbackChannel,
        allowMismatchedLastTo,
        mode: preliminary.mode,
      })
    : preliminary;

  const channel = resolved.channel ?? fallbackChannel;
  const mode = resolved.mode as "explicit" | "implicit";
  let toCandidate = resolved.to;

  // Prefer an explicit accountId from the job's delivery config (set via
  // --account on cron add/edit). Fall back to the session's lastAccountId,
  // then to the agent's bound account and the channel's default account.
  const explicitAccountId =
    typeof jobPayload.accountId === "string" ? jobPayload.accountId.trim() || undefined : undefined;
  let accountId = explicitAccountId ?? resolved.accountId;
  if (!accountId && channel) {
    accountId =
      deliveryTargetRuntime.resolveFirstBoundAccountId({
        cfg,
        channelId: channel,
        agentId,
      }) ??
      deliveryTargetRuntime.resolveChannelDefaultAccountIdForDelivery({
        cfg,
        channel,
        agentId,
      });
  }

  if (!channel) {
    return {
      ok: false,
      channel: undefined,
      to: undefined,
      accountId,
      threadId: undefined,
      mode,
      error:
        channelResolutionError ??
        new Error("Channel is required when delivery.channel=last has no previous channel."),
    };
  }

  const explicitThreadId = isNonEmptyThreadId(jobPayload.threadId)
    ? jobPayload.threadId
    : undefined;
  const failTarget = (error: Error): Extract<DeliveryTargetResolution, { ok: false }> => ({
    ok: false,
    channel,
    to: undefined,
    accountId,
    threadId: explicitThreadId,
    mode,
    error,
  });

  let effectiveAllowFrom: string[] | undefined;
  if (mode === "implicit") {
    const { getLoadedChannelPluginForRead, mapAllowFromEntries } = deliveryTargetRuntime;
    const channelPlugin = getLoadedChannelPluginForRead(channel);
    const resolvedAccountId = normalizeAccountId(accountId);
    const configuredAllowFromRaw = channelPlugin
      ? await resolveChannelAllowFrom({
          plugin: channelPlugin,
          cfg,
          accountId: resolvedAccountId,
        })
      : undefined;
    const configuredAllowFrom = configuredAllowFromRaw
      ? mapAllowFromEntries(configuredAllowFromRaw)
      : [];
    const allowFromOverride = uniqueStrings(configuredAllowFrom);
    effectiveAllowFrom = allowFromOverride;

    if (!options?.boundConversationKey && toCandidate && allowFromOverride.length > 0) {
      // Implicit delivery must stay within channel allow-from policy; if the
      // remembered target is outside that set, fall back to the first allowed peer.
      const currentTargetResolution = await resolveOutboundTargetWithRuntime({
        channel,
        to: toCandidate,
        cfg,
        accountId,
        mode,
        allowFrom: effectiveAllowFrom,
      });
      if (!currentTargetResolution.ok) {
        toCandidate = allowFromOverride[0];
      }
    }
  }

  // An isolated job's shared main owner identifies a transcript, not the peer
  // who created it. The last native recipient in that row can belong to anyone.
  const boundKey = options?.boundConversationKey;
  const isolatedSharedMain =
    jobPayload.sessionTarget === "isolated" &&
    boundKey &&
    (boundKey === sessionContext.mainSessionKey ||
      boundKey === buildAgentMainSessionKey({ agentId }) ||
      boundKey === "global");
  if (
    ((!rawSessionKey && usedSharedMainFallback) || isolatedSharedMain) &&
    mode === "implicit" &&
    !explicitTo &&
    toCandidate != null &&
    toCandidate === resolved.lastTo
  ) {
    return failTarget(
      new Error(
        "Refusing implicit isolated cron delivery: the target would be inherited from the shared " +
          "agent-main session bucket's last recipient, which is ambiguous across conversations and " +
          "can deliver to the wrong room (and replay there after a restart). Set delivery.channel " +
          "and delivery.to explicitly, or run the cron from a session that carries its own " +
          "delivery context.",
      ),
    );
  }

  const preResolvedRouteTargetCandidate = toCandidate;
  const docked = await resolveOutboundTargetWithRuntime({
    channel,
    to: toCandidate,
    cfg,
    accountId,
    mode,
    allowFrom: effectiveAllowFrom,
  });
  if (options?.boundConversationKey && mode === "implicit") {
    // An allowed alternate peer cannot acknowledge delivery to this conversation.
    if (!docked.ok) {
      return failTarget(docked.error);
    }
    if (!toCandidate) {
      return failTarget(new Error("The alert conversation has no remembered recipient."));
    }
    if (effectiveAllowFrom?.length) {
      const expected = await resolveOutboundTargetWithRuntime({
        channel,
        to: toCandidate,
        cfg,
        accountId,
        mode: "explicit",
      });
      if (!expected.ok || expected.to !== docked.to) {
        return failTarget(
          new Error("The alert conversation's remembered recipient is unavailable."),
        );
      }
    }
  }
  if (!docked.ok) {
    if (!toCandidate || !isReservedTargetLiteralError(docked.error)) {
      return failTarget(docked.error);
    }
  } else {
    toCandidate = docked.to;
  }
  const targetResolution = await deliveryTargetRuntime.resolveChannelTargetForDelivery({
    cfg,
    channel,
    agentId,
    input: toCandidate,
    accountId,
  });
  if (!targetResolution.ok) {
    return failTarget(targetResolution.error);
  }
  const resolvedTarget: ResolvedMessagingTarget | undefined = targetResolution.target;
  const routeTargetCandidate =
    resolvedTarget.source === "directory"
      ? resolvedTarget.to
      : (preResolvedRouteTargetCandidate ?? toCandidate);
  const selectedTarget =
    resolvedTarget.resolutionSource === "normalized"
      ? stripSelectedProviderPrefix({
          channel,
          to: resolvedTarget.to,
        })
      : resolvedTarget.to.trim();
  if (!selectedTarget) {
    return failTarget(new Error("Target is required"));
  }
  toCandidate = selectedTarget;

  const resolveRoute = async (
    targetParams: Omit<
      Parameters<typeof deliveryTargetRuntime.resolveOutboundSessionRouteForDelivery>[0],
      "cfg" | "channel" | "agentId" | "currentSessionKey"
    >,
  ) => {
    try {
      return await deliveryTargetRuntime.resolveOutboundSessionRouteForDelivery({
        cfg,
        channel,
        agentId,
        ...targetParams,
        currentSessionKey: selectCronRouteCurrentSessionKey(
          rawSessionKey,
          agentId,
          channel,
          targetParams.target,
        ),
      });
    } catch {
      return null;
    }
  };
  const boundThread = sessionContext.boundThreadRoute;
  const conversation = boundThread ? resolveSessionConversationRef(threadSessionKey) : null;
  // Some channels encode the topic family in the address. Let its owner encode
  // the child only when its base id is the already qualified recipient.
  const boundTarget =
    conversation?.channel === channel &&
    conversation.id === stripOutboundTargetKindPrefix(toCandidate)
      ? deliveryTargetRuntime
          .getLoadedChannelPluginForRead(channel)
          ?.messaging?.resolveSessionTarget?.(conversation)
      : undefined;
  const route = await resolveRoute({
    accountId,
    target: boundTarget ?? routeTargetCandidate,
    resolvedTarget,
    threadId: explicitThreadId ?? boundThread?.id,
  });
  // A shared parent can remember a different peer. Only the channel can prove
  // that this recipient and topic resolve back to the recorded child.
  if (
    (boundThread?.fromParent || (boundTarget && boundTarget !== routeTargetCandidate)) &&
    (route?.recipientSessionExact !== true ||
      route.sessionKey !== threadSessionKey ||
      !isNonEmptyThreadId(route.threadId))
  ) {
    return failTarget(new Error("The delivery route does not identify the alert conversation."));
  }
  const routeCanCanonicalizeTarget = deliveryTargetRuntime.channelCanResolveOutboundSessionRoute({
    cfg,
    channel,
    agentId,
  });
  const routeShouldCanonicalizeTarget =
    route && (route.threadId !== undefined || route.to !== routeTargetCandidate);
  if (route && routeCanCanonicalizeTarget && routeShouldCanonicalizeTarget) {
    // Prefer channel-canonical targets when the plugin can prove the route; this
    // keeps stored session keys and delivery targets aligned for threaded sends.
    const routeTo = stripSelectedProviderPrefix({
      channel,
      to: route.to,
    });
    if (!routeTo) {
      return failTarget(new Error("Target is required"));
    }
    toCandidate = routeTo;
  }
  let canUseSessionThread = false;
  if (options?.inheritSessionThread !== false && isNonEmptyThreadId(resolved.threadId)) {
    if (explicitTo) {
      // Only explicit targets need the previous route to prove same-peer thread inheritance.
      const lastTo = resolved.lastTo;
      const lastRoute =
        lastTo && resolved.lastChannel === channel
          ? await resolveRoute({
              accountId: resolved.lastAccountId ?? accountId,
              target: lastTo,
              threadId: resolved.lastThreadId,
            })
          : null;
      canUseSessionThread = routesSharePeer(route, lastRoute);
    } else {
      canUseSessionThread =
        resolved.channel === resolved.lastChannel && resolved.to === resolved.lastTo;
    }
  }
  // Thread precedence is explicit config, route canonicalization, then same-peer session history.
  const threadId =
    explicitThreadId ??
    route?.threadId ??
    boundThread?.id ??
    (canUseSessionThread ? resolved.threadId : undefined);
  const sessionRoute =
    route && route.threadId === threadId
      ? route
      : await resolveRoute({
          accountId,
          target: toCandidate,
          resolvedTarget,
          threadId,
        });
  if (
    jobPayload.directPolicy === "block" &&
    (resolvedTarget.kind === "user" ||
      route?.chatType === "direct" ||
      route?.peer.kind === "direct")
  ) {
    return {
      ...failTarget(
        new Error("Automation delivery to direct messages is blocked by delivery.directPolicy"),
      ),
      deliverySuppressionReason: "channel_transform",
    };
  }
  return {
    ok: true,
    channel,
    to: toCandidate,
    accountId,
    threadId,
    mode,
    ...(sessionRoute ? { sessionRoute } : {}),
  };
}
