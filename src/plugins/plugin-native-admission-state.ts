import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { throwCollectedErrors, throwIfSettledRejected } from "../infra/error-graph-internal.js";
import { isPathInside } from "../infra/path-guards.js";
import { isDeeplyFrozenPlainData } from "../shared/immutable-data.js";
import { isArtifactPreservingStateRead } from "../state/artifact-preserving-state-reads.js";
import { resolveActivePluginInstallRoots } from "./install-root-context.js";
import { resolveInstalledPluginIndexInstallOwner } from "./installed-plugin-index-install-owner.js";
import type {
  InstalledPluginIndex,
  InstalledPluginIndexRecord,
} from "./installed-plugin-index-types.js";
import { resolveRetainedManagedNpmInstallPackageInfo } from "./managed-npm-retention.js";
import { safeRealpathSync } from "./path-safety.js";
import type {
  InspectionNativeEsmPolicy,
  InspectionNativeEsmRetention,
} from "./plugin-cache-artifacts.js";
import { getPluginCache } from "./plugin-cache.js";
import type { PluginCache } from "./plugin-cache.types.js";
import type { PluginSourceCaptureStorage } from "./plugin-instance-invocation.types.js";
import { resolvePluginMetadataEnvFingerprint } from "./plugin-metadata-env.js";
import type { PluginNativeCaptureRoot as NativeSnapshot } from "./plugin-native-root.types.js";
import type {
  PluginNativeArtifactFact,
  PluginNativeNamespaceFact,
  PluginSourceAdmissionPublication,
  PluginSourceAdmissionReceipt,
} from "./plugin-source-admission.types.js";
import { resolvePluginSourceCaptureStorage } from "./plugin-source-capture-context.js";
import {
  createPluginNativeCaptureRoot,
  retainPluginNativeCapturePath,
} from "./plugin-source-capture-directory.js";

type AdmissionConsumerRecord = {
  receipts: Set<string>;
  namespaces: Set<string>;
  paths: Set<string>;
  roots: Set<NativeSnapshot>;
};

export type PluginNativeAdmissionConsumer = {
  trackReceipt(key: string): void;
  trackNamespace(id: string): void;
  trackPath(filename: string): void;
  trackRoot(root: NativeSnapshot): void;
  release(): void;
  releaseAsync(): Promise<void>;
};

const MAX_IDLE_UNINDEXED_RECEIPTS = 1;

export type AdmissionState = {
  readonly viewKey: string;
  readonly captureStorage: PluginSourceCaptureStorage;
  readonly publicationStateDir: string;
  readonly artifactPreservingReadOnly: boolean;
  createRoot(): NativeSnapshot;
  preparedIndexes: WeakSet<InstalledPluginIndex>;
  owners: Map<
    string,
    Pick<
      InstalledPluginIndexRecord,
      "pluginId" | "rootDir" | "installRecordHash" | "source" | "setupSource"
    >
  >;
  managedRoots: Map<string, "retained-npm" | "installed">;
  receipts: Map<string, PluginSourceAdmissionReceipt>;
  receiptInventoryComplete: boolean;
  files: Map<string, PluginNativeArtifactFact>;
  namespaces: Map<string, PluginNativeNamespaceFact>;
  pins: Map<string, () => void>;
  roots: Set<NativeSnapshot>;
  pending: Set<Promise<void>>;
  publications: Map<string, { data: PluginSourceAdmissionPublication; run(): Promise<void> }>;
  publishing: Set<string>;
  inFlightPublications: Set<PluginSourceAdmissionReceipt>;
  borrowers: Set<object>;
  consumers: Set<AdmissionConsumerRecord>;
  invalidatedScopes: Set<Set<AdmissionState>>;
  retiring: Set<Promise<void>>;
  disposal?: Promise<void>;
  inspectionNativeEsm?: InspectionNativeEsmRetention;
};
const admissions = new WeakMap<PluginCache, Map<string, AdmissionState>>();
const admissionScopes = new WeakMap<PluginCache, Set<AdmissionState>>();
const scopeCaches = new WeakMap<Set<AdmissionState>, PluginCache>();
const scopeRetiring = new WeakMap<PluginCache, Set<Promise<void>>>();
export const snapshotOwners = new WeakMap<NativeSnapshot, Set<object>>();

export function publishInspectionNativeEsmPolicy(
  cache: PluginCache,
  policy: InspectionNativeEsmPolicy,
): void {
  const prepared = (cache.inspectionNativeEsmPolicy ??= {
    ...policy,
    viewKeys: new Set([resolveAdmissionViewKey(false), resolveAdmissionViewKey(true)]),
  });
  for (const state of admissions.get(cache)?.values() ?? []) {
    if (prepared.viewKeys.has(state.viewKey)) {
      state.inspectionNativeEsm ??= { ...prepared };
    }
  }
}

export type PluginNativeAdmissionTransfer = {
  receipts: Map<string, PluginSourceAdmissionReceipt>;
  roots: NativeSnapshot[];
  publications: PluginSourceAdmissionPublication[];
};

export function findAdmissionRoot(
  state: AdmissionState,
  directory: string,
): NativeSnapshot | undefined {
  for (const root of state.roots) {
    if (root.directory === directory) {
      return root;
    }
  }
  return undefined;
}

function registerAdmissionConsumer(state: AdmissionState): AdmissionConsumerRecord {
  const record: AdmissionConsumerRecord = {
    receipts: new Set(),
    namespaces: new Set(),
    paths: new Set(),
    roots: new Set(),
  };
  state.consumers.add(record);
  return record;
}

// A worker can reuse a directory from an unrelated receipt. Keep the roots in
// the sent snapshot alive until the reply identifies which ones it actually used.
export function capturePluginNativeAdmissionInputs(state: AdmissionState) {
  const record = registerAdmissionConsumer(state);
  const namespaces = new Map(state.namespaces);
  for (const root of state.roots) {
    if (namespaces.has(root.directory)) {
      record.roots.add(root);
    }
  }
  return {
    files: new Map(state.files),
    namespaces,
    [Symbol.dispose]() {
      state.consumers.delete(record);
      retireNativeRootsInBackground(state, pruneObsoleteAdmissionState(state, record, true));
      void retireInvalidatedScopesIfIdle(state);
    },
  };
}

export function acquirePluginNativeAdmissionConsumer(
  state: AdmissionState,
  retainExistingRoot?: (root: NativeSnapshot) => void,
): PluginNativeAdmissionConsumer {
  const record = registerAdmissionConsumer(state);
  let released = false;
  const detachAndPrune = () => {
    released = true;
    state.consumers.delete(record);
    return [
      ...pruneObsoleteAdmissionState(state, record, true),
      ...evictIdleUnindexedReceipts(state),
    ];
  };
  return {
    trackReceipt(key: string) {
      if (!released) {
        record.receipts.add(key);
      }
    },
    trackNamespace(id: string) {
      if (released || record.namespaces.has(id)) {
        return;
      }
      record.namespaces.add(id);
      if (retainExistingRoot) {
        const root = findAdmissionRoot(state, id);
        if (root) {
          retainExistingRoot(root);
        }
      }
    },
    trackPath(filename: string) {
      if (!released) {
        record.paths.add(filename);
      }
    },
    trackRoot(root: NativeSnapshot) {
      if (!released) {
        record.roots.add(root);
        record.namespaces.add(root.directory);
      }
    },
    release() {
      if (released) {
        return;
      }
      try {
        disposeNativeRoots(detachAndPrune());
      } finally {
        void retireInvalidatedScopesIfIdle(state);
      }
    },
    async releaseAsync() {
      if (released) {
        return;
      }
      try {
        await disposeNativeRootsAsync(detachAndPrune());
      } finally {
        await retireInvalidatedScopesIfIdle(state);
      }
    },
  };
}

export function adoptPluginNativeAdmissions(
  state: AdmissionState,
  transfer: PluginNativeAdmissionTransfer,
  publish?: (publication: PluginSourceAdmissionPublication) => Promise<boolean>,
  consumer?: PluginNativeAdmissionConsumer,
): void {
  for (const root of transfer.roots) {
    consumer?.trackNamespace(root.directory);
    if (!findAdmissionRoot(state, root.directory)) {
      snapshotOwners.set(root, new Set([state]));
      state.roots.add(root);
      consumer?.trackRoot(root);
    } else {
      void trackBackgroundPromise(state, root.disposeAsync());
    }
  }
  for (const [key, receipt] of transfer.receipts) {
    const replaced = state.receipts.get(key);
    state.receipts.delete(key);
    state.receipts.set(key, receipt);
    consumer?.trackReceipt(key);
    for (const [source, fact] of Object.entries(receipt.nativeArtifacts)) {
      state.files.set(source, fact);
      retainNativePath(state, fact.capturedPath);
      consumer?.trackPath(fact.capturedPath);
      consumer?.trackNamespace(fact.namespace);
    }
    for (const [directory, namespace] of Object.entries(receipt.nativeNamespaces)) {
      state.namespaces.set(directory, namespace);
      const contentPath = path.join(directory, "content");
      retainNativePath(state, contentPath);
      consumer?.trackNamespace(directory);
      consumer?.trackPath(contentPath);
    }
    if (replaced) {
      retireNativeRootsInBackground(
        state,
        pruneObsoleteAdmissionState(state, collectReceiptCandidates([replaced]), false),
      );
    }
  }
  if (publish) {
    for (const publication of transfer.publications) {
      queuePluginNativeAdmissionPublication(state, publication, publish);
    }
  }
  retireNativeRootsInBackground(state, evictIdleUnindexedReceipts(state));
}

export function updatePluginNativeAdmissionReceipt(
  state: AdmissionState,
  key: string,
  proposed: PluginSourceAdmissionReceipt,
): PluginSourceAdmissionReceipt | undefined {
  const replaced = state.receipts.get(key);
  if (
    replaced &&
    state.publications.get(key)?.data.receipt === replaced &&
    isDeepStrictEqual(replaced, proposed)
  ) {
    return undefined;
  }
  const next = structuredClone(proposed);
  if (isDeepStrictEqual(replaced, next)) {
    return undefined;
  }
  state.receipts.delete(key);
  state.receipts.set(key, next);
  retireNativeRootsInBackground(state, [
    ...(replaced
      ? pruneObsoleteAdmissionState(state, collectReceiptCandidates([replaced]), false)
      : []),
    ...evictIdleUnindexedReceipts(state),
  ]);
  return next;
}

type PruneCandidates = {
  files?: Iterable<string>;
  namespaces?: Iterable<string>;
  paths?: Iterable<string>;
  roots?: Iterable<NativeSnapshot>;
};

function collectReceiptCandidates(
  receipts: Iterable<PluginSourceAdmissionReceipt>,
): PruneCandidates {
  const files = new Set<string>();
  const namespaces = new Set<string>();
  const paths = new Set<string>();
  for (const receipt of receipts) {
    for (const [source, fact] of Object.entries(receipt.nativeArtifacts)) {
      files.add(source);
      paths.add(fact.capturedPath);
      namespaces.add(fact.namespace);
    }
    for (const id of Object.keys(receipt.nativeNamespaces)) {
      namespaces.add(id);
    }
  }
  return { files, namespaces, paths };
}

export function disposeNativeRoots(roots: NativeSnapshot[]): void {
  const errors: unknown[] = [];
  for (const root of roots) {
    try {
      root.dispose();
    } catch (error) {
      errors.push(error);
    }
  }
  throwCollectedErrors(errors, "Plugin native roots failed to retire");
}

export async function disposeNativeRootsAsync(roots: NativeSnapshot[]): Promise<void> {
  throwIfSettledRejected(
    await Promise.allSettled(roots.map(async (root) => root.disposeAsync())),
    "Plugin native roots failed to retire",
  );
}

function detachRootFromState(state: AdmissionState, root: NativeSnapshot): boolean {
  state.roots.delete(root);
  const owners = snapshotOwners.get(root);
  if (!owners) {
    return true;
  }
  owners.delete(state);
  return owners.size === 0;
}

function receiptRetainsPath(receipt: PluginSourceAdmissionReceipt, filename: string): boolean {
  for (const fact of Object.values(receipt.nativeArtifacts)) {
    if (fact.capturedPath === filename) {
      return true;
    }
  }
  for (const id of Object.keys(receipt.nativeNamespaces)) {
    if (path.join(id, "content") === filename) {
      return true;
    }
  }
  return false;
}

function isNamespaceRetained(
  state: AdmissionState,
  id: string,
  preserveConsumerNamespaces: boolean,
): boolean {
  for (const receipt of state.receipts.values()) {
    if (id in receipt.nativeNamespaces) {
      return true;
    }
  }
  for (const file of state.files.values()) {
    if (file.namespace === id) {
      return true;
    }
  }
  if (preserveConsumerNamespaces) {
    for (const consumer of state.consumers) {
      if (consumer.namespaces.has(id)) {
        return true;
      }
    }
  }
  return false;
}

function isPathRetained(state: AdmissionState, filename: string): boolean {
  for (const receipt of state.receipts.values()) {
    if (receiptRetainsPath(receipt, filename)) {
      return true;
    }
  }
  for (const publication of state.publications.values()) {
    if (receiptRetainsPath(publication.data.receipt, filename)) {
      return true;
    }
  }
  for (const receipt of state.inFlightPublications) {
    if (receiptRetainsPath(receipt, filename)) {
      return true;
    }
  }
  for (const file of state.files.values()) {
    if (file.capturedPath === filename || path.join(file.namespace, "content") === filename) {
      return true;
    }
  }
  for (const id of state.namespaces.keys()) {
    if (path.join(id, "content") === filename) {
      return true;
    }
  }
  for (const consumer of state.consumers) {
    if (consumer.paths.has(filename)) {
      return true;
    }
    for (const id of consumer.namespaces) {
      if (path.join(id, "content") === filename) {
        return true;
      }
    }
  }
  return false;
}

function isRootRetained(state: AdmissionState, root: NativeSnapshot): boolean {
  if (state.namespaces.has(root.directory)) {
    return true;
  }
  if (isNamespaceRetained(state, root.directory, true)) {
    return true;
  }
  for (const publication of state.publications.values()) {
    if (root.directory in publication.data.receipt.nativeNamespaces) {
      return true;
    }
  }
  for (const receipt of state.inFlightPublications) {
    if (root.directory in receipt.nativeNamespaces) {
      return true;
    }
  }
  for (const consumer of state.consumers) {
    if (consumer.roots.has(root)) {
      return true;
    }
  }
  return false;
}

function pruneObsoleteAdmissionState(
  state: AdmissionState,
  candidates: PruneCandidates,
  preserveConsumerNamespaces: boolean,
): NativeSnapshot[] {
  const candidateNamespaces = new Set(candidates.namespaces);
  const candidatePaths = new Set(candidates.paths);
  const candidateRoots = new Set(candidates.roots);

  if (state.receiptInventoryComplete && candidates.files) {
    const receipts = [...state.receipts.values()];
    for (const source of candidates.files) {
      const previous = state.files.get(source);
      const retained = receipts.findLast((receipt) => source in receipt.nativeArtifacts)
        ?.nativeArtifacts[source];
      if (
        previous?.capturedPath === retained?.capturedPath &&
        previous?.namespace === retained?.namespace
      ) {
        continue;
      }
      if (retained) {
        state.files.set(source, { ...retained });
      } else {
        state.files.delete(source);
      }
      if (previous) {
        candidatePaths.add(previous.capturedPath);
        candidateNamespaces.add(previous.namespace);
      }
    }
  }

  for (const id of candidateNamespaces) {
    candidatePaths.add(path.join(id, "content"));
    if (!isNamespaceRetained(state, id, preserveConsumerNamespaces)) {
      state.namespaces.delete(id);
    }
    for (const root of state.roots) {
      if (root.directory === id) {
        candidateRoots.add(root);
      }
    }
  }

  for (const filename of candidatePaths) {
    const release = state.pins.get(filename);
    if (release && !isPathRetained(state, filename)) {
      state.pins.delete(filename);
      release();
    }
  }

  const disposableRoots: NativeSnapshot[] = [];
  for (const root of candidateRoots) {
    if (!state.roots.has(root) || isRootRetained(state, root)) {
      continue;
    }
    if (detachRootFromState(state, root)) {
      disposableRoots.push(root);
    }
  }
  return disposableRoots;
}

function receiptRootDir(key: string): string {
  const separator = key.indexOf("\0");
  return separator >= 0 ? key.slice(0, separator) : key;
}

function evictIdleUnindexedReceipts(state: AdmissionState): NativeSnapshot[] {
  if (!state.receiptInventoryComplete) {
    return [];
  }
  const idleKeys: string[] = [];
  for (const key of state.receipts.keys()) {
    if (state.owners.has(receiptRootDir(key)) || state.publications.has(key)) {
      continue;
    }
    let retainedByConsumer = false;
    for (const consumer of state.consumers) {
      if (consumer.receipts.has(key)) {
        retainedByConsumer = true;
        break;
      }
    }
    if (!retainedByConsumer) {
      idleKeys.push(key);
    }
  }
  const overflow = idleKeys.length - MAX_IDLE_UNINDEXED_RECEIPTS;
  if (overflow <= 0) {
    return [];
  }
  const evicted: PluginSourceAdmissionReceipt[] = [];
  for (const key of idleKeys.slice(0, overflow)) {
    evicted.push(state.receipts.get(key)!);
    state.receipts.delete(key);
  }
  return pruneObsoleteAdmissionState(state, collectReceiptCandidates(evicted), true);
}

function retireNativeRootsInBackground(state: AdmissionState, roots: NativeSnapshot[]): void {
  if (roots.length > 0) {
    void trackBackgroundPromise(state, disposeNativeRootsAsync(roots));
  }
}

function warnNativeCaptureCleanup(error: unknown): void {
  process.emitWarning(`Plugin native capture cleanup failed: ${String(error)}`);
}

function trackBackgroundPromise(state: AdmissionState, promise: Promise<void>): Promise<void> {
  const tracked = promise.catch(warnNativeCaptureCleanup).finally(() => {
    state.retiring.delete(tracked);
  });
  state.retiring.add(tracked);
  return tracked;
}

function trackScopeRetirement(cache: PluginCache | undefined, promise: Promise<void>): void {
  if (!cache) {
    return;
  }
  let set = scopeRetiring.get(cache);
  if (!set) {
    set = new Set();
    scopeRetiring.set(cache, set);
  }
  const tracked = promise.finally(() => {
    set.delete(tracked);
  });
  set.add(tracked);
}

function disposeAdmissionState(state: AdmissionState): Promise<void> {
  return (state.disposal ??= (async () => {
    await Promise.all([...state.pending, ...state.retiring]);
    try {
      await state.inspectionNativeEsm?.dispose?.();
    } finally {
      await settlePendingPublications(state);
      for (const release of state.pins.values()) {
        release();
      }
      state.pins.clear();
      const released = [...state.roots].filter((root) => detachRootFromState(state, root));
      state.receipts.clear();
      state.files.clear();
      state.namespaces.clear();
      state.owners.clear();
      state.managedRoots.clear();
      await disposeNativeRootsAsync(released);
    }
  })());
}

function hasActiveNonInvalidatedBorrower(state: AdmissionState): boolean {
  let activeBorrowers = state.borrowers.size;
  for (const scope of state.invalidatedScopes) {
    if (state.borrowers.has(scope)) {
      activeBorrowers -= 1;
    }
  }
  return activeBorrowers > 0;
}

function retireInvalidatedScopesIfIdle(state: AdmissionState): Promise<void> | undefined {
  if (state.invalidatedScopes.size === 0) {
    return undefined;
  }
  if (state.consumers.size > 0) {
    const idleDisposal = !hasActiveNonInvalidatedBorrower(state)
      ? state.inspectionNativeEsm?.disposeIdle?.()
      : undefined;
    if (idleDisposal) {
      const releaseIdle = (async () => {
        await idleDisposal.catch(warnNativeCaptureCleanup);
        await retireInvalidatedScopesIfIdle(state);
        await state.disposal?.catch(() => {});
      })();
      for (const scope of state.invalidatedScopes) {
        trackScopeRetirement(scopeCaches.get(scope), releaseIdle);
      }
      return releaseIdle;
    }
    return undefined;
  }
  const detachedCaches: Array<PluginCache | undefined> = [];
  for (const scope of state.invalidatedScopes) {
    scope.delete(state);
    state.borrowers.delete(scope);
    detachedCaches.push(scopeCaches.get(scope));
  }
  state.invalidatedScopes.clear();
  if (state.borrowers.size > 0) {
    return undefined;
  }
  const retirement = trackBackgroundPromise(state, disposeAdmissionState(state));
  for (const cache of detachedCaches) {
    trackScopeRetirement(cache, retirement);
  }
  return retirement;
}

function resolveAdmissionViewKey(
  readOnly = isArtifactPreservingStateRead(),
  storage = resolvePluginSourceCaptureStorage(),
  publicationStateDir = resolveActivePluginInstallRoots().stateDir,
): string {
  return JSON.stringify([
    readOnly ? "readonly" : "writable",
    resolvePluginMetadataEnvFingerprint(),
    storage.stateDir,
    storage.placement,
    publicationStateDir,
  ]);
}

export function retainNativePath(state: AdmissionState, filename: string): void {
  if (!state.pins.has(filename)) {
    state.pins.set(filename, retainPluginNativeCapturePath(filename));
  }
}

export async function settlePluginNativeAdmissions(cache = getPluginCache()): Promise<void> {
  for (const state of admissions.get(cache)?.values() ?? []) {
    await settlePluginNativeAdmissionState(state);
  }
  const retiring = scopeRetiring.get(cache);
  if (retiring) {
    while (retiring.size > 0) {
      await Promise.all(retiring);
    }
  }
}

async function settlePendingPublications(state: AdmissionState): Promise<void> {
  await Promise.all(state.pending);
  for (const key of state.publications.keys()) {
    startNativeAdmissionPublication(state, key);
  }
  await Promise.all(state.pending);
}

export async function settlePluginNativeAdmissionState(state: AdmissionState): Promise<void> {
  await settlePendingPublications(state);
  await Promise.all(state.retiring);
}

export function queuePluginNativeAdmissionPublication(
  state: AdmissionState,
  data: PluginSourceAdmissionPublication,
  publish: (publication: PluginSourceAdmissionPublication) => Promise<boolean>,
): void {
  if (state.captureStorage.stateDir !== state.publicationStateDir) {
    // The run owns these captures and may remove them independently of the index.
    // Keep the live receipts, but never persist paths into another state directory.
    return;
  }
  const roots = [...state.roots].filter((root) => data.receipt.nativeNamespaces[root.directory]);
  const publication = {
    data,
    run: async () => {
      state.inFlightPublications.add(data.receipt);
      try {
        const accepted = await publish(data);
        if (accepted) {
          await Promise.all(roots.map(async (root) => root.commit()));
          if (state.publications.get(data.key) === publication) {
            state.publications.delete(data.key);
          }
        }
      } catch (error: unknown) {
        process.emitWarning(`Plugin source receipt was not recorded: ${String(error)}`);
      } finally {
        state.inFlightPublications.delete(data.receipt);
        await disposeNativeRootsAsync([
          ...pruneObsoleteAdmissionState(state, collectReceiptCandidates([data.receipt]), true),
          ...evictIdleUnindexedReceipts(state),
        ]);
      }
    },
  };
  const replaced = state.publications.get(data.key);
  state.publications.set(data.key, publication);
  if (replaced) {
    retireNativeRootsInBackground(
      state,
      pruneObsoleteAdmissionState(state, collectReceiptCandidates([replaced.data.receipt]), false),
    );
  }
  startNativeAdmissionPublication(state, data.key);
}

export function startNativeAdmissionPublication(state: AdmissionState, key: string): void {
  const publish = state.publications.get(key);
  if (!publish || state.publishing.has(key)) {
    return;
  }
  state.publishing.add(key);
  const pending = publish
    .run()
    .catch(warnNativeCaptureCleanup)
    .finally(() => {
      state.publishing.delete(key);
      state.pending.delete(pending);
    });
  state.pending.add(pending);
}

function bindAdmissionState(cache: PluginCache, state: AdmissionState): AdmissionState {
  let scope = admissionScopes.get(cache);
  if (!scope) {
    scope = new Set();
    admissionScopes.set(cache, scope);
    scopeCaches.set(scope, cache);
    const held = scope;
    cache.sourceAdmissions = {
      invalidate() {
        const activeViews = admissions.get(cache);
        admissions.delete(cache);
        if (!activeViews) {
          return;
        }
        for (const owned of activeViews.values()) {
          owned.invalidatedScopes.add(held);
          void retireInvalidatedScopesIfIdle(owned);
        }
      },
      async dispose() {
        const retiring = scopeRetiring.get(cache);
        const pendingRetirements = retiring && Promise.allSettled(retiring);
        const results: PromiseSettledResult<void>[] = [];
        const ownedStates = [...held];
        held.clear();
        admissions.delete(cache);
        admissionScopes.delete(cache);
        for (const owned of ownedStates) {
          owned.invalidatedScopes.delete(held);
          results.push(...(await Promise.allSettled(owned.pending)));
          results.push(...(await Promise.allSettled(owned.retiring)));
          owned.borrowers.delete(held);
          const retirement =
            owned.borrowers.size > 0
              ? retireInvalidatedScopesIfIdle(owned)
              : disposeAdmissionState(owned);
          if (retirement) {
            results.push(...(await Promise.allSettled([retirement])));
          }
        }
        if (pendingRetirements) {
          results.push(...(await pendingRetirements));
        }
        scopeRetiring.delete(cache);
        throwIfSettledRejected(results, "Plugin native admissions failed to retire");
      },
    };
  }
  scope.add(state);
  state.borrowers.add(scope);
  state.invalidatedScopes.delete(scope);
  let views = admissions.get(cache);
  if (!views) {
    views = new Map();
    admissions.set(cache, views);
  }
  views.set(state.viewKey, state);
  return state;
}

export function nativeAdmissionStateFor(cache = getPluginCache()): AdmissionState {
  const artifactPreservingReadOnly = isArtifactPreservingStateRead();
  const captureStorage = resolvePluginSourceCaptureStorage();
  const publicationStateDir = resolveActivePluginInstallRoots().stateDir;
  const viewKey = resolveAdmissionViewKey(
    artifactPreservingReadOnly,
    captureStorage,
    publicationStateDir,
  );
  const state = admissions.get(cache)?.get(viewKey);
  return (
    state ??
    bindAdmissionState(cache, {
      viewKey,
      captureStorage,
      publicationStateDir,
      artifactPreservingReadOnly,
      createRoot: () =>
        createPluginNativeCaptureRoot(captureStorage.stateDir, captureStorage.placement),
      preparedIndexes: new WeakSet(),
      owners: new Map(),
      managedRoots: new Map(),
      receipts: new Map(),
      receiptInventoryComplete: true,
      files: new Map(),
      namespaces: new Map(),
      pins: new Map(),
      roots: new Set(),
      pending: new Set(),
      publications: new Map(),
      publishing: new Set(),
      inFlightPublications: new Set(),
      borrowers: new Set(),
      consumers: new Set(),
      invalidatedScopes: new Set(),
      retiring: new Set(),
      inspectionNativeEsm: cache.inspectionNativeEsmPolicy?.viewKeys.has(viewKey)
        ? { ...cache.inspectionNativeEsmPolicy }
        : undefined,
    })
  );
}

export function inheritPluginNativeAdmissions(
  sourceCache: PluginCache,
  targetCache: PluginCache,
): void {
  if (sourceCache !== targetCache) {
    targetCache.inspectionNativeEsmPolicy = sourceCache.inspectionNativeEsmPolicy;
    bindAdmissionState(targetCache, nativeAdmissionStateFor(sourceCache));
  }
}

export function overlayPluginNativeAdmissions(
  index: InstalledPluginIndex,
  cache: PluginCache,
): InstalledPluginIndex {
  const state = admissions.get(cache)?.get(resolveAdmissionViewKey());
  if (!state || state.receipts.size === 0) {
    return index;
  }
  const receiptsByRoot = new Map<
    string,
    Record<string, PluginSourceAdmissionReceipt> | undefined
  >();
  const roots = index.plugins.map((record) => {
    const root = path.resolve(record.rootDir);
    receiptsByRoot.set(root, undefined);
    return root;
  });
  for (const [key, receipt] of state.receipts) {
    const separator = key.indexOf("\0");
    if (separator < 0) {
      continue;
    }
    const root = key.slice(0, separator);
    const group = receiptsByRoot.get(root);
    if (group) {
      group[key] = receipt;
    } else if (receiptsByRoot.has(root)) {
      receiptsByRoot.set(root, { [key]: receipt });
    }
  }
  return {
    ...index,
    plugins: index.plugins.map((record, position) => {
      const receipts = receiptsByRoot.get(roots[position]!);
      return receipts
        ? { ...record, sourceAdmissions: { ...record.sourceAdmissions, ...receipts } }
        : record;
    }),
  };
}

export function preparePluginNativeAdmissions(
  index: InstalledPluginIndex,
  cache = getPluginCache(),
): void {
  const state = nativeAdmissionStateFor(cache);
  if (state.preparedIndexes.has(index)) {
    return;
  }
  const immutable = isDeeplyFrozenPlainData(index);
  for (const record of index.plugins) {
    const root = path.resolve(record.rootDir);
    if (state.owners.has(root)) {
      continue;
    }
    state.owners.set(root, {
      pluginId: record.pluginId,
      rootDir: record.rootDir,
      installRecordHash: record.installRecordHash,
      source: record.source,
      setupSource: record.setupSource,
    });
    const installOwner = resolveInstalledPluginIndexInstallOwner(record);
    const install = installOwner ? index.installRecords[installOwner] : undefined;
    const installRoot = install?.installPath
      ? (safeRealpathSync(install.installPath) ?? path.resolve(install.installPath))
      : undefined;
    if (
      install &&
      installRoot !== undefined &&
      isPathInside(installRoot, safeRealpathSync(root) ?? root)
    ) {
      if (install.source === "npm") {
        const project = resolveRetainedManagedNpmInstallPackageInfo(installRoot);
        state.managedRoots.set(
          project?.projectRoot ?? installRoot,
          project ? "retained-npm" : "installed",
        );
      } else if (
        ["archive", "clawhub", "marketplace", "git"].includes(install.source) ||
        (install.source === "path" &&
          install.sourcePath &&
          (safeRealpathSync(install.sourcePath) ?? path.resolve(install.sourcePath)) !==
            installRoot)
      ) {
        state.managedRoots.set(installRoot, "installed");
      }
    }
    for (const [key, receipt] of Object.entries(record.sourceAdmissions ?? {})) {
      state.receipts.set(key, receipt);
      for (const [id, namespace] of Object.entries(receipt.nativeNamespaces)) {
        state.namespaces.set(id, immutable ? { ...namespace } : structuredClone(namespace));
      }
      for (const [source, fact] of Object.entries(receipt.nativeArtifacts)) {
        state.files.set(source, { ...fact });
      }
    }
  }
  if (immutable) {
    state.preparedIndexes.add(index);
  }
}
