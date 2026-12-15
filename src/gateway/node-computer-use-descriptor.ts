import type { ComputerUseCapabilityDescriptor } from "../plugins/computer-use-contract.js";

export function resolveEffectiveComputerUseDescriptor(params: {
  commands: readonly string[];
  declared?: ComputerUseCapabilityDescriptor;
}): ComputerUseCapabilityDescriptor | undefined {
  const { commands, declared } = params;
  if (!commands.includes("computer.act") || !commands.includes("screen.snapshot")) {
    return undefined;
  }
  if (
    declared?.provider.id === "peekaboo" &&
    declared.features.agentCursor &&
    !declared.actions.includes("highlight")
  ) {
    return { ...declared, actions: [...declared.actions, "highlight"] };
  }
  return declared;
}
