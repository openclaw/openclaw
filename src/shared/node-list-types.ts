import type {
  RuntimeTargetIssue,
  WorkerSlotSummary,
} from "../../packages/gateway-protocol/src/schema/environments.js";
import type {
  NodePluginToolDescriptor,
  NodeUpdateStatus,
} from "../../packages/gateway-protocol/src/schema/nodes.js";
import type { ComputerUseCapabilityDescriptor } from "../plugins/computer-use-contract.js";
import type { NodeHostStats } from "./node-host-stats.js";

export type NodeWorkerBundleStatus =
  | { status: "installed"; version: string }
  | { status: "missing" };

type NodeIdentityMetadata = {
  nodeId: string;
  displayName?: string;
  platform?: string;
  version?: string;
  coreVersion?: string;
  uiVersion?: string;
  remoteIp?: string;
};

export type NodeListNode = NodeIdentityMetadata & {
  clientId?: string;
  clientMode?: string;
  gatewayLocal?: boolean;
  deviceFamily?: string;
  modelIdentifier?: string;
  pathEnv?: string;
  caps?: string[];
  commands?: string[];
  computerUse?: ComputerUseCapabilityDescriptor;
  sessionHost?: boolean;
  workerHost?: { deviceFolders?: true; requesterProcessStop?: boolean };
  workerSlots?: WorkerSlotSummary;
  hostStats?: NodeHostStats;
  workerBundle?: NodeWorkerBundleStatus;
  issues?: readonly RuntimeTargetIssue[];
  /** `node.update` works here and the node is older than the Gateway or must update. */
  updateSupported?: true;
  updateStatus?: NodeUpdateStatus;
  nodePluginTools?: NodePluginToolDescriptor[];
  permissions?: Record<string, boolean>;
  approvalState?: "approved" | "pending-approval" | "pending-reapproval" | "unapproved";
  pendingRequestId?: string;
  pendingDeclaredCaps?: string[];
  pendingDeclaredCommands?: string[];
  pendingDeclaredPermissions?: Record<string, boolean>;
  paired?: boolean;
  connected?: boolean;
  connectedAtMs?: number;
  lastConnectedAtMs?: number;
  lastDisconnectedAtMs?: number;
  lastActiveAtMs?: number;
  presenceUpdatedAtMs?: number;
  active?: boolean;
  lastSeenAtMs?: number;
  lastSeenReason?: string;
  approvedAtMs?: number;
};

export type PendingRequest = NodeIdentityMetadata & {
  requestId: string;
  ts: number;
  caps?: string[];
  commands?: string[];
  requiredApproveScopes?: Array<"operator.pairing" | "operator.write" | "operator.admin">;
};

export type PairedNode = NodeIdentityMetadata & {
  caps?: string[];
  commands?: string[];
  permissions?: Record<string, boolean>;
  createdAtMs?: number;
  approvedAtMs?: number;
  lastConnectedAtMs?: number;
  lastSeenAtMs?: number;
  lastSeenReason?: string;
};

export type PairingList = {
  pending: PendingRequest[];
  paired: PairedNode[];
};
