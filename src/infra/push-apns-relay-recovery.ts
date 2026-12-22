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

const RECENT_REPLACEMENT_LIMIT = 4;
type Rejection = { original: string; recent: Set<string>; offerRenewal: boolean };
const rejected = new WeakMap<object, Rejection>();

function remembers(state: Rejection | undefined, fingerprint: string) {
  return state !== undefined && (state.original === fingerprint || state.recent.has(fingerprint));
}

function remember(pairing: object, fingerprint: string) {
  const state = rejected.get(pairing);
  if (!state) {
    rejected.set(pairing, { original: fingerprint, recent: new Set(), offerRenewal: true });
  } else if (!remembers(state, fingerprint)) {
    state.recent.add(fingerprint);
    if (state.recent.size > RECENT_REPLACEMENT_LIMIT) {
      const oldest = state.recent.values().next();
      if (!oldest.done) {
        state.recent.delete(oldest.value);
      }
    }
  }
}

function destination(
  registration: RelayApnsRegistration,
  gatewayId: string,
  legacyOrigin: string | undefined,
) {
  return sha256Hex(
    JSON.stringify([
      gatewayId,
      registration.relayOrigin ?? legacyOrigin,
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
    admit(registration: ApnsRegistration, legacyOrigin: string | undefined) {
      if (registration.transport !== "relay") {
        return;
      }
      if (
        pairing.generation !== generation ||
        findPublishedNodePairingLifetime(nodeId) !== pairing
      ) {
        throw new ApnsRegistrationPairingChangedError();
      }
      const handle = destination(registration, gatewayId, legacyOrigin);
      if (remembers(state, handle)) {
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
  relayBaseUrl: string,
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
  const fingerprint = destination(registration, gatewayId, relayBaseUrl);
  const currentPairing = () => source.isCurrent() && lifetime() === pairing;
  const knownStale = () => currentPairing() && remembers(rejected.get(pairing), fingerprint);
  return {
    knownStale,
    record: (requireCurrent: () => Promise<void>) =>
      apnsRegistrationQueue.enqueue(registration.nodeId, async () => {
        if (!currentPairing() || remembers(rejected.get(pairing), fingerprint)) {
          await requireCurrent();
          return;
        }
        const current = await loadApnsRegistration(registration.nodeId, source.stateDir);
        await requireCurrent();
        if (
          current?.transport === "relay" &&
          current.updatedAtMs === registration.updatedAtMs &&
          current.sendGrant === registration.sendGrant &&
          destination(current, gatewayId, relayBaseUrl) === fingerprint &&
          currentPairing()
        ) {
          remember(pairing, fingerprint);
        }
      }),
  };
}
