import type { ConnectParams } from "../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { rememberBoundedKey } from "../infra/dedupe.js";
import type {
  PairedDeviceNode,
  NodePairingRequestInput,
  RequestNodePairingResult,
} from "../infra/device-pairing-node.js";
import { NODE_UPDATE_COMMAND } from "../infra/node-commands.js";
import {
  intersectNodePermissionSurface,
  normalizeNodeApprovalSurfaceList,
} from "../infra/node-pairing-surface.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  parseComputerUseCapabilityDescriptor,
  type ComputerUseCapabilityDescriptor,
} from "../plugins/computer-use-contract.js";
import { resolveGlobalSet } from "../shared/global-singleton.js";
import {
  normalizeDeclaredNodeCommands,
  resolveNodePairingCommandAllowlist,
  retainFulfilledNodeCapabilities,
} from "./node-command-policy.js";

const log = createSubsystemLogger("gateway/node-connect");
const warnedWithheldSets = resolveGlobalSet<string>(
  Symbol.for("openclaw.nodeConnectWithheldWarnings"),
  "close-and-restart",
);

type NodeConnectPairingReconcileResult = {
  nodeId: string;
  declaredCaps: string[];
  effectiveCaps: string[];
  declaredCommands: string[];
  effectiveCommands: string[];
  withheldCommands: string[];
  declaredComputerUse?: ComputerUseCapabilityDescriptor;
  declaredPermissions?: Record<string, boolean>;
  effectivePermissions?: Record<string, boolean>;
  pendingPairing?: RequestNodePairingResult;
  shouldClearPendingPairings?: boolean;
};

function normalizePermissionMap(
  value: Record<string, boolean> | undefined,
): Record<string, boolean> | undefined {
  if (!value) {
    return undefined;
  }
  const entries = Object.entries(value).toSorted(([leftKey], [rightKey]) =>
    leftKey.localeCompare(rightKey),
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export async function reconcileNodePairingOnConnect(params: {
  cfg: OpenClawConfig;
  connectParams: ConnectParams;
  pairedNode: PairedDeviceNode | null;
  reportedClientIp?: string;
  initialSurfaceSilent?: boolean;
  requestPairing: (input: NodePairingRequestInput) => Promise<RequestNodePairingResult | null>;
}): Promise<NodeConnectPairingReconcileResult> {
  const nodeId = params.connectParams.device?.id ?? params.connectParams.client.id;
  const policyNode = {
    platform: params.connectParams.client.platform,
    deviceFamily: params.connectParams.client.deviceFamily,
    caps: params.connectParams.caps,
    commands: params.connectParams.commands,
  };
  const pairingAllowlist = resolveNodePairingCommandAllowlist(params.cfg, policyNode);
  const connectCommands = normalizeNodeApprovalSurfaceList(params.connectParams.commands);
  const declared = normalizeDeclaredNodeCommands({
    declaredCommands: connectCommands,
    allowlist: pairingAllowlist,
  });
  const withheldCommands = connectCommands.filter((command) => !declared.includes(command));
  const declaredCaps = retainFulfilledNodeCapabilities({
    caps: normalizeNodeApprovalSurfaceList(params.connectParams.caps),
    admittedCommands: declared,
    withheldCommands,
  });
  // node.update.v1 is private: node.update dispatches it without pairing approval.
  const reportedWithheld = withheldCommands.filter((command) => command !== NODE_UPDATE_COMMAND);
  if (reportedWithheld.length > 0) {
    const key = JSON.stringify([nodeId, [...new Set(reportedWithheld)].toSorted()]);
    const level = rememberBoundedKey(warnedWithheldSets, key, 1024) ? "warn" : "debug";
    log[level](
      `node command surface withheld node=${nodeId} commands=${reportedWithheld.join(",")}`,
    );
  }
  const declaredPermissions = normalizePermissionMap(params.connectParams.permissions);
  const declaredComputerUse =
    params.connectParams.computerUse === undefined
      ? undefined
      : parseComputerUseCapabilityDescriptor(params.connectParams.computerUse);
  const declaration = {
    nodeId,
    declaredCaps,
    declaredCommands: declared,
    withheldCommands,
    ...(declaredComputerUse ? { declaredComputerUse } : {}),
    declaredPermissions,
  };

  const { pairedNode } = params;
  const approvedCommands = new Set(
    normalizeDeclaredNodeCommands({
      declaredCommands: pairedNode?.commands,
      allowlist: pairingAllowlist,
    }),
  );
  const approvedCaps = new Set(normalizeNodeApprovalSurfaceList(pairedNode?.caps));
  const approvedPermissions = normalizePermissionMap(pairedNode?.permissions);
  if (
    pairedNode &&
    declared.every((command) => approvedCommands.has(command)) &&
    declaredCaps.every((capability) => approvedCaps.has(capability)) &&
    !Object.entries(declaredPermissions ?? {}).some(
      ([key, granted]) => granted && approvedPermissions?.[key] !== true,
    )
  ) {
    return {
      ...declaration,
      effectiveCaps: declaredCaps,
      effectiveCommands: declared,
      effectivePermissions: declaredPermissions,
      shouldClearPendingPairings: true,
    };
  }

  const effectiveCaps = declaredCaps.filter((cap) => approvedCaps.has(cap));
  const effectiveCommands = declared.filter((command) => approvedCommands.has(command));
  const effectivePermissions = pairedNode
    ? intersectNodePermissionSurface({
        approved: approvedPermissions,
        declared: declaredPermissions,
      })
    : undefined;
  const { client } = params.connectParams;
  const pendingPairing = await params.requestPairing({
    nodeId,
    displayName: client.displayName,
    platform: client.platform,
    version: client.version,
    deviceFamily: client.deviceFamily,
    modelIdentifier: client.modelIdentifier,
    caps: declaredCaps,
    commands: declared,
    permissions: declaredPermissions,
    remoteIp: params.reportedClientIp,
    ...(!pairedNode && params.initialSurfaceSilent ? { silent: true } : {}),
  });
  if (!pairedNode && !pendingPairing) {
    throw new Error("node pairing request required");
  }
  return {
    ...declaration,
    effectiveCaps,
    effectiveCommands,
    effectivePermissions,
    ...(pendingPairing ? { pendingPairing } : {}),
  };
}
