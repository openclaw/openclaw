import type { EnvironmentSummary, SystemInfoResult } from "@openclaw/gateway-protocol";
import type { PresenceEntry } from "../../api/types.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context-types.ts";
import type { RuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import type {
  DevicesPageDataState,
  InventoryRemovalRequest,
} from "../../lib/nodes/page-operations.ts";
import type { DevicePolicyRead } from "./devices-policy-reads.ts";
import type { Machine } from "./ssh-machines.tsx";

export type DevicesRouteData = {
  gateway: ApplicationContext["gateway"];
  gatewaySnapshot: ApplicationGatewaySnapshot;
  devices: DevicesPageDataState;
};

export type DevicesProps = Omit<
  DevicesPageDataState,
  | "client"
  | "requestGeneration"
  | "nodesLoading"
  | "nodesLoaded"
  | "nodesQueuedRefresh"
  | "devicesQueuedRefresh"
> & {
  loading: boolean;
  initialInventoryReady: boolean;
  configRead: DevicePolicyRead;
  execApprovalsRead: DevicePolicyRead;
  inventoryRead: () => void;
  inventoryScope: object;
  inventorySaving?: boolean;
  onReloadInventory: () => void;
  presence: PresenceEntry[];
  gatewayVersion: string | null;
  basePath: string;
  gatewaySystemInfo?: SystemInfoResult | null;
  desktopEnvironments?: EnvironmentSummary[];
  canPairDevice: boolean;
  canManagePairing: boolean;
  canAdmin: boolean;
  canEditBindings: boolean;
  roleAllowsAdmin?: boolean;
  configForm: Record<string, unknown> | null;
  sshConfig?: RuntimeConfigCapability;
  onEditSsh?: (machine: Machine) => void;
  savedConfig: Record<string, unknown> | null;
  configLoading: boolean;
  configSaving: boolean;
  configFormMode: "form" | "raw";
  execApprovalsTarget: "gateway" | "node";
  execApprovalsTargetNodeId: string | null;
  onDevicePairSetupOpen: () => void;
  onDeviceApprove: (requestId: string) => void;
  onDeviceReject: (requestId: string) => void;
  onDeviceRotate: (device: { id: string; name: string }, role: string) => void;
  onDeviceRevoke: (device: { id: string; name: string }, role: string) => void;
  onDeviceRename: (device: { id: string; name: string; operatorLabel?: string }) => void;
  onNodeApprove: (requestId: string) => void;
  onNodeReject: (requestId: string) => void;
  onInventoryRemove: (entry: InventoryRemovalRequest) => void;
  onInventoryCleanup: (entries: InventoryRemovalRequest[]) => void;
  onLoadConfig: () => void;
  onLoadExecApprovals: () => void;
  onBindDefault: (nodeId: string | null) => void;
  onBindAgent: (agentId: string, nodeId: string | null) => void;
  onExecApprovalsTargetChange: (kind: "gateway" | "node", nodeId: string | null) => void;
  onExecApprovalsPatch: (path: Array<string | number>, value: unknown) => void;
  onExecApprovalsRemove: (path: Array<string | number>) => void;
  onSaveExecApprovals: () => void;
};
