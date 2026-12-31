import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { usesGatewayWorkerBundle } from "./device-provider-identity.js";
import type { WorkerSessionPlacementRecord } from "./placement-store.js";
import { readWorkerPreparation } from "./preparation-identity.schema.js";
import { isTerminalWorkerEnvironmentState } from "./state.js";
import type { WorkerEnvironmentRecord } from "./store.js";

const RECOVERY_BUNDLE_PLACEMENT_STATES = new Set([
  "syncing",
  "starting",
  "active",
  "draining",
  "reconciling",
]);

export function listRetainedWorkerBundleHashes(params: {
  environments: Pick<
    WorkerEnvironmentRecord,
    "bootstrapReceipt" | "environmentId" | "profileSnapshot" | "providerId" | "state"
  >[];
  placements: WorkerSessionPlacementRecord[];
}): string[] {
  const devices = new Set(
    params.environments
      .filter((record) => !usesGatewayWorkerBundle(record))
      .map((record) => record.environmentId),
  );
  return uniqueStrings([
    ...params.environments.flatMap((record) => {
      if (isTerminalWorkerEnvironmentState(record.state) || devices.has(record.environmentId)) {
        return [];
      }
      const bundleHash =
        record.bootstrapReceipt?.bundleHash ??
        (record.state === "provisioning"
          ? readWorkerPreparation(record.profileSnapshot)?.artifacts.workerBundleHash
          : undefined);
      return bundleHash ? [bundleHash] : [];
    }),
    ...params.placements.flatMap((placement) =>
      placement.workerBundleHash &&
      RECOVERY_BUNDLE_PLACEMENT_STATES.has(placement.state) &&
      !(placement.environmentId && devices.has(placement.environmentId))
        ? [placement.workerBundleHash]
        : [],
    ),
  ]);
}
