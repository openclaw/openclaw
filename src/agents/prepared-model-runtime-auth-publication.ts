import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import { runOutsidePluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import {
  AgentDeletionPendingError,
  getPendingAgentDeletionWorkAdmissionReason,
} from "../sessions/session-agent-work-admission.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { resolveAuthProfileDatabaseOwnerId } from "./auth-profiles/sqlite.js";
import { resolveLegacyInheritedAuthDir } from "./legacy-inherited-auth-dir.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "./prepared-model-runtime-generation-scope.js";
import {
  capturePreparedModelRuntimeRefreshError,
  isPreparedModelRuntimePluginLifecycleFailure,
  PreparedModelRuntimeInputSupersededError,
  PreparedModelRuntimePublicationSupersededError,
} from "./prepared-model-runtime.errors.js";
import { retirePreparedModelRuntimeGeneration } from "./prepared-model-runtime.lifecycle.js";
import {
  normalizeOptionalDir,
  normalizePreparedModelRuntimeInput,
  ownerKey,
  prepareModelRuntimeOwner,
  resolveConfiguredOwner,
} from "./prepared-model-runtime.owner.js";
import type {
  PreparedModelRuntimeOwner,
  PreparedModelRuntimeReplacementGateId,
  PreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.types.js";

export type PreparedModelRuntimeAuthMutation = {
  agentDir?: string;
  affectsInheritedStores: boolean;
  profileSetChanged: boolean;
  availabilityOnly?: boolean;
};

type PreparedModelRuntimeAuthTransaction = {
  adoptedBy?: PreparedModelRuntimeReplacementGateId;
  publishedOwners: Set<PreparedModelRuntimeOwner>;
  ownerGates: Map<
    PreparedModelRuntimeOwner,
    Deferred<PreparedModelRuntimeSnapshot> & { retries?: number }
  >;
  publicationQueued: boolean;
  profileSetChanged: boolean;
};

function getOwnerDeletionPendingReason(
  owner: PreparedModelRuntimeOwner,
): AgentDeletionPendingError | undefined {
  if (owner.provenance !== "configured") {
    return undefined;
  }
  const agentId = owner.input.agentId ?? resolveAuthProfileDatabaseOwnerId(owner.input.agentDir);
  return getPendingAgentDeletionWorkAdmissionReason({ agentId, env: owner.input.env });
}

function retainDeletionPendingAuthOwner(
  owner: PreparedModelRuntimeOwner,
  reason: AgentDeletionPendingError,
): void {
  const refreshError = capturePreparedModelRuntimeRefreshError(reason);
  const previousRecovery = owner.catalogRecovery;
  owner.needsRefresh = true;
  owner.refreshError = refreshError;
  owner.catalogRecovery = {
    error: refreshError,
    scheduledAttempted: false,
    retryAfter: 0,
    ...(previousRecovery && "pluginMetadataSnapshot" in previousRecovery
      ? { pluginMetadataSnapshot: previousRecovery.pluginMetadataSnapshot }
      : {}),
  };
}

function partitionAuthMutationOwners(
  mutations: readonly (readonly PreparedModelRuntimeOwner[])[],
): PreparedModelRuntimeOwner[][] {
  const components: Set<PreparedModelRuntimeOwner>[] = [];
  for (const invalidatedOwners of mutations) {
    const target = new Set(invalidatedOwners);
    let insertAt = components.length;
    for (let index = components.length - 1; index >= 0; index -= 1) {
      if (![...target].some((owner) => components[index]!.has(owner))) {
        continue;
      }
      insertAt = index;
      for (const owner of components[index]!) {
        target.add(owner);
      }
      components.splice(index, 1);
    }
    components.splice(insertAt, 0, target);
  }
  return components.map((component) => Array.from(component));
}

export class PreparedModelRuntimeAuthPublicationOwner {
  readonly #events: (readonly PreparedModelRuntimeOwner[])[] = [];
  #transaction: PreparedModelRuntimeAuthTransaction | undefined;
  #drainTail: Promise<void> = Promise.resolve();

  get hasPendingPublication(): boolean {
    return this.#transaction !== undefined;
  }

  enqueue(
    invalidatedOwners: readonly PreparedModelRuntimeOwner[],
    profileSetChanged = false,
  ): PreparedModelRuntimeAuthTransaction {
    this.#events.push([...invalidatedOwners]);
    const transaction =
      this.#transaction ??
      (this.#transaction = {
        publishedOwners: new Set(),
        ownerGates: new Map(),
        publicationQueued: false,
        profileSetChanged: false,
      });
    transaction.profileSetChanged ||= profileSetChanged;
    for (const owner of invalidatedOwners) {
      let gate = transaction.ownerGates.get(owner);
      if (!gate) {
        gate = createDeferredCore<PreparedModelRuntimeSnapshot>();
        transaction.ownerGates.set(owner, gate);
        void gate.promise.catch(() => undefined);
      }
      owner.pending = gate.promise;
    }
    return transaction;
  }

  claimPublication(transaction: PreparedModelRuntimeAuthTransaction): boolean {
    if (transaction.publicationQueued) {
      return false;
    }
    transaction.publicationQueued = true;
    return true;
  }

  isCurrent(transaction: PreparedModelRuntimeAuthTransaction): boolean {
    return this.#transaction === transaction;
  }

  adopt(gateId: PreparedModelRuntimeReplacementGateId): void {
    if (this.#transaction) {
      this.#transaction.adoptedBy = gateId;
    }
  }

  adoptTransaction(
    transaction: PreparedModelRuntimeAuthTransaction,
    gateId: PreparedModelRuntimeReplacementGateId,
  ): void {
    if (this.#transaction === transaction) {
      transaction.adoptedBy = gateId;
    }
  }

  prepareAdoptedCommit(
    gateId: PreparedModelRuntimeReplacementGateId,
  ): PreparedModelRuntimeAuthTransaction | undefined {
    const transaction = this.#transaction;
    if (transaction?.adoptedBy !== gateId) {
      return undefined;
    }
    this.clearOwnerGates(transaction);
    return transaction;
  }

  releaseAdopted(gateId: PreparedModelRuntimeReplacementGateId): void {
    if (this.#transaction?.adoptedBy === gateId) {
      this.#transaction.adoptedBy = undefined;
    }
  }

  resolve(
    transaction: PreparedModelRuntimeAuthTransaction,
    owners: Map<string, PreparedModelRuntimeOwner>,
  ): boolean {
    if (this.#transaction !== transaction) {
      return false;
    }
    if (!transaction.adoptedBy && transaction.ownerGates.size > 0) {
      return false;
    }
    this.#transaction = undefined;
    this.clearOwnerGates(transaction);
    for (const [owner, gate] of transaction.ownerGates) {
      const published =
        owners.get(ownerKey(owner.input)) ?? resolveConfiguredOwner(owners, owner.input);
      if (published?.snapshot && !published.needsRefresh && !published.pending) {
        transaction.publishedOwners.add(published);
        gate.resolve(published.snapshot);
      } else {
        gate.reject(
          new PreparedModelRuntimePublicationSupersededError(
            `prepared model runtime publication was superseded for ${owner.input.agentDir}`,
          ),
        );
      }
    }
    return true;
  }

  settleComponent(
    transaction: PreparedModelRuntimeAuthTransaction,
    componentOwners: readonly PreparedModelRuntimeOwner[],
    owners: Map<string, PreparedModelRuntimeOwner>,
    publishOwners: (owners: readonly PreparedModelRuntimeOwner[]) => void,
  ): void {
    if (this.#transaction !== transaction || transaction.adoptedBy) {
      return;
    }
    const queuedOwners = new Set(this.#events.flat());
    const unsettled = componentOwners.flatMap((owner) => {
      const gate = transaction.ownerGates.get(owner);
      return gate && !queuedOwners.has(owner) ? [{ owner, gate }] : [];
    });
    const completed = unsettled.flatMap(({ owner, gate }) => {
      const published =
        owners.get(ownerKey(owner.input)) ?? resolveConfiguredOwner(owners, owner.input);
      return published?.snapshot &&
        !published.needsRefresh &&
        (!published.pending || published.pending === gate.promise)
        ? [{ owner, gate, published, snapshot: published.snapshot }]
        : [];
    });
    for (const { owner, gate, published } of completed) {
      if (owner.pending === gate.promise) {
        owner.pending = undefined;
      }
      if (published.pending === gate.promise) {
        published.pending = undefined;
      }
    }
    try {
      if (completed.length > 0) {
        publishOwners(completed.map(({ published }) => published));
      }
    } catch (error) {
      for (const { owner, gate } of completed) {
        if (transaction.ownerGates.get(owner) === gate && owner.pending === undefined) {
          owner.pending = gate.promise;
        }
      }
      throw error;
    }
    for (const { owner, gate, published, snapshot } of completed) {
      transaction.publishedOwners.add(published);
      transaction.ownerGates.delete(owner);
      gate.resolve(snapshot);
    }
    this.rejectComponentOwners(
      transaction,
      componentOwners,
      new PreparedModelRuntimePublicationSupersededError(
        "prepared model runtime auth publication owner was superseded",
      ),
    );
  }

  reject(transaction: PreparedModelRuntimeAuthTransaction, error: Error): void {
    if (this.#transaction === transaction) {
      this.#transaction = undefined;
    }
    this.clearOwnerGates(transaction);
    for (const gate of transaction.ownerGates.values()) {
      gate.reject(error);
    }
  }

  rejectAdopted(gateId: PreparedModelRuntimeReplacementGateId, error: Error): void {
    if (this.#transaction?.adoptedBy === gateId) {
      this.reject(this.#transaction, error);
    }
  }

  async drain(params: {
    owners: Map<string, PreparedModelRuntimeOwner>;
    publish: (
      owners: PreparedModelRuntimeOwner[],
      includeCredentialProviders: boolean,
      reusePluginGenerations: boolean,
      isBuildCurrent: (isCurrent: () => boolean) => boolean,
    ) => Promise<void>;
    publishOwners: (owners: readonly PreparedModelRuntimeOwner[]) => void;
    commit?: () => void;
    onOwnerFailure?: (error: unknown) => void;
  }): Promise<void> {
    const pending = this.#drainTail.then(() => this.drainNow(params));
    this.#drainTail = pending.then(
      () => undefined,
      () => undefined,
    );
    await pending;
  }

  private async drainNow(
    params: Parameters<PreparedModelRuntimeAuthPublicationOwner["drain"]>[0],
  ): Promise<void> {
    while (this.#events.length > 0) {
      const components = partitionAuthMutationOwners(this.#events.splice(0));
      for (const componentOwners of components) {
        let owners: PreparedModelRuntimeOwner[] = [];
        for (const owner of componentOwners) {
          if (params.owners.get(ownerKey(owner.input)) !== owner) {
            continue;
          }
          const deletionReason = getOwnerDeletionPendingReason(owner);
          if (deletionReason) {
            retainDeletionPendingAuthOwner(owner, deletionReason);
            const transaction = this.#transaction;
            if (transaction) {
              this.rejectComponentOwners(transaction, [owner], deletionReason, false);
            }
            continue;
          }
          owners.push(owner);
        }
        const reusedOwners = new Set(
          owners.filter((owner) => owner.pluginGeneration !== undefined),
        );
        const gates = owners.flatMap((owner) => this.#transaction?.ownerGates.get(owner) ?? []);
        const retries = Math.max(0, ...gates.map((gate) => gate.retries ?? 0));
        const retrying = retries > 0;
        for (const gate of gates) {
          gate.retries = retries;
        }
        const hasQueuedUpdate = () =>
          this.#events.some((event) => event.some((owner) => componentOwners.includes(owner)));
        try {
          while (owners.length > 0) {
            const publish = async () => {
              try {
                await params.publish(
                  owners,
                  this.#transaction?.profileSetChanged === true,
                  !retrying,
                  (isCurrent) => isCurrent() && !hasQueuedUpdate(),
                );
              } catch (error) {
                const transaction = this.#transaction;
                if (
                  !(error instanceof PreparedModelRuntimePublicationSupersededError) ||
                  !transaction ||
                  transaction.adoptedBy
                ) {
                  throw error;
                }
                const authGates = new Set(
                  [...transaction.ownerGates.values()].map((gate) => gate.promise),
                );
                const replacements = componentOwners.flatMap((owner) => {
                  const published =
                    params.owners.get(ownerKey(owner.input)) ??
                    resolveConfiguredOwner(params.owners, owner.input);
                  const gate = transaction.ownerGates.get(owner);
                  if (!published || !gate) {
                    return [];
                  }
                  if (published.pending && !authGates.has(published.pending)) {
                    return [published.pending];
                  }
                  return published.snapshot && !published.needsRefresh
                    ? [Promise.resolve(published.snapshot)]
                    : [];
                });
                if (replacements.length !== componentOwners.length) {
                  throw error;
                }
                await Promise.all(replacements);
              }
            };
            try {
              await (retrying
                ? runOutsidePreparedModelRuntimePluginGenerationScope(() =>
                    runOutsidePluginRuntimeGenerationScope(publish),
                  )
                : publish());
              break;
            } catch (error) {
              if (!(error instanceof AgentDeletionPendingError)) {
                throw error;
              }
              const next: PreparedModelRuntimeOwner[] = [];
              for (const owner of owners) {
                const deletionReason = getOwnerDeletionPendingReason(owner);
                if (deletionReason) {
                  retainDeletionPendingAuthOwner(owner, deletionReason);
                  const transaction = this.#transaction;
                  if (transaction) {
                    this.rejectComponentOwners(transaction, [owner], deletionReason, false);
                  }
                  continue;
                }
                next.push(owner);
              }
              if (next.length === owners.length) {
                throw error;
              }
              owners = next;
            }
          }
          const transaction = this.#transaction;
          if (transaction) {
            this.settleComponent(transaction, componentOwners, params.owners, params.publishOwners);
          }
        } catch (error) {
          const adopted = this.#transaction?.adoptedBy;
          if (
            (adopted
              ? error instanceof PreparedModelRuntimePublicationSupersededError
              : error instanceof PreparedModelRuntimeInputSupersededError) &&
            hasQueuedUpdate()
          ) {
            this.#events.push(componentOwners);
            continue;
          }
          if (adopted) {
            throw error;
          }
          const transaction = this.#transaction;
          const currentOwners = owners.filter(
            (owner) =>
              owner.pending !== undefined &&
              params.owners.get(ownerKey(owner.input)) === owner &&
              transaction?.ownerGates.get(owner)?.promise === owner.pending,
          );
          const superseded = error instanceof PreparedModelRuntimePublicationSupersededError;
          if (
            transaction &&
            retries < (superseded ? 2 : 1) &&
            isPreparedModelRuntimePluginLifecycleFailure(error) &&
            currentOwners.some((owner) => superseded || reusedOwners.has(owner))
          ) {
            for (const owner of currentOwners) {
              transaction.ownerGates.get(owner)!.retries = retries + 1;
            }
            this.#events.push(componentOwners);
            continue;
          }
          const Failure = superseded ? PreparedModelRuntimePublicationSupersededError : Error;
          const failure = retrying
            ? new Failure(
                `Auth-triggered model runtime refresh failed after ${retries} fresh-generation ${retries === 1 ? "retry" : "retries"}: ${toStringifiedError(error).message}${superseded ? "; retry the request" : ""}`,
                { cause: error },
              )
            : error;
          if (
            transaction &&
            this.rejectComponentOwners(transaction, componentOwners, failure, true) > 0
          ) {
            params.onOwnerFailure?.(failure);
          }
        }
      }
    }
    params.commit?.();
  }

  reset(error: Error): void {
    if (this.#transaction) {
      this.reject(this.#transaction, error);
    }
    this.#events.length = 0;
  }

  private clearOwnerGates(transaction: PreparedModelRuntimeAuthTransaction): void {
    for (const [owner, gate] of transaction.ownerGates) {
      if (owner.pending === gate.promise) {
        owner.pending = undefined;
      }
    }
  }

  private rejectComponentOwners(
    transaction: PreparedModelRuntimeAuthTransaction,
    componentOwners: readonly PreparedModelRuntimeOwner[],
    error: unknown,
    recordRefreshError = false,
  ): number {
    const queuedOwners = new Set(this.#events.flat());
    let rejected = 0;
    for (const owner of componentOwners) {
      if (queuedOwners.has(owner)) {
        continue;
      }
      const gate = transaction.ownerGates.get(owner);
      if (!gate) {
        continue;
      }
      if (owner.pending === gate.promise) {
        owner.pending = undefined;
        if (recordRefreshError) {
          owner.refreshError = capturePreparedModelRuntimeRefreshError(error);
          owner.needsRefresh = true;
          if (owner.provenance === "configured") {
            owner.catalogRecovery ??= {
              error: owner.refreshError,
              scheduledAttempted: false,
              retryAfter: 0,
            };
            owner.catalogRecovery.error = owner.refreshError;
          }
        }
      }
      transaction.ownerGates.delete(owner);
      gate.reject(error);
      rejected += 1;
    }
    return rejected;
  }
}

export function invalidatePreparedModelRuntimeOwnersForAuthMutation(
  owners: Map<string, PreparedModelRuntimeOwner>,
  event: PreparedModelRuntimeAuthMutation,
): {
  invalidatedOwners: PreparedModelRuntimeOwner[];
  invalidatedConfiguredAgentIds: Set<string>;
} {
  if (event.availabilityOnly) {
    return { invalidatedOwners: [], invalidatedConfiguredAgentIds: new Set() };
  }
  const agentDir = normalizeOptionalDir(event.agentDir);
  const staleError = capturePreparedModelRuntimeRefreshError(
    new Error("prepared model runtime owner is stale after auth mutation"),
  );
  const invalidatedOwners: PreparedModelRuntimeOwner[] = [];
  const invalidatedConfiguredAgentIds = new Set<string>();
  for (const owner of owners.values()) {
    if (
      (!owner.snapshot &&
        owner.buildCompletion &&
        !owner.authCaptureStarted &&
        !owner.refreshError &&
        owner.input.inheritedAuthDir ===
          normalizeOptionalDir(
            resolveLegacyInheritedAuthDir(owner.input.config, owner.input.env),
          )) ||
      (!event.affectsInheritedStores &&
        owner.input.agentDir !== agentDir &&
        owner.input.inheritedAuthDir !== agentDir)
    ) {
      continue;
    }
    const deletionReason = getOwnerDeletionPendingReason(owner);
    owner.generation += 1;
    retirePreparedModelRuntimeGeneration(owner);
    if (event.profileSetChanged) {
      owner.catalogStale = true;
    }
    if (owner.provenance === "configured" && owner.input.agentId) {
      invalidatedConfiguredAgentIds.add(owner.input.agentId);
    }
    if (deletionReason) {
      retainDeletionPendingAuthOwner(owner, deletionReason);
      continue;
    }
    invalidatedOwners.push(owner);
    owner.needsRefresh = true;
    owner.refreshError = staleError;
  }
  for (const owner of invalidatedOwners) {
    if (owner.provenance !== "configured") {
      continue;
    }
    const inheritedAuthDir = normalizeOptionalDir(
      resolveLegacyInheritedAuthDir(owner.input.config, owner.input.env),
    );
    if (owner.input.inheritedAuthDir === inheritedAuthDir) {
      continue;
    }
    const previousKey = ownerKey(owner.input);
    const input = normalizePreparedModelRuntimeInput({ ...owner.input, inheritedAuthDir });
    prepareModelRuntimeOwner(input, "configured", owner.catalogMode, owner);
    owners.delete(previousKey);
    const key = ownerKey(input);
    const previous = owners.get(key);
    owners.set(key, owner);
    if (previous && previous !== owner) {
      retirePreparedModelRuntimeGeneration(previous);
    }
  }
  return { invalidatedOwners, invalidatedConfiguredAgentIds };
}
