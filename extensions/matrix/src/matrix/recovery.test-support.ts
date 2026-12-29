import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveMatrixAuth, stopSharedClientForAccount } from "./client.js";
import {
  createMatrixPlannedEvents,
  loadMatrixDeliveryPlan,
  persistMatrixDeliveryPlan,
  resolveMatrixDurableDeliveryIdentity,
} from "./delivery-plan.js";
import { MatrixClient } from "./sdk.js";

export async function createMatrixRecoveryTestFixture(params: {
  cfg: OpenClawConfig;
  roomId: string;
}) {
  const auth = await resolveMatrixAuth({ cfg: params.cfg, accountId: "default" });
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(auth.homeserver).hostname)) {
    throw new Error("Matrix recovery fixture requires a loopback homeserver");
  }
  const probe = new MatrixClient(auth.homeserver, auth.accessToken, {
    userId: auth.userId,
    deviceId: auth.deviceId,
    ssrfPolicy: { allowPrivateNetwork: true },
  });
  const transactionScopeId = await probe.getTransactionScopeId().finally(() => probe.stop());
  return {
    async planExists(queueId: string) {
      const identity = resolveMatrixDurableDeliveryIdentity({
        queueId,
        partIndex: 0,
        partCount: 1,
      });
      if (!identity) {
        throw new Error("Matrix fixture identity missing");
      }
      return (
        (await loadMatrixDeliveryPlan({
          identity,
          accountId: "default",
          roomId: params.roomId,
          transactionScopeId,
          wireEventType: "m.room.message",
        })) !== null
      );
    },
    async seedSavedDelivery(queueId: string) {
      const identity = resolveMatrixDurableDeliveryIdentity({
        queueId,
        partIndex: 0,
        partCount: 1,
      });
      if (!identity) {
        throw new Error("Matrix fixture identity missing");
      }
      const events = createMatrixPlannedEvents({
        identity,
        events: [{ receiptKind: "text", content: { msgtype: "m.text", body: "fixture" } }],
      });
      const transactionId = events[0]!.transactionId;
      const target = {
        identity,
        accountId: "default",
        roomId: params.roomId,
        transactionScopeId,
        wireEventType: "m.room.message" as const,
      };
      await persistMatrixDeliveryPlan({
        ...target,
        events,
        dispatch: {
          roomId: params.roomId,
          eventType: "m.room.message",
          transactionId,
          requestPath: `/_matrix/client/v3/rooms/${encodeURIComponent(params.roomId)}/send/m.room.message/${transactionId}`,
        },
      });
      return {
        transactionId,
        planExists: async () => (await loadMatrixDeliveryPlan(target)) !== null,
      };
    },
    stop: () => stopSharedClientForAccount(auth),
  };
}
