import { isDeepStrictEqual } from "node:util";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  resolveCrabboxWarmImageProfileKey,
  type parseCrabboxProfile,
} from "./crabbox-worker-profile.js";
import { WARM_IMAGE_COMMAND_TIMEOUT_MS } from "./crabbox-worker-timeouts.js";
import {
  createCrabboxWarmImageAllocation,
  createCrabboxWarmImageStartContext,
  type AllocationContext,
} from "./crabbox-worker-warm-image-allocation.js";
import {
  createCrabboxWarmImageCapture,
  skipsCrabboxForkCapture,
} from "./crabbox-worker-warm-image-capture.js";
import {
  checkpointCommand,
  parseCheckpointAvailability,
  type CheckpointContext,
  type MaintenanceContext,
} from "./crabbox-worker-warm-image-checkpoint.js";
import {
  resolveCrabboxWarmImagePolicy,
  type CrabboxWarmImagePolicy,
} from "./crabbox-worker-warm-image-policy.js";
import {
  createCrabboxWarmImageRetirement,
  reconcileCrabboxWarmImageCapture,
} from "./crabbox-worker-warm-image-reconciliation.js";
import {
  crabboxWarmImageCaptureStatus,
  isCrabboxWarmImageHeld as held,
  crabboxWarmImageRecoveryHint,
  CRABBOX_WARM_IMAGE_WAIT_HINT,
  WARM_IMAGE_MAX_ENTRIES,
  type WarmImageRecord,
  type WarmProfileRecord,
  type WarmColdReason,
} from "./crabbox-worker-warm-image-records.js";
import {
  assertCrabboxWarmImageMigrationReady,
  assertCrabboxWarmImagePreparation,
  assertCrabboxWarmImageReplay,
  CrabboxWarmImageRequestError,
  isCrabboxCaptureRefusalRetained,
  openCrabboxWarmImageStore,
  projectCrabboxWarmImage,
  sameCrabboxWarmImageGeneration as sameImage,
  withCrabboxWarmImageDisplayFacts,
  type CrabboxState,
} from "./crabbox-worker-warm-image-store.js";

type CrabboxProfile = ReturnType<typeof parseCrabboxProfile>;
type RetirementContext = CheckpointContext | MaintenanceContext;
type LeaseContext = CheckpointContext & {
  id: string;
  provider: string;
};

export function createCrabboxWarmImageManager(dependencies: {
  state: CrabboxState;
  isLeaseActive: (leaseId: string) => boolean;
  warn: (message: string) => void;
  info?: (message: string) => void;
  prepareCapture: (
    context: LeaseContext & { profile: CrabboxProfile; sourcePreparationTimeoutMs: number },
  ) => Promise<void>;
  policy?: CrabboxWarmImagePolicy;
}) {
  const policy = dependencies.policy ?? resolveCrabboxWarmImagePolicy();
  let store: ReturnType<typeof openCrabboxWarmImageStore> | undefined;
  // Legacy allocations have no online writer; recovery and migration require stopped owners.
  let migrationReady = false;
  const assertMigrationReady = async () => {
    if (!migrationReady) {
      await assertCrabboxWarmImageMigrationReady(dependencies.state);
      migrationReady = true;
    }
  };
  const warned = new Set<string>();
  let pausedCaptureSnapshot = "";
  const openStore = () => (store ??= openCrabboxWarmImageStore(dependencies.state));
  const assertCurrent = (context: RetirementContext) => {
    context.assertCurrent?.();
    context.signal?.throwIfAborted();
  };
  const warnOnce = (action: string, error: unknown, failed = true) => {
    const message = `Crabbox warm image ${action}${failed ? " failed" : ""}: ${coerceErrorMessage(error)}`;
    if (!warned.has(message)) {
      // Periodic failures can carry changing request IDs; never retain an unbounded log cache.
      if (warned.size >= WARM_IMAGE_MAX_ENTRIES) {
        warned.clear();
      }
      warned.add(message);
      dependencies.warn(message);
    }
  };
  const imageExpired = (image: WarmImageRecord) =>
    !image.pinned &&
    (image.lastDemandAtMs === null || Date.now() - image.lastDemandAtMs >= policy.retainUnusedMs);
  const retiringCurrent = (record: WarmProfileRecord) =>
    record.operation?.type === "retire" &&
    record.operation.checkpointId === record.image?.checkpointId;
  const hasNoProviderObligations = (record: WarmProfileRecord) =>
    !record.image &&
    !record.previous &&
    !record.operation &&
    Object.keys(record.allocations).length === 0;
  const deleteEmptyProfile = (key: string) =>
    openStore().deleteIf(
      key,
      (record) =>
        hasNoProviderObligations(record) &&
        !isCrabboxCaptureRefusalRetained(record, policy.refreshAfterMs) &&
        !(
          record.recipePreparationAtMs !== undefined &&
          Date.now() < record.recipePreparationAtMs + policy.refreshAfterMs
        ),
    );

  const lookupLease = (id: string) => openStore().lookupLease(id);

  const { releaseRetirementHolds, retireImage } = createCrabboxWarmImageRetirement({
    openStore,
    isLeaseActive: dependencies.isLeaseActive,
    warn: dependencies.warn,
    warnOnce,
    deleteEmptyProfile,
  });

  const deleteImage = async (
    context: RetirementContext,
    key: string,
    record: WarmProfileRecord,
    remainingMs: () => number = () => WARM_IMAGE_COMMAND_TIMEOUT_MS,
    checkpointId = record.image?.checkpointId,
    retireHeld = false,
  ) => {
    const image = [record.image, record.previous].find(
      (candidate) => candidate?.checkpointId === checkpointId,
    );
    if (
      !image ||
      !checkpointId ||
      image.pinned ||
      record.operation ||
      (held(record, checkpointId) && !retireHeld)
    ) {
      return;
    }
    assertCurrent(context);
    const retiring: WarmProfileRecord = {
      ...record,
      operation: { type: "retire", checkpointId },
    };
    // Choice admission and retirement claim the same row; neither can pass an older observation.
    if (
      await openStore().update(key, (current) => {
        assertCurrent(context);
        return JSON.stringify(current) === JSON.stringify(record) ? retiring : undefined;
      })
    ) {
      await retireImage(context, key, retiring, remainingMs);
    }
  };

  const collectImages = async (
    context: RetirementContext,
    phase: "allocation" | "teardown" | "maintenance",
    entries: { key: string; value: WarmProfileRecord }[],
  ) => {
    const deadline = performance.now() + WARM_IMAGE_COMMAND_TIMEOUT_MS;
    assertCurrent(context);
    const paused: { selector: string; reason: string }[] = [];
    // A slow capture can consume the entire sweep budget. Retry known deletion debt first.
    const ordered = entries.toSorted(
      (a, b) =>
        Number(b.value.operation?.type === "retire") - Number(a.value.operation?.type === "retire"),
    );
    for (const { key, value } of ordered) {
      assertCurrent(context);
      const capture = crabboxWarmImageCaptureStatus(value);
      if (capture) {
        if (
          capture.phase === "uncertain" &&
          "binaries" in context &&
          value.operation?.type === "capture" &&
          !dependencies.isLeaseActive(value.operation.leaseId ?? "")
        ) {
          const reason = await reconcileCrabboxWarmImageCapture(
            context,
            openStore(),
            key,
            value.operation,
            () => deadline - performance.now(),
            dependencies.info ?? (() => {}),
            dependencies.isLeaseActive,
          );
          if (reason) {
            paused.push({ selector: capture.selector, reason });
          }
        } else if (capture.phase === "uncertain") {
          warnOnce("capture paused", crabboxWarmImageRecoveryHint(capture.selector), false);
        } else if (capture.stale) {
          warnOnce(
            `capture ${capture.selector} still pending`,
            CRABBOX_WARM_IMAGE_WAIT_HINT,
            false,
          );
        }
        continue;
      }
      if (value.operation && phase === "allocation") {
        continue;
      }
      const remaining = () => deadline - performance.now();
      if (remaining() <= 0) {
        break;
      }
      if (hasNoProviderObligations(value)) {
        await deleteEmptyProfile(key);
        continue;
      }
      const retiring =
        phase === "maintenance" && "binaries" in context
          ? await releaseRetirementHolds(context, key, value, remaining)
          : value;
      if (retiring) {
        await retireImage(context, key, retiring, remaining);
      }
      let current = await openStore().lookup(key);
      if (
        current?.previous &&
        !current.operation &&
        !current.previous.pinned &&
        (policy.keepPrevious === 0 || imageExpired(current.previous)) &&
        remaining() > 0
      ) {
        await deleteImage(context, key, current, remaining, current.previous.checkpointId);
        current = await openStore().lookup(key);
      }
      if (
        current?.image &&
        sameImage(current.image, value.image) &&
        !current.operation &&
        imageExpired(current.image) &&
        remaining() > 0
      ) {
        await deleteImage(context, key, current, remaining);
      }
    }
    const snapshot = JSON.stringify(paused);
    if (phase === "maintenance" && snapshot !== pausedCaptureSnapshot) {
      pausedCaptureSnapshot = snapshot;
      if (paused.length > 0) {
        dependencies.warn(
          `Crabbox warm image capture paused (${paused.length}; ${paused.map(({ selector, reason }) => `${selector}: ${reason}`).join(", ")}): ${crabboxWarmImageRecoveryHint(paused.length === 1 ? paused[0]!.selector : "<selector>")}`,
        );
      }
    }
  };

  const collectProfileImages = async (
    context: CheckpointContext,
    key: string,
    phase: "allocation" | "teardown",
  ) => {
    const value = await openStore().lookup(key);
    // Requests own only their selected profile; the service owns catalog-wide expiry.
    await collectImages(context, phase, value ? [{ key, value }] : []);
  };

  const makeRoom = async (context: LeaseContext) => {
    const deadline = performance.now() + WARM_IMAGE_COMMAND_TIMEOUT_MS;
    const entries = await openStore().entries();
    if (entries.length < WARM_IMAGE_MAX_ENTRIES) {
      return;
    }
    const candidates = entries
      .filter(({ value }) => !value.operation && Object.keys(value.allocations).length === 0)
      .toSorted(
        (a, b) => (a.value.image?.lastDemandAtMs ?? 0) - (b.value.image?.lastDemandAtMs ?? 0),
      );
    // Previous generations are reclaimed first, but a slot is freed only when its
    // whole profile has no images, allocations, or deletion obligations left.
    for (const generation of ["previous", "image"] as const) {
      for (const { key } of candidates) {
        if ((await openStore().count()) < WARM_IMAGE_MAX_ENTRIES) {
          return;
        }
        const remaining = () => deadline - performance.now();
        if (remaining() <= 0) {
          break;
        }
        const current = await openStore().lookup(key);
        const image = current?.[generation];
        if (current && image && (generation === "previous" || !current.previous)) {
          await deleteImage(context, key, current, remaining, image.checkpointId);
        }
        if (generation === "image") {
          // Retained diagnostics are display-only and never hold a capacity slot.
          await openStore().deleteIf(key, hasNoProviderObligations);
        }
      }
    }
    if ((await openStore().count()) >= WARM_IMAGE_MAX_ENTRIES) {
      throw new Error(
        "Crabbox warm-image profile capacity is full; stop outstanding workers or resolve cleanup with openclaw crabbox warm-images before retrying.",
      );
    }
  };

  const verifyImage = async (
    context: LeaseContext,
    checkpointId: string,
    timeoutMs = WARM_IMAGE_COMMAND_TIMEOUT_MS,
  ) => {
    const args = ["checkpoint", "inspect", checkpointId, "--verify", "--json"];
    return parseCheckpointAvailability(
      await checkpointCommand(
        context,
        "inspect",
        args,
        Math.min(timeoutMs, WARM_IMAGE_COMMAND_TIMEOUT_MS),
      ),
    );
  };

  // A missing checkpoint starts retiring so new leases provision cold. After a failed fork,
  // retireHeld lets that failed lease's own hold through; deletion waits for its release.
  const verifyCheckpoint = async (
    context: LeaseContext,
    key: string,
    checkpointId: string,
    retireHeld = false,
  ) => {
    try {
      const state = await verifyImage(context, checkpointId);
      const record = await openStore().lookup(key);
      if (state === "missing" && record) {
        await deleteImage(context, key, record, undefined, checkpointId, retireHeld);
      }
      return state;
    } catch (error) {
      assertCurrent(context);
      warnOnce("verification", error);
      return undefined;
    }
  };

  const selectAllocation = async (
    context: AllocationContext,
    profile: CrabboxProfile & { class: string },
  ) => {
    if (!context.nodeRuntimeIdentity) {
      throw new Error("Crabbox warm-image allocation requires a prepared node runtime identity");
    }
    const preparationKey = context.preparation?.key ?? null;
    const cacheKey = context.preparation?.cacheKey ?? null;
    const purpose = context.preparation?.purpose ?? null;
    assertCrabboxWarmImagePreparation(context.preparation, {
      projectKey: context.projectKey,
      target: profile.target,
    });
    const key = resolveCrabboxWarmImageProfileKey(profile, context.projectKey);
    const displayFacts = {
      profileId: context.profileId,
      backend: profile.provider,
      machineClass: profile.class,
      os: profile.target,
      projectLabel: context.projectLabel,
      projectRoot: context.projectRoot,
    };
    const replay = await lookupLease(context.id);
    if (replay) {
      assertCrabboxWarmImageReplay(replay, {
        key,
        machineClass: profile.class,
        os: profile.target,
        preparationKey,
        cacheKey,
        purpose,
        demandAtMs: context.preparation?.demandAtMs,
        runtimeIdentity: context.nodeRuntimeIdentity,
      });
      assertCurrent(context);
      const updated = await openStore().update(key, (record) => {
        assertCurrent(context);
        const allocation = record?.allocations[context.id];
        return record &&
          allocation &&
          isDeepStrictEqual({ key, projectKey: record.projectKey, ...allocation }, replay)
          ? withCrabboxWarmImageDisplayFacts(record, displayFacts)
          : undefined;
      });
      if (!updated) {
        throw new Error(
          "Crabbox allocation changed before provisioning completed; retry the worker operation.",
        );
      }
      return replay;
    }
    await collectProfileImages(context, key, "allocation");
    const observed = await openStore().lookup(key);
    let coldReason: WarmColdReason = "no-snapshot-yet";
    if (observed?.image) {
      if (retiringCurrent(observed)) {
        coldReason = "snapshot-retiring";
      } else if (
        cacheKey !== null
          ? observed.image.cacheKey !== cacheKey
          : observed.image.preparationKey !== null || observed.image.cacheKey !== null
      ) {
        coldReason = "setup-changed";
      } else {
        coldReason = "snapshot-unavailable";
      }
    } else if (observed) {
      if (isCrabboxCaptureRefusalRetained(observed, policy.refreshAfterMs)) {
        coldReason = "backend-cannot-snapshot";
      } else if (observed.operation?.type === "capture") {
        coldReason = "capture-paused";
      }
    }
    let available = Boolean(
      observed?.image &&
      observed.image.lastDemandAtMs !== null &&
      (cacheKey !== null
        ? observed.image.cacheKey === cacheKey
        : observed.image.preparationKey === null && observed.image.cacheKey === null) &&
      !retiringCurrent(observed),
    );
    if (available && observed?.image?.state === "pending") {
      const state = await verifyCheckpoint(context, key, observed.image.checkpointId);
      available = state === "available";
      if (!available) {
        coldReason = "snapshot-unavailable";
      }
    }
    if (!(await openStore().lookup(key))) {
      await makeRoom(context);
    }
    assertCurrent(context);
    // Crabbox binds even a cold (empty checkpoint) intent to the fixed lease.
    // Freeze the choice before the first CLI call so a lost response cannot select a newer image.
    return openStore().recordAllocation({
      key,
      id: context.id,
      projectKey: context.projectKey,
      displayFacts,
      assertCurrent: () => assertCurrent(context),
      availableImage: available ? observed?.image : undefined,
      coldReason: available ? undefined : coldReason,
      allocation: {
        machineClass: profile.class,
        os: profile.target,
        phase: "pending",
        runtimeIdentity: context.nodeRuntimeIdentity,
        preparationKey,
        cacheKey,
        purpose,
        demandAtMs: context.preparation?.demandAtMs ?? Date.now(),
      },
    });
  };

  const checkpointEntry = async (checkpointId: string) => {
    const entry = (await openStore().entries()).find(
      ({ value }) =>
        value.image?.checkpointId === checkpointId ||
        value.previous?.checkpointId === checkpointId ||
        (value.operation?.type === "retire" && value.operation.checkpointId === checkpointId),
    );
    if (!entry) {
      throw new CrabboxWarmImageRequestError("Unknown snapshot checkpoint.");
    }
    return entry;
  };
  const updateCheckpoint = async (
    checkpointId: string,
    change: (record: WarmProfileRecord) => WarmProfileRecord | string,
    assertOwnerCurrent?: () => void,
  ) => {
    const { key } = await checkpointEntry(checkpointId);
    let rejection: string | undefined;
    let accepted: WarmProfileRecord | undefined;
    const updated = await openStore().update(key, (record) => {
      assertOwnerCurrent?.();
      rejection = undefined;
      accepted = undefined;
      if (!record) {
        rejection = "Snapshot changed; refresh the list and retry.";
        return undefined;
      }
      const next = change(record);
      if (typeof next === "string") {
        rejection = next;
        return undefined;
      }
      accepted = next;
      return next;
    });
    if (!updated || !accepted || rejection) {
      throw new CrabboxWarmImageRequestError(rejection ?? "Snapshot changed; refresh and retry.");
    }
    return projectCrabboxWarmImage(key, accepted);
  };

  return {
    pin(checkpointId: string, pinned: boolean, assertOwnerCurrent?: () => void) {
      return updateCheckpoint(
        checkpointId,
        (record) => {
          if (record.operation) {
            return "Wait for the profile's capture or retirement to finish before changing a pin.";
          }
          const field = record.image?.checkpointId === checkpointId ? "image" : "previous";
          const image = record[field];
          if (image?.checkpointId !== checkpointId) {
            return "Unknown snapshot checkpoint.";
          }
          const updated = { ...image };
          if (pinned) {
            updated.pinned ??= { atMs: Date.now() };
          } else {
            delete updated.pinned;
          }
          return { ...record, [field]: updated };
        },
        assertOwnerCurrent,
      );
    },
    rollback(checkpointId: string, assertOwnerCurrent?: () => void) {
      return updateCheckpoint(
        checkpointId,
        (record) => {
          if (record.operation) {
            return "Wait for the profile's capture or retirement to finish before rolling back.";
          }
          if (record.previous?.checkpointId !== checkpointId) {
            return "Rollback requires a previous snapshot checkpoint.";
          }
          const next: WarmProfileRecord = { ...record, image: record.previous };
          delete next.previous;
          if (record.image) {
            if (policy.keepPrevious === 1 || record.image.pinned) {
              next.previous = record.image;
            } else {
              next.operation = { type: "retire", checkpointId: record.image.checkpointId };
            }
          }
          return next;
        },
        assertOwnerCurrent,
      );
    },
    async delete(
      context: MaintenanceContext,
      checkpointId: string,
    ): Promise<{ status: "deleted" | "retiring" }> {
      assertCurrent(context);
      const { key, value } = await checkpointEntry(checkpointId);
      if (value.operation?.type === "capture") {
        throw new CrabboxWarmImageRequestError(
          "A snapshot cannot be deleted while its profile is capturing.",
        );
      }
      if (held(value, checkpointId)) {
        throw new CrabboxWarmImageRequestError(
          "Stop outstanding allocations before deleting this snapshot.",
        );
      }
      if (
        [value.image, value.previous].some(
          (image) => image?.checkpointId === checkpointId && image.pinned,
        )
      ) {
        throw new CrabboxWarmImageRequestError("Unpin this snapshot before deleting it.");
      }
      if (value.operation) {
        if (value.operation.checkpointId !== checkpointId) {
          throw new CrabboxWarmImageRequestError(
            "Wait for the profile's current retirement to finish.",
          );
        }
        await retireImage(context, key, value);
      } else {
        await deleteImage(context, key, value, undefined, checkpointId);
      }
      assertCurrent(context);
      const current = await openStore().lookup(key);
      if (
        current?.operation?.type === "retire" &&
        current.operation.checkpointId === checkpointId
      ) {
        return { status: "retiring" };
      }
      if (
        current?.image?.checkpointId === checkpointId ||
        current?.previous?.checkpointId === checkpointId
      ) {
        throw new CrabboxWarmImageRequestError(
          "Snapshot changed; refresh the list and retry deletion.",
        );
      }
      return { status: "deleted" };
    },
    maintain: async (context: MaintenanceContext) => {
      assertCurrent(context);
      await assertMigrationReady();
      await collectImages(
        { ...context, binaries: [...new Set(context.binaries)].toSorted() },
        "maintenance",
        await openStore().entries(),
      );
    },
    lookupLease,
    async canRefreshDuringEnrollment(leaseId: string, baseCommit: string, completed = false) {
      const owner = await lookupLease(leaseId);
      if (!owner || owner.demandAtMs === null || owner.choice.kind !== "checkpoint") {
        return false;
      }
      const image = (await openStore().lookup(owner.key))?.image;
      // Exact commits need a completion witness before credentials can enter the machine.
      return Boolean(
        image &&
        skipsCrabboxForkCapture({
          owner,
          image,
          baseCommit,
          captureRequired: !completed,
          forkedCheckpointId: owner.choice.checkpointId,
          refreshAfterMs: policy.refreshAfterMs,
        }),
      );
    },
    async resolvePreparedRepositorySnapshot(leaseId: string, baseCommit: string) {
      const owner = await lookupLease(leaseId);
      if (!owner || owner.captureSkipped || owner.baseCommit !== baseCommit) {
        return undefined;
      }
      const record = await openStore().lookup(owner.key);
      const checkpointId =
        owner.imageGeneration?.checkpointId ??
        (owner.choice.kind === "checkpoint" ? owner.choice.checkpointId : undefined);
      return [record?.image, record?.previous].find(
        (image) =>
          image &&
          image.checkpointId === checkpointId &&
          image.baseCommit === owner.baseCommit &&
          image.cacheKey === owner.cacheKey &&
          owner.cacheKey !== null,
      )?.checkpointId;
    },
    async listPreparedRepositorySnapshots() {
      const ids = new Set<string>();
      for (const { value } of await openStore().entries()) {
        for (const image of [value.image, value.previous]) {
          if (image) {
            ids.add(image.checkpointId);
          }
        }
        for (const owner of Object.values(value.allocations)) {
          if (owner.choice.kind === "checkpoint") {
            ids.add(owner.choice.checkpointId);
          }
          if (owner.imageGeneration) {
            ids.add(owner.imageGeneration.checkpointId);
          }
          if (owner.publicationBase) {
            ids.add(owner.publicationBase.checkpointId);
          }
        }
      }
      return [...ids];
    },
    /** Runtime attested when this checkpoint was captured; undefined once its record is gone. */
    checkpointRuntimes: async (checkpointId: string) => {
      const images = new Map<string, WarmImageRecord["runtimeIdentity"]>();
      const retained = new Set<string>();
      const heldCheckpoints = new Set<string>();
      let complete = true;
      const retain = (digest: string | undefined) => {
        if (typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest)) {
          retained.add(digest);
        } else {
          complete = false;
        }
      };
      // entries() reads the full live warm-images namespace and rejects undecodable rows.
      for (const { value } of await openStore().entries()) {
        if (value.operation) {
          complete = false;
        }
        for (const image of [value.image, value.previous]) {
          if (image === undefined) {
            continue;
          }
          if (!image?.checkpointId || images.has(image.checkpointId)) {
            complete = false;
          } else {
            images.set(image.checkpointId, image.runtimeIdentity);
          }
          retain(image?.runtimeIdentity?.nodeBootstrapSha256);
        }
        for (const lease of Object.values(value.allocations)) {
          retain(lease.runtimeIdentity?.nodeBootstrapSha256);
          if (lease.choice?.kind === "checkpoint") {
            heldCheckpoints.add(lease.choice.checkpointId);
          } else if (lease.choice?.kind !== "cold") {
            complete = false;
          }
          if (lease.imageGeneration) {
            heldCheckpoints.add(lease.imageGeneration.checkpointId);
          }
          if (lease.publicationBase) {
            heldCheckpoints.add(lease.publicationBase.checkpointId);
          }
        }
      }
      const identity = images.get(checkpointId);
      return identity
        ? {
            identity,
            retained:
              complete && [...heldCheckpoints].every((id) => images.has(id))
                ? [...retained]
                : undefined,
          }
        : undefined;
    },
    markPrepared: (
      ...args: Parameters<ReturnType<typeof openCrabboxWarmImageStore>["markPrepared"]>
    ) => openStore().markPrepared(...args),
    noteRecipePreparation: (
      ...args: Parameters<ReturnType<typeof openCrabboxWarmImageStore>["noteRecipePreparation"]>
    ) => openStore().noteRecipePreparation(...args),
    markEnrolled: (id: string, assertOwnerCurrent?: () => void) =>
      openStore().markEnrolled(id, assertOwnerCurrent),

    notePreparedDemand: (id: string, preparation: { preparationKey: string; demandAtMs: number }) =>
      openStore().notePreparedDemand(id, preparation),

    async release(context: LeaseContext) {
      // Only confirmed stop or absence releases this hold: enrollment success may be a lost response,
      // and replay still needs the original checkpoint catalog entry and native artifact.
      const owner = await lookupLease(context.id);
      if (!owner) {
        return;
      }
      await openStore().update(owner.key, (record) => {
        if (!record?.allocations[context.id]) {
          return undefined;
        }
        const allocations = { ...record.allocations };
        delete allocations[context.id];
        return { ...record, allocations };
      });
      const deadline = performance.now() + WARM_IMAGE_COMMAND_TIMEOUT_MS;
      const remaining = () => deadline - performance.now();
      const current = await openStore().lookup(owner.key);
      if (current) {
        await retireImage(context, owner.key, current, remaining);
      }
      const released = await openStore().lookup(owner.key);
      if (released?.image?.lastDemandAtMs === null) {
        // A failed session never earned retention. Keep any failed deletion as normal debt.
        await deleteImage(context, owner.key, released, remaining);
      }
      await deleteEmptyProfile(owner.key);
    },

    capture: createCrabboxWarmImageCapture({
      policy,
      openStore,
      lookupLease,
      assertCurrent,
      warnOnce,
      collectProfileImages,
      verifyImage,
      held,
      deleteImage,
      retireImage,
      prepareCapture: dependencies.prepareCapture,
    }),

    startContext: createCrabboxWarmImageStartContext,
    allocate: createCrabboxWarmImageAllocation({
      assertMigrationReady,
      lookupLease,
      selectAllocation,
      openStore,
      verifyCheckpoint,
      policy,
      assertCurrent,
    }),
  };
}
