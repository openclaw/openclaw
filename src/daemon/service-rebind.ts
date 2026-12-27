import { AsyncLocalStorage } from "node:async_hooks";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { sha256Hex } from "../infra/crypto-digest.js";
import { settleWithCleanup } from "../infra/error-graph-internal.js";
import { readServiceFileState, resolveServiceInputPath } from "./service-stage.js";
import type {
  GatewayServiceCommandConfig,
  GatewayServiceCommandSnapshot,
} from "./service-types.js";

export type GatewayServiceRebindReceipt = {
  before: string;
  after: string;
  mutated?: true;
  runtimePinBefore?: string;
  runtimePinAfter?: string;
};
type RebindCapture = {
  before: string;
  runtimePinBefore?: string;
  mutated?: true;
  refresh?: (assertCurrent: () => void) => Promise<void>;
  receipt?: GatewayServiceRebindReceipt;
};
const captures = new AsyncLocalStorage<RebindCapture>();

function omitMallocArenaMaxUnset<T extends GatewayServiceCommandSnapshot>(
  snapshot: T,
): Omit<T, "mallocArenaMaxUnset"> {
  const { mallocArenaMaxUnset: _mallocArenaMaxUnset, ...rest } = snapshot;
  return rest;
}

export function normalizeGatewayServiceCommandForFingerprint(command: GatewayServiceCommandConfig) {
  const stableCommand = omitMallocArenaMaxUnset(command);
  const managedDefinition = stableCommand.managedDefinition
    ? omitMallocArenaMaxUnset(stableCommand.managedDefinition)
    : undefined;
  const managedOverrides =
    stableCommand.managedOverrides?.environment &&
    stableCommand.managedOverrides.environment !== true
      ? {
          ...stableCommand.managedOverrides,
          environment: (() => {
            const { unsetOnlyKeys: _unsetOnlyKeys, ...rest } =
              stableCommand.managedOverrides.environment;
            return rest;
          })(),
        }
      : stableCommand.managedOverrides;
  return {
    ...stableCommand,
    ...(managedDefinition !== undefined ? { managedDefinition } : {}),
    ...(managedOverrides !== undefined ? { managedOverrides } : {}),
  };
}

export async function fingerprintGatewayServiceDefinition(
  command: GatewayServiceCommandConfig | null,
): Promise<string> {
  if (!command) {
    throw new Error("Managed service definition is unavailable.");
  }
  const paths = [
    ...new Set([
      ...(command.definitionPaths ?? []),
      ...(command.sourcePath ? [command.sourcePath] : []),
    ]),
  ].toSorted();
  const files = await Promise.all(
    paths.map(async (file) => ({
      path: file,
      state: await readServiceFileState(await resolveServiceInputPath(file)),
    })),
  );
  if (files.some((file) => !file.state)) {
    throw new Error("Managed service definition disappeared.");
  }
  return sha256Hex(
    stableStringify({ command: normalizeGatewayServiceCommandForFingerprint(command), files }),
  );
}

export async function withGatewayServiceRebindCapture<T>(
  before: string,
  operation: () => Promise<T>,
  runtimePinBefore?: string,
): Promise<T> {
  if (!/^[a-f0-9]{64}$/.test(before)) {
    throw new Error("Invalid original definition binding.");
  }
  if (runtimePinBefore !== undefined && !/^[a-f0-9]{64}$/.test(runtimePinBefore)) {
    throw new Error("Invalid original runtime intent binding.");
  }
  return await captures.run({ before, runtimePinBefore }, operation);
}

export function currentGatewayServiceRebindReceipt(): GatewayServiceRebindReceipt | undefined {
  return captures.getStore()?.receipt;
}

export async function captureGatewayServiceRebind<T>(
  read: () => Promise<GatewayServiceCommandConfig | null>,
  assertCurrent: () => void,
  mutate: (preserveAutoStart: boolean) => Promise<T>,
  readRuntimePinRevision?: () => string,
): Promise<T> {
  const capture = captures.getStore();
  if (!capture) {
    return await mutate(false);
  }
  const before = await fingerprintGatewayServiceDefinition(await read());
  assertCurrent();
  if (before !== capture.before) {
    throw new Error("Original service definition changed before rebind.");
  }
  const runtimePinBefore = readRuntimePinRevision?.();
  assertCurrent();
  if (capture.runtimePinBefore !== undefined && runtimePinBefore !== capture.runtimePinBefore) {
    throw new Error("Original runtime intent changed before rebind.");
  }
  capture.refresh = async (assertFinalCurrent) => {
    capture.receipt = undefined;
    assertFinalCurrent();
    const after = await fingerprintGatewayServiceDefinition(await read());
    assertFinalCurrent();
    const runtimePinAfter = readRuntimePinRevision?.();
    assertFinalCurrent();
    if (after !== before || runtimePinAfter !== runtimePinBefore) {
      capture.mutated = true;
    }
    capture.receipt = {
      before,
      after,
      ...(capture.mutated ? { mutated: true } : {}),
      ...(runtimePinBefore !== undefined ? { runtimePinBefore, runtimePinAfter } : {}),
    };
  };
  try {
    return await mutate(true);
  } finally {
    await capture.refresh(assertCurrent);
  }
}

export async function settleGatewayServiceRebind<T>(
  assertCurrent: () => void,
  operation: () => Promise<T>,
): Promise<T> {
  const capture = captures.getStore();
  if (!capture) {
    return await operation();
  }
  return settleWithCleanup(
    operation(),
    () => capture.refresh?.(assertCurrent),
    "Service rebind settlement could not be verified.",
  );
}
