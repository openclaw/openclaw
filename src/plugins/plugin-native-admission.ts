import fs from "node:fs";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import { isPathInside } from "../infra/path-guards.js";
import { getPluginCache } from "./plugin-cache.js";
import type { PluginCache } from "./plugin-cache.types.js";
import {
  acquirePluginNativeAdmissionConsumer,
  hasAdmissionRootDirectory,
  nativeAdmissionStateFor,
  queuePluginNativeAdmissionPublication,
  retainNativePath,
  snapshotOwners,
  startNativeAdmissionPublication,
  updatePluginNativeAdmissionReceipt,
  type AdmissionState,
  type PluginNativeAdmissionConsumer,
} from "./plugin-native-admission-state.js";
import {
  assertPluginNativeNamespaceHost,
  capturePluginNativeDirectoryAliases,
  capturePluginNativeNamespace,
  finishPluginNativeNamespace,
  nativeMemberForSource,
  pluginNativeNamespaceDirectory,
  pluginNativeNamespaceBoundary,
  pluginNativeNamespaceIsCurrent,
  pluginNativeNamespaceMemberPath,
  pluginNativeNamespaceMemberRelativePath,
  refreshPluginNativeMemberIdentity,
  writablePluginNativeMember,
} from "./plugin-native-namespace.js";
import {
  admitPluginNativeRecoveryReference,
  createPluginNativeReferenceValidator,
  linkPluginNativeReference,
} from "./plugin-native-reference.js";
import { retainPluginNativeRoot } from "./plugin-native-root-lease.js";
import { resolvePluginModulePackageRoot } from "./plugin-package-metadata-capture.js";
import { getPluginSourceAdmissionPublisher } from "./plugin-source-admission-context.js";
import type {
  PluginNativeArtifactFact,
  PluginNativeNamespaceFact,
} from "./plugin-source-admission.types.js";
import {
  type createPluginNativeCaptureRoot,
  isPluginSourceCaptureRetained,
  retainPluginNativeCapturePath,
} from "./plugin-source-capture-directory.js";
import {
  hashPluginSourceFile,
  isPluginNativeExecutable,
  isPluginWasmModule,
  pluginSourceIdentityChangedOnlyByCtime,
  pluginSourceStatIdentity,
} from "./plugin-source-file.js";

type NativeSnapshot = ReturnType<typeof createPluginNativeCaptureRoot>;
type NativeReceipt = { signature: string; sourceDigest: string };
export type PluginNativeRecovery = {
  receipt: NativeReceipt;
  references: Map<string, PluginNativeArtifactFact>;
  namespaces: Map<string, PluginNativeNamespaceFact>;
  directories: Map<string, string>;
  fork(relocate?: (source: string) => string): PluginNativeRecovery;
  retain(cache: PluginCache): void;
  dispose(): void;
  disposeAsync(): Promise<void>;
};
/** Native roots cross a worker boundary as independently owned leases, never cache authority. */
export type PluginNativeRecoverySnapshot = {
  receipt: NativeReceipt;
  references: Map<string, PluginNativeArtifactFact>;
  namespaces: Map<string, PluginNativeNamespaceFact>;
  directories: Map<string, string>;
  roots: NativeSnapshot[];
};
const recoverySnapshots = new WeakMap<object, () => PluginNativeRecoverySnapshot>();

export function snapshotPluginNativeRecovery(
  recovery: PluginNativeRecovery,
): PluginNativeRecoverySnapshot {
  const snapshot = recoverySnapshots.get(recovery);
  if (!snapshot) {
    throw new Error("Native recovery is not owned by plugin admission");
  }
  return snapshot();
}

export function isOwnedPluginNativeRecovery(value: object): value is PluginNativeRecovery {
  return recoverySnapshots.has(value);
}

export function restorePluginNativeRecovery(
  snapshot: PluginNativeRecoverySnapshot,
): PluginNativeRecovery {
  for (const root of snapshot.roots) {
    if (!snapshotOwners.has(root)) {
      snapshotOwners.set(root, new Set());
    }
  }
  return createNativeRecovery(
    snapshot.receipt,
    snapshot.references,
    snapshot.namespaces,
    snapshot.directories,
    snapshot.roots,
  );
}
// Recovery custody contains copied paths and native roots, never the retired registry or instance.
function createNativeRecovery(
  receipt: NativeReceipt,
  references: Map<string, PluginNativeArtifactFact>,
  namespaces: Map<string, PluginNativeNamespaceFact>,
  directories: Map<string, string>,
  roots: NativeSnapshot[],
): PluginNativeRecovery {
  const custody = {};
  const paths = [...references.values()].map((fact) => fact.capturedPath);
  paths.push(...[...namespaces.keys()].map((root) => path.join(root, "content")));
  const pins = [...new Set(paths)].map(retainPluginNativeCapturePath);
  for (const root of roots) {
    snapshotOwners.get(root)!.add(custody);
  }
  const retainedConsumers = new Map<AdmissionState, PluginNativeAdmissionConsumer>();
  let disposed = false;
  const takeRetainedConsumers = () => {
    const consumers = [...retainedConsumers.values()];
    retainedConsumers.clear();
    return consumers;
  };
  const release = () => {
    if (disposed) {
      return [];
    }
    disposed = true;
    for (const pin of pins) {
      pin();
    }
    return roots.filter((root) => {
      const owners = snapshotOwners.get(root)!;
      owners.delete(custody);
      return owners.size === 0;
    });
  };
  const recovery: PluginNativeRecovery = {
    receipt: { ...receipt },
    references,
    namespaces,
    directories,
    fork(relocate = (source) => source) {
      if (disposed) {
        throw new Error("Plugin native recovery has been disposed");
      }
      return createNativeRecovery(
        receipt,
        new Map([...references].map(([source, fact]) => [relocate(source), { ...fact }])),
        structuredClone(namespaces),
        new Map([...directories].map(([source, namespace]) => [relocate(source), namespace])),
        roots,
      );
    },
    retain(cache) {
      if (disposed) {
        throw new Error("Plugin native recovery has been disposed");
      }
      const state = nativeAdmissionStateFor(cache);
      if (retainedConsumers.has(state)) {
        return;
      }
      const consumer = acquirePluginNativeAdmissionConsumer(state);
      retainedConsumers.set(state, consumer);
      for (const [key, namespace] of namespaces) {
        state.namespaces.set(key, namespace);
        const contentPath = path.join(key, "content");
        retainNativePath(state, contentPath);
        consumer.trackNamespace(key);
        consumer.trackPath(contentPath);
      }
      for (const root of roots) {
        consumer.trackNamespace(root.directory);
        if (!hasAdmissionRootDirectory(state, root.directory)) {
          state.roots.add(root);
          snapshotOwners.get(root)!.add(state);
          consumer.trackRoot(root);
        }
      }
      for (const fact of references.values()) {
        retainNativePath(state, fact.capturedPath);
        consumer.trackPath(fact.capturedPath);
      }
    },
    dispose() {
      for (const consumer of takeRetainedConsumers()) {
        consumer.release();
      }
      for (const root of release()) {
        root.dispose();
      }
    },
    async disposeAsync() {
      await Promise.all(takeRetainedConsumers().map((consumer) => consumer.releaseAsync()));
      await Promise.all(release().map((root) => root.disposeAsync()));
    },
  };
  recoverySnapshots.set(recovery, () => {
    if (disposed) {
      throw new Error("Plugin native recovery has been disposed");
    }
    const leases = roots.map(retainPluginNativeRoot);
    return {
      receipt: { ...receipt },
      references: structuredClone(references),
      namespaces: structuredClone(namespaces),
      directories: new Map(directories),
      roots: leases,
    };
  });
  return recovery;
}

function isNativeArtifact(
  source: string,
  boundary: string,
  stat: fs.BigIntStats,
  known: boolean,
): boolean {
  return (
    // WASI libraries can use .so; their bytes do not need a native companion namespace.
    (/\.(?:node|so(?:\.\d+)*|dylib|dll|exe|bin)$/i.test(source) &&
      (known || !/\.so(?:\.\d+)*$/i.test(source) || !isPluginWasmModule(source, boundary))) ||
    ((stat.mode & 0o111n) !== 0n &&
      path.extname(source) === "" &&
      (known || isPluginNativeExecutable(source, boundary)))
  );
}

/** Admission is shared below registration; each generation still owns its module graph. */
export function createPluginNativeAdmission(
  rootDir: string,
  directory: string,
  entryFiles?: readonly string[],
  recovery?: PluginNativeRecovery,
  outputRoot?: string,
) {
  recovery?.retain(getPluginCache());
  const state = nativeAdmissionStateFor();
  const consumer = acquirePluginNativeAdmissionConsumer(state);
  const entryKey =
    entryFiles?.length === 1
      ? path.resolve(entryFiles[0]!)
      : entryFiles && JSON.stringify(entryFiles.map((file) => path.resolve(file)));
  const key = `${path.resolve(rootDir)}\0${entryKey ?? ""}`;
  const owner = state.owners.get(path.resolve(rootDir));
  const publishAdmission =
    owner && !state.artifactPreservingReadOnly ? getPluginSourceAdmissionPublisher() : undefined;
  const prepared = recovery?.receipt ?? state.receipts.get(key);
  const selected = new Map<string, PluginNativeNamespaceFact>();
  const priorNamespaces = new Set<PluginNativeNamespaceFact>();
  const files = new Map<string, PluginNativeArtifactFact>();
  const targets = new Map<string, string>();
  const fileReferenceTargets = new Set<string>();
  const pendingTargets = new Set<string>();
  let assertReference = createPluginNativeReferenceValidator(directory, owner?.pluginId ?? rootDir);
  const recoveredFiles = new Map<string, PluginNativeArtifactFact>();
  let hostRoot: string | undefined;
  let finalReceipt: NativeReceipt | undefined;
  const namespaces = () => [...new Set(selected.values())];
  // A newer receipt can prune the shared map while this admission's generation is still live.
  const owned = new Map<string, PluginNativeNamespaceFact>(recovery?.namespaces);
  const namespaceById = (id: string) => owned.get(id) ?? state.namespaces.get(id);
  for (const [alias, id] of recovery?.directories ?? []) {
    const namespace = namespaceById(id);
    if (namespace) {
      selected.set(alias, namespace);
    }
  }
  const namespaceFor = (source: string) =>
    [...selected]
      .toSorted(([left], [right]) => right.length - left.length)
      .find(([alias]) => isPathInside(alias, source));
  const resolvePreparedSource = (source: string) => {
    const file = files.get(path.resolve(source));
    if (file) {
      return {
        path: file.capturedPath,
        boundary: pluginNativeNamespaceBoundary(namespaceById(file.namespace)!),
      };
    }
    if (!recovery) {
      for (const namespace of namespaces()) {
        const relative = nativeMemberForSource(namespace, source);
        if (relative !== undefined) {
          return {
            path: pluginNativeNamespaceMemberPath(namespace, relative),
            boundary: pluginNativeNamespaceBoundary(namespace),
          };
        }
      }
    }
    const found = namespaceFor(path.resolve(source));
    return found
      ? {
          path: path.join(
            pluginNativeNamespaceDirectory(found[1]),
            path.relative(found[0], path.resolve(source)),
          ),
          boundary: pluginNativeNamespaceBoundary(found[1]),
        }
      : undefined;
  };
  const sourceForPrepared = (filename: string) => {
    for (const [alias, namespace] of selected) {
      const root = pluginNativeNamespaceDirectory(namespace);
      if (isPathInside(root, filename)) {
        const relative = path.relative(root, filename);
        return (!recovery && namespace.members[relative]?.source) || path.join(alias, relative);
      }
    }
    return undefined;
  };
  const createNamespace = (
    sourceDirectory: string,
    boundary: string,
    managed: boolean,
    previous?: PluginNativeNamespaceFact,
    retainedRoot?: string,
  ) => {
    const root = state.createRoot();
    state.roots.add(root);
    snapshotOwners.set(root, new Set([state]));
    consumer.trackRoot(root);
    const { fact, changed } = capturePluginNativeNamespace({
      sourceDirectory,
      boundary,
      managed,
      copyOnly: state.captureStorage.placement === "temporary",
      previous,
      retainedRoot,
      managedRoots: [...state.managedRoots.keys()],
      capturedRoot: root.directory,
      outputRoot,
      inspectionRoots: [...new Set([boundary, ...(owner ? [owner.rootDir] : [])])],
      inspectedFiles: [owner?.source, owner?.setupSource, ...(entryFiles ?? [])].filter(
        (file): file is string => Boolean(file),
      ),
    });
    // Overlapping managed namespaces share inodes; a new hardlink changes earlier captures too.
    for (const namespace of state.namespaces.values()) {
      for (const [relative, indexed] of Object.entries(namespace.members)) {
        const identity = changed.get(indexed.source);
        const sourceChanged =
          identity !== undefined &&
          pluginSourceIdentityChangedOnlyByCtime(indexed.sourceIdentity, identity);
        const captureChanged =
          identity !== undefined &&
          pluginSourceIdentityChangedOnlyByCtime(indexed.capturedIdentity, identity);
        if (!identity || (!sourceChanged && !captureChanged)) {
          continue;
        }
        // Only retired, entirely missing captures may be readmitted from installed bytes.
        if (
          !namespace.referenceRoot &&
          namespace !== previous &&
          !namespaces().includes(namespace) &&
          !priorNamespaces.has(namespace) &&
          !isPluginSourceCaptureRetained(namespace.capturedRoot) &&
          !fs.lstatSync(namespace.capturedRoot, { throwIfNoEntry: false })
        ) {
          break;
        }
        const member = writablePluginNativeMember(namespace, relative)!;
        if (namespace !== previous || !captureChanged) {
          const capturedHash = hashPluginSourceFile(
            pluginNativeNamespaceMemberPath(namespace, relative),
            pluginNativeNamespaceBoundary(namespace),
          ).contentHash;
          if (
            (member.contentHash && capturedHash !== member.contentHash) ||
            (sourceChanged &&
              hashPluginSourceFile(member.source, path.dirname(member.source)).contentHash !==
                capturedHash)
          ) {
            throw new Error("Native plugin companion changed during admission");
          }
          member.contentHash ??= capturedHash;
        }
        if (sourceChanged) {
          member.sourceIdentity = identity;
        }
        if (captureChanged) {
          member.capturedIdentity = identity;
        }
      }
    }
    state.namespaces.set(root.directory, fact);
    owned.set(root.directory, fact);
    return fact;
  };
  const publish = () => {
    if (!finalReceipt || files.size === 0) {
      return;
    }
    consumer.trackReceipt(key);
    for (const [source, fact] of files) {
      state.files.set(source, fact);
      const contentPath = path.join(fact.namespace, "content");
      retainNativePath(state, fact.capturedPath);
      retainNativePath(state, contentPath);
      consumer.trackPath(fact.capturedPath);
      consumer.trackPath(contentPath);
      consumer.trackNamespace(fact.namespace);
    }
    const used = new Set([...files.values()].map((fact) => fact.namespace));
    // A newer receipt may have pruned a namespace this admission still publishes.
    for (const id of used) {
      state.namespaces.set(id, namespaceById(id)!);
    }
    const next = updatePluginNativeAdmissionReceipt(state, key, {
      ...finalReceipt,
      nativeArtifacts: Object.fromEntries(files),
      nativeNamespaces: Object.fromEntries([...used].map((id) => [id, namespaceById(id)!])),
    });
    if (!owner || !publishAdmission) {
      return;
    }
    if (!next) {
      startNativeAdmissionPublication(state, key);
      return;
    }
    queuePluginNativeAdmissionPublication(
      state,
      {
        pluginId: owner.pluginId,
        rootDir: owner.rootDir,
        installRecordHash: owner.installRecordHash,
        key,
        receipt: next,
      },
      publishAdmission,
    );
  };
  const refreshReference = (fact: PluginNativeArtifactFact, input: string, target: string) => {
    const namespace = namespaceById(fact.namespace)!;
    const relative = pluginNativeNamespaceMemberRelativePath(namespace, fact.capturedPath);
    const linked = {
      ...fact,
      sourceIdentity: pluginSourceStatIdentity(fs.statSync(input, { bigint: true })),
    };
    if (linkPluginNativeReference(input, target, linked) !== "symlink") {
      fileReferenceTargets.add(target);
    } else {
      fileReferenceTargets.delete(target);
    }
    const { capturedIdentity } = linked;
    fact.sourceIdentity = refreshPluginNativeMemberIdentity(namespace, relative, capturedIdentity);
    fact.capturedIdentity = capturedIdentity;
    pendingTargets.add(target);
  };
  const assertReferenceNamespaces = (references: Iterable<string> = pendingTargets) => {
    for (const target of references) {
      if (!fileReferenceTargets.has(target)) {
        continue;
      }
      const fact = files.get(targets.get(target)!)!;
      assertReference(target, fact, namespaceById(fact.namespace)!, hostRoot);
    }
  };
  const linkHost = (selectedHost: string): void => {
    hostRoot = fs.realpathSync(selectedHost);
    for (const namespace of namespaces()) {
      if (namespace.referenceRoot) {
        assertPluginNativeNamespaceHost(namespace, hostRoot, rootDir);
        continue;
      }
      const link = path.join(namespace.capturedRoot, "node_modules", "openclaw");
      const present = fs.lstatSync(link, { throwIfNoEntry: false });
      let linkedHost: string | undefined;
      if (present) {
        try {
          linkedHost = fs.realpathSync(link);
        } catch (error) {
          // An in-place package swap can remove the old versioned host path.
          if (!present.isSymbolicLink() || !hasErrnoCode(error, "ENOENT")) {
            throw error;
          }
        }
      }
      if (present && linkedHost !== hostRoot) {
        const replacement = createNamespace(
          namespace.sourceDirectory,
          namespace.sourceDirectory,
          namespace.managed,
          namespace,
        );
        // Inputs already captured from the old SDK namespace retain its freshly verified identities.
        priorNamespaces.add(namespace);
        fs.mkdirSync(path.join(replacement.capturedRoot, "node_modules"), {
          recursive: true,
          mode: 0o700,
        });
        fs.symlinkSync(
          hostRoot,
          path.join(replacement.capturedRoot, "node_modules", "openclaw"),
          "junction",
        );
        for (const [alias, selectedNamespace] of selected) {
          if (selectedNamespace === namespace) {
            selected.set(alias, replacement);
          }
        }
        for (const [source, fact] of files) {
          if (fact.namespace !== namespace.capturedRoot) {
            continue;
          }
          const relative = pluginNativeNamespaceMemberRelativePath(namespace, fact.capturedPath);
          const member = replacement.members[relative]!;
          files.set(source, {
            ...fact,
            namespace: replacement.capturedRoot,
            capturedPath: path.join(pluginNativeNamespaceDirectory(replacement), relative),
            capturedIdentity: member.capturedIdentity,
            sourceIdentity: member.sourceIdentity,
          });
        }
        for (const [target, source] of targets) {
          const fact = files.get(source)!;
          if (fact.namespace !== replacement.capturedRoot) {
            continue;
          }
          fs.unlinkSync(target);
          refreshReference(fact, fact.capturedPath, target);
        }
      } else if (!present) {
        fs.mkdirSync(path.dirname(link), { recursive: true, mode: 0o700 });
        try {
          fs.symlinkSync(hostRoot, link, "junction");
        } catch (error) {
          if (!hasErrnoCode(error, "EEXIST")) {
            throw error;
          }
          return linkHost(hostRoot);
        }
      }
    }
  };
  return {
    prepared,
    resolvePreparedSource,
    sourceForPrepared,
    captureRecovery(
      receipt: NativeReceipt,
      packageRoots: Readonly<Record<string, string>>,
    ): PluginNativeRecovery {
      const references = new Map(
        [...targets].map(([target, source]) => [target, { ...files.get(source)! }]),
      );
      const used = new Set([...references.values()].map((fact) => fact.namespace));
      return createNativeRecovery(
        receipt,
        references,
        new Map([...used].map((id) => [id, structuredClone(namespaceById(id)!)])),
        capturePluginNativeDirectoryAliases(selected, packageRoots),
        [...state.roots].filter((root) => used.has(root.directory)),
      );
    },
    isRetainedReference(this: void, source: string, real?: string) {
      const fact = recovery?.references.get(path.resolve(source));
      if (!fact) {
        return false;
      }
      const canonical = real ?? fs.realpathSync(source);
      const admitted = admitPluginNativeRecoveryReference(
        canonical,
        fact,
        recoveredFiles.get(canonical),
      );
      if (!admitted) {
        return false;
      }
      recoveredFiles.set(canonical, admitted);
      return true;
    },
    materialize(
      source: string,
      boundary: string,
      target: string,
      stat: fs.BigIntStats,
      logicalSource = sourceForPrepared(source) ?? source,
    ) {
      const recovered = recoveredFiles.get(source);
      const resolvedSource = sourceForPrepared(source) ?? source;
      const known = files.get(logicalSource) ?? state.files.get(logicalSource) ?? recovered;
      const identity = known && pluginSourceStatIdentity(stat);
      if (
        owner?.source === logicalSource ||
        owner?.setupSource === logicalSource ||
        entryFiles?.includes(logicalSource)
      ) {
        return undefined;
      }
      if (
        !isNativeArtifact(
          source,
          boundary,
          stat,
          Boolean(
            known && (known.sourceIdentity === identity || known.capturedIdentity === identity),
          ),
        )
      ) {
        return undefined;
      }
      const found = namespaceFor(resolvedSource);
      let namespace = recovered
        ? namespaceById(recovered.namespace)
        : (namespaces().find(
            (candidate) => nativeMemberForSource(candidate, resolvedSource) !== undefined,
          ) ?? found?.[1]);
      let alias = found?.[0] ?? path.dirname(resolvedSource);
      if (!namespace) {
        const tree = [...state.managedRoots].find(([root]) => isPathInside(root, resolvedSource));
        const managed = Boolean(tree);
        // Managed installs retain native names without copying bytes. Mutable checkouts get one
        // bounded namespace snapshot so old generations keep their native bytes after an edit.
        const admittedBoundary = tree?.[0] ?? boundary;
        // Native loaders resolve companion libraries relative to the addon. Preserve its
        // location within the owning package, alongside that package's dependencies.
        const packageRoot = resolvePluginModulePackageRoot(resolvedSource);
        alias = isPathInside(admittedBoundary, packageRoot)
          ? packageRoot
          : path.dirname(resolvedSource);
        const preferred = known && state.namespaces.get(known.namespace);
        const candidates = [
          ...new Set([
            ...(preferred ? [preferred] : []),
            ...[...state.namespaces.values()].toReversed(),
          ]),
        ];
        namespace = candidates.find((candidate) => {
          if (
            !isPathInside(candidate.sourceDirectory, alias) ||
            candidate.managed !== managed ||
            (candidate.referenceRoot !== undefined &&
              (tree?.[1] !== "retained-npm" || candidate.referenceRoot !== tree[0]))
          ) {
            return false;
          }
          try {
            return pluginNativeNamespaceIsCurrent(candidate, admittedBoundary, outputRoot);
          } catch {
            return false;
          }
        });
        namespace ??= createNamespace(
          alias,
          admittedBoundary,
          managed,
          undefined,
          tree?.[1] === "retained-npm" ? tree[0] : undefined,
        );
        alias = namespace.sourceDirectory;
        selected.set(alias, namespace);
      } else if (recovered) {
        alias = [...selected].find(([, candidate]) => candidate === namespace)?.[0] ?? alias;
      }
      owned.set(namespace.capturedRoot, namespace);
      const relative = recovered
        ? pluginNativeNamespaceMemberRelativePath(namespace, recovered.capturedPath)
        : (nativeMemberForSource(namespace, resolvedSource) ??
          path.relative(alias, resolvedSource));
      const member = namespace.members[relative];
      if (!member || member.sizeBytes === undefined) {
        throw new Error("Native plugin artifact is outside its admitted directory");
      }
      const fact: PluginNativeArtifactFact = {
        sourceIdentity: member.sourceIdentity,
        contentHash: member.contentHash ?? "",
        sizeBytes: member.sizeBytes,
        namespace: namespace.capturedRoot,
        capturedPath: pluginNativeNamespaceMemberPath(namespace, relative),
        capturedIdentity: member.capturedIdentity,
      };
      refreshReference(fact, source, target);
      files.set(logicalSource, fact);
      targets.set(target, logicalSource);
      consumer.trackNamespace(namespace.capturedRoot);
      consumer.trackPath(path.join(namespace.capturedRoot, "content"));
      consumer.trackPath(fact.capturedPath);
      return {
        fact,
        path: fact.capturedPath,
        boundary: pluginNativeNamespaceBoundary(namespace),
        content: fact.contentHash
          ? { contentHash: fact.contentHash, sizeBytes: fact.sizeBytes }
          : undefined,
        record(content: { contentHash: string; sizeBytes: number }) {
          Object.assign(fact, content);
          let current = namespace.members[relative]!;
          if (
            current.contentHash !== content.contentHash ||
            current.sizeBytes !== content.sizeBytes
          ) {
            current = Object.assign(writablePluginNativeMember(namespace, relative)!, content);
          }
          for (const other of namespaces()) {
            for (const name of Object.keys(other.members)) {
              const sibling = other.members[name]!;
              if (sibling.sizeBytes !== content.sizeBytes || sibling.contentHash) {
                continue;
              }
              if (
                (sibling.source === current.source &&
                  sibling.sourceIdentity === current.sourceIdentity) ||
                sibling.capturedIdentity.split(":").slice(0, 2).join(":") ===
                  current.capturedIdentity.split(":").slice(0, 2).join(":")
              ) {
                Object.assign(writablePluginNativeMember(other, name)!, content);
              }
            }
          }
        },
      };
    },
    finish(receipt: NativeReceipt) {
      // Preparation preserves admitted bytes. Only materialization adds native admission work.
      if (!pendingTargets.size) {
        return;
      }
      for (const namespace of namespaces()) {
        finishPluginNativeNamespace(namespace);
      }
      finalReceipt = receipt;
      if (hostRoot) {
        linkHost(hostRoot);
      }
      assertReferenceNamespaces();
      publish();
      pendingTargets.clear();
    },
    linkHost(selectedHost: string) {
      // Explicit host selection is a new admission boundary, even without newly captured files.
      assertReference = createPluginNativeReferenceValidator(directory, owner?.pluginId ?? rootDir);
      linkHost(selectedHost);
      assertReferenceNamespaces(fileReferenceTargets);
      publish();
      pendingTargets.clear();
    },
    dispose() {
      consumer.release();
    },
    disposeAsync() {
      return consumer.releaseAsync();
    },
  };
}
