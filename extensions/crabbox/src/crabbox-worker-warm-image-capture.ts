import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/retry-runtime";
import { leaseRunArgs } from "./crabbox-worker-command.js";
import {
  resolveCrabboxWarmImageProfileKey,
  type parseCrabboxProfile,
} from "./crabbox-worker-profile.js";
import {
  resolveCrabboxCheckpointCaptureBudget,
  resolveCrabboxWarmImageCommandRoundTripTimeoutMs,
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
import { buildCrabboxWarmImageScrubScript } from "./crabbox-worker-warm-image-scrub.js";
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
          if (
            (!runtimeMatches ||
              context.projectCaptureRequired ||
              existing.image.preparationKey !== owner.preparationKey ||
              existing.image.cacheKey !== owner.cacheKey) &&
            (owner.choice.kind !== "checkpoint" ||
              owner.choice.checkpointId !== existing.image.checkpointId) &&
            !(
              owner.choice.kind === "cold" &&
              sameCrabboxWarmImageGeneration(owner.publicationBase, existing.image)
            )
          ) {
            return;
          }
          const state =
            context.forkedCheckpointId === existing.image.checkpointId
              ? "available"
              : await verifyImage(context, existing.image.checkpointId);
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
          !existing.previous,
        );
        const { captureMs, nativeWaitMs, blockingWaitMs } = resolveCrabboxCheckpointCaptureBudget(
          context.provider,
        );
        if (!nonBlocking && blockingWaitMs <= 0) {
          throw new Error(
            "Crabbox checkpoint-capture timeout leaves no native wait after command round-trip and source lifecycle time",
          );
        }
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
        assertCurrent(context);
        const scrubScript = buildCrabboxWarmImageScrubScript();
        if (source) {
          preparing = true;
          await source.run(scrubScript);
          preparing = false;
        } else {
          await checkpointCommand(
            context,
            "scrub",
            leaseRunArgs(context),
            resolveCrabboxWarmImageCommandRoundTripTimeoutMs(),
            scrubScript,
          );
        }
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
        const captureDeadline = performance.now() + captureMs;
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
                : ["--wait", "--wait-timeout", `${blockingWaitMs}ms`]),
              "--json",
              ...(["azure", "daytona"].includes(context.provider) ? ["--no-reboot=false"] : []),
              ...(context.provider === "machine0" ? ["--strategy", "image"] : []),
            ],
            captureMs,
          ),
          context.id,
        );
        const sourceRunning = nonBlocking && captureEstablished;
        if (!sourceRunning && created.state === "pending") {
          const deadline = Math.min(captureDeadline, performance.now() + nativeWaitMs);
          while (created.state === "pending") {
            assertCurrent(context);
            const remainingMs = deadline - performance.now();
            if (remainingMs <= 0) {
              throw new Error("Crabbox waited checkpoint is not available");
            }
            const state = await verifyImage(context, created.checkpointId, remainingMs);
            assertCurrent(context);
            const afterVerifyMs = deadline - performance.now();
            if (afterVerifyMs <= 0 || (!nonBlocking && state !== "available")) {
              throw new Error("Crabbox waited checkpoint is not available");
            }
            if (state === "available") {
              created.state = "available";
            } else {
              await sleepWithAbort(Math.min(5_000, afterVerifyMs), context.signal);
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
          } catch {}
        }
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
