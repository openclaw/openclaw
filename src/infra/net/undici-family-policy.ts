import * as net from "node:net";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { isWSL2Sync } from "../wsl.js";

const AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 300;

export function resolveUndiciAutoSelectFamily(): boolean | undefined {
  const systemDefault = net.getDefaultAutoSelectFamily();
  if (systemDefault && isWSL2Sync()) {
    return false;
  }
  return systemDefault;
}

export function createUndiciAutoSelectFamilyConnectOptions(
  autoSelectFamily: boolean | undefined,
): { autoSelectFamily: boolean; autoSelectFamilyAttemptTimeout: number } | undefined {
  if (autoSelectFamily === undefined) {
    return undefined;
  }
  return {
    autoSelectFamily,
    autoSelectFamilyAttemptTimeout: resolveTimeoutMs(
      "infra.auto-select-family-attempt",
      AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS,
    ),
  };
}

export function resolveUndiciAutoSelectFamilyConnectOptions():
  | { autoSelectFamily: boolean; autoSelectFamilyAttemptTimeout: number }
  | undefined {
  return createUndiciAutoSelectFamilyConnectOptions(resolveUndiciAutoSelectFamily());
}

export function withTemporaryUndiciAutoSelectFamily<T>(
  autoSelectFamily: boolean | undefined,
  run: () => T,
): T {
  if (autoSelectFamily === undefined) {
    return run();
  }

  const previous = net.getDefaultAutoSelectFamily();
  net.setDefaultAutoSelectFamily(autoSelectFamily);

  try {
    return run();
  } finally {
    net.setDefaultAutoSelectFamily(previous);
  }
}
