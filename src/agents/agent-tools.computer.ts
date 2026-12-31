import { isEmbeddedMode } from "../infra/embedded-mode.js";
import type { InternalCodingToolsOptions } from "./agent-tools.options.js";
import type { PairedComputerUseAvailability } from "./computer-use-node-capabilities.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { isConversationToolAllowed } from "./conversation-tool-policy-pipeline.js";
import { applyEmbeddedAttemptToolsAllow } from "./embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { toolAllowed as isGatewayToolListed } from "./gateway-tool-policy.js";
import { resolveSessionPlacementComputer } from "./session-placement-computer.js";

export type HarnessComputerInventory = {
  current?: Promise<PairedComputerUseAvailability | undefined>;
};

export async function prepareHarnessComputer(
  inventory: HarnessComputerInventory,
  options: InternalCodingToolsOptions,
  profile: ResolvedConversationCapabilityProfile,
  signal?: AbortSignal,
) {
  const gatewayPolicy = options.config?.tools?.gatewayPolicy;
  if (
    options.pairedNodeComputerUse ||
    options.includeCoreTools === false ||
    options.toolConstructionPlan?.includeOpenClawTools === false ||
    options.modelHasVision === false ||
    isEmbeddedMode() ||
    (gatewayPolicy && !isGatewayToolListed(gatewayPolicy, "computer")) ||
    !isConversationToolAllowed(profile, "computer") ||
    !applyEmbeddedAttemptToolsAllow([{ name: "computer" }], options.runtimeToolAllowlist).length
  ) {
    return undefined;
  }
  const computerTransport =
    options.computerTransport !== undefined
      ? options.computerTransport
      : resolveSessionPlacementComputer(options.operationalRunInstance);
  if (computerTransport !== undefined) {
    return { computerTransport };
  }
  const { loadPairedComputerUseAvailabilityForSurface } =
    await import("./computer-use-node-capabilities.js");
  signal?.throwIfAborted();
  inventory.current ??= loadPairedComputerUseAvailabilityForSurface({
    computerAllowed: true,
    signal,
  });
  return { pairedNodeComputerUse: (await inventory.current)?.prepared };
}
