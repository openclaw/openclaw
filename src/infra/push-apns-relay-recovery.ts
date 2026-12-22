import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import {
  findPublishedNodePairingLifetime,
  peekPublishedNodePairingLifetime,
} from "./device-pairing-publication.js";
import { ApnsRegistrationPairingChangedError } from "./push-apns-store.errors.js";
import { apnsRelayReadSource, loadApnsRegistration } from "./push-apns-store.js";
import type { ApnsRegistration, RelayApnsRegistration } from "./push-apns-store.types.js";

export const apnsRegistrationQueue = new KeyedAsyncQueue();

export class StaleRelayRegistrationError extends Error {
  constructor(readonly reason: "relay_renew_once" | "relay_registration_stale") {
    super(reason);
  }
}

type Rejection = { first: string; replacement?: string; latest: string; offerRenewal: boolean };
const rejected = new WeakMap<object, Rejection>();

function destination(registration: RelayApnsRegistration, gatewayId: string) {
  return sha256Hex(
    JSON.stringify([
      gatewayId,
      registration.relayOrigin,
      registration.installationId,
      registration.topic,
      registration.environment,
      registration.relayHandle,
    ]),
  );
}

export function captureRelayPublication(nodeId: string, gatewayId: string, generation: string) {
  const pairing = peekPublishedNodePairingLifetime(nodeId);
  const state = pairing && rejected.get(pairing);
  if (!state || !pairing) {
    return undefined;
  }
  return {
    admit(registration: ApnsRegistration) {
      if (registration.transport !== "relay") {
        return;
      }
      if (
        pairing.generation !== generation ||
        findPublishedNodePairingLifetime(nodeId) !== pairing
      ) {
        throw new ApnsRegistrationPairingChangedError();
      }
      const handle = destination(registration, gatewayId);
      if (state.first === handle || state.replacement === handle || state.latest === handle) {
        const offer = state.offerRenewal;
        state.offerRenewal = false;
        throw new StaleRelayRegistrationError(
          offer ? "relay_renew_once" : "relay_registration_stale",
        );
      }
    },
    replaced() {
      state.offerRenewal = false;
    },
  };
}

export async function captureRelayRejection(
  registration: RelayApnsRegistration,
  gatewayId: string,
) {
  const source = apnsRelayReadSource(registration);
  if (!source || !source.isCurrent()) {
    return undefined;
  }
  const lifetime = () => findPublishedNodePairingLifetime(registration.nodeId, source.databasePath);
  if (!lifetime()) {
    const { getPairedDevice } = await import("./device-pairing.js");
    await getPairedDevice(registration.nodeId, source.stateDir);
  }
  const pairing = lifetime();
  if (!pairing) {
    return undefined;
  }
  return async (requireCurrent: () => Promise<void>) =>
    apnsRegistrationQueue.enqueue(registration.nodeId, async () => {
      if (!source.isCurrent()) {
        return;
      }
      const current = await loadApnsRegistration(registration.nodeId, source.stateDir);
      await requireCurrent();
      if (
        current?.transport !== "relay" ||
        current.updatedAtMs !== registration.updatedAtMs ||
        current.sendGrant !== registration.sendGrant ||
        destination(current, gatewayId) !== destination(registration, gatewayId) ||
        !source.isCurrent() ||
        lifetime() !== pairing
      ) {
        return;
      }
      const handle = destination(current, gatewayId);
      const state = rejected.get(pairing);
      if (state) {
        if (state.first !== handle) {
          state.replacement ??= handle;
        }
        state.latest = handle;
      } else {
        rejected.set(pairing, { first: handle, latest: handle, offerRenewal: true });
      }
    });
}
