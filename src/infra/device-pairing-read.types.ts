import type {
  BoundDeviceBootstrapContext,
  DeviceBootstrapBoundContextInput,
} from "./device-bootstrap.worker-types.js";
import type { RetiredPairedDeviceToken } from "./device-pairing-core.types.js";
import type { DevicePairingPendingRequest, PairedDevice } from "./device-pairing.types.js";
import type { NodeApprovalSurface } from "./node-pairing-surface.js";

export type DevicePairingReadCommand =
  | { type: "devicePairing.list"; nowMs: number; publishedRevision?: string }
  | { type: "devicePairing.lookup"; deviceId: string }
  | { type: "devicePairing.pending"; requestId: string; nowMs: number }
  | {
      type: "devicePairing.bootstrapContext";
      input: DeviceBootstrapBoundContextInput;
    };

export type DevicePairingBinding = { identity: string; generation?: string };
export type DevicePairingBindingFact = {
  deviceId: string;
  device: PairedDevice | null;
  binding: DevicePairingBinding | null;
};
export type DevicePairingNodeSnapshot = {
  readonly paired: readonly PairedDevice[];
  readonly bindings: ReadonlyMap<string, DevicePairingBinding>;
};
export type DevicePairingReadReply = {
  ok: true;
  sourceAdmitted: true;
  revision: string;
  bindings: DevicePairingBindingFact[] | undefined;
} & (
  | {
      type: "devicePairing.list";
      list: { pending: DevicePairingPendingRequest[]; paired: PairedDevice[] };
    }
  | { type: "devicePairing.lookup"; device: PairedDevice | null }
  | { type: "devicePairing.pending"; pending: DevicePairingPendingRequest | null }
  | { type: "devicePairing.bootstrapContext"; context: BoundDeviceBootstrapContext | null }
);

export type CloudWorkerSetupCompletionPublication = {
  environmentId: string;
  nodeDeviceId: string;
  updatedAtMs: number;
};

export type DevicePairingCommitReceipt = {
  kind: "devicePairing";
  beforeRevision: string;
  revision: string;
  changed: DevicePairingBindingFact[];
  tokensReplaced?: { deviceId: string; roles: string[] };
  retiredTokens?: RetiredPairedDeviceToken[];
  retiredNodeToken?: { deviceId: string; expectedToken: string };
  workerEnvironment?: CloudWorkerSetupCompletionPublication;
  nodeApproval?: {
    nodeId: string;
    pairingIdentity: string;
    previousPairingGeneration?: string;
    nextPairingGeneration: string;
    surface: NodeApprovalSurface;
  };
  preferenceChanges?: Array<{ profileId: string; keys: string[] }>;
};
