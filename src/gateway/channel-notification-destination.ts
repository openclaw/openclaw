// Delivers notification intents to the direct messages of people's linked channel
// accounts. Every send starts from the person: their current links, their settings,
// their current named role and their current session access.
import { normalizeOptionalString } from "@openclaw/normalization-core";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getLoadedChannelPlugin } from "../channels/plugins/index.js";
import type { ChannelDirectTarget } from "../channels/plugins/types.core.js";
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
  /** The request's agent and session, matched against forwarding filters. */
  route: { agentId?: string; sessionKey?: string };
  /** The chat route the request came from; the forwarder already answers there. */
  origin?: ChannelRoute;
};

export type ChannelNotificationDestination = NotificationDestination & {
  /** Sends a pending approval's request alert; resolution sends nothing (see docs). */
  handleApprovalRequested: <TPayload>(
    record: ExecApprovalRecord<TPayload>,
    kind: ChannelApprovalKind,
  ) => Promise<boolean>;
};

function routeMatches(route: ChannelRoute | undefined, identity: UserChannelIdentity): boolean {
  if (!route?.channel || route.channel !== identity.channelId) {
    return false;
  }
  // An origin without an account id may be any account of that channel; skipping is the safe side.
  return !route.accountId || route.accountId === identity.accountId;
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

/**
 * True when a forwarding target names this person's DM: the same target, their sender id, or
 * the same conversation once the channel normalizes both (`telegram:123` and `123`).
 */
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

/**
 * True when existing approval forwarding or a native approval handler already covers this DM.
 * An account with an active native approval handler owns approval delivery on that account,
 * even for requests its own filters skip; that rare gap is accepted over request-level routing.
 */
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
  /** Suppresses a person who is currently viewing the session in the Control UI. */
  isViewedByProfile?: (profileId: string, sessionKey: string) => boolean;
  getSessionRowProjection?: () => Pick<SessionRowProjection, "readCapabilityEntry"> | undefined;
  getNativeApprovalRouteCoordinator?: () => ApprovalNativeRouteCoordinator | undefined;
}): ChannelNotificationDestination {
  const { getRuntimeConfig } = params;

  /** Linked accounts whose settings accept this intent and that resolve to a direct target. */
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
        // Only a direct message reaches one person; nothing falls back to a shared chat.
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

  /** Rechecks links and authority, then starts every send. Resolves with the sent count. */
  const deliverIntent = async (
    intent: NotificationIntent,
    approval?: ApprovalDelivery & { isCurrent: () => boolean },
  ): Promise<number> => {
    const listed = await listCandidates(intent, approval);
    if (listed.length === 0) {
      return 0;
    }
    // A link removed while settings loaded stops its notification.
    const linked = await Promise.all(
      listed.map(
        async (candidate) =>
          (await readCanonicalUserChannelIdentityProfileId(candidate.identity)) ===
          candidate.profileId,
      ),
    );
    const candidates = listed.filter((_, index) => linked[index]);
    if (candidates.length === 0) {
      return 0;
    }
    const { sendDurableMessageBatchCore } = await import("../channels/message/runtime.js");
    const prepared = await withNotificationSessionFacts(
      {
        getRuntimeConfig,
        sessionKeys: intent.sessionKeys,
        agentId: intent.agentId,
        retryUnavailableOnce: intent.category === "agent-finished",
      },
      async (facts) => {
        const catalog = await prepareUserProfileCatalog();
        try {
          await facts.publication(intent.recipient?.prepare)?.();
          const cfg = getRuntimeConfig();
          const snapshot = { cfg, sessions: facts.read(cfg) };
          const path = resolveNotificationPath(intent, cfg);
          if (path === undefined) {
            return undefined;
          }
          const url = resolveNotificationLinkUrl(cfg, path);
          const recipientProfileId = currentNotificationRecipientProfileId(intent, catalog);
          if (intent.recipient && !recipientProfileId) {
            return undefined;
          }
          // A finished run skips only the conversation its own reply went to; other intents
          // skip the account the session's conversation is happening in.
          const origin =
            intent.category === "agent-finished" ? undefined : sessionOrigin(intent, snapshot);
          const viewedSessionKey =
            intent.sessionKeys.length === 1 ? intent.sessionKeys[0] : undefined;
          let sessionLabel: { value: string | undefined } | undefined;
          const messages: Array<ChannelNotificationCandidate & { sessionLabel?: string }> = [];
          for (const candidate of candidates) {
            let profile: ReturnType<typeof catalog.readCurrentIdentity>;
            try {
              profile = catalog.readCurrentIdentity(candidate.profileId);
            } catch {
              continue;
            }
            // A merged or removed profile no longer owns this link.
            if (profile?.profileId !== candidate.profileId) {
              continue;
            }
            if (intent.recipient && profile.profileId !== recipientProfileId) {
              continue;
            }
            // The event came from this account's chat; the person already sees it there.
            if (routeMatches(origin, candidate.identity)) {
              continue;
            }
            const replied = intent.replyOrigin;
            if (
              replied &&
              routeMatches(replied, candidate.identity) &&
              (!replied.to ||
                forwardTargetMatches(replied.to, candidate.target, candidate.identity))
            ) {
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
          return { cfg, url, messages };
        } finally {
          catalog.release();
        }
      },
    );
    if (!prepared || prepared.messages.length === 0) {
      return 0;
    }
    const { cfg, url, messages } = prepared;
    const agentName = readNotificationAgentName(intent, cfg);
    // Facts are released: the one bounded summary never holds session leases.
    const summary = messages.some((message) => message.detailLevel === "detailed")
      ? await intent.readSummary?.()
      : undefined;
    // Dismissal, expiry and resolution fences: no awaited work separates them from the sends.
    if (
      (intent.recipient && !intent.recipient.isCurrent()) ||
      (approval && !approval.isCurrent())
    ) {
      return 0;
    }
    const sends = messages.map((message) => ({
      message,
      result: sendDurableMessageBatchCore({
        cfg,
        channel: message.identity.channelId,
        to: message.target.to,
        accountId: message.identity.accountId,
        ...(message.target.threadId !== undefined ? { threadId: message.target.threadId } : {}),
        payloads: [
          buildNotificationChatPayload({
            copy: renderNotificationCopy(
              intent,
              message.detailLevel,
              { sessionLabel: message.sessionLabel, agentName },
              summary,
            ),
            ...(url ? { url } : {}),
          }),
        ],
        // Live only: recovery would replay without this destination's link and access checks.
        skipQueue: true,
      }),
    }));
    let sent = 0;
    for (const { message, result } of sends) {
      // A resolved target can still refuse: a Telegram user who never started the bot, or a
      // Matrix or Google Chat user without an existing DM. Nothing retries; the channel names
      // the refusals the person can fix, which their settings show until a send succeeds.
      try {
        const outcome = await result;
        if (outcome.status === "failed" || outcome.status === "partial_failed") {
          throw outcome.error;
        }
        if (outcome.status === "sent") {
          sent += 1;
          noteChannelNotificationReachability(message.identity, undefined);
        }
      } catch (error) {
        const reason = getLoadedChannelPlugin(
          message.identity.channelId,
        )?.messaging?.describeDirectSendFailure?.({
          cfg,
          accountId: message.identity.accountId,
          error,
        });
        if (reason) {
          noteChannelNotificationReachability(message.identity, reason);
          continue;
        }
        log.warn("channel notification delivery failed", {
          category: intent.category,
          channel: message.identity.channelId,
          error: formatErrorMessage(error),
          retry: false,
        });
      }
    }
    return sent;
  };

  return {
    deliver(intent) {
      void deliverIntent(intent).catch((error: unknown) => {
        log.warn("channel notification delivery could not complete", {
          category: intent.category,
          error: formatErrorMessage(error),
          retry: false,
        });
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
        // A person has no device or connection, so the device-bound requester rules cannot
        // match. Administrators see every approval; otherwise only the requesting person, while
        // the request is not restricted to reviewer devices and the session stays visible.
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
