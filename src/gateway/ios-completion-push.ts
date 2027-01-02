import { captureSessionEntryView } from "../config/sessions/session-entry-view.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadOrCreateProcessDeviceIdentityAsync } from "../infra/device-identity-async.js";
import { withCurrentDevicePairingSnapshot } from "../infra/device-pairing-worker.js";
import {
  clearApnsRegistrationIfCurrent,
  loadApnsRegistration,
  sendApnsAgentFinished,
  shouldClearStoredApnsRegistration,
} from "../infra/push-apns.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { SESSION_ID_RE } from "../sessions/session-id.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import {
  canNotificationRecipientReceive,
  notificationSessionAccess,
  withNotificationSessionFacts,
} from "./notification-authority.js";
import type { NotificationDestination } from "./notification-delivery.js";
import { renderNotificationCopy, type NotificationIntent } from "./notification-intent.js";
import { prepareDeviceTokenBindingLookup } from "./openclaw-id/device-token-binding.js";
import { prepareOpenClawIdTunnelPrincipalLookup } from "./openclaw-id/tunnel-principal.js";
import { READ_SCOPE } from "./operator-scopes.js";
import { resolveGlobalAwareNodeChatDeliveryKeys } from "./server-methods/chat-broadcast.js";
import { resolveNodePushTransport } from "./server-methods/node-push-transport.js";
import type { GatewayClient } from "./server-methods/types.js";
import { canReceiveSessionEvent } from "./session-sharing.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";
import { currentPushDevice, pushDeviceClient } from "./web-push-authority.js";

const log = createSubsystemLogger("gateway/ios-push");

type Requester = NonNullable<NotificationIntent["iosCompletion"]>;

export async function resolveIosPushDestination(params: {
  getRuntimeConfig: () => OpenClawConfig;
  client: GatewayClient;
  nodeId: string;
  sessionKey: string;
  expectedSessionId?: string;
}) {
  const { getRuntimeConfig, nodeId, client, expectedSessionId } = params;
  const { agentId, canonicalKey } = resolveSessionStoreIdentity({
    cfg: getRuntimeConfig(),
    sessionKey: params.sessionKey,
  });
  if (isIncognitoSessionKey(canonicalKey)) {
    return undefined;
  }
  const sessionKeys = [canonicalKey];
  const [gateway, devicePeer, principal] = await Promise.all([
    loadOrCreateProcessDeviceIdentityAsync(),
    prepareDeviceTokenBindingLookup(),
    prepareOpenClawIdTunnelPrincipalLookup(),
  ]);
  const profile = await prepareUserProfileCatalog();
  try {
    return await withNotificationSessionFacts({ getRuntimeConfig, sessionKeys, agentId }, (facts) =>
      withCurrentDevicePairingSnapshot(
        undefined,
        (paired) => ({
          start: () => {
            const cfg = getRuntimeConfig();
            const sessions = facts.read(cfg);
            const target = sessions.get(canonicalKey)?.target;
            const sessionId = target?.entry.sessionId;
            if (
              !sessionId ||
              !SESSION_ID_RE.test(sessionId) ||
              target.agentId !== agentId ||
              target.canonicalKey !== canonicalKey ||
              target.entry.incognito ||
              (expectedSessionId !== undefined && expectedSessionId !== sessionId)
            ) {
              return undefined;
            }
            const device = paired.find((candidate) => candidate.deviceId === nodeId);
            const recipient = currentPushDevice(
              { cfg, profile, principal, devicePeer, requiredScopes: [READ_SCOPE] },
              { deviceId: nodeId, userProfileId: device?.tokens?.operator?.person?.profileId },
              device,
            );
            if (
              !recipient ||
              (recipient.principal?.kind === "member" && !recipient.userProfileId)
            ) {
              return undefined;
            }
            for (const actor of [client, pushDeviceClient(recipient, nodeId, "ios")]) {
              if (
                !canReceiveSessionEvent({
                  cfg,
                  client: actor,
                  sessionKeys,
                  agentId,
                  event: "chat",
                  prepared: notificationSessionAccess({ cfg, sessions }, actor),
                })
              ) {
                return undefined;
              }
            }
            return { gatewayDeviceId: gateway.deviceId, sessionId };
          },
        }),
        facts.publication(),
      ),
    );
  } finally {
    profile.release();
  }
}

export function createIosCompletionDestination(
  getRuntimeConfig: () => OpenClawConfig,
  isViewed: (deviceId: string, sessionKey: string) => boolean,
): NotificationDestination {
  function isViewedOnPhone(deviceId: string, sessionKeys: readonly string[]) {
    return sessionKeys.some((key) => isViewed(deviceId, key));
  }
  async function send(intent: NotificationIntent, requester: Requester) {
    const { sessionKeys } = intent;
    const agentId = requester.agentId ?? intent.agentId;
    const routingConfig = getRuntimeConfig();
    const run = resolveSessionStoreIdentity({
      cfg: routingConfig,
      sessionKey: requester.sessionKey,
      agentId,
    });
    const matchesRun = (cfg: OpenClawConfig) => {
      const aliases = resolveGlobalAwareNodeChatDeliveryKeys({
        cfg,
        sessionKey: run.canonicalKey,
        agentId: run.agentId,
      });
      return sessionKeys.every((key) => aliases.includes(key));
    };
    if (!matchesRun(routingConfig)) {
      return;
    }
    const { deviceId: nodeId, profileId, sessionId } = requester;
    const conversation = captureSessionEntryView(requester, ["sessionId"]);
    const registration = await loadApnsRegistration(nodeId);
    if (!registration || registration.updatedAtMs !== requester.currentVersion()) {
      return;
    }
    const transport = await resolveNodePushTransport(registration, getRuntimeConfig());
    if (!transport.ok) {
      log.warn("Agent finished: push transport unavailable");
      return;
    }
    const [gateway, devicePeer, principal] = await Promise.all([
      loadOrCreateProcessDeviceIdentityAsync(),
      prepareDeviceTokenBindingLookup(),
      prepareOpenClawIdTunnelPrincipalLookup(),
    ]);
    const isCurrent = async () => {
      const profile = profileId ? await prepareUserProfileCatalog() : undefined;
      try {
        return await withNotificationSessionFacts(
          { getRuntimeConfig, sessionKeys: [run.canonicalKey], agentId: run.agentId },
          async (facts) =>
            (await withCurrentDevicePairingSnapshot(
              undefined,
              (paired) => ({
                start: () => {
                  const device = paired.find((candidate) => candidate.deviceId === nodeId);
                  const cfg = getRuntimeConfig();
                  const target = currentPushDevice(
                    { cfg, profile, principal, devicePeer, requiredScopes: intent.requiredScopes },
                    { deviceId: nodeId, userProfileId: profileId },
                    device,
                  );
                  const person = device?.tokens?.operator?.person;
                  if (
                    !target ||
                    target.principal?.peerKey !== requester.peerKey ||
                    (person && person.profileId !== target.userProfileId)
                  ) {
                    return false;
                  }
                  const current = facts.read(cfg).get(run.canonicalKey);
                  if (
                    !matchesRun(cfg) ||
                    !current?.target ||
                    current.target.agentId !== run.agentId ||
                    current.target.canonicalKey !== run.canonicalKey ||
                    !conversation.matches(current.target.entry)
                  ) {
                    return false;
                  }
                  const sessions = new Map(sessionKeys.map((key) => [key, current]));
                  return (
                    canNotificationRecipientReceive(
                      intent,
                      { cfg, sessions },
                      pushDeviceClient(target, nodeId, "ios"),
                    ) &&
                    requester.currentVersion() === registration.updatedAtMs &&
                    !isViewedOnPhone(nodeId, sessionKeys)
                  );
                },
              }),
              facts.publication(),
            )) === true,
        );
      } finally {
        profile?.release();
      }
    };
    const result = await sendApnsAgentFinished({
      ...transport.transport,
      nodeId,
      gatewayDeviceId: gateway.deviceId,
      sessionId,
      isCurrent,
      ...renderNotificationCopy(intent, "private"),
    });
    if (shouldClearStoredApnsRegistration({ registration, result })) {
      await clearApnsRegistrationIfCurrent({ nodeId, registration });
    }
    if (!result.ok) {
      log.warn("Agent finished: push rejected", { status: result.status });
    }
  }
  return {
    deliver(intent) {
      const { iosCompletion, sessionKeys } = intent;
      if (
        intent.category !== "agent-finished" ||
        !iosCompletion ||
        !sessionKeys.length ||
        !SESSION_ID_RE.test(iosCompletion.sessionId) ||
        !iosCompletion.claim() ||
        !iosCompletion.currentVersion() ||
        isViewedOnPhone(iosCompletion.deviceId, sessionKeys)
      ) {
        return;
      }
      void send(intent, iosCompletion).catch(() => log.warn("Agent finished: push not sent"));
    },
  };
}
