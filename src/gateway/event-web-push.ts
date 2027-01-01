import { createHash } from "node:crypto";
import {
  extractErrorCode,
  formatErrorMessage,
  readErrorName,
} from "@openclaw/normalization-core/error-coercion";
import pLimit from "p-limit";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadOrCreateProcessDeviceIdentityAsync } from "../infra/device-identity-async.js";
import {
  isWebPushQuietHours,
  normalizeWebPushDisplayLabel,
  webPushAgentAllowed,
  webPushCategoryEnabled,
  webPushDeviceCategoryMayNotify,
} from "../infra/push-web-preferences.js";
import {
  getWebPushEventBindings,
  prepareWebPushNotificationSender,
  type BoundWebPushSubscription,
  type WebPushSendResult,
} from "../infra/push-web.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { readUserProfileAliasRevision } from "../state/user-profile-events.js";
import { resolveControlUiWebPushUrl } from "./control-ui-shared.js";
import {
  canNotificationRecipientReceive,
  isNotificationSessionInScope,
  currentNotificationRecipientProfileId,
  readNotificationAgentName,
  resolveNotificationPath,
  type NotificationAuthoritySnapshot,
} from "./notification-authority.js";
import type { NotificationDestination } from "./notification-delivery.js";
import { renderNotificationCopy, type NotificationIntent } from "./notification-intent.js";
import { ADMIN_SCOPE } from "./operator-scopes.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import type { SessionViewerPresenceDeclarations } from "./session-viewer-presence.js";
import {
  listCurrentWebPushTargets,
  withCurrentWebPushAuthority,
  webPushTargetClient,
  type CurrentWebPushTarget,
} from "./web-push-authority.js";
import { currentWebPushAgentIcon, prepareWebPushAgentIcon } from "./web-push-avatar.js";

const EVENT_PUSH_TTL_SECONDS = 5 * 60;
const EVENT_PUSH_PREPARATION_CONCURRENCY = 8;
const NEEDS_SUMMARY = Symbol("Web Push needs summary");
const log = createSubsystemLogger("gateway/web-push");

export function readNotificationSessionLabel(
  intent: NotificationIntent,
  snapshot: NotificationAuthoritySnapshot,
  projection: Pick<SessionRowProjection, "readCapabilityEntry"> | undefined,
): string | undefined {
  const sessionKey = intent.sessionKeys.length === 1 ? intent.sessionKeys[0] : undefined;
  if (!intent.labelsSession || !sessionKey) {
    return undefined;
  }
  const authorized = snapshot.sessions.get(sessionKey)?.target;
  const entry = authorized
    ? projection?.readCapabilityEntry({
        agentId: authorized.agentId,
        storePath: authorized.storePath,
        key: authorized.canonicalKey,
      })?.entry
    : undefined;
  return normalizeWebPushDisplayLabel(
    entry?.sessionId === authorized?.entry.sessionId ? entry?.label : undefined,
  );
}

export function createWebPushNotificationDestination(
  getRuntimeConfig: () => OpenClawConfig,
  viewers?: Pick<SessionViewerPresenceDeclarations, "isViewedOnDevice">,
  getSessionRowProjection?: () => Pick<SessionRowProjection, "readCapabilityEntry"> | undefined,
): NotificationDestination {
  const limitPreparation = pLimit(EVENT_PUSH_PREPARATION_CONCURRENCY);
  const knownPreferences = new WeakMap<
    BoundWebPushSubscription,
    {
      preferences: CurrentWebPushTarget["preferences"];
      isCurrent: () => boolean;
      aliasRevision: number;
    }
  >();
  return {
    deliver(notification: NotificationIntent) {
      let intent = notification;
      if (intent.question?.sessionKey) {
        const sessionKeys = [intent.question.sessionKey];
        const canReceive = intent.canReceive;
        intent = {
          ...intent,
          sessionKeys,
          visibilityScopes: [ADMIN_SCOPE],
          visibilityFromDevice: true,
          canReceive: (access) => canReceive({ ...access, sessionKeys }),
        };
      }
      let stage = "subscriptions";
      return (async () => {
        const { agentId, sessionKeys, recipient } = intent;
        const viewedSessionKey =
          intent.category === "agent-finished" && sessionKeys.length === 1
            ? sessionKeys[0]
            : undefined;
        const isViewed = (subscription: BoundWebPushSubscription) =>
          viewedSessionKey !== undefined &&
          viewers?.isViewedOnDevice(subscription.deviceId, viewedSessionKey) === true;
        const eventBindings = await getWebPushEventBindings((subscription) => {
          if (isViewed(subscription)) {
            return false;
          }
          const known = knownPreferences.get(subscription);
          const preferences =
            known?.aliasRevision === readUserProfileAliasRevision() && known.isCurrent()
              ? known.preferences
              : subscription.devicePreferences;
          return (
            webPushDeviceCategoryMayNotify(
              preferences,
              intent.category,
              Boolean(subscription.userProfileId),
            ) &&
            !isWebPushQuietHours(preferences) &&
            (intent.accountWide || webPushAgentAllowed(preferences, agentId))
          );
        });
        if (!eventBindings) {
          return false;
        }
        const publish = async (summary?: { value: string | undefined }) => {
          stage = "sender";
          const sender = await limitPreparation(prepareWebPushNotificationSender);
          const gatewayId = intent.question
            ? (
                await limitPreparation(loadOrCreateProcessDeviceIdentityAsync).catch(
                  () => undefined,
                )
              )?.deviceId
            : undefined;
          stage = "authority";
          const preparedIcon =
            intent.category === "human-mentioned"
              ? undefined
              : await prepareWebPushAgentIcon(getRuntimeConfig(), agentId);
          return withCurrentWebPushAuthority<typeof NEEDS_SUMMARY | WebPushSendResult[][]>(
            {
              getRuntimeConfig,
              sessionKeys,
              agentId,
              preparePublication: recipient?.prepare,
              eventBindings,
              limitPreparation,
            },
            (authority) => {
              const { cfg } = authority;
              const recipientProfileId = currentNotificationRecipientProfileId(
                intent,
                authority.profile,
              );
              if (recipient && !recipientProfileId) {
                return undefined;
              }
              const path = resolveNotificationPath(intent, cfg);
              if (path === undefined) {
                return undefined;
              }
              const targets = listCurrentWebPushTargets({
                ...authority,
                requiredScopes: intent.requiredScopes,
                ...(intent.visibilityScopes ? { visibilityScopes: intent.visibilityScopes } : {}),
                ...(intent.visibilityFromDevice ? { visibilityFromDevice: true } : {}),
              });
              const agentIcon = currentWebPushAgentIcon(cfg, preparedIcon);
              const agentName = readNotificationAgentName(intent, cfg);
              const aliasRevision = readUserProfileAliasRevision();
              let sessionLabel: { value: string | undefined } | undefined;
              const recipients: Array<{
                preferences: (typeof targets)[number]["preferences"];
                sessionLabel?: string;
                subscription: BoundWebPushSubscription;
                viaOpenClawId: boolean;
              }> = [];
              for (const target of targets) {
                if (recipient && target.userProfileId !== recipientProfileId) {
                  continue;
                }
                const { preferences } = target;
                knownPreferences.set(target.subscription, {
                  preferences,
                  isCurrent: authority.preferencesCurrent,
                  aliasRevision,
                });
                if (
                  !webPushCategoryEnabled(preferences, intent.category) ||
                  isWebPushQuietHours(preferences) ||
                  !(intent.accountWide || webPushAgentAllowed(preferences, agentId))
                ) {
                  continue;
                }
                if (
                  !canNotificationRecipientReceive(intent, authority, webPushTargetClient(target))
                ) {
                  continue;
                }
                if (
                  !isNotificationSessionInScope({
                    intent,
                    snapshot: authority,
                    profileId: target.userProfileId,
                    scope: preferences.sessionScope,
                    readProjection: () => getSessionRowProjection?.(),
                    readProfileId: (id) => authority.profile?.readCurrentIdentity(id)?.profileId,
                  })
                ) {
                  continue;
                }
                if (isViewed(target.subscription)) {
                  continue;
                }
                if (preferences.detailLevel !== "private") {
                  sessionLabel ??= {
                    value: readNotificationSessionLabel(
                      intent,
                      authority,
                      getSessionRowProjection?.(),
                    ),
                  };
                }
                recipients.push({
                  preferences,
                  sessionLabel: sessionLabel?.value,
                  subscription: target.subscription,
                  viaOpenClawId: Boolean(target.principal),
                });
              }
              if (
                !summary &&
                intent.readSummary &&
                recipients.some(({ preferences }) => preferences.detailLevel === "detailed") &&
                (!recipient || recipient.isCurrent())
              ) {
                return { start: () => NEEDS_SUMMARY };
              }
              if (recipients.length === 0 || (recipient && !recipient.isCurrent())) {
                return undefined;
              }
              const topic = createHash("sha256")
                .update(intent.tag)
                .digest("base64url")
                .slice(0, 32);
              return {
                start: () => {
                  const ttlSeconds = intent.question
                    ? Math.ceil((intent.question.expiresAtMs - Date.now()) / 1_000)
                    : EVENT_PUSH_TTL_SECONDS;
                  if (intent.questionPending?.() === false || ttlSeconds <= 0) {
                    return [];
                  }
                  const groups = new Map<
                    string,
                    {
                      title: string;
                      body: string;
                      icon?: string;
                      url: string;
                      subscriptions: BoundWebPushSubscription[];
                    }
                  >();
                  for (const {
                    preferences,
                    sessionLabel: label,
                    subscription,
                    viaOpenClawId,
                  } of recipients) {
                    const copy = renderNotificationCopy(
                      intent,
                      preferences.detailLevel,
                      { sessionLabel: label, agentName },
                      summary?.value,
                    );
                    const prefix = preferences.label ? `${preferences.label} · ` : "";
                    const title = `${prefix}${copy.title}`;
                    const body = copy.body;
                    const icon = preferences.detailLevel === "private" ? undefined : agentIcon;
                    const url = resolveControlUiWebPushUrl(cfg, path, viaOpenClawId);
                    const key = JSON.stringify({ title, body, icon, url });
                    const group = groups.get(key) ?? {
                      title,
                      body,
                      icon,
                      url,
                      subscriptions: [],
                    };
                    group.subscriptions.push(subscription);
                    groups.set(key, group);
                  }
                  stage = "delivery";
                  return Promise.all(
                    [...groups.values()].map((group) =>
                      sender({
                        subscriptions: group.subscriptions,
                        payload: {
                          title: group.title,
                          body: group.body,
                          ...(intent.question ? { ordinaryQuestion: true, gatewayId } : {}),
                          ...(group.icon ? { icon: group.icon } : {}),
                          tag: intent.tag,
                          renotify: false,
                          url: group.url,
                        },
                        deliveryOptions: {
                          TTL: ttlSeconds,
                          urgency: intent.urgency,
                          topic,
                        },
                      }),
                    ),
                  );
                },
              };
            },
          );
        };
        let groupedResults = await publish();
        if (groupedResults === NEEDS_SUMMARY) {
          groupedResults = await publish({ value: await intent.readSummary?.() });
        }
        if (!groupedResults || groupedResults === NEEDS_SUMMARY) {
          return false;
        }
        const results = groupedResults.flat();
        const failed = results.filter((result) => !result.ok).length;
        if (failed > 0) {
          log.warn("event Web Push delivery failed", {
            category: intent.category,
            attempted: results.length,
            failed,
          });
        }
        return results.some((result) => result.ok);
      })().catch((error: unknown) => {
        log.warn("event Web Push delivery could not complete", {
          category: intent.category,
          stage,
          error: formatErrorMessage(error),
          errorName: readErrorName(error),
          errorCode: extractErrorCode(error),
          stack: error instanceof Error ? error.stack : undefined,
          retry: false,
        });
        return false;
      });
    },
  };
}
