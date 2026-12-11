import { createHash } from "node:crypto";
import {
  extractErrorCode,
  formatErrorMessage,
  readErrorName,
} from "@openclaw/normalization-core/error-coercion";
import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  isWebPushQuietHours,
  normalizeWebPushDisplayLabel,
  webPushAgentAllowed,
  webPushCategoryEnabled,
} from "../infra/push-web-preferences.js";
import {
  hasBoundWebPushSubscriptions,
  prepareWebPushNotificationSender,
  type BoundWebPushSubscription,
} from "../infra/push-web.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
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
import type { SessionRowProjection } from "./session-row-projection.js";
import { hasSessionReadAccessChanged } from "./session-sharing-policy.js";
import type { SessionViewerPresenceDeclarations } from "./session-viewer-presence.js";
import {
  canLocalOwnerReceiveOfflineSessionTarget,
  listCurrentWebPushTargets,
  withCurrentWebPushAuthority,
  webPushTargetClient,
} from "./web-push-authority.js";
import { currentWebPushAgentIcon, prepareWebPushAgentIcon } from "./web-push-avatar.js";

const EVENT_PUSH_TTL_SECONDS = 5 * 60;
const log = createSubsystemLogger("gateway/web-push");

/** The authorized session's explicit label for `labelsSession` intents about exactly one session. */
export function readNotificationSessionLabel(
  intent: NotificationIntent,
  snapshot: NotificationAuthoritySnapshot,
  projection: Pick<SessionRowProjection, "readCapabilityEntry"> | undefined,
): string | undefined {
  const sessionKey = intent.sessionKeys.length === 1 ? intent.sessionKeys[0] : undefined;
  if (!intent.labelsSession || !sessionKey) {
    return undefined;
  }
  // Read resident metadata only after authorization; never infer a title from content.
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

/** Sends event intents to offline browsers without expanding live session visibility. */
export function createWebPushNotificationDestination(
  getRuntimeConfig: () => OpenClawConfig,
  viewers?: Pick<SessionViewerPresenceDeclarations, "isViewedOnDevice">,
  getSessionRowProjection?: () => Pick<SessionRowProjection, "readCapabilityEntry"> | undefined,
  resolveSharedOwnerGeneration?: (cfg: OpenClawConfig) => string | null,
): NotificationDestination {
  return {
    deliver(intent: NotificationIntent): void {
      let stage = "subscriptions";
      void (async () => {
        if (!(await hasBoundWebPushSubscriptions())) {
          return;
        }
        stage = "sender";
        const sender = await prepareWebPushNotificationSender();
        stage = "authority";
        const { agentId, sessionKeys, recipient } = intent;
        // Mentions are about their sender, so they carry no agent avatar.
        const preparedIcon =
          intent.category === "human-mentioned"
            ? undefined
            : await prepareWebPushAgentIcon(getRuntimeConfig(), agentId);
        type Binding = Pick<BoundWebPushSubscription, "deviceId" | "userProfileId">;
        type SessionSnapshot = {
          key: string;
          previous: { canonicalKey: string; storePath: string; entry: SessionEntry } | undefined;
        };
        type PendingSummary = {
          readSummary: NonNullable<NotificationIntent["readSummary"]>;
          allowedBindings: ReadonlyMap<string, Binding>;
          sessions: SessionSnapshot[];
        };
        type Delivery = Awaited<ReturnType<typeof sender>>[];
        const preparation = {
          getRuntimeConfig,
          resolveSharedOwnerGeneration,
          sessionKeys,
          agentId,
          preparePublication: recipient?.prepare,
        };
        const runPass = (recheck?: {
          allowedBindings: ReadonlyMap<string, Binding>;
          sessions: SessionSnapshot[];
          summary: string | undefined;
        }) =>
          withCurrentWebPushAuthority<Delivery | PendingSummary>(preparation, (authority) => {
            if (recheck) {
              for (const { key, previous } of recheck.sessions) {
                const current = authority.sessions.get(key)?.target;
                const unchanged = previous
                  ? current &&
                    current.canonicalKey === previous.canonicalKey &&
                    current.storePath === previous.storePath &&
                    !hasSessionReadAccessChanged(previous.entry, current.entry)
                  : !current;
                if (!unchanged) {
                  return undefined;
                }
              }
            }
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
              subscriptions: recheck
                ? authority.subscriptions.filter(({ subscriptionId, deviceId, userProfileId }) => {
                    const binding = recheck.allowedBindings.get(subscriptionId);
                    return (
                      binding?.deviceId === deviceId && binding.userProfileId === userProfileId
                    );
                  })
                : authority.subscriptions,
              requiredScopes: intent.requiredScopes,
              ...(intent.visibilityScopes ? { visibilityScopes: intent.visibilityScopes } : {}),
            });
            // Only an unambiguous session can be matched against one device's viewer declarations.
            const viewedSessionKey = sessionKeys.length === 1 ? sessionKeys[0] : undefined;
            const agentIcon = currentWebPushAgentIcon(cfg, preparedIcon);
            const agentName = readNotificationAgentName(intent, cfg);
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
              if (
                !webPushCategoryEnabled(preferences, intent.category) ||
                isWebPushQuietHours(preferences) ||
                !(intent.accountWide || webPushAgentAllowed(preferences, agentId))
              ) {
                continue;
              }
              const client = webPushTargetClient(target);
              if (!canNotificationRecipientReceive(intent, authority, client)) {
                continue;
              }
              if (
                target.localOwner &&
                !canLocalOwnerReceiveOfflineSessionTarget({
                  sessionKeys,
                  sessions: authority.sessions,
                  client,
                })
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
              if (
                intent.category === "agent-finished" &&
                viewedSessionKey !== undefined &&
                viewers?.isViewedOnDevice(target.subscription.deviceId, viewedSessionKey) === true
              ) {
                // This device already shows the reply; other devices and categories still notify.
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
            const readSummary = intent.readSummary;
            if (
              !recheck &&
              readSummary &&
              recipients.some(({ preferences }) => preferences.detailLevel === "detailed")
            ) {
              const allowedBindings = new Map<string, Binding>();
              for (const { subscription } of recipients) {
                allowedBindings.set(subscription.subscriptionId, {
                  deviceId: subscription.deviceId,
                  userProfileId: subscription.userProfileId,
                });
              }
              const sessions = sessionKeys.map((key) => {
                const target = authority.sessions.get(key)?.target;
                return {
                  key,
                  previous: target
                    ? {
                        canonicalKey: target.canonicalKey,
                        storePath: target.storePath,
                        entry: { ...target.entry },
                      }
                    : undefined,
                };
              });
              return { start: () => ({ readSummary, allowedBindings, sessions }) };
            }
            const topic = createHash("sha256").update(intent.tag).digest("base64url").slice(0, 32);
            return {
              start: () => {
                // The recipient owner fences dismissal, expiry, session replacement and Gateway
                // teardown after preparation. No awaited work may separate it from the send.
                if (recipient && !recipient.isCurrent()) {
                  return [];
                }
                const summary = recheck?.summary;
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
                    summary,
                  );
                  const prefix = preferences.label ? `${preferences.label} · ` : "";
                  const title = `${prefix}${copy.title}`;
                  const body = copy.body;
                  const icon = preferences.detailLevel === "private" ? undefined : agentIcon;
                  const url = resolveControlUiWebPushUrl(cfg, path, viaOpenClawId);
                  const key = JSON.stringify({ title, body, icon, url });
                  const group = groups.get(key) ?? { title, body, icon, url, subscriptions: [] };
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
                        ...(group.icon ? { icon: group.icon } : {}),
                        tag: intent.tag,
                        renotify: false,
                        url: group.url,
                      },
                      deliveryOptions: {
                        TTL: EVENT_PUSH_TTL_SECONDS,
                        urgency: intent.urgency,
                        topic,
                      },
                    }),
                  ),
                );
              },
            };
          });
        let groupedResults = await runPass();
        if (groupedResults && "readSummary" in groupedResults) {
          const { readSummary, allowedBindings, sessions } = groupedResults;
          const summary = await readSummary.call(intent);
          if (recipient && !recipient.isCurrent()) {
            return;
          }
          groupedResults = await runPass({ allowedBindings, sessions, summary });
        }
        if (!Array.isArray(groupedResults)) {
          return;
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
      });
    },
  };
}
