import { sleepWithAbort } from "@openclaw/retry";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { IngressAdoptionLostError, isIngressAdoptionLostError } from "./ingress-drain-state.js";
import type { ChannelIngressQueue, ChannelIngressQueueClaim } from "./ingress-queue.types.js";
import {
  DEFAULT_INGRESS_RETRY_BASE_MS,
  DEFAULT_INGRESS_RETRY_MAX_MS,
} from "./ingress-retry-policy.js";

const INGRESS_TOMBSTONE_RETRY_MAX_ATTEMPTS = 8;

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
  const commitClaimWriteWithRetry = async (params: {
    claim: ChannelIngressQueueClaim<TPayload, TMetadata>;
    label: "tombstone" | "dead-letter" | "release";
    write: () => Promise<boolean>;
    falseMeansReclaimed: boolean;
  }): Promise<boolean> => {
    let attempt = 0;
    for (;;) {
      if (attempt > 0 && isStopped()) {
        throw new Error("ingress drain stopped during claim write");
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
        if (isStopped() || attempt >= INGRESS_TOMBSTONE_RETRY_MAX_ATTEMPTS) {
          if (attempt >= INGRESS_TOMBSTONE_RETRY_MAX_ATTEMPTS && !isStopped()) {
            log(
              `ingress drain: ${params.label} write failed for event ${params.claim.id} after ${attempt} attempt(s); holding claim: ${formatError(err)}`,
            );
          }
          throw err;
        }
        const delayMs = Math.min(
          DEFAULT_INGRESS_RETRY_MAX_MS,
          DEFAULT_INGRESS_RETRY_BASE_MS * 2 ** (attempt - 1),
        );
        const displayId = params.claim.id.replace(/^0+(?=\d)/, "") || params.claim.id;
        log(
          `ingress drain: ${params.label} retry ${attempt}/${INGRESS_TOMBSTONE_RETRY_MAX_ATTEMPTS} for event ${params.claim.id} in ${delayMs}ms: ${formatError(err)}`,
        );
        if (params.label === "tombstone") {
          log(`completion retry ${attempt} scheduled for event ${displayId}`);
        }
        await sleepWithAbort(delayMs, options.abortSignal, { ref: false });
      }
    }
  };

  const completeClaimWithRetry = async (
    claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
  ): Promise<void> => {
    await commitClaimWriteWithRetry({
      claim,
      label: "tombstone",
      write: () => queue.complete(claim),
      falseMeansReclaimed: true,
    });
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
