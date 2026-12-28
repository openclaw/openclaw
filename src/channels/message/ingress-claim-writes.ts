import { sleepWithAbort } from "@openclaw/retry";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import {
  IngressAdoptionLostError,
  IngressDispatchStoppedError,
  isIngressAdoptionLostError,
} from "./ingress-drain-state.js";
import type {
  ChannelIngressQueue,
  ChannelIngressQueueClaim,
  ChannelIngressQueueClaimRef,
} from "./ingress-queue.types.js";
import {
  DEFAULT_INGRESS_RETRY_BASE_MS,
  DEFAULT_INGRESS_RETRY_MAX_MS,
} from "./ingress-retry-policy.js";

const INGRESS_CLAIM_WRITE_RETRY_MAX_ATTEMPTS = 8;

export async function retryIngressClaimWrite(params: {
  claim: ChannelIngressQueueClaimRef;
  label: "tombstone" | "dead-letter" | "release" | "checkpoint";
  write: () => Promise<boolean>;
  falseMeansReclaimed: boolean;
  abortSignal?: AbortSignal;
  isStopped: () => boolean;
  formatError: (error: unknown) => string;
  log: (message: string) => void;
}): Promise<boolean> {
  let attempt = 0;
  for (;;) {
    if (attempt > 0 && params.isStopped()) {
      throw new IngressDispatchStoppedError("ingress drain stopped during claim write");
    }
    try {
      const committed = await params.write();
      if (!committed && params.falseMeansReclaimed) {
        throw new IngressAdoptionLostError("reclaimed");
      }
      return committed;
    } catch (err) {
      if (isIngressAdoptionLostError(err) || hasSqliteWorkerOutcomeUnknown(err)) {
        throw err;
      }
      attempt += 1;
      if (params.isStopped() || attempt >= INGRESS_CLAIM_WRITE_RETRY_MAX_ATTEMPTS) {
        if (attempt >= INGRESS_CLAIM_WRITE_RETRY_MAX_ATTEMPTS && !params.isStopped()) {
          params.log(
            `ingress drain: ${params.label} write failed for event ${params.claim.id} after ${attempt} attempt(s); holding claim: ${params.formatError(err)}`,
          );
        }
        throw err;
      }
      const delayMs = Math.min(
        DEFAULT_INGRESS_RETRY_MAX_MS,
        DEFAULT_INGRESS_RETRY_BASE_MS * 2 ** (attempt - 1),
      );
      const displayId = params.claim.id.replace(/^0+(?=\d)/, "") || params.claim.id;
      params.log(
        `ingress drain: ${params.label} retry ${attempt}/${INGRESS_CLAIM_WRITE_RETRY_MAX_ATTEMPTS} for event ${params.claim.id} in ${delayMs}ms: ${params.formatError(err)}`,
      );
      if (params.label === "tombstone") {
        params.log(`completion retry ${attempt} scheduled for event ${displayId}`);
      }
      try {
        await sleepWithAbort(delayMs, params.abortSignal, { ref: false });
      } catch (error) {
        // Only interrupted backoff cancels untouched peers. A rejected write,
        // including one racing shutdown, keeps its own failure and custody.
        if (params.abortSignal?.aborted) {
          throw new IngressDispatchStoppedError("ingress drain stopped during claim write", {
            cause: error,
          });
        }
        throw error;
      }
    }
  }
}

export function createIngressWriter<TPayload, TMetadata, TCompletedMetadata>(
  options: { abortSignal?: AbortSignal; omitMetadataKeysOnFailure?: readonly string[] },
  {
    queue,
    now,
    formatError,
    log,
    isStopped,
    onTerminal,
  }: {
    queue: ChannelIngressQueue<TPayload, TMetadata, TCompletedMetadata>;
    now: () => number;
    formatError: (err: unknown) => string;
    log: (message: string) => void;
    isStopped: () => boolean;
    onTerminal: (id: string) => void;
  },
) {
  const dispatchLifetime = { abortSignal: options.abortSignal, isStopped };
  const commitClaimWriteWithRetry = (
    params: {
      claim: ChannelIngressQueueClaim<TPayload, TMetadata>;
      label: "tombstone" | "dead-letter" | "release";
      write: () => Promise<boolean>;
      falseMeansReclaimed: boolean;
    },
    lifetime = dispatchLifetime,
  ) =>
    retryIngressClaimWrite({
      ...params,
      ...lifetime,
      formatError,
      log,
    });

  const completeClaimWithRetry = async (
    claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
    lifetime = dispatchLifetime,
  ): Promise<void> => {
    await commitClaimWriteWithRetry(
      {
        claim,
        label: "tombstone",
        write: () => queue.complete(claim),
        falseMeansReclaimed: true,
      },
      lifetime,
    );
    onTerminal(claim.id);
  };

  const releaseClaim = (
    claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
    releaseOptions?: { lastError?: string; recordAttempt?: boolean },
  ) =>
    commitClaimWriteWithRetry({
      claim,
      label: "release",
      write: () =>
        queue.release(claim, {
          lastError: releaseOptions?.lastError,
          recordAttempt: releaseOptions?.recordAttempt,
          releasedAt: now(),
        }),
      falseMeansReclaimed: false,
    });

  const failClaim = (
    claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
    reason: string,
    message: string,
  ) =>
    commitClaimWriteWithRetry({
      claim,
      label: "dead-letter",
      write: () =>
        queue.fail(claim, {
          reason,
          message,
          failedAt: now(),
          omitMetadataKeys: options.omitMetadataKeysOnFailure,
        }),
      falseMeansReclaimed: false,
    }).then((committed) => {
      onTerminal(claim.id);
      return committed;
    });

  return { completeClaimWithRetry, releaseClaim, failClaim };
}
