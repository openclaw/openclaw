import type { ComputerUseCapabilityDescriptor } from "../plugins/computer-use-contract.js";

export function resolveEffectiveComputerUseDescriptor(params: {
  commands: readonly string[];
  declared?: ComputerUseCapabilityDescriptor;
}): ComputerUseCapabilityDescriptor | undefined {
  return params.commands.includes("computer.act") && params.commands.includes("screen.snapshot")
    ? params.declared
    : undefined;
}
