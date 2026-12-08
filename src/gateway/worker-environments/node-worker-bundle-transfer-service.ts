import type { NodeWorkerBundleInstallInput } from "../../worker/node-bundle-install-protocol.js";
import {
  createArtifactTransferService,
  type ArtifactTransferCapability,
} from "./artifact-transfer-service.js";
import { workerBootstrapOperationTimeoutMs } from "./bootstrap-timeouts.js";
import type { WorkerInstallationArtifact } from "./bundle.js";

type WorkerBundleArtifact = Extract<WorkerInstallationArtifact, { install: "bundle" }>;

export function createNodeWorkerBundleTransferService() {
  const transfer = createArtifactTransferService();
  return {
    ...transfer,
    prepare(params: {
      gatewayNamespace: string;
      artifact: WorkerBundleArtifact;
      bundlePrewarm?: 1;
      prefetch?: 1;
      isAuthorized: () => boolean;
      signal?: AbortSignal;
      onProgress?: ArtifactTransferCapability["onProgress"];
      onInterrupted?: ArtifactTransferCapability["onInterrupted"];
    }): { token: string; input: NodeWorkerBundleInstallInput } {
      // The caller's live-authority check owns the node binding.
      const { token } = transfer.prepare({
        ...params,
        artifactKey: params.artifact.bundleHash,
        ttlMs: workerBootstrapOperationTimeoutMs(params.artifact),
        // Allow ranged resumes, bounded by the size-derived lifetime and exact live owner.
        maxServes: 256,
      });
      return {
        token,
        input: {
          gatewayNamespace: params.gatewayNamespace,
          ...(params.bundlePrewarm ? { bundlePrewarm: params.bundlePrewarm } : {}),
          ...(params.prefetch ? { prefetch: params.prefetch } : {}),
          build: {
            bundleHash: params.artifact.bundleHash,
            openclawVersion: params.artifact.openclawVersion,
            protocolFeatures: [...params.artifact.protocolFeatures],
          },
          archive: {
            token,
            sha256: params.artifact.tarballSha256,
            bytes: params.artifact.tarballBytes,
          },
        },
      };
    },
  };
}

export type NodeWorkerBundleTransferService = ReturnType<
  typeof createNodeWorkerBundleTransferService
>;
