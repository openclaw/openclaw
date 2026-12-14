import type { MachineOutputResolverParams } from "./machine-output-argv.js";
import { hasMachineOutputOption } from "./machine-output-argv.js";

export function isDoctorMachineOutput(params: MachineOutputResolverParams): boolean {
  if (
    hasMachineOutputOption(params.argv, "--externally-managed") &&
    hasMachineOutputOption(params.argv, "--json")
  ) {
    return true;
  }
  const lint = hasMachineOutputOption(params.argv, "--lint");
  if (lint) {
    return hasMachineOutputOption(params.argv, "--json") || !params.stdoutIsTTY;
  }
  const existingMachineMode =
    hasMachineOutputOption(params.argv, "--post-upgrade") ||
    hasMachineOutputOption(params.argv, "--state-sqlite") ||
    hasMachineOutputOption(params.argv, "--session-sqlite");
  return hasMachineOutputOption(params.argv, "--json") && !existingMachineMode;
}
