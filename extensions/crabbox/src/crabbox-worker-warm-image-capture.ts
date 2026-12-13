import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/retry-runtime";
import {
  CRABBOX_NONBLOCKING_CAPTURE_VERSION,
  isCrabboxVersionAtLeast,
} from "./crabbox-managed-binary.js";
import { leaseRunArgs } from "./crabbox-worker-command.js";
import {
  resolveCrabboxWarmImageProfileKey,
  type parseCrabboxProfile,
} from "./crabbox-worker-profile.js";
import {
  resolveCrabboxCheckpointCaptureTimeoutMs,
  WARM_IMAGE_COMMAND_ROUND_TRIP_TIMEOUT_MS,
  WARM_IMAGE_NATIVE_WAIT_TIMEOUT_MS,
} from "./crabbox-worker-timeouts.js";
import {
  CrabboxCheckpointCreateError,
  parseCreatedCheckpoint,
  type CheckpointContext,
  checkpointCommand,
  type parseCheckpointAvailability,
} from "./crabbox-worker-warm-image-checkpoint.js";
import type { CrabboxWarmImagePolicy } from "./crabbox-worker-warm-image-policy.js";
import {
  crabboxWarmImageRecoveryHint,
  withoutCrabboxWarmImageOperation,
  type WarmProfileRecord,
  type WarmAllocationRecord,
  type WarmImageRecord,
} from "./crabbox-worker-warm-image-records.js";
import { SCRUB_WORKER_STATE } from "./crabbox-worker-warm-image-scrub.js";
import {
  clearCrabboxWarmImageCapture,
  crabboxCaptureUnsupportedSentence,
  isCrabboxCaptureRefusalRetained,
  sameCrabboxWarmImageGeneration,
  type openCrabboxWarmImageStore,
} from "./crabbox-worker-warm-image-store.js";

type CrabboxProfile = ReturnType<typeof parseCrabboxProfile>;
type LeaseContext = CheckpointContext & { id: string; provider: string };
type WarmImageStore = ReturnType<typeof openCrabboxWarmImageStore>;

/** A successful foreground fork may consume its selected image without publishing another. */
export function skipsCrabboxForkCapture(params: {
  owner: WarmAllocationRecord;
  image: WarmImageRecord;
  forkedCheckpointId?: string;
  baseCommit?: string;
  captureRequired?: boolean;
  captureReplay?: boolean;
  refreshAfterMs: number;
}): boolean {
  const { owner, image } = params;
  return Boolean(
    owner.purpose === "session" &&
    !params.captureReplay &&
    owner.choice.kind === "checkpoint" &&
    owner.choice.checkpointId === image.checkpointId &&
    params.forkedCheckpointId === image.checkpointId &&
    (image.pinned || Date.now() - image.createdAtMs < params.refreshAfterMs) &&
    owner.cacheKey !== null &&
    image.cacheKey === owner.cacheKey &&
    (!params.captureRequired ||
      (image.baseCommit && params.baseCommit && image.baseCommit !== params.baseCommit)),
  );
}

export function createCrabboxWarmImageCapture(dependencies: {
  policy: CrabboxWarmImagePolicy;
  openStore: () => WarmImageStore;
  lookupLease: WarmImageStore["lookupLease"];
  assertCurrent: (context: LeaseContext) => void;
  warnOnce: (action: string, error: unknown, failed?: boolean) => void;
  collectProfileImages: (context: LeaseContext, key: string, phase: "teardown") => Promise<void>;
  verifyImage: (
    context: LeaseContext,
    checkpointId: string,
    timeoutMs?: number,
  ) => Promise<ReturnType<typeof parseCheckpointAvailability>>;
  held: (record: WarmProfileRecord, checkpointId: string) => boolean;
  deleteImage: (context: LeaseContext, key: string, record: WarmProfileRecord) => Promise<void>;
  retireImage: (context: LeaseContext, key: string, record: WarmProfileRecord) => Promise<void>;
  prepareCapture: (
    context: LeaseContext & { profile: CrabboxProfile; sourcePreparationTimeoutMs: number },
  ) => Promise<void>;
}) {
  const {
    openStore,
    lookupLease,
    assertCurrent,
    warnOnce,
    collectProfileImages,
    verifyImage,
    held,
    deleteImage,
    retireImage,
  } = dependencies;
  const warnUnsupported = (message: string) =>
    warnOnce(
      "capture unsupported",
      `${crabboxCaptureUnsupportedSentence(message)} Workers for this profile use an existing compatible snapshot when one is available and otherwise provision cold; capture attempts are skipped until warmImages.refreshAfter has elapsed since the refusal. Set settings.warmImage: false on the profile to stop capture attempts.`,
      false,
    );

  return async function capture(
    context: LeaseContext & {
      profile: CrabboxProfile;
      cliVersion?: string;
      teardown?: true;
      forkedCheckpointId?: string;
      projectCaptureRequired?: true;
      projectCaptureReplay?: true;
      onCaptureStart?: () => void;
      onCaptureEnd?: () => void;
    },
    prepareSource?: () => Promise<{
      timeoutMs: number;
      run: (scrubScript: string) => Promise<void>;
    }>,
  ): Promise<boolean | "source-running"> {
    assertCurrent(context);
    const captureId = randomUUID();
    const owner = await lookupLease(context.id);
    if (owner?.captureSkipped) {
      return false;
    }
    const key = owner?.key;
    let claimed = false;
    let creating = false;
    let preparing = false;
    let preparingLifetime = false;
    let captured: boolean | "source-running" = false;
    let captureError: string | undefined;
    const attemptCapture = async () => {
      try {
        if (key) {
          await collectProfileImages(context, key, "teardown");
        }
        if (
          !owner ||
          !key ||
          !owner.runtimeIdentity ||
          owner.demandAtMs === null ||
          (owner.projectKey ? owner.phase !== "prepared" : owner.phase !== "enrolled")
        ) {
          return;
        }
        if (
          (owner.os ?? "linux") !== context.profile.target ||
          key !==
            resolveCrabboxWarmImageProfileKey(
              { ...context.profile, class: owner.machineClass },
              owner.projectKey,
            )
        ) {
          throw new Error("Crabbox capture profile does not match its recorded allocation.");
        }
        let existing = (await openStore().lookup(key))!;
        if (existing.operation) {
          return;
        }
        if (isCrabboxCaptureRefusalRetained(existing, dependencies.policy.refreshAfterMs)) {
          return;
        }
        if (existing.image?.pinned && existing.previous?.pinned) {
          warnOnce(
            "capture paused",
            "The current and previous snapshots are pinned; unpin one before publishing another generation.",
          );
          return;
        }
        if (existing.image) {
          const runtimeMatches = isDeepStrictEqual(
            existing.image.runtimeIdentity,
            owner.runtimeIdentity,
          );
          // A different publication won after this allocation chose its source. An opaque
          // digest is not a newer-version claim; only that source's borrowers may refresh it.
          if (
            (!runtimeMatches ||
              context.projectCaptureRequired ||
              existing.image.preparationKey !== owner.preparationKey ||
              existing.image.cacheKey !== owner.cacheKey) &&
            (owner.choice.kind !== "checkpoint" ||
              owner.choice.checkpointId !== existing.image.checkpointId) &&
            // A pinned incompatible base remains owned, but does not prevent a newly
            // admitted cold preparation from publishing a compatible successor.
            !(
              owner.choice.kind === "cold" &&
              sameCrabboxWarmImageGeneration(owner.publicationBase, existing.image)
            )
          ) {
            return;
          }
          // The successful fork already attested this image. A concurrently replaced
          // image still needs its own verification before capture or retirement.
          const state =
            context.forkedCheckpointId === existing.image.checkpointId
              ? "available"
              : await verifyImage(context, existing.image.checkpointId);
          // Foreground forks top up runtime and checkout without a fresh capture.
          // Age refresh and interrupted preparation retain their capture boundary.
          if (
            state === "available" &&
            skipsCrabboxForkCapture({
              owner,
              image: existing.image,
              forkedCheckpointId: context.forkedCheckpointId,
              baseCommit: owner.baseCommit,
              captureRequired: context.projectCaptureRequired,
              captureReplay: context.projectCaptureReplay,
              refreshAfterMs: dependencies.policy.refreshAfterMs,
            })
          ) {
            return;
          }
          if (
            state === "missing" &&
            !existing.image.pinned &&
            !held(existing, existing.image.checkpointId)
          ) {
            await deleteImage(context, key, existing);
            existing = (await openStore().lookup(key))!;
            if (existing.image || existing.operation) {
              return;
            }
          } else if (
            state !== "missing" &&
            (existing.image.pinned ||
              Date.now() - existing.image.createdAtMs < dependencies.policy.refreshAfterMs) &&
            runtimeMatches &&
            existing.image.preparationKey === owner.preparationKey &&
            existing.image.cacheKey === owner.cacheKey &&
            !context.projectCaptureRequired &&
            (!owner.projectKey || existing.image.baseCommit === owner.baseCommit)
          ) {
            return;
          }
        }
        const nonBlocking = Boolean(
          context.provider === "aws" &&
          !context.teardown &&
          owner.projectKey &&
          owner.purpose !== "reserve" &&
          !existing.image &&
          !existing.previous &&
          isCrabboxVersionAtLeast(context.cliVersion ?? "", CRABBOX_NONBLOCKING_CAPTURE_VERSION),
        );
        const now = Date.now();
        assertCurrent(context);
        claimed = await openStore().update(key, (current) => {
          assertCurrent(context);
          if (
            !current ||
            JSON.stringify(current) !== JSON.stringify(existing) ||
            current.allocations[context.id]?.phase !== owner.phase
          ) {
            return undefined;
          }
          return {
            ...current,
            operation: {
              type: "capture",
              id: captureId,
              startedAtMs: now,
              leaseId: context.id,
              provider: context.provider,
              phase: "scrubbing",
            },
          };
        });
        if (!claimed) {
          return;
        }
        context.onCaptureStart?.();
        preparing = true;
        const source = await prepareSource?.();
        preparing = false;
        assertCurrent(context);
        if (source) {
          const current = await openStore().lookup(key);
          if (current?.operation?.type !== "capture" || current.operation.id !== captureId) {
            return;
          }
        }
        preparingLifetime = true;
        await dependencies.prepareCapture({
          ...context,
          sourcePreparationTimeoutMs: source?.timeoutMs ?? 0,
        });
        preparingLifetime = false;
        assertCurrent(context);
        const prepared = await openStore().lookup(key);
        if (prepared?.operation?.type !== "capture" || prepared.operation.id !== captureId) {
          return;
        }
        // Runtime preparation belongs only to a claimed capture. Scrub its forwarded
        // credential artifacts afterward, before any native image can include them.
        assertCurrent(context);
        if (source) {
          preparing = true;
          await source.run(SCRUB_WORKER_STATE);
          preparing = false;
        } else {
          await checkpointCommand(
            context,
            "scrub",
            leaseRunArgs(context),
            WARM_IMAGE_COMMAND_ROUND_TRIP_TIMEOUT_MS,
            SCRUB_WORKER_STATE,
          );
        }
        // A stopped allocation or manual recovery must not start another paid operation.
        assertCurrent(context);
        creating = await openStore().update(key, (current) => {
          assertCurrent(context);
          return current?.operation?.type === "capture" &&
            current.operation.id === captureId &&
            current.allocations[context.id]?.phase === owner.phase &&
            current.allocations[context.id]?.machineClass === owner.machineClass &&
            current.allocations[context.id]?.os === owner.os &&
            current.allocations[context.id]?.preparationKey === owner.preparationKey &&
            current.allocations[context.id]?.cacheKey === owner.cacheKey &&
            current.allocations[context.id]?.purpose === owner.purpose
            ? { ...current, operation: { ...current.operation, phase: "creating" } }
            : undefined;
        });
        if (!creating) {
          await clearCrabboxWarmImageCapture(openStore(), key, captureId);
          return;
        }
        const { captureEstablished, ...created } = parseCreatedCheckpoint(
          await checkpointCommand(
            context,
            "create",
            [
              "checkpoint",
              "create",
              "--provider",
              context.provider,
              "--id",
              context.id,
              "--mode",
              "native",
              ...(nonBlocking
                ? ["--wait=false"]
                : ["--wait", "--wait-timeout", `${WARM_IMAGE_NATIVE_WAIT_TIMEOUT_MS}ms`]),
              "--json",
              // Daytona and direct Azure snapshots require explicit permission to stop the
              // scrubbed source for capture. Both owners restore or retire it afterward.
              ...(["azure", "daytona"].includes(context.provider) ? ["--no-reboot=false"] : []),
              ...(context.provider === "machine0" ? ["--strategy", "image"] : []),
            ],
            resolveCrabboxCheckpointCaptureTimeoutMs(context.provider),
          ),
          context.id,
        );
        const sourceRunning = nonBlocking && captureEstablished;
        if (!sourceRunning && created.state === "pending") {
          // Without a capture-point attestation, keep enrollment credentials out of
          // the source until this exact checkpoint is available, as for a waited create.
          const deadline = performance.now() + WARM_IMAGE_NATIVE_WAIT_TIMEOUT_MS;
          while (created.state === "pending") {
            assertCurrent(context);
            const remainingMs = deadline - performance.now();
            if (remainingMs <= 0) {
              throw new Error("Crabbox waited checkpoint is not available");
            }
            const state = await verifyImage(context, created.checkpointId, remainingMs);
            assertCurrent(context);
            if (state === "available") {
              created.state = "available";
            } else if (!nonBlocking) {
              throw new Error("Crabbox waited checkpoint is not available");
            } else {
              await sleepWithAbort(Math.min(5_000, deadline - performance.now()), context.signal);
            }
          }
        }
        captured = sourceRunning ? "source-running" : true;
        const published = await openStore().update(key, (current) => {
          if (current?.operation?.type !== "capture" || current.operation.id !== captureId) {
            return undefined;
          }
          const next = withoutCrabboxWarmImageOperation(current);
          delete next.captureUnsupported;
          // Pin mutations cannot race capture. Retain at most one previous image;
          // the displaced unpinned generation becomes durable deletion debt.
          const predecessor = current.image;
          let retiredCheckpointId: string | undefined;
          if (predecessor && predecessor.checkpointId !== created.checkpointId) {
            if (current.previous?.pinned) {
              retiredCheckpointId = predecessor.checkpointId;
            } else if (predecessor.pinned || dependencies.policy.keepPrevious === 1) {
              next.previous = predecessor;
              retiredCheckpointId = current.previous?.checkpointId;
            } else {
              retiredCheckpointId = predecessor.checkpointId;
            }
          }
          const allocation = current.allocations[context.id];
          // A late capture still owns its image; it must not recreate a released lease.
          if (
            allocation &&
            allocation.phase === owner.phase &&
            allocation.machineClass === owner.machineClass &&
            allocation.os === owner.os &&
            allocation.preparationKey === owner.preparationKey &&
            allocation.cacheKey === owner.cacheKey &&
            allocation.purpose === owner.purpose &&
            allocation.demandAtMs === owner.demandAtMs
          ) {
            next.allocations = {
              ...next.allocations,
              [context.id]: {
                ...allocation,
                imageGeneration: { checkpointId: created.checkpointId, createdAtMs: now },
              },
            };
          }
          return {
            ...next,
            image: {
              ...created,
              state: sourceRunning ? "pending" : created.state,
              createdAtMs: now,
              preparationKey: owner.preparationKey,
              cacheKey: owner.cacheKey,
              purpose: owner.purpose,
              lastDemandAtMs: owner.purpose === "session" ? null : owner.demandAtMs,
              runtimeIdentity: owner.runtimeIdentity,
              ...(owner.baseCommit ? { baseCommit: owner.baseCommit } : {}),
            },
            ...(retiredCheckpointId
              ? {
                  operation: {
                    type: "retire" as const,
                    checkpointId: retiredCheckpointId,
                  },
                }
              : {}),
          };
        });
        if (!published) {
          warnOnce(
            "capture ownership changed",
            `Checkpoint ${created.checkpointId} returned after recovery of ${captureId}; reconcile it in the Crabbox catalog before resuming captures.`,
          );
          return;
        }
        creating = false;
        claimed = false;
        context.onCaptureEnd?.();
        const replacement = await openStore().lookup(key);
        if (replacement) {
          await retireImage(context, key, replacement);
        }
      } catch (error) {
        captureError = coerceErrorMessage(error);
        const unsupported = creating
          ? CrabboxCheckpointCreateError.unsupportedCapture(error, context)
          : undefined;
        const notSubmitted =
          creating && CrabboxCheckpointCreateError.wasNotSubmitted(error, context);
        let recoveryRequired = creating;
        if (claimed && key) {
          try {
            if (unsupported) {
              const recorded = await openStore().update(key, (current) =>
                current?.operation?.type === "capture" && current.operation.id === captureId
                  ? {
                      ...withoutCrabboxWarmImageOperation(current),
                      captureUnsupported: {
                        atMs: Date.now(),
                        provider: context.provider,
                        message: unsupported.message,
                      },
                    }
                  : undefined,
              );
              if (recorded) {
                warnUnsupported(unsupported.message);
                return;
              }
            }
            if (creating && !notSubmitted) {
              await openStore().update(key, (current) =>
                current?.operation?.type === "capture" && current.operation.id === captureId
                  ? { ...current, operation: { ...current.operation, phase: "uncertain" } }
                  : undefined,
              );
            } else {
              await clearCrabboxWarmImageCapture(openStore(), key, captureId);
              recoveryRequired = false;
            }
          } catch {
            // Keep persisted ownership recoverable; physical lease cleanup still belongs to stop.
          }
        }
        // Required project captures must fail before enrollment. Optional teardown
        // captures can warn and let source deletion complete.
        if (preparingLifetime) {
          if (context.projectCaptureRequired || (!context.teardown && owner?.projectKey)) {
            throw new Error(`Crabbox project image preparation failed: ${captureError}`, {
              cause: error,
            });
          }
          warnOnce("capture skipped", error, false);
          return;
        }
        if (preparing || (notSubmitted && owner?.projectKey)) {
          throw error;
        }
        warnOnce(
          "capture",
          recoveryRequired ? `${captureError}. ${crabboxWarmImageRecoveryHint(captureId)}` : error,
        );
      }
    };
    await attemptCapture();
    const operation =
      !context.teardown && key && owner?.projectKey
        ? (await openStore().lookup(key))?.operation
        : undefined;
    // A native create may still be running after a lost response. Enrollment must
    // never introduce node credentials into that source until capture has settled.
    // Teardown only stops the source; the retained claim already pauses capture retries.
    if (operation?.type === "capture" && operation.leaseId === context.id) {
      throw new Error(
        `${captureError ? `${captureError}. ` : ""}Crabbox project image capture is unresolved. ${crabboxWarmImageRecoveryHint(operation.id)}`,
      );
    }
    assertCurrent(context);
    if (claimed) {
      context.onCaptureEnd?.();
    }
    return captured;
  };
}
