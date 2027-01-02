import { normalizeOptionalString } from "@openclaw/normalization-core";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getLoadedChannelPlugin } from "../channels/plugins/index.js";
import type {
  ChannelDirectTarget,
  ChannelMessagingAdapter,
  ChannelOutboundSessionRoute,
} from "../channels/plugins/types.core.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  hasActiveNativeApprovalRoute,
  type ApprovalNativeRouteCoordinator,
} from "../infra/approval-native-route-coordinator.js";
import { matchesApprovalRequestFilters } from "../infra/approval-request-filters.js";
import type { ChannelApprovalKind } from "../infra/approval-types.js";
import {
  CHANNEL_NOTIFICATION_PREFERENCES_KEY,
  hasEnabledChannelNotificationAccount,
  resolveEffectiveChannelNotificationPreferences,
} from "../infra/notification-channel-preferences.js";
import {
  WEB_PUSH_USER_PREFERENCES_KEY,
  isWebPushQuietHours,
  webPushAgentAllowed,
  webPushCategoryEnabled,
} from "../infra/push-web-preferences.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import {
  listCanonicalUserChannelIdentities,
  readCanonicalUserChannelIdentityProfileId,
} from "../state/user-channel-identity-operations.js";
import { getUserPreferenceValues } from "../state/user-preferences.js";
import { prepareUserProfileCatalog, readUserProfileSnapshot } from "../state/user-profile-list.js";
import type { UserChannelIdentity } from "../state/user-profiles.types.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import {
  NO_DIRECT_MESSAGES,
  noteChannelNotificationReachability,
  resolveChannelNotificationDirectTarget,
} from "./channel-notification-reachability.js";
import { resolveNotificationLinkUrl } from "./control-ui-shared.js";
import { readNotificationSessionLabel } from "./event-web-push.js";
import type { ExecApprovalRecord } from "./exec-approval-manager.js";
import {
  canNotificationRecipientReceive,
  isNotificationSessionInScope,
  currentNotificationRecipientProfileId,
  readNotificationAgentName,
  resolveNotificationPath,
  withNotificationSessionFacts,
  type NotificationAuthoritySnapshot,
} from "./notification-authority.js";
import type { NotificationDestination } from "./notification-delivery.js";
import {
  approvalNotificationIntent,
  approvalRequestDetail,
  renderNotificationCopy,
  type NotificationIntent,
} from "./notification-intent.js";
import { buildNotificationChatPayload } from "./notification-presentation.js";
import { ADMIN_SCOPE } from "./operator-scopes.js";
import {
  canAccessApprovalSession,
  readApprovalRequestSource,
} from "./server-methods/approval-record-lookup.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { notificationPersonClient } from "./web-push-authority.js";

const log = createSubsystemLogger("gateway/channel-notifications");

type ChannelRoute = { channel?: string; accountId?: string };

type ChannelNotificationCandidate = {
  profileId: string;
  identity: UserChannelIdentity;
  target: ChannelDirectTarget;
  detailLevel: ReturnType<typeof resolveEffectiveChannelNotificationPreferences>["detailLevel"];
  sessionScope: ReturnType<typeof resolveEffectiveChannelNotificationPreferences>["sessionScope"];
};

type ApprovalDelivery = {
  kind: ChannelApprovalKind;
  route: { agentId?: string; sessionKey?: string };
  origin?: ChannelRoute;
};

export type ChannelNotificationDestination = NotificationDestination & {
  handleApprovalRequested: <TPayload>(
    record: ExecApprovalRecord<TPayload>,
    kind: ChannelApprovalKind,
  ) => Promise<boolean>;
};

function routeMatches(route: ChannelRoute | undefined, identity: UserChannelIdentity): boolean {
  if (!route?.channel || route.channel !== identity.channelId) {
    return false;
  }
  return !route.accountId || route.accountId === identity.accountId;
}

function normalizeThreadId(value: string | number | undefined): string | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : undefined;
  }
  return normalizeOptionalString(value);
}

function sessionOrigin(
  intent: NotificationIntent,
  snapshot: NotificationAuthoritySnapshot,
): ChannelRoute | undefined {
  const sessionKey = intent.sessionKeys.length === 1 ? intent.sessionKeys[0] : undefined;
  const context = sessionKey
    ? deliveryContextFromSession(snapshot.sessions.get(sessionKey)?.target?.entry)
    : undefined;
  return context ? { channel: context.channel, accountId: context.accountId } : undefined;
}

function forwardTargetMatches(
  forwardedTo: string,
  target: ChannelDirectTarget,
  identity: UserChannelIdentity,
) {
  const to = forwardedTo.trim();
  if (to === target.to || to === identity.senderId || to.endsWith(`:${identity.senderId}`)) {
    return true;
  }
  const normalize = getLoadedChannelPlugin(identity.channelId)?.messaging?.normalizeTarget;
  const normalized = normalize?.(to);
  return normalized !== undefined && normalized === normalize?.(target.to);
}

function normalizedTargetMatches(
  left: string | undefined,
  right: string | undefined,
  messaging: ChannelMessagingAdapter | undefined,
): boolean {
  const trimmedLeft = left?.trim();
  const trimmedRight = right?.trim();
  if (!trimmedLeft || !trimmedRight) {
    return false;
  }
  if (trimmedLeft === trimmedRight) {
    return true;
  }
  const normalizedLeft = messaging?.normalizeTarget?.(trimmedLeft);
  const normalizedRight = messaging?.normalizeTarget?.(trimmedRight);
  if (normalizedLeft !== undefined && normalizedRight !== undefined) {
    return normalizedLeft === normalizedRight;
  }
  return (
    messaging?.targetIdComparison === "lowercase" &&
    trimmedLeft.toLowerCase() === trimmedRight.toLowerCase()
  );
}

function resolvedRouteMatchesCandidate(params: {
  cfg: OpenClawConfig;
  candidate: ChannelNotificationCandidate;
  messaging: ChannelMessagingAdapter;
  originRoute: ChannelOutboundSessionRoute;
  originThreadId: string | undefined;
  candidateRoute: ChannelOutboundSessionRoute | null;
}): boolean {
  const { cfg, candidate, messaging, originRoute, originThreadId, candidateRoute } = params;
  const effectiveOriginThreadId = normalizeThreadId(originRoute.threadId ?? originThreadId);
  const effectiveCandidateThreadId = normalizeThreadId(
    candidateRoute?.threadId ?? candidate.target.threadId,
  );
  if (effectiveOriginThreadId !== effectiveCandidateThreadId) {
    return false;
  }
  if (candidateRoute) {
    if (
      originRoute.peer.kind !== candidateRoute.peer.kind ||
      originRoute.chatType !== candidateRoute.chatType
    ) {
      return false;
    }
    if (normalizedTargetMatches(originRoute.to, candidateRoute.to, messaging)) {
      return true;
    }
    if (
      originRoute.peer.kind === "direct" &&
      normalizedTargetMatches(originRoute.peer.id, candidateRoute.peer.id, messaging)
    ) {
      return true;
    }
  } else if (originRoute.peer.kind !== "direct" && originRoute.chatType !== "direct") {
    return false;
  } else if (normalizedTargetMatches(originRoute.to, candidate.target.to, messaging)) {
    return true;
  }
  if (originRoute.peer.kind === "direct") {
    const resolvedDirect = messaging.resolveDirectTarget?.({
      cfg,
      accountId: candidate.identity.accountId,
      senderId: originRoute.peer.id,
    });
    if (
      resolvedDirect?.kind === "direct" &&
      normalizedTargetMatches(resolvedDirect.to, candidate.target.to, messaging) &&
      normalizeThreadId(resolvedDirect.threadId) === normalizeThreadId(candidate.target.threadId)
    ) {
      return true;
    }
  }
  return false;
}

type ResolvedReplyOriginTarget = NonNullable<NotificationIntent["replyOrigins"]>[number] & {
  to: string;
};

function createOutboundSessionRouteResolver(cfg: OpenClawConfig, agentId: string) {
  const routeCache = new Map<string, Promise<ChannelOutboundSessionRoute | null>>();
  return (
    messaging: ChannelMessagingAdapter,
    channelId: string,
    accountId: string,
    target: string,
    threadId: string | undefined,
  ): Promise<ChannelOutboundSessionRoute | null> => {
    const resolveRoute = messaging.resolveOutboundSessionRoute;
    if (!resolveRoute) {
      return Promise.resolve(null);
    }
    const key = JSON.stringify([channelId, accountId, target.trim(), threadId ?? ""]);
    let pending = routeCache.get(key);
    if (!pending) {
      pending = Promise.resolve()
        .then(() =>
          resolveRoute({
            cfg,
            agentId,
            accountId,
            target: target.trim(),
            ...(threadId !== undefined ? { threadId } : {}),
          }),
        )
        .catch(() => null);
      routeCache.set(key, pending);
    }
    return pending;
  };
}

async function matchesResolvedReplyOrigin(params: {
  cfg: OpenClawConfig;
  candidate: ChannelNotificationCandidate;
  messaging: ChannelMessagingAdapter;
  matchingOrigins: readonly ResolvedReplyOriginTarget[];
  resolveDestination: ReturnType<typeof createOutboundSessionRouteResolver>;
}): Promise<boolean> {
  const { cfg, candidate, messaging, matchingOrigins, resolveDestination } = params;
  const candidateThreadId = normalizeThreadId(candidate.target.threadId);
  let candidateRoute: ChannelOutboundSessionRoute | null | undefined;
  for (const replied of matchingOrigins) {
    const originThreadId = normalizeThreadId(replied.threadId);
    const originRoute = await resolveDestination(
      messaging,
      candidate.identity.channelId,
      candidate.identity.accountId,
      replied.to,
      originThreadId,
    );
    if (!originRoute) {
      continue;
    }
    if (candidateRoute === undefined) {
      candidateRoute = await resolveDestination(
        messaging,
        candidate.identity.channelId,
        candidate.identity.accountId,
        candidate.target.to,
        candidateThreadId,
      );
    }
    if (
      resolvedRouteMatchesCandidate({
        cfg,
        candidate,
        messaging,
        originRoute,
        originThreadId,
        candidateRoute,
      })
    ) {
      return true;
    }
  }
  return false;
}

function isApprovalAlreadyForwarded(params: {
  cfg: OpenClawConfig;
  approval: ApprovalDelivery;
  identity: UserChannelIdentity;
  target: ChannelDirectTarget;
  coordinator: ApprovalNativeRouteCoordinator | undefined;
}): boolean {
  const { cfg, approval, identity, target } = params;
  if (
    hasActiveNativeApprovalRoute(params.coordinator, {
      approvalKind: approval.kind,
      channel: identity.channelId,
      accountId: identity.accountId,
    })
  ) {
    return true;
  }
  const forwarding =
    approval.kind === "exec"
      ? cfg.approvals?.exec
      : approval.kind === "plugin"
        ? cfg.approvals?.plugin
        : undefined;
  if (
    !forwarding?.enabled ||
    (forwarding.mode ?? "session") === "session" ||
    !matchesApprovalRequestFilters({
      request: approval.route,
      agentFilter: forwarding.agentFilter,
      sessionFilter: forwarding.sessionFilter,
      fallbackAgentIdFromSessionKey: true,
    })
  ) {
    return false;
  }
  return (forwarding.targets ?? []).some(
    (forwarded) =>
      forwarded.channel === identity.channelId &&
      forwardTargetMatches(forwarded.to, target, identity) &&
      (!forwarded.accountId || forwarded.accountId === identity.accountId),
  );
}

export function createChannelNotificationDestination(params: {
  getRuntimeConfig: () => OpenClawConfig;
  isViewedByProfile?: (profileId: string, sessionKey: string) => boolean;
  getSessionRowProjection?: () => Pick<SessionRowProjection, "readCapabilityEntry"> | undefined;
  getNativeApprovalRouteCoordinator?: () => ApprovalNativeRouteCoordinator | undefined;
}): ChannelNotificationDestination {
  const { getRuntimeConfig } = params;

  const listCandidates = async (
    intent: NotificationIntent,
    approval: ApprovalDelivery | undefined,
  ): Promise<ChannelNotificationCandidate[]> => {
    const profileIds = intent.recipient
      ? [intent.recipient.profileId]
      : (await readUserProfileSnapshot()).profiles.map((profile) => profile.id);
    const { values: channelSettings } = await getUserPreferenceValues(
      profileIds,
      CHANNEL_NOTIFICATION_PREFERENCES_KEY,
    );
    const enabledProfileIds = profileIds.filter((profileId) =>
      hasEnabledChannelNotificationAccount(channelSettings.get(profileId)),
    );
    if (enabledProfileIds.length === 0) {
      return [];
    }
    const { values: accountDefaults } = await getUserPreferenceValues(
      enabledProfileIds,
      WEB_PUSH_USER_PREFERENCES_KEY,
    );
    const cfg = getRuntimeConfig();
    const coordinator = params.getNativeApprovalRouteCoordinator?.();
    const candidates: ChannelNotificationCandidate[] = [];
    for (const profileId of enabledProfileIds) {
      for (const { identity } of await listCanonicalUserChannelIdentities(profileId)) {
        const preferences = resolveEffectiveChannelNotificationPreferences({
          user: accountDefaults.get(profileId),
          channels: channelSettings.get(profileId),
          identity,
        });
        if (
          !webPushCategoryEnabled(preferences, intent.category) ||
          isWebPushQuietHours(preferences) ||
          !(intent.accountWide || webPushAgentAllowed(preferences, intent.agentId))
        ) {
          continue;
        }
        if (approval && routeMatches(approval.origin, identity)) {
          continue;
        }
        const { messaging, resolution } = resolveChannelNotificationDirectTarget(cfg, identity);
        if (resolution?.kind !== "direct") {
          if (messaging) {
            noteChannelNotificationReachability(
              identity,
              resolution?.kind === "unreachable" ? resolution.reason : NO_DIRECT_MESSAGES,
            );
          } else {
            log.info("channel notification skipped: channel not loaded", {
              category: intent.category,
              channel: identity.channelId,
            });
          }
          continue;
        }
        if (
          approval &&
          isApprovalAlreadyForwarded({ cfg, approval, identity, target: resolution, coordinator })
        ) {
          continue;
        }
        candidates.push({
          profileId,
          identity,
          target: resolution,
          detailLevel: preferences.detailLevel,
          sessionScope: preferences.sessionScope,
        });
      }
    }
    return candidates;
  };

  const refreshDeferredCandidate = async (
    candidate: ChannelNotificationCandidate,
    intent: NotificationIntent,
  ): Promise<ChannelNotificationCandidate | undefined> => {
    const [{ values: channelSettings }, { values: accountDefaults }] = await Promise.all([
      getUserPreferenceValues([candidate.profileId], CHANNEL_NOTIFICATION_PREFERENCES_KEY),
      getUserPreferenceValues([candidate.profileId], WEB_PUSH_USER_PREFERENCES_KEY),
    ]);
    if (!hasEnabledChannelNotificationAccount(channelSettings.get(candidate.profileId))) {
      return undefined;
    }
    const preferences = resolveEffectiveChannelNotificationPreferences({
      user: accountDefaults.get(candidate.profileId),
      channels: channelSettings.get(candidate.profileId),
      identity: candidate.identity,
    });
    if (
      !webPushCategoryEnabled(preferences, intent.category) ||
      isWebPushQuietHours(preferences) ||
      !(intent.accountWide || webPushAgentAllowed(preferences, intent.agentId))
    ) {
      return undefined;
    }
    const cfg = getRuntimeConfig();
    const { messaging, resolution } = resolveChannelNotificationDirectTarget(
      cfg,
      candidate.identity,
    );
    if (resolution?.kind !== "direct") {
      if (messaging) {
        noteChannelNotificationReachability(
          candidate.identity,
          resolution?.kind === "unreachable" ? resolution.reason : NO_DIRECT_MESSAGES,
        );
      }
      return undefined;
    }
    return {
      profileId: candidate.profileId,
      identity: candidate.identity,
      target: resolution,
      detailLevel: preferences.detailLevel,
      sessionScope: preferences.sessionScope,
    };
  };

  const deliverIntent = async (
    intent: NotificationIntent,
    approval?: ApprovalDelivery & { isCurrent: () => boolean },
  ): Promise<number> => {
    const listed = await listCandidates(intent, approval);
    if (listed.length === 0) {
      return 0;
    }
    const { sendDurableMessageBatchCore } = await import("../channels/message/runtime.js");
    const matchesLegacyReplyOrigin = (candidate: ChannelNotificationCandidate): boolean => {
      const replied = intent.replyOrigin;
      return Boolean(
        replied &&
        routeMatches(replied, candidate.identity) &&
        (!replied.to || forwardTargetMatches(replied.to, candidate.target, candidate.identity)),
      );
    };
    const confirmedReplyOrigins = intent.replyOrigins ?? [];
    const matchesConfirmedReplyOriginSynchronously = (
      candidate: ChannelNotificationCandidate,
    ): boolean =>
      confirmedReplyOrigins.some(
        (replied) =>
          routeMatches(replied, candidate.identity) &&
          (!replied.to || forwardTargetMatches(replied.to, candidate.target, candidate.identity)) &&
          normalizeThreadId(replied.threadId) === normalizeThreadId(candidate.target.threadId),
      );
    const matchesRepliedOriginSynchronously = (candidate: ChannelNotificationCandidate): boolean =>
      matchesLegacyReplyOrigin(candidate) || matchesConfirmedReplyOriginSynchronously(candidate);
    type PreparedMessage = ChannelNotificationCandidate & { sessionLabel?: string };
    type AdmittedBatch = {
      cfg: OpenClawConfig;
      url: string | undefined;
      agentName: string | undefined;
      messages: PreparedMessage[];
    };
    const admitCandidates = async (
      targetCandidates: readonly ChannelNotificationCandidate[],
      options: { recheckPreferences: boolean },
    ): Promise<AdmittedBatch | undefined> => {
      if (targetCandidates.length === 0) {
        return undefined;
      }
      const linked = await Promise.all(
        targetCandidates.map(
          async (candidate) =>
            (await readCanonicalUserChannelIdentityProfileId(candidate.identity)) ===
            candidate.profileId,
        ),
      );
      const linkedCandidates = targetCandidates.filter((_, index) => linked[index]);
      if (linkedCandidates.length === 0) {
        return undefined;
      }
      const candidates = options.recheckPreferences
        ? (
            await Promise.all(
              linkedCandidates.map((candidate) => refreshDeferredCandidate(candidate, intent)),
            )
          ).filter(
            (candidate): candidate is ChannelNotificationCandidate => candidate !== undefined,
          )
        : linkedCandidates;
      if (candidates.length === 0) {
        return undefined;
      }
      return await withNotificationSessionFacts(
        { getRuntimeConfig, sessionKeys: intent.sessionKeys, agentId: intent.agentId },
        async (facts) => {
          const catalog = await prepareUserProfileCatalog();
          try {
            await facts.publication(intent.recipient?.prepare)?.();
            const cfg = getRuntimeConfig();
            const snapshot = { cfg, sessions: facts.read(cfg) };
            const path = resolveNotificationPath(intent, cfg, snapshot);
            if (path === undefined) {
              return undefined;
            }
            const url = resolveNotificationLinkUrl(cfg, path);
            const recipientProfileId = currentNotificationRecipientProfileId(intent, catalog);
            if (intent.recipient && !recipientProfileId) {
              return undefined;
            }
            const origin =
              intent.category === "agent-finished" || intent.category === "scheduled-task-finished"
                ? undefined
                : sessionOrigin(intent, snapshot);
            const viewedSessionKey =
              intent.sessionKeys.length === 1 ? intent.sessionKeys[0] : undefined;
            let sessionLabel: { value: string | undefined } | undefined;
            const messages: PreparedMessage[] = [];
            for (const candidate of candidates) {
              let profile: ReturnType<typeof catalog.readCurrentIdentity>;
              try {
                profile = catalog.readCurrentIdentity(candidate.profileId);
              } catch {
                continue;
              }
              if (profile?.profileId !== candidate.profileId) {
                continue;
              }
              if (intent.recipient && profile.profileId !== recipientProfileId) {
                continue;
              }
              if (routeMatches(origin, candidate.identity)) {
                continue;
              }
              if (matchesRepliedOriginSynchronously(candidate)) {
                continue;
              }
              if (
                viewedSessionKey !== undefined &&
                params.isViewedByProfile?.(profile.profileId, viewedSessionKey) === true
              ) {
                continue;
              }
              const client = notificationPersonClient({
                cfg,
                profile,
                requiredScopes: intent.requiredScopes,
                ...(intent.visibilityScopes ? { visibilityScopes: intent.visibilityScopes } : {}),
              });
              if (!client || !canNotificationRecipientReceive(intent, snapshot, client)) {
                continue;
              }
              if (
                !isNotificationSessionInScope({
                  intent,
                  snapshot,
                  profileId: profile.profileId,
                  scope: candidate.sessionScope,
                  readProjection: () => params.getSessionRowProjection?.(),
                  readProfileId: (id) => {
                    try {
                      return catalog.readCurrentIdentity(id)?.profileId;
                    } catch {
                      return undefined;
                    }
                  },
                })
              ) {
                continue;
              }
              if (candidate.detailLevel !== "private") {
                sessionLabel ??= {
                  value: readNotificationSessionLabel(
                    intent,
                    snapshot,
                    params.getSessionRowProjection?.(),
                  ),
                };
              }
              messages.push({ ...candidate, sessionLabel: sessionLabel?.value });
            }
            if (messages.length === 0) {
              return undefined;
            }
            return {
              cfg,
              url,
              agentName: readNotificationAgentName(intent, cfg),
              messages,
            };
          } finally {
            catalog.release();
          }
        },
      );
    };
    const confirmedAliasOrigins =
      intent.category === "scheduled-task-finished" ? (intent.replyOrigins ?? []) : [];
    const immediateCandidates: ChannelNotificationCandidate[] = [];
    const deferredCandidates: Array<{
      candidate: ChannelNotificationCandidate;
      messaging: ChannelMessagingAdapter;
      matchingOrigins: ResolvedReplyOriginTarget[];
    }> = [];
    for (const candidate of listed) {
      if (matchesRepliedOriginSynchronously(candidate)) {
        continue;
      }
      if (confirmedAliasOrigins.length === 0) {
        immediateCandidates.push(candidate);
        continue;
      }
      const candidateThreadId = normalizeThreadId(candidate.target.threadId);
      const matchingOrigins = confirmedAliasOrigins.filter(
        (replied): replied is ResolvedReplyOriginTarget =>
          Boolean(replied.to) &&
          routeMatches(replied, candidate.identity) &&
          normalizeThreadId(replied.threadId) === candidateThreadId,
      );
      const messaging =
        matchingOrigins.length > 0
          ? getLoadedChannelPlugin(candidate.identity.channelId)?.messaging
          : undefined;
      if (messaging?.resolveOutboundSessionRoute) {
        deferredCandidates.push({ candidate, messaging, matchingOrigins });
      } else {
        immediateCandidates.push(candidate);
      }
    }
    if (immediateCandidates.length === 0 && deferredCandidates.length === 0) {
      return 0;
    }
    const isIntentCurrent = () =>
      !(
        intent.questionPending?.() === false ||
        (intent.recipient && !intent.recipient.isCurrent()) ||
        (approval && !approval.isCurrent())
      );
    let summaryPromise: Promise<string | undefined> | undefined;
    let summaryRequested = false;
    const readSummaryOnce = (): Promise<string | undefined> | undefined => {
      if (!summaryRequested) {
        summaryRequested = true;
        summaryPromise = intent.readSummary?.();
      }
      return summaryPromise;
    };
    const sendPreparedMessage = async (
      batch: Pick<AdmittedBatch, "cfg" | "url" | "agentName">,
      message: PreparedMessage,
      summary: string | undefined,
    ): Promise<boolean> => {
      try {
        const outcome = await sendDurableMessageBatchCore({
          cfg: batch.cfg,
          channel: message.identity.channelId,
          to: message.target.to,
          accountId: message.identity.accountId,
          ...(message.target.threadId !== undefined ? { threadId: message.target.threadId } : {}),
          payloads: [
            buildNotificationChatPayload({
              copy: renderNotificationCopy(
                intent,
                message.detailLevel,
                { sessionLabel: message.sessionLabel, agentName: batch.agentName },
                summary,
              ),
              ...(batch.url ? { url: batch.url } : {}),
            }),
          ],
          skipQueue: true,
        });
        if (outcome.status === "failed" || outcome.status === "partial_failed") {
          throw outcome.error;
        }
        if (outcome.status === "sent") {
          noteChannelNotificationReachability(message.identity, undefined);
          return true;
        }
        return false;
      } catch (error) {
        const reason = getLoadedChannelPlugin(
          message.identity.channelId,
        )?.messaging?.describeDirectSendFailure?.({
          cfg: batch.cfg,
          accountId: message.identity.accountId,
          error,
        });
        if (reason) {
          noteChannelNotificationReachability(message.identity, reason);
          return false;
        }
        log.warn("channel notification delivery failed", {
          category: intent.category,
          channel: message.identity.channelId,
          error: formatErrorMessage(error),
          retry: false,
        });
        return false;
      }
    };
    const deferredTasks =
      deferredCandidates.length > 0
        ? (() => {
            const lookupCfg = getRuntimeConfig();
            const agentId = intent.agentId ?? DEFAULT_AGENT_ID;
            const resolveDestination = createOutboundSessionRouteResolver(lookupCfg, agentId);
            return deferredCandidates.map(async ({ candidate, messaging, matchingOrigins }) => {
              if (
                (await readCanonicalUserChannelIdentityProfileId(candidate.identity)) !==
                candidate.profileId
              ) {
                return 0;
              }
              const matched = await matchesResolvedReplyOrigin({
                cfg: lookupCfg,
                candidate,
                messaging,
                matchingOrigins,
                resolveDestination,
              });
              if (matched || !isIntentCurrent()) {
                return 0;
              }
              const admitted = await admitCandidates([candidate], { recheckPreferences: true });
              const admittedMessage = admitted?.messages[0];
              if (!admitted || !admittedMessage) {
                return 0;
              }
              const summary =
                admittedMessage.detailLevel === "detailed" ? await readSummaryOnce() : undefined;
              if (!isIntentCurrent()) {
                return 0;
              }
              return (await sendPreparedMessage(admitted, admittedMessage, summary)) ? 1 : 0;
            });
          })()
        : [];
    const immediateTask = (async (): Promise<number> => {
      if (immediateCandidates.length === 0) {
        return 0;
      }
      const admitted = await admitCandidates(immediateCandidates, { recheckPreferences: false });
      if (!admitted) {
        return 0;
      }
      const summary = admitted.messages.some((message) => message.detailLevel === "detailed")
        ? await readSummaryOnce()
        : undefined;
      if (!isIntentCurrent()) {
        return 0;
      }
      const results = await Promise.all(
        admitted.messages.map((message) => sendPreparedMessage(admitted, message, summary)),
      );
      return results.filter(Boolean).length;
    })();
    const counts = await Promise.all([immediateTask, ...deferredTasks]);
    return counts.reduce((total, count) => total + count, 0);
  };

  return {
    deliver(intent) {
      return deliverIntent(intent)
        .then((sent) => sent > 0)
        .catch((error: unknown) => {
          log.warn("channel notification delivery could not complete", {
            category: intent.category,
            error: formatErrorMessage(error),
            retry: false,
          });
          return false;
        });
    },
    async handleApprovalRequested(record, kind) {
      if (record.resolvedAtMs !== undefined || record.expiresAtMs <= Date.now()) {
        return false;
      }
      const source = isRecord(record.request) ? record.request : undefined;
      const agentId = normalizeOptionalString(source?.agentId);
      const sessionKey = normalizeOptionalString(source?.sessionKey);
      const originChannel = normalizeOptionalString(source?.turnSourceChannel);
      const detail = approvalRequestDetail(record.request, { fenceCommand: true });
      const intent = approvalNotificationIntent({
        approvalId: record.id,
        terminal: false,
        ...(detail ? { detail } : {}),
        ...(agentId ? { agentId } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        canReceive: ({ cfg, client, sessionAccess }) =>
          client.connect.scopes?.includes(ADMIN_SCOPE) === true ||
          (Boolean(record.requestedByProfileId) &&
            record.requestedByProfileId === client.authenticatedUserProfile?.profileId &&
            (record.approvalReviewerDeviceIds ?? []).length === 0 &&
            canAccessApprovalSession({
              cfg,
              client,
              ...readApprovalRequestSource(record),
              prepared: sessionAccess(),
            })),
      });
      const sent = await deliverIntent(
        { ...intent, visibilityScopes: [ADMIN_SCOPE] },
        {
          kind,
          route: { ...(agentId ? { agentId } : {}), ...(sessionKey ? { sessionKey } : {}) },
          ...(originChannel
            ? {
                origin: {
                  channel: originChannel,
                  accountId: normalizeOptionalString(source?.turnSourceAccountId),
                },
              }
            : {}),
          isCurrent: () => record.resolvedAtMs === undefined && record.expiresAtMs > Date.now(),
        },
      );
      return sent > 0;
    },
  };
}
