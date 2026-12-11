import path from "node:path";
import { isDeepStrictEqual } from "node:util";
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

/** Publication bounds reusable code to the installed entries and configured workspaces. */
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

export function hasAdmissionRootDirectory(state: AdmissionState, directory: string): boolean {
  for (const root of state.roots) {
    if (root.directory === directory) {
      return true;
    }
  }
  return false;
}

export function acquirePluginNativeAdmissionConsumer(
  state: AdmissionState,
): PluginNativeAdmissionConsumer {
  const record: AdmissionConsumerRecord = {
    receipts: new Set(),
    namespaces: new Set(),
    paths: new Set(),
    roots: new Set(),
  };
  state.consumers.add(record);
  let released = false;
  const detachRecord = () => {
    if (released) {
      return undefined;
    }
    released = true;
    state.consumers.delete(record);
    return {
      namespaces: record.namespaces,
      paths: record.paths,
      roots: record.roots,
    };
  };
  return {
    trackReceipt(key: string) {
      if (!released) {
        record.receipts.add(key);
      }
    },
    trackNamespace(id: string) {
      if (!released) {
        record.namespaces.add(id);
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
      const candidates = detachRecord();
      if (!candidates) {
        return;
      }
      pruneObsoleteAdmissionStateSync(state, candidates, true);
      evictIdleUnindexedReceiptsSync(state);
      void retireInvalidatedScopesIfIdle(state);
    },
    async releaseAsync() {
      const candidates = detachRecord();
      if (!candidates) {
        return;
      }
      await pruneObsoleteAdmissionStateAsync(state, candidates, true);
      await evictIdleUnindexedReceiptsAsync(state);
      await retireInvalidatedScopesIfIdle(state);
    },
  };
}

/** Adopt worker facts into the original admission view with independent root custody. */
export function adoptPluginNativeAdmissions(
  state: AdmissionState,
  transfer: PluginNativeAdmissionTransfer,
  publish?: (publication: PluginSourceAdmissionPublication) => Promise<boolean>,
  consumer?: PluginNativeAdmissionConsumer,
): void {
  for (const root of transfer.roots) {
    consumer?.trackNamespace(root.directory);
    if (!hasAdmissionRootDirectory(state, root.directory)) {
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
      pruneObsoleteAdmissionStateSync(state, collectReceiptCandidates(replaced), false);
    }
  }
  if (publish) {
    for (const publication of transfer.publications) {
      queuePluginNativeAdmissionPublication(state, publication, publish);
    }
  }
  evictIdleUnindexedReceiptsSync(state);
}

/** Return a detached receipt only when the live generation has new facts to publish. */
export function updatePluginNativeAdmissionReceipt(
  state: AdmissionState,
  key: string,
  proposed: PluginSourceAdmissionReceipt,
): PluginSourceAdmissionReceipt | undefined {
  const replaced = state.receipts.get(key);
  // A pending publication already owns a detached receipt. Otherwise preserve the
  // clone-before-compare boundary, including normalization of caller-owned prototypes.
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
  if (replaced) {
    pruneObsoleteAdmissionStateSync(state, collectReceiptCandidates(replaced), false);
  }
  evictIdleUnindexedReceiptsSync(state);
  return next;
}

type PruneCandidates = {
  files?: Iterable<string>;
  namespaces?: Iterable<string>;
  paths?: Iterable<string>;
  roots?: Iterable<NativeSnapshot>;
};

function collectReceiptCandidates(
  receipt: PluginSourceAdmissionReceipt | undefined,
): PruneCandidates {
  if (!receipt) {
    return {};
  }
  const files = Object.keys(receipt.nativeArtifacts);
  const namespaces = new Set(Object.keys(receipt.nativeNamespaces));
  const paths = new Set<string>();
  for (const fact of Object.values(receipt.nativeArtifacts)) {
    paths.add(fact.capturedPath);
    namespaces.add(fact.namespace);
  }
  for (const id of namespaces) {
    paths.add(path.join(id, "content"));
  }
  return { files, namespaces, paths };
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

function receiptRetainsNamespace(receipt: PluginSourceAdmissionReceipt, id: string): boolean {
  return id in receipt.nativeNamespaces;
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

function receiptRetainsFile(receipt: PluginSourceAdmissionReceipt, source: string): boolean {
  return source in receipt.nativeArtifacts;
}

function isFileRetained(state: AdmissionState, source: string): boolean {
  for (const receipt of state.receipts.values()) {
    if (receiptRetainsFile(receipt, source)) {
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
    if (receiptRetainsNamespace(receipt, id)) {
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
    if (receiptRetainsNamespace(publication.data.receipt, root.directory)) {
      return true;
    }
  }
  for (const receipt of state.inFlightPublications) {
    if (receiptRetainsNamespace(receipt, root.directory)) {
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

/** Prune obsolete files, namespace maps, pins, and capture roots while preserving live consumers. */
function collectObsoleteRootsToDispose(
  state: AdmissionState,
  candidates: PruneCandidates,
  preserveConsumerNamespaces: boolean,
): NativeSnapshot[] {
  const candidateNamespaces = new Set(candidates.namespaces);
  const candidatePaths = new Set(candidates.paths);
  const candidateRoots = new Set(candidates.roots);

  if (state.receiptInventoryComplete && candidates.files) {
    for (const source of candidates.files) {
      if (!isFileRetained(state, source)) {
        const removed = state.files.get(source);
        state.files.delete(source);
        if (removed) {
          candidatePaths.add(removed.capturedPath);
          candidateNamespaces.add(removed.namespace);
        }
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

function pruneObsoleteAdmissionStateSync(
  state: AdmissionState,
  candidates: PruneCandidates,
  preserveConsumerNamespaces: boolean,
): void {
  const disposableRoots = collectObsoleteRootsToDispose(
    state,
    candidates,
    preserveConsumerNamespaces,
  );
  for (const root of disposableRoots) {
    root.dispose();
  }
}

async function pruneObsoleteAdmissionStateAsync(
  state: AdmissionState,
  candidates: PruneCandidates,
  preserveConsumerNamespaces: boolean,
): Promise<void> {
  const disposableRoots = collectObsoleteRootsToDispose(
    state,
    candidates,
    preserveConsumerNamespaces,
  );
  if (disposableRoots.length > 0) {
    await Promise.all(disposableRoots.map((root) => root.disposeAsync()));
  }
}

function receiptRootDir(key: string): string {
  const separator = key.indexOf("\0");
  return separator >= 0 ? key.slice(0, separator) : key;
}

function collectEvictedIdleUnindexedCandidates(state: AdmissionState): PruneCandidates | undefined {
  if (!state.receiptInventoryComplete) {
    return undefined;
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
    return undefined;
  }
  const files = new Set<string>();
  const namespaces = new Set<string>();
  const paths = new Set<string>();
  for (const key of idleKeys.slice(0, overflow)) {
    const receipt = state.receipts.get(key);
    state.receipts.delete(key);
    if (!receipt) {
      continue;
    }
    for (const source of Object.keys(receipt.nativeArtifacts)) {
      files.add(source);
    }
    for (const fact of Object.values(receipt.nativeArtifacts)) {
      paths.add(fact.capturedPath);
      namespaces.add(fact.namespace);
    }
    for (const id of Object.keys(receipt.nativeNamespaces)) {
      namespaces.add(id);
      paths.add(path.join(id, "content"));
    }
  }
  return { files, namespaces, paths };
}

function evictIdleUnindexedReceiptsSync(state: AdmissionState): void {
  const candidates = collectEvictedIdleUnindexedCandidates(state);
  if (candidates) {
    pruneObsoleteAdmissionStateSync(state, candidates, true);
  }
}

async function evictIdleUnindexedReceiptsAsync(state: AdmissionState): Promise<void> {
  const candidates = collectEvictedIdleUnindexedCandidates(state);
  if (candidates) {
    await pruneObsoleteAdmissionStateAsync(state, candidates, true);
  }
}

function trackBackgroundPromise(state: AdmissionState, promise: Promise<void>): Promise<void> {
  const tracked = promise
    .catch(() => {})
    .finally(() => {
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
    await Promise.all(state.pending);
    await state.inspectionNativeEsm?.dispose?.();
    await settlePendingPublications(state);
    for (const release of state.pins.values()) {
      release();
    }
    state.pins.clear();
    const released = [...state.roots].filter((root) => detachRootFromState(state, root));
    await Promise.all(released.map((root) => root.disposeAsync()));
    state.roots.clear();
    state.receipts.clear();
    state.files.clear();
    state.namespaces.clear();
    state.owners.clear();
    state.managedRoots.clear();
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
      const releaseIdle = idleDisposal
        .then(async () => {
          await retireInvalidatedScopesIfIdle(state);
          await state.disposal;
        })
        .catch(() => {});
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
  // Explicit settlement also drains a newer receipt queued behind an earlier write.
  for (const key of state.publications.keys()) {
    startNativeAdmissionPublication(state, key);
  }
  await Promise.all(state.pending);
}

export async function settlePluginNativeAdmissionState(state: AdmissionState): Promise<void> {
  await settlePendingPublications(state);
  await Promise.all(state.retiring);
}

/** Publication intent belongs to admission custody, independently of source execution. */
export function queuePluginNativeAdmissionPublication(
  state: AdmissionState,
  data: PluginSourceAdmissionPublication,
  publish: (publication: PluginSourceAdmissionPublication) => Promise<boolean>,
): void {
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
        await pruneObsoleteAdmissionStateAsync(state, collectReceiptCandidates(data.receipt), true);
        await evictIdleUnindexedReceiptsAsync(state);
      }
    },
  };
  const replaced = state.publications.get(data.key);
  state.publications.set(data.key, publication);
  if (replaced) {
    pruneObsoleteAdmissionStateSync(state, collectReceiptCandidates(replaced.data.receipt), false);
  }
  startNativeAdmissionPublication(state, data.key);
}

export function startNativeAdmissionPublication(state: AdmissionState, key: string): void {
  const publish = state.publications.get(key);
  if (!publish || state.publishing.has(key)) {
    return;
  }
  state.publishing.add(key);
  const pending = publish.run().finally(() => {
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
        // Existing generations keep their facts until idle; the next admission starts a new snapshot.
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
        const pendingRetirements = [...(scopeRetiring.get(cache) ?? [])];
        const ownedStates = [...held];
        held.clear();
        admissions.delete(cache);
        admissionScopes.delete(cache);
        for (const owned of ownedStates) {
          owned.invalidatedScopes.delete(held);
          await Promise.all(owned.pending);
          await Promise.all(owned.retiring);
          owned.borrowers.delete(held);
          if (owned.borrowers.size > 0) {
            void retireInvalidatedScopesIfIdle(owned);
            continue;
          }
          await disposeAdmissionState(owned);
        }
        await Promise.all(pendingRetirements);
        scopeRetiring.delete(cache);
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
      // Deferred publication and disposal can run after the caller restores its environment.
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

/** Inspections in the same state view share payload custody, never registration authority. */
export function inheritPluginNativeAdmissions(
  sourceCache: PluginCache,
  targetCache: PluginCache,
): void {
  if (sourceCache !== targetCache) {
    targetCache.inspectionNativeEsmPolicy = sourceCache.inspectionNativeEsmPolicy;
    bindAdmissionState(targetCache, nativeAdmissionStateFor(sourceCache));
  }
}

/** Carry prepared receipts to workers without mutating the published metadata snapshot. */
export function overlayPluginNativeAdmissions(
  index: InstalledPluginIndex,
  cache: PluginCache,
): InstalledPluginIndex {
  const state = admissions.get(cache)?.get(resolveAdmissionViewKey());
  if (!state || state.receipts.size === 0) {
    return index;
  }
  // A filtered registry can share a wider cache. Only materialize receipts for its roots.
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
    // The producer keeps the entry suffix opaque, including any further separators.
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

/** Seed the existing cache generation once from its admitted installed-index payload. */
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
    // Admission needs source and publication identity, not the inventory's catalogs or receipts.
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
        // Retain published membership until a native admission needs writable identities.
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
