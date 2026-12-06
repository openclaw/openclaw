import type { WorkerAdmissionHandshake } from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import type {
  WorkerDesktopEndpoint,
  WorkerProfile,
  WorkerResourceReceipt,
  WorkerSshEndpoint,
} from "../../plugins/capability-provider.types.js";
import type {
  WorkerEnvironmentRetention,
  WorkerRetentionPolicy,
} from "../../plugins/worker-retention.types.js";
import type { QueuedOperatorRecoverySource } from "../operator-run-recovery-source.codec.js";
import type { WorkerSessionPlacementDispatchIdentity } from "./placement-record.js";
import type { WorkerEnvironmentLeasedState, WorkerEnvironmentUnleasedState } from "./state.js";

export type WorkerEnvironmentBootstrapReceipt = WorkerAdmissionHandshake & {
  /** Provenance only; admission authority remains the exact stored build identity. */
  installKind?: "bundle" | "local";
};
export type WorkerEnvironmentTeardownTerminalState = "destroyed" | "failed";
export type WorkerEnvironmentPreparation = {
  purpose: "reserve" | "build";
  key: string;
  demandAtMs: number;
  expiresAtMs: number;
  consumedAtMs: number | null;
};
export type WorkerEnvironmentPreparationIntent = Omit<WorkerEnvironmentPreparation, "consumedAtMs">;
export type PreparedEnvironmentPlacementBinding = WorkerSessionPlacementDispatchIdentity & {
  generation: number;
  preparationKey: string;
  assertCurrent: () => void;
};
export type PreparedEnvironmentSelection = WorkerSessionPlacementDispatchIdentity & {
  expectedGeneration: number;
  environmentId: string;
  ownerEpoch: number;
  providerId: string;
  profileId: string;
  preparationKey: string;
  nodeDeviceId: string;
  leaseId: string;
  bundleHash: string;
  assertCurrent: import("./placement-authorization.js").WorkerPlacementAuthorization;
};
type RecordIdentity = { environmentId: string; providerId: string; profileId: string };
type RecordBase = RecordIdentity & {
  profileSnapshot: WorkerProfile;
  preparation: WorkerEnvironmentPreparation | null;
  provisionOperationId: string;
  preparedRepositoryCheckpointRef?: string;
  /** Original caller evidence; absent only for independently owned internal acquisition. */
  provisionSource?: QueuedOperatorRecoverySource;
  resourceReceipt: WorkerResourceReceipt | null;
  retention: WorkerEnvironmentRetention | null;
  nodeSetupId: string | null;
  nodeDeviceId: string | null;
  sharedHost: boolean | null;
  desktop: WorkerDesktopEndpoint | null;
  bootstrapReceipt: WorkerEnvironmentBootstrapReceipt | null;
  ownerEpoch: number;
  teardownTerminalState: WorkerEnvironmentTeardownTerminalState | null;
  attachedSessionIds: string[];
  lastError: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  stateChangedAtMs: number;
  lastActivatedAtMs: number | null;
  idleSinceAtMs: number | null;
  destroyRequestedAtMs: number | null;
};
type UnleasedRecord = {
  state: WorkerEnvironmentUnleasedState;
  leaseId: null;
  sshEndpoint: null;
};
type LeasedRecord = {
  state: WorkerEnvironmentLeasedState;
  leaseId: string;
  sshEndpoint: WorkerSshEndpoint | null;
};
export type WorkerEnvironmentRecord = RecordBase & (UnleasedRecord | LeasedRecord);
export type WorkerEnvironmentIntentInput = RecordIdentity & {
  preparation?: WorkerEnvironmentPreparationIntent;
  retention?: WorkerRetentionPolicy;
  profileSnapshot: WorkerProfile;
  provisionOperationId: string;
  provisionSource?: QueuedOperatorRecoverySource;
};
