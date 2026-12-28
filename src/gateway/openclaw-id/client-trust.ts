import type {
  BindingRequest,
  BrowserDeviceKeys,
  ClawBinding,
  ClientRecoveryRequest,
  DiscoveryCheckpoint,
  DiscoveryRouteCheckpoint,
  IrohEndpointKey,
  JoinRequest,
  NodeDescription,
  ResetEvidence,
  ResetRequest,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { GatewayCronServiceContract } from "../server-cron-contract.js";
import type { RecoveryAuthority } from "./client-recovery.js";
import type { GenerationLineage } from "./schedule-lineage.js";

type Binding = RecoveryAuthority["binding"];
type Registration = NonNullable<RecoveryAuthority["registration"]>;

export type SetupRequest = Extract<BindingRequest, { kind: "setup" }>;
export type DeliveryHead = {
  checkpoint: DiscoveryCheckpoint;
  route: DiscoveryRouteCheckpoint;
  serverKey: IrohEndpointKey;
};
export type DeliveryEvidence =
  | { publication: string; projection: string; route?: string }
  | { route: string; publication?: never };
export type GrantDelivery = {
  accepted: DeliveryHead | null;
  pending: {
    target: DeliveryHead;
    evidence: DeliveryEvidence;
    receipt?: string;
    request?: SetupRequest;
  } | null;
};

export function pendingInitialSetup(trust: ClientTrust | undefined) {
  const pending = trust?.delivery?.pending;
  return trust?.publicBinding &&
    !trust.pendingReset &&
    !trust.delivery?.accepted &&
    pending?.request?.kind === "setup" &&
    pending.receipt
    ? {
        request: pending.request,
        hostname: trust.publicBinding.hostname,
        bindingDigest: trust.binding.bindingDigest,
      }
    : null;
}

export type ResetPublication = {
  request: ResetRequest;
  evidence: ResetEvidence;
  proof: string;
  resetDigest: string;
};

export type ResetScheduler = Pick<
  GatewayCronServiceContract,
  | "getLoadedJobs"
  | "prepareStoreKey"
  | "getStoreKey"
  | "openClawIdResetImpact"
  | "suspendOpenClawIdJobs"
  | "stopOpenClawIdRuns"
>;
type Suspension = Awaited<ReturnType<NonNullable<ResetScheduler["suspendOpenClawIdJobs"]>>>;
export type PendingReset = {
  operationId: string;
  predecessor: Binding;
  predecessorRevision: number;
  predecessorDigest: string;
  requestId?: string;
  lineage: GenerationLineage;
  storeKey: string;
  suspension?: Suspension;
  publication?: Omit<ResetPublication, "evidence">;
};

export type V2Node = {
  nodeId: string;
  grantId: string;
  keyId: string;
  scopeDigest: string;
  keys: BrowserDeviceKeys;
  peerKey: ClientRecoveryRequest["peerKey"];
  description: NodeDescription;
  enrolledAtMs: number;
  operationId: string;
  parentPeerKey?: string;
};
export type V2Invite = {
  inviteId: string;
  secret: string;
  label: string;
  expiresAtMs: number;
  pending?: {
    requestedAtMs: number;
    requestId: string;
    code: string;
    request: JoinRequest;
    email: string | null;
  };
} & (
  | {
      kind: "member";
      role: string;
      audience: { kind: "account_id" | "email"; value: string };
      profileId?: string;
      placeholder?: true;
    }
  | { kind: "node"; parentPeerKey?: string }
);
export type Subject = {
  member?: { role: string; scopeDigest: string };
  registration: Registration;
  devices: {
    keys: BrowserDeviceKeys;
    peerKey: ClientRecoveryRequest["peerKey"];
    scopeDigest: string;
    operationId: string;
    enrolledAtMs: number;
    label?: string;
    approvedBy?: string;
  }[];
  pending: ClientRecoveryRequest | null;
};

export type ClientTrust = {
  binding: Binding;
  publicBinding: ClawBinding | null;
  delivery?: GrantDelivery;
  revision: number;
  digest: string;
  subjects: Subject[];
  nodes?: V2Node[];
  invites?: V2Invite[];
  previousGrantDigest?: string;
  stagedGrantDigest?: string;
  activity?: Record<string, number>;
  deviceKinds?: Record<string, string>;
  pendingReset?: PendingReset;
  notices: { type: "notify_owners"; event: "kit_used"; ref: string }[];
};
