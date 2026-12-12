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
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import {
  canNotificationRecipientReceive,
  withNotificationSessionFacts,
} from "./notification-authority.js";
import type { NotificationDestination } from "./notification-delivery.js";
import { renderNotificationCopy, type NotificationIntent } from "./notification-intent.js";
import { prepareDeviceTokenBindingLookup } from "./openclaw-id/device-token-binding.js";
import { prepareOpenClawIdTunnelPrincipalLookup } from "./openclaw-id/tunnel-principal.js";
import { resolveNodePushTransport } from "./server-methods/node-push-transport.js";
import { currentPushDevice, pushDeviceClient } from "./web-push-authority.js";

const log = createSubsystemLogger("gateway/ios-push");

type Requester = NonNullable<NotificationIntent["iosCompletion"]>;

export function createIosCompletionDestination(
  getRuntimeConfig: () => OpenClawConfig,
  isViewed: (deviceId: string, sessionKey: string) => boolean,
): NotificationDestination {
  async function send(intent: NotificationIntent, requester: Requester, sessionKey: string) {
    const { deviceId: nodeId, profileId, sessionId } = requester;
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
          { getRuntimeConfig, sessionKeys: [sessionKey], agentId: intent.agentId },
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
                  const sessions = facts.read(cfg);
                  return (
                    sessions.get(sessionKey)?.target?.entry.sessionId === sessionId &&
                    canNotificationRecipientReceive(
                      intent,
                      { cfg, sessions },
                      pushDeviceClient(target, nodeId, "ios"),
                    ) &&
                    requester.currentVersion() === registration.updatedAtMs &&
                    !isViewed(nodeId, sessionKey)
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
      const sessionKey = sessionKeys.length === 1 ? sessionKeys[0] : undefined;
      if (
        intent.category !== "agent-finished" ||
        !iosCompletion ||
        !sessionKey ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(iosCompletion.sessionId) ||
        !iosCompletion.claim() ||
        !iosCompletion.currentVersion() ||
        isViewed(iosCompletion.deviceId, sessionKey)
      ) {
        return;
      }
      void send(intent, iosCompletion, sessionKey).catch(() =>
        log.warn("Agent finished: push not sent"),
      );
    },
  };
}
