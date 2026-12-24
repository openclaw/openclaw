import { availableWorkerSlots } from "../../../packages/gateway-protocol/src/worker-capacity.js";
import type { DevicePlacementRequirement } from "../../agents/harness/types.js";
import { getRuntimeConfig, type OpenClawConfig } from "../../config/config.js";
import {
  resolveNodeSandboxExecIssue,
  type NodeRunnerInventoryIssue,
} from "../../infra/node-runner-inventory.js";
import {
  resolveNodeCommandAllowlist,
  resolveRequiredNodeCommandAuthority,
  isNodeCommandAllowed,
} from "../node-command-policy.js";
import type {
  NodeWorkerSupervisorNodeProof,
  NodeWorkerSupervisorTransport,
} from "../node-registry-private.js";
import { readNodeSessionWithheldCommands } from "../node-registry.js";
import { deviceUnavailableText, resolveDeviceWorkerAvailability } from "./device-provider.js";
import type { WorkerDevicePlacementRequirement } from "./service-contract.js";

type DevicePlacementEligibility =
  | { ok: true; availableSlots: number; node: NodeWorkerSupervisorNodeProof }
  | { ok: false; error: string; issue?: NodeRunnerInventoryIssue; offline?: true };

export type WorkerNodePlacementAuthority = (
  node: NodeWorkerSupervisorNodeProof,
  requirement: DevicePlacementRequirement,
) => boolean;

export function createDevicePlacementAuthority(
  getTransport: () => NodeWorkerSupervisorTransport | undefined,
): WorkerNodePlacementAuthority {
  return (node, requirement) => {
    if (
      getTransport()?.isCurrent(
        node,
        requirement.consumesWorkerSlot,
        requirement.requiredNodeCommands,
      ) !== true
    ) {
      return false;
    }
    const declaredCommands = [...node.commands];
    const allowlist = resolveNodeCommandAllowlist(getRuntimeConfig(), {
      commands: declaredCommands,
      approvedCommands: declaredCommands,
    });
    return requirement.requiredNodeCommands.every(
      (command) => isNodeCommandAllowed({ command, declaredCommands, allowlist }).ok,
    );
  };
}

export class DevicePlacementUnavailableError extends Error {
  constructor(
    readonly deviceId: string,
    message: string,
    readonly offline = false,
  ) {
    super(message);
  }
}

export async function resolveDevicePlacementEligibility(params: {
  environmentService: object | undefined;
  deviceId: string;
  runtimeId?: string;
  requirement: WorkerDevicePlacementRequirement | undefined;
  config: OpenClawConfig;
  currentNode?: {
    nodeId: string;
    connId?: string;
    pairingGeneration?: string;
    platform?: string;
    deviceFamily?: string;
    declaredCommands?: readonly string[];
    commands?: readonly string[];
  };
}): Promise<DevicePlacementEligibility> {
  const { deviceId, requirement } = params;
  if (!requirement) {
    return {
      ok: false,
      error: `runtime ${params.runtimeId ?? "selection"} does not support paired-device placement; select a compatible runtime or cloud worker provider`,
    };
  }
  const availability = await resolveDeviceWorkerAvailability(params.environmentService, deviceId);
  if (!availability.available || !availability.node) {
    return {
      ok: false,
      error: deviceUnavailableText(deviceId, availability),
      ...(!availability.issue && availability.unavailableReason === "disconnected"
        ? { offline: true }
        : {}),
    };
  }
  const node = availability.node;
  const sandboxIssue = requirement.sandboxExec
    ? resolveNodeSandboxExecIssue(node.workerHost)
    : undefined;
  if (sandboxIssue) {
    const issue = sandboxIssue;
    return {
      ok: false,
      error: deviceUnavailableText(deviceId, { available: false, issue }),
      issue,
    };
  }
  if (
    node.nodeId !== deviceId ||
    (params.currentNode &&
      (params.currentNode.nodeId !== node.nodeId ||
        (params.currentNode.connId && params.currentNode.connId !== node.connId) ||
        (params.currentNode.pairingGeneration &&
          params.currentNode.pairingGeneration !== node.pairingGeneration)))
  ) {
    return {
      ok: false,
      error: deviceUnavailableText(deviceId, {
        available: false,
        unavailableReason: "disconnected",
      }),
    };
  }
  const declaredCommands = [...node.commands];
  const allowlist = resolveNodeCommandAllowlist(params.config, {
    ...(params.currentNode?.platform ? { platform: params.currentNode.platform } : {}),
    ...(params.currentNode?.deviceFamily ? { deviceFamily: params.currentNode.deviceFamily } : {}),
    commands: declaredCommands,
    approvedCommands: declaredCommands,
  });
  const requiredNodeCommand = resolveRequiredNodeCommandAuthority({
    nodeId: deviceId,
    requiredCommands: requirement.requiredNodeCommands,
    declaredCommands: params.currentNode?.declaredCommands ?? declaredCommands,
    effectiveCommands: params.currentNode?.commands ?? declaredCommands,
    withheldCommands: params.currentNode ? readNodeSessionWithheldCommands(params.currentNode) : [],
    allowlist,
  });
  if (requiredNodeCommand && requiredNodeCommand.state !== "invocable") {
    return { ok: false, error: requiredNodeCommand.message };
  }
  const availableSlots = availableWorkerSlots(node.workerHost.capacity);
  if (requirement.consumesWorkerSlot && availableSlots <= 0) {
    return {
      ok: false,
      error: deviceUnavailableText(deviceId, {
        available: false,
        unavailableReason: "at-capacity",
      }),
    };
  }
  return { ok: true, availableSlots, node };
}

export async function resolveDevicePlacementRuntimeSwitchError(params: {
  environment: { nodeDeviceId?: string | null } | undefined;
  environmentService: object | undefined;
  previousRuntimeId: string;
  runtimeId: string;
  requirement: WorkerDevicePlacementRequirement | undefined;
  config: OpenClawConfig;
  sessionLabel: string;
}): Promise<string | undefined> {
  const deviceId = params.environment?.nodeDeviceId;
  if (!deviceId || params.previousRuntimeId === params.runtimeId) {
    return undefined;
  }
  const eligibility = await resolveDevicePlacementEligibility({
    environmentService: params.environmentService,
    deviceId,
    runtimeId: params.runtimeId,
    requirement: params.requirement && { ...params.requirement, consumesWorkerSlot: false },
    config: params.config,
  });
  return eligibility.ok
    ? undefined
    : `${params.sessionLabel} can't switch to runtime ${params.runtimeId} on its current device: ${eligibility.error}`;
}
