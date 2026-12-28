import fs from "node:fs";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import { isPathInside } from "../infra/path-guards.js";
import { getPluginCache } from "./plugin-cache.js";
import type { PluginCache } from "./plugin-cache.types.js";
import {
  nativeAdmissionStateFor,
  queuePluginNativeAdmissionPublication,
  retainNativePath,
  snapshotOwners,
  startNativeAdmissionPublication,
  updatePluginNativeAdmissionReceipt,
} from "./plugin-native-admission-state.js";
import {
  collectedPluginGenerationOutputs,
  retainedPluginGenerationOutputs,
} from "./plugin-native-generation-output.js";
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
import type { PluginNativeCaptureRoot as NativeSnapshot } from "./plugin-native-root.types.js";
import { resolvePluginModulePackageRoot } from "./plugin-package-metadata-capture.js";
import { getPluginSourceAdmissionPublisher } from "./plugin-source-admission-context.js";
import type {
  PluginNativeArtifactFact,
  PluginNativeNamespaceFact,
} from "./plugin-source-admission.types.js";
import {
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
  let disposed = false;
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
      for (const [key, namespace] of namespaces) {
        state.namespaces.set(key, namespace);
        retainNativePath(state, path.join(key, "content"));
      }
      for (const root of roots) {
        state.roots.add(root);
        snapshotOwners.get(root)!.add(state);
      }
      for (const fact of references.values()) {
        retainNativePath(state, fact.capturedPath);
      }
    },
    dispose() {
      for (const root of release()) {
        root.dispose();
      }
    },
    async disposeAsync() {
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
    (/\.(?:node|so(?:\.\d+)*|dylib|dll|exe|bin)$/i.test(source) &&
      (known || !/\.so(?:\.\d+)*$/i.test(source) || !isPluginWasmModule(source, boundary))) ||
    ((stat.mode & 0o111n) !== 0n &&
      path.extname(source) === "" &&
      (known || isPluginNativeExecutable(source, boundary)))
  );
}

export function createPluginNativeAdmission(
  rootDir: string,
  directory: string,
  entryFiles?: readonly string[],
  recovery?: PluginNativeRecovery,
  outputRoot?: string,
) {
  recovery?.retain(getPluginCache());
  const state = nativeAdmissionStateFor();
  const outputRoots = new Set(outputRoot ? [outputRoot] : []);
  for (const root of state.roots) {
    if (root.generationRoot) {
      outputRoots.add(root.generationRoot);
    }
  }
  const entryKey =
    entryFiles?.length === 1
      ? path.resolve(entryFiles[0]!)
      : entryFiles && JSON.stringify(entryFiles.map((file) => path.resolve(file)));
  const key = `${path.resolve(rootDir)}\0${entryKey ?? ""}`;
  const owner = state.owners.get(path.resolve(rootDir));
  const publishAdmission =
    owner && !state.artifactPreservingReadOnly ? getPluginSourceAdmissionPublisher() : undefined;
  const prepared = recovery?.receipt ?? state.receipts.get(key);
  const receiptPrefix = path.resolve(rootDir) + "\0";
  const installedReceipts = owner
    ? [...state.receipts]
        .filter(([receiptKey]) => receiptKey.startsWith(receiptPrefix))
        .map(([, receipt]) => receipt)
    : [];
  const explicitEntries = [owner?.source, owner?.setupSource, ...(entryFiles ?? [])].filter(
    (file): file is string => Boolean(file),
  );
  const outputFilter = (boundary: string) => {
    const retained = retainedPluginGenerationOutputs(
      installedReceipts,
      state.captureStorage.stateDir,
      boundary,
      explicitEntries,
    );
    let size = -1;
    let eligible: string[] = [];
    return (physicalPath: string) => {
      // A native directory may first be allocated while its package is being read.
      if (size !== outputRoots.size) {
        eligible = [...outputRoots].filter((output) => isPathInside(boundary, output));
        size = outputRoots.size;
      }
      return (
        eligible.some((output) => isPathInside(output, physicalPath)) || retained(physicalPath)
      );
    };
  };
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
  const owned = new Map<string, PluginNativeNamespaceFact>(recovery?.namespaces);
  const namespaceById = (id: string) => owned.get(id) ?? state.namespaces.get(id);
  for (const [alias, id] of recovery?.directories ?? []) {
    const namespace = namespaceById(id);
    if (namespace) {
      selected.set(alias, namespace);
    }
  }
  const namespaceFor = (source: string) => {
    if (selected.size === 0) {
      return undefined;
    }
    const resolved = process.platform === "win32" ? undefined : path.resolve(source);
    let best: [string, PluginNativeNamespaceFact] | undefined;
    for (const entry of selected) {
      const [alias] = entry;
      if (best && best[0].length >= alias.length) {
        continue;
      }
      if (resolved !== undefined && !resolved.startsWith(path.resolve(alias))) {
        continue;
      }
      if (isPathInside(alias, source)) {
        best = entry;
      }
    }
    return best;
  };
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
    if (root.generationRoot) {
      // A redirected native parent can also contain genuine package inputs.
      // Exclude only the physical generation vouched for by this allocation.
      outputRoots.add(root.generationRoot);
    }
    state.roots.add(root);
    snapshotOwners.set(root, new Set([state]));
    const { fact, changed } = capturePluginNativeNamespace({
      sourceDirectory,
      boundary,
      managed,
      copyOnly: state.captureStorage.placement === "temporary",
      previous,
      retainedRoot,
      managedRoots: [...state.managedRoots.keys()],
      capturedRoot: root.directory,
      outputRoots: outputFilter,
      inspectionRoots: [...new Set([boundary, ...(owner ? [owner.rootDir] : [])])],
      inspectedFiles: [owner?.source, owner?.setupSource, ...(entryFiles ?? [])].filter(
        (file): file is string => Boolean(file),
      ),
    });
    if (root.redirectedGeneration) {
      fact.redirectedGeneration = root.redirectedGeneration;
    }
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
    for (const [source, fact] of files) {
      state.files.set(source, fact);
      retainNativePath(state, fact.capturedPath);
      retainNativePath(state, path.join(fact.namespace, "content"));
    }
    const used = new Set([...files.values()].map((fact) => fact.namespace));
    for (const id of used) {
      state.namespaces.set(id, namespaceById(id)!);
    }
    const collectedGenerationOutputs = collectedPluginGenerationOutputs(
      state.receipts.get(key),
      state.captureStorage.stateDir,
    );
    const next = updatePluginNativeAdmissionReceipt(
      state,
      key,
      {
        ...finalReceipt,
        nativeArtifacts: Object.fromEntries(files),
        nativeNamespaces: Object.fromEntries([...used].map((id) => [id, namespaceById(id)!])),
      },
      collectedGenerationOutputs,
    );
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
        collectedGenerationOutputs,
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
  const linkHost = (selectedHost: string, verifyOnly = false): void => {
    hostRoot = selectedHost;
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
          if (!present.isSymbolicLink() || !hasErrnoCode(error, "ENOENT")) {
            throw error;
          }
        }
      }
      if (verifyOnly && linkedHost !== hostRoot) {
        throw new Error(`Plugin native host link does not resolve to its prepared host: ${link}`);
      }
      if (present && linkedHost !== hostRoot) {
        const replacement = createNamespace(
          namespace.sourceDirectory,
          namespace.sourceDirectory,
          namespace.managed,
          namespace,
        );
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
    outputFilter,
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
      const resolvedSource = sourceForPrepared(source) ?? source;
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
        const admittedBoundary = tree?.[0] ?? boundary;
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
            return pluginNativeNamespaceIsCurrent(candidate, admittedBoundary, outputFilter);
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
    linkHost(selectedHost: string, verifyOnly?: boolean) {
      assertReference = createPluginNativeReferenceValidator(directory, owner?.pluginId ?? rootDir);
      linkHost(selectedHost, verifyOnly);
      assertReferenceNamespaces(fileReferenceTargets);
      publish();
      pendingTargets.clear();
    },
  };
}
