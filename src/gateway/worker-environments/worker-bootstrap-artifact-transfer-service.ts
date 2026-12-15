import {
  createArtifactTransferService,
  type TransferArtifact,
} from "./artifact-transfer-service.js";
import { workerBootstrapOperationTimeoutMs } from "./bootstrap-timeouts.js";

export function createWorkerBootstrapArtifactTransferService() {
  const transfer = createArtifactTransferService();
  return {
    ...transfer,
    prepare(params: {
      artifact: TransferArtifact;
      transferBytes?: number;
      isAuthorized: () => boolean;
      signal?: AbortSignal;
    }) {
      return transfer.prepare({
        ...params,
        artifactKey: params.artifact.tarballSha256,
        ttlMs: workerBootstrapOperationTimeoutMs({
          tarballBytes: params.transferBytes ?? params.artifact.tarballBytes,
        }),
        maxServes: 256,
      });
    },
  };
}

export type WorkerBootstrapArtifactTransferService = ReturnType<
  typeof createWorkerBootstrapArtifactTransferService
>;
