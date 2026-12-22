import { OPENCLAW_AGENT_RUNTIME_ID } from "../../agents/agent-runtime-id.js";
import { getRegisteredAgentHarness } from "../../agents/harness/registry.js";
import type {
  WorkerPlacementExecutionMode,
  WorkerSessionPlacementRecord,
} from "./placement-record.js";
import type { WorkerDevicePlacementRequirement } from "./service-contract.js";

export function resolveWorkerPlacementRuntimeChangeError(
  placement: Pick<WorkerSessionPlacementRecord, "executionMode" | "state">,
  next: ReturnType<typeof resolveWorkerPlacementCapabilities>,
  sessionLabel = "Session",
  deviceFolder = false,
  environment?: { inference?: "worker" },
): string | undefined {
  const { executionMode } = next;
  if (next.devicePlacement?.sandboxExec && environment?.inference === "worker") {
    return `${sessionLabel} runs on a cloud device placed with worker-local inference, which OpenClaw runtimes don't support. Keep the current runtime, or stop the cloud device and dispatch again with Gateway inference.`;
  }
  if (deviceFolder && next.devicePlacement?.sandboxExec !== true) {
    return `${sessionLabel} runs in a device folder, which only OpenClaw runtimes support while placement is ${placement.state}. Keep an OpenClaw model, or create a session in another workspace.`;
  }
  if (executionMode === placement.executionMode) {
    return undefined;
  }
  return executionMode
    ? `${sessionLabel} cannot change cloud placement execution mode while placement is ${placement.state}.`
    : `${sessionLabel} cannot select a runtime without cloud placement support while cloud worker placement is ${placement.state}.`;
}

export function resolveWorkerPlacementCapabilities(runtime: string): {
  executionMode?: WorkerPlacementExecutionMode;
  devicePlacement?: WorkerDevicePlacementRequirement;
} {
  const runtimeId = runtime.trim();
  if (runtimeId === OPENCLAW_AGENT_RUNTIME_ID) {
    return {
      executionMode: "remote-exec",
      devicePlacement: { requiredNodeCommands: [], consumesWorkerSlot: false, sandboxExec: true },
    };
  }
  const placement = getRegisteredAgentHarness(runtimeId)?.harness.cloudPlacement;
  if (!placement) {
    return {};
  }
  const requirement = placement.devicePlacement;
  if (!requirement) {
    return { executionMode: placement.mode };
  }
  // Index reads stay plain data reads on the plugin view; iterating would call plugin code,
  // which a serial plugin replacement refuses while the previous generation is still listed.
  const declared = requirement.requiredNodeCommands;
  const requiredNodeCommands = [
    ...new Set(Array.from({ length: declared.length }, (_, index) => declared[index]!)),
  ].toSorted();
  if (
    requiredNodeCommands.length > 32 ||
    requiredNodeCommands.some(
      (command) => command.length === 0 || command.length > 128 || command.trim() !== command,
    )
  ) {
    return { executionMode: placement.mode };
  }
  return {
    executionMode: placement.mode,
    devicePlacement: { requiredNodeCommands, consumesWorkerSlot: requirement.consumesWorkerSlot },
  };
}
