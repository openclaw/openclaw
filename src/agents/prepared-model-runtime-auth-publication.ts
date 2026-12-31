import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import { runOutsidePluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import type { OAuthRenewal } from "./auth-profiles/oauth-shared.js";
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
  recordPreparedModelRuntimeFailure,
  prepareModelRuntimeOwner,
  resolveConfiguredOwner,
} from "./prepared-model-runtime.owner.js";
import type {
  PreparedModelRuntimeOwner,
  PreparedModelRuntimeReplacement,
  PreparedModelRuntimeReplacementGateId,
  PreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.types.js";

export type PreparedModelRuntimeAuthMutation = {
  agentDir?: string;
  affectsInheritedStores: boolean;
  profileSetChanged: boolean;
  availabilityOnly?: boolean;
  oauthRenewal?: OAuthRenewal;
};

export type PreparedModelRuntimeAuthTransaction = {
  adoptedBy?: PreparedModelRuntimeReplacementGateId;
  readyWhileAdopted?: Set<PreparedModelRuntimeOwner>;
  publishedOwners: Set<PreparedModelRuntimeOwner>;
  ownerGates: Map<
    PreparedModelRuntimeOwner,
    Deferred<PreparedModelRuntimeSnapshot> & { retries?: number }
  >;
  publicationQueued: boolean;
  profileSetChanged: boolean;
};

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
  #workAvailable?: Deferred<void>;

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
      transaction.readyWhileAdopted?.delete(owner);
      let gate = transaction.ownerGates.get(owner);
      if (!gate) {
        gate = createDeferredCore<PreparedModelRuntimeSnapshot>();
        transaction.ownerGates.set(owner, gate);
        void gate.promise.catch(() => undefined);
      }
      owner.pending = gate.promise;
    }
    this.#workAvailable?.resolve();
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
    replacement: PreparedModelRuntimeReplacement,
  ): PreparedModelRuntimeAuthTransaction | undefined {
    const transaction = this.#transaction;
    if (
      !transaction ||
      (transaction.adoptedBy
        ? transaction.adoptedBy !== replacement.gateId
        : !replacement.degraded || transaction.ownerGates.size > 0)
    ) {
      return undefined;
    }
    this.clearOwnerGates(transaction);
    return transaction;
  }

  releaseAdopted(
    gateId: PreparedModelRuntimeReplacementGateId,
  ): PreparedModelRuntimeAuthTransaction | undefined {
    if (this.#transaction?.adoptedBy === gateId) {
      this.#transaction.adoptedBy = undefined;
      this.#workAvailable?.resolve();
      return this.#transaction;
    }
    return undefined;
  }

  finishPublication(
    transaction: PreparedModelRuntimeAuthTransaction,
    owners: Map<string, PreparedModelRuntimeOwner>,
  ): ReadonlySet<PreparedModelRuntimeOwner> | undefined {
    if (this.#transaction !== transaction) {
      return undefined;
    }
    if (!transaction.adoptedBy && transaction.ownerGates.size > 0) {
      const { publishedOwners } = transaction;
      if (!publishedOwners.size) {
        return undefined;
      }
      transaction.publishedOwners = new Set();
      return publishedOwners;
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
    return transaction.publishedOwners;
  }

  private settleComponent(
    transaction: PreparedModelRuntimeAuthTransaction,
    componentOwners: readonly PreparedModelRuntimeOwner[],
    {
      owners,
      publishOwners,
      onComponentPublished,
    }: Parameters<PreparedModelRuntimeAuthPublicationOwner["drain"]>[0],
  ): void {
    if (this.#transaction !== transaction) {
      return;
    }
    const queuedOwners = new Set(this.#events.flat());
    const unsettled = componentOwners.flatMap((owner) => {
      const gate = transaction.ownerGates.get(owner);
      return gate && !queuedOwners.has(owner) ? [{ owner, gate }] : [];
    });
    if (transaction.adoptedBy) {
      // An independent build can finish before startup grace, ahead of a stalled
      // admission. Keep its gate until grace releases it or a later edit invalidates it.
      const ready = (transaction.readyWhileAdopted ??= new Set());
      for (const { owner } of unsettled) {
        ready.add(owner);
      }
      return;
    }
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
    if (completed.length > 0) {
      onComponentPublished?.();
    }
  }

  reject(transaction: PreparedModelRuntimeAuthTransaction, error: Error): void {
    if (this.#transaction === transaction) {
      this.#events.length = 0;
      this.#transaction = undefined;
    }
    this.clearOwnerGates(transaction);
    for (const gate of transaction.ownerGates.values()) {
      gate.reject(error);
    }
  }

  private takeComponents(
    deferredAgentIds?: ReadonlySet<string>,
    pending = false,
    busy?: (owner: PreparedModelRuntimeOwner) => boolean,
  ) {
    return partitionAuthMutationOwners(this.#events.splice(0)).filter((component) => {
      const held = component.some(
        (owner) =>
          busy?.(owner) || (owner.input.agentId && deferredAgentIds?.has(owner.input.agentId)),
      );
      if (held === pending) {
        return true;
      }
      this.#events.push(component);
      return false;
    });
  }

  rejectReplacement(
    { gateId, deferredAgentIds }: PreparedModelRuntimeReplacement,
    error: Error,
  ): ReadonlySet<PreparedModelRuntimeOwner> | undefined {
    const transaction = this.#transaction;
    if (!transaction || (transaction.adoptedBy && transaction.adoptedBy !== gateId)) {
      return undefined;
    }
    const adopted = transaction.adoptedBy === gateId;
    if (!deferredAgentIds?.size) {
      if (adopted) {
        this.reject(transaction, error);
      }
      return undefined;
    }
    const failed = adopted
      ? [...transaction.ownerGates.keys()]
      : this.takeComponents(deferredAgentIds, true).flat();
    if (adopted) {
      this.#events.length = 0;
    }
    this.rejectComponentOwners(
      transaction,
      failed,
      error,
      ({ input }) => !input.agentId || !deferredAgentIds.has(input.agentId),
    );
    if (!transaction.ownerGates.size) {
      this.#transaction = undefined;
      return transaction.publishedOwners;
    }
    return undefined;
  }

  async drain(params: {
    holdUntilCommit?: ReadonlySet<string>;
    deferredAgentIds?: () => ReadonlySet<string> | undefined;
    owners: Map<string, PreparedModelRuntimeOwner>;
    publish: (
      owners: PreparedModelRuntimeOwner[],
      includeCredentialProviders: boolean,
      reusePluginGenerations: boolean,
      isBuildCurrent: (isCurrent: () => boolean) => boolean,
      heldForAdmission: boolean,
    ) => Promise<void>;
    publishOwners: (owners: readonly PreparedModelRuntimeOwner[]) => void;
    commit?: () => void;
    onComponentPublished?: () => void;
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
    const held = new Set<PreparedModelRuntimeOwner>();
    const needsAdmission = (owner: PreparedModelRuntimeOwner) =>
      held.has(owner) ||
      (owner.input.agentId !== undefined &&
        params.holdUntilCommit?.has(owner.input.agentId) === true);
    let admission: Promise<void> | undefined;
    let settled = false;
    const wake = () => {
      settled = true;
      this.#workAvailable?.resolve();
    };
    try {
      while (admission || this.#events.length) {
        if (admission && settled) {
          const ready = admission;
          admission = undefined;
          await ready;
          continue;
        }
        const transaction = this.#transaction;
        if (transaction?.readyWhileAdopted && !transaction.adoptedBy) {
          const ready = [...transaction.readyWhileAdopted].filter(
            (owner) => !needsAdmission(owner),
          );
          transaction.readyWhileAdopted = undefined;
          this.settleComponent(transaction, ready, params);
        }
        // One admission can outlive startup grace. Keep its connected owners
        // together and let the same drain publish unrelated credentials meanwhile.
        const components =
          admission && this.#transaction?.adoptedBy
            ? []
            : this.takeComponents(
                params.deferredAgentIds?.(),
                false,
                admission ? needsAdmission : undefined,
              );
        if (!components.length) {
          if (admission) {
            this.#workAvailable = createDeferredCore();
            await this.#workAvailable.promise;
            continue;
          }
          if (this.#transaction) {
            this.#transaction.publicationQueued = false;
          }
          break;
        }
        for (const [i, component] of components.entries()) {
          if (component.some(needsAdmission)) {
            for (const owner of component) {
              held.add(owner);
            }
            // Repartition any remaining changes with events raised during the build.
            this.#events.unshift(...components.slice(i + 1));
            settled = false;
            admission = this.publishComponent(params, component, true);
            void admission.then(wake, wake);
            break;
          }
          await this.publishComponent(params, component, false);
        }
      }
    } finally {
      this.#workAvailable = undefined;
      if (admission) {
        await admission;
      }
    }
    params.commit?.();
  }

  private async publishComponent(
    params: Parameters<PreparedModelRuntimeAuthPublicationOwner["drain"]>[0],
    componentOwners: PreparedModelRuntimeOwner[],
    heldForAdmission: boolean,
  ): Promise<void> {
    const owners = componentOwners.filter(
      (owner) => params.owners.get(ownerKey(owner.input)) === owner,
    );
    const reusedOwners = new Set(owners.filter((owner) => owner.pluginGeneration !== undefined));
    const gates = owners.flatMap((owner) => this.#transaction?.ownerGates.get(owner) ?? []);
    const retries = Math.max(0, ...gates.map((gate) => gate.retries ?? 0));
    const retrying = retries > 0;
    for (const gate of gates) {
      gate.retries = retries;
    }
    const hasQueuedUpdate = () =>
      this.#events.some((event) => event.some((owner) => componentOwners.includes(owner)));
    try {
      if (owners.length > 0) {
        const publish = async () => {
          try {
            await params.publish(
              owners,
              this.#transaction?.profileSetChanged === true,
              !retrying,
              (isCurrent) => isCurrent() && !hasQueuedUpdate(),
              heldForAdmission,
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
        await (retrying
          ? runOutsidePreparedModelRuntimePluginGenerationScope(() =>
              runOutsidePluginRuntimeGenerationScope(publish),
            )
          : publish());
      }
      const transaction = this.#transaction;
      if (transaction && !heldForAdmission) {
        this.settleComponent(transaction, componentOwners, params);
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
        return;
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
        return;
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
        this.rejectComponentOwners(transaction, componentOwners, failure, () => true) > 0
      ) {
        params.onOwnerFailure?.(failure);
      }
    }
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
    canRecover?: (owner: PreparedModelRuntimeOwner) => boolean,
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
      if (
        owner.pending === gate.promise ||
        (transaction.adoptedBy &&
          !owner.pending &&
          owner.refreshError === capturePreparedModelRuntimeRefreshError(error))
      ) {
        owner.pending = undefined;
        if (canRecover?.(owner)) {
          recordPreparedModelRuntimeFailure(owner, error);
        }
      }
      transaction.ownerGates.delete(owner);
      gate.reject(error);
      rejected += 1;
    }
    return rejected;
  }
}

export function isPreparedModelRuntimeOwnerAffectedByAuthMutation(
  owner: PreparedModelRuntimeOwner,
  event: PreparedModelRuntimeAuthMutation,
): boolean {
  const agentDir = normalizeOptionalDir(event.agentDir);
  if (
    !event.affectsInheritedStores &&
    owner.input.agentDir !== agentDir &&
    owner.input.inheritedAuthDir !== agentDir
  ) {
    return false;
  }
  return !(
    !owner.snapshot &&
    owner.buildCompletion &&
    !owner.authCaptureStarted &&
    !owner.refreshError &&
    owner.input.inheritedAuthDir ===
      normalizeOptionalDir(resolveLegacyInheritedAuthDir(owner.input.config, owner.input.env))
  );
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
  const staleError = capturePreparedModelRuntimeRefreshError(
    new Error("prepared model runtime owner is stale after auth mutation"),
  );
  const invalidatedOwners: PreparedModelRuntimeOwner[] = [];
  const invalidatedConfiguredAgentIds = new Set<string>();
  for (const owner of owners.values()) {
    if (!isPreparedModelRuntimeOwnerAffectedByAuthMutation(owner, event)) {
      continue;
    }
    invalidatedOwners.push(owner);
    owner.generation += 1;
    retirePreparedModelRuntimeGeneration(owner);
    owner.needsRefresh = true;
    owner.refreshError = staleError;
    if (event.profileSetChanged) {
      owner.catalogStale = true;
    }
    if (owner.provenance === "configured" && owner.input.agentId) {
      invalidatedConfiguredAgentIds.add(owner.input.agentId);
    }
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
