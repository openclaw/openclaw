import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
export const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 10 * 60_000;
const BUNDLE_TRANSFER_MIN_THROUGHPUT_BYTES_PER_SECOND = 125_000;
const BUNDLE_TRANSFER_TIMEOUT_MAX_MS = 60 * 60_000;
const BOOTSTRAP_OPERATION_HEADROOM_MS = 5 * 60_000;
export const NODE_ENROLLMENT_TIMEOUT_MS = 10 * 60_000;
export const MAX_NODE_BOOTSTRAP_TIMEOUT_MS =
  DEFAULT_BOOTSTRAP_TIMEOUT_MS * 3 +
  BUNDLE_TRANSFER_TIMEOUT_MAX_MS +
  BOOTSTRAP_OPERATION_HEADROOM_MS +
  NODE_ENROLLMENT_TIMEOUT_MS;

export function nodeBootstrapTimeoutMs(): number {
  return Math.min(
    MAX_TIMER_TIMEOUT_MS,
    resolveTimeoutMs("gateway.bootstrap", DEFAULT_BOOTSTRAP_TIMEOUT_MS) * 3 +
      resolveTimeoutMs("gateway.bundle-transfer-timeout-max", BUNDLE_TRANSFER_TIMEOUT_MAX_MS) +
      BOOTSTRAP_OPERATION_HEADROOM_MS +
      resolveTimeoutMs("gateway.bootstrap.node-enrollment", NODE_ENROLLMENT_TIMEOUT_MS),
  );
}

export function bundleTransferTimeoutMs(tarballBytes: number, floorMs: number): number {
  if (!Number.isSafeInteger(tarballBytes) || tarballBytes < 0) {
    throw new Error("Worker bundle artifact has an invalid tarball size");
  }
  return Math.min(
    resolveTimeoutMs("gateway.bundle-transfer-timeout-max", BUNDLE_TRANSFER_TIMEOUT_MAX_MS),
    Math.max(
      floorMs,
      Math.ceil(tarballBytes / BUNDLE_TRANSFER_MIN_THROUGHPUT_BYTES_PER_SECOND) * 1000,
    ),
  );
}

type BootstrapArtifact = { tarballBytes: number } | { install: "npm" };

export function workerBootstrapOperationTimeoutMs(artifact: BootstrapArtifact): number {
  const transferTimeoutMs =
    "tarballBytes" in artifact
      ? bundleTransferTimeoutMs(
          artifact.tarballBytes,
          resolveTimeoutMs("gateway.bootstrap", DEFAULT_BOOTSTRAP_TIMEOUT_MS),
        )
      : 0;
  return Math.min(
    MAX_TIMER_TIMEOUT_MS,
    resolveTimeoutMs("gateway.bootstrap", DEFAULT_BOOTSTRAP_TIMEOUT_MS) * 3 +
      transferTimeoutMs +
      BOOTSTRAP_OPERATION_HEADROOM_MS,
  );
}
