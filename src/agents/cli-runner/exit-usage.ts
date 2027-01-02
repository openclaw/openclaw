import type { CliOutput } from "../cli-output-contracts.js";
import { findErrorProperty } from "../failover/error.js";

const exitUsage = new WeakMap<Error, NonNullable<CliOutput["diagnosticUsage"]>>();

export function withCliExitUsage<T extends Error>(
  error: T,
  usage: CliOutput["diagnosticUsage"],
): T {
  if (usage) {
    exitUsage.set(error, usage);
  }
  return error;
}

export function readCliExitUsage(error: unknown): CliOutput["diagnosticUsage"] {
  return findErrorProperty(error, (candidate) =>
    candidate instanceof Error ? exitUsage.get(candidate) : undefined,
  );
}
