import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import { isPathInside } from "../infra/path-guards.js";
import { linkPluginGenerationDependency } from "./plugin-generation-file-capture.js";
import {
  capturePluginDependencies,
  createPluginDependencyResolver,
  resolvePluginModulePackageRoot,
} from "./plugin-package-metadata-capture.js";
import { openClawHostRootsMatch } from "./plugin-peer-link.js";
import { collectPluginSafetyInspectedFiles } from "./plugin-safety-inspected-files.js";
import type { PluginNativeNamespaceFact } from "./plugin-source-admission.types.js";
import {
  copyPluginSourceFile,
  hashPluginSourceFile,
  isPluginSourceEntry,
  linkPluginSourceFile,
  pluginSourceIdentityChangedOnlyByCtime,
  pluginSourceStatIdentity,
} from "./plugin-source-file.js";

type NamespaceMember = {
  source: string;
  identity: string;
  stat: fs.BigIntStats;
  boundary: string;
  linkTo?: string;
};
// Membership and source paths stay fixed; admission only updates identities and digests.
const nativeSourceMembers = new WeakMap<PluginNativeNamespaceFact, Map<string, string>>();

/** Keep the namespace object shared by live loans while detaching its published member facts. */
export function writablePluginNativeMember(namespace: PluginNativeNamespaceFact, relative: string) {
  if (Object.isFrozen(namespace.members) && namespace.members[relative] !== undefined) {
    namespace.members = structuredClone(namespace.members);
  }
  return namespace.members[relative];
}

/** Hardlink placement can restamp a captured inode shared with its installed source. */
export function refreshPluginNativeMemberIdentity(
  namespace: PluginNativeNamespaceFact,
  relative: string,
  capturedIdentity: string,
): string {
  const previous = namespace.members[relative]!;
  if (previous.capturedIdentity === capturedIdentity) {
    return previous.sourceIdentity;
  }
  const member = writablePluginNativeMember(namespace, relative)!;
  if (member.sourceIdentity === member.capturedIdentity) {
    member.sourceIdentity = capturedIdentity;
  }
  member.capturedIdentity = capturedIdentity;
  return member.sourceIdentity;
}

export function nativeMemberForSource(namespace: PluginNativeNamespaceFact, source: string) {
  const relative = path.relative(namespace.sourceDirectory, source);
  // A file alias can be visited before its real pathname. The binary's real parent owns
  // its companions; choosing the first alias would change native relative lookup again.
  if (namespace.members[relative]?.source === source) {
    return relative;
  }
  let members = nativeSourceMembers.get(namespace);
  if (!members) {
    members = new Map<string, string>();
    for (const [key, { source: memberSource }] of Object.entries(namespace.members)) {
      if (!members.has(memberSource)) {
        members.set(memberSource, key);
      }
    }
    nativeSourceMembers.set(namespace, members);
  }
  return members.get(source);
}

export const pluginNativeNamespaceDirectory = (fact: PluginNativeNamespaceFact) =>
  fact.referenceRoot ? fact.sourceDirectory : path.join(fact.capturedRoot, "content");
export const pluginNativeNamespaceBoundary = (fact: PluginNativeNamespaceFact) =>
  fact.referenceRoot ?? fact.capturedRoot;
export const pluginNativeNamespaceMemberPath = (
  fact: PluginNativeNamespaceFact,
  relative: string,
) =>
  fact.referenceRoot
    ? fact.members[relative]!.source
    : path.join(fact.capturedRoot, "content", relative);

export const pluginNativeNamespaceMemberRelativePath = (
  fact: PluginNativeNamespaceFact,
  filename: string,
) =>
  fact.referenceRoot
    ? Object.entries(fact.members).find(([, member]) => member.source === filename)![0]
    : path.relative(pluginNativeNamespaceDirectory(fact), filename);

export function capturePluginNativeDirectoryAliases(
  selected: ReadonlyMap<string, PluginNativeNamespaceFact>,
  packageRoots: Readonly<Record<string, string>>,
): Map<string, string> {
  const directories = new Map<string, string>();
  const roots = Object.keys(packageRoots).toSorted((left, right) => right.length - left.length);
  for (const [alias, { capturedRoot }] of selected) {
    const root = roots.find((candidate) => isPathInside(candidate, alias));
    if (root) {
      directories.set(path.join(packageRoots[root]!, path.relative(root, alias)), capturedRoot);
    }
  }
  return directories;
}

/** The installer owns this peer link; a native directory reference must never retarget it. */
export function assertPluginNativeNamespaceHost(
  fact: PluginNativeNamespaceFact,
  hostRoot: string,
  pluginRoot: string,
): void {
  if (!fact.referenceRoot) {
    return;
  }
  const pluginDirectory = fs.realpathSync(pluginRoot);
  // Hoisted native dependencies need not have a host peer. The admitting plugin does,
  // and any host visible from the native directory must agree with that selection.
  for (const directory of new Set([pluginDirectory, fs.realpathSync(fact.sourceDirectory)])) {
    const candidate = createRequire(path.join(directory, "native-host.cjs"))
      .resolve.paths("openclaw")
      ?.map((modules) => path.join(modules, "openclaw"))
      .find((filename) => fs.existsSync(filename));
    const resolvedHost = candidate ? fs.realpathSync(candidate) : undefined;
    if (
      (resolvedHost && openClawHostRootsMatch(resolvedHost, hostRoot)) ||
      (!candidate && directory !== pluginDirectory)
    ) {
      continue;
    }
    throw new Error(
      `Retained native directory ${fact.sourceDirectory} does not resolve the selected OpenClaw host ${hostRoot}: ` +
        (candidate
          ? `${candidate} resolves to ${resolvedHost}`
          : `no OpenClaw peer resolves from ${directory}`) +
        ". Run openclaw doctor --fix with the selected host to repair the installed plugin's OpenClaw peer link, then reload the plugin.",
    );
  }
}

function inspectDirectory(
  directory: string,
  boundary: string,
  outputRoot?: string,
  sourceDependencies = true,
) {
  const members = new Map<string, NamespaceMember>();
  const directories = new Map<string, string>();
  const ancestors = new Set<string>();
  const excludedOutputRoot =
    outputRoot && isPathInside(directory, outputRoot) ? outputRoot : undefined;
  const resolve = createPluginDependencyResolver();
  const visit = (
    filename: string,
    relative: string,
    packageBoundary: string,
    admittedDependency = false,
  ) => {
    const source = fs.realpathSync(filename);
    if (excludedOutputRoot && isPathInside(excludedOutputRoot, source)) {
      return;
    }
    if (!isPathInside(packageBoundary, source)) {
      throw new Error(`Native plugin companion leaves its package: ${filename}`);
    }
    const stat = fs.statSync(source, { bigint: true });
    if (!stat.isDirectory() && !stat.isFile()) {
      throw new Error(`Native plugin companion is not a regular file: ${filename}`);
    }
    const linkTo = stat.isDirectory() ? directories.get(source) : undefined;
    if (sourceDependencies && !admittedDependency && ancestors.has(source)) {
      throw new Error(`Native plugin companions contain a directory cycle: ${filename}`);
    }
    members.set(relative, {
      source,
      identity: pluginSourceStatIdentity(stat),
      stat,
      boundary: packageBoundary,
      ...(linkTo === undefined ? {} : { linkTo }),
    });
    if (stat.isDirectory()) {
      if (linkTo !== undefined) {
        return;
      }
      directories.set(source, relative);
      ancestors.add(source);
      for (const name of fs.readdirSync(source).toSorted()) {
        if (isPluginSourceEntry(name)) {
          visit(path.join(source, name), path.join(relative, name), packageBoundary);
        }
      }
      if (sourceDependencies) {
        const root = relative
          ? source
          : resolvePluginModulePackageRoot(path.join(source, "native-companion.cjs"));
        const manifestFile = path.join(root, "package.json");
        if (isPathInside(packageBoundary, root) && fs.existsSync(manifestFile)) {
          // Use the generation owner's declared dependency selection, each with its own boundary.
          // Only the namespace package and admitted dependencies are selected scopes; other nested
          // manifests resolve what is installed, and Node reports a truly missing import at load.
          capturePluginDependencies({
            root,
            manifestFile,
            incidental: Boolean(relative) && !admittedDependency,
            references: new Map(),
            resolve,
            capture(name, dependency) {
              visit(
                dependency.root,
                path.join(relative, "node_modules", name),
                dependency.root,
                true,
              );
            },
          });
        }
      } else {
        const modules = path.join(source, "node_modules");
        for (const name of fs.existsSync(modules) ? fs.readdirSync(modules).toSorted() : []) {
          const names = name.startsWith("@")
            ? fs
                .readdirSync(path.join(modules, name))
                .toSorted()
                .map((entry) => `${name}/${entry}`)
            : [name];
          for (const dependency of names) {
            if (dependency !== "openclaw" && dependency !== "@openclaw/plugin-sdk") {
              visit(
                path.join(modules, dependency),
                path.join(relative, "node_modules", dependency),
                boundary,
              );
            }
          }
        }
      }
      ancestors.delete(source);
    }
  };
  visit(directory, "", boundary);
  return members;
}

/** Both names and file identities must match: new, removed, and edited companions invalidate reuse. */
export function pluginNativeNamespaceIsCurrent(
  fact: PluginNativeNamespaceFact,
  boundary: string,
  outputRoot?: string,
): boolean {
  const source = inspectDirectory(fact.sourceDirectory, boundary, outputRoot);
  const captured = inspectDirectory(
    pluginNativeNamespaceDirectory(fact),
    pluginNativeNamespaceBoundary(fact),
    fact.referenceRoot ? outputRoot : undefined,
    Boolean(fact.referenceRoot),
  );
  return (
    source.size === Object.keys(fact.members).length &&
    captured.size === source.size &&
    [...source].every(([relative, member]) => {
      const prior = fact.members[relative];
      return (
        prior?.source === member.source &&
        prior.sourceIdentity === member.identity &&
        prior.capturedIdentity === captured.get(relative)?.identity
      );
    })
  );
}

/** A retained namespace is complete before exposing any native pathname from it. */
export function capturePluginNativeNamespace(params: {
  sourceDirectory: string;
  boundary: string;
  capturedRoot: string;
  managed: boolean;
  copyOnly: boolean;
  outputRoot?: string;
  previous?: PluginNativeNamespaceFact;
  inspectionRoots?: readonly string[];
  inspectedFiles?: readonly string[];
  retainedRoot?: string;
  managedRoots?: readonly string[];
}) {
  const { sourceDirectory, boundary, capturedRoot, managed, outputRoot, previous } = params;
  const from = previous ? pluginNativeNamespaceDirectory(previous) : sourceDirectory;
  const fromBoundary = previous ? pluginNativeNamespaceBoundary(previous) : boundary;
  const before = inspectDirectory(
    from,
    fromBoundary,
    previous ? undefined : outputRoot,
    !previous || Boolean(previous.referenceRoot),
  );
  const inspectedEntries = [...before.values()].map((member) => ({
    path: member.source,
    kind: member.stat.isDirectory() ? ("directory" as const) : ("file" as const),
  }));
  for (const root of params.inspectionRoots ?? [boundary]) {
    inspectedEntries.push({ path: root, kind: "directory" });
    for (const name of ["openclaw.plugin.json", "package.json"]) {
      const filename = path.join(root, name);
      if (fs.statSync(filename, { throwIfNoEntry: false })?.isFile()) {
        inspectedEntries.push({ path: filename, kind: "file" });
      }
    }
  }
  const boundaryFiles = previous
    ? new Set<string>()
    : collectPluginSafetyInspectedFiles(inspectedEntries);
  for (const filename of params.inspectedFiles ?? []) {
    if (!previous) {
      boundaryFiles.add(fs.realpathSync(filename));
    }
  }
  const directory = path.join(capturedRoot, "content");
  const linkedSources = new Set<string>();
  const captureDevice = fs.statSync(capturedRoot, { bigint: true }).dev;
  let referenceRoot: string | undefined;
  try {
    for (const [relative, member] of before) {
      const target = path.join(directory, relative);
      if (member.linkTo !== undefined) {
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.symlinkSync(
          path.relative(path.dirname(target), path.join(directory, member.linkTo)),
          target,
          "junction",
        );
      } else if (member.stat.isDirectory()) {
        fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      } else if (
        !params.copyOnly &&
        member.stat.dev === captureDevice &&
        (previous ||
          (managed &&
            (params.managedRoots ?? [boundary]).some((root) =>
              isPathInside(root, member.source),
            ))) &&
        !(previous?.members[relative]?.boundaryChecked ?? boundaryFiles.has(member.source))
      ) {
        if (linkPluginSourceFile(member.source, member.boundary, target)) {
          linkedSources.add(member.source);
        }
      } else {
        copyPluginSourceFile(member.source, member.boundary, target);
      }
    }
  } catch (error) {
    if (
      params.copyOnly ||
      !managed ||
      previous ||
      !params.retainedRoot ||
      [...before.values()].some((member) => !isPathInside(params.retainedRoot!, member.source)) ||
      !["EXDEV", "EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "EMLINK", "ENOSYS"].some((code) =>
        hasErrnoCode(error, code),
      )
    ) {
      throw error;
    }
    fs.rmSync(directory, { recursive: true, force: true });
    linkedSources.clear();
    fs.symlinkSync(sourceDirectory, directory, "junction");
    referenceRoot = params.retainedRoot;
  }
  const content = new Map<string, { contentHash?: string; sizeBytes: number }>();
  for (const [relative, member] of before) {
    if (!member.stat.isFile()) {
      continue;
    }
    if (!previous) {
      content.set(relative, { sizeBytes: Number(member.stat.size) });
      continue;
    }
    const filename = path.join(directory, relative);
    const stat = pluginSourceStatIdentity(fs.statSync(filename, { bigint: true }));
    const digest = hashPluginSourceFile(filename, capturedRoot);
    const prior = previous?.members[relative];
    if (
      !pluginSourceIdentityChangedOnlyByCtime(
        stat,
        pluginSourceStatIdentity(fs.statSync(filename, { bigint: true })),
      ) ||
      (prior && (digest.contentHash !== prior.contentHash || digest.sizeBytes !== prior.sizeBytes))
    ) {
      throw new Error("Native plugin companion changed during admission");
    }
    content.set(relative, digest);
  }
  const after = inspectDirectory(
    from,
    fromBoundary,
    previous ? undefined : outputRoot,
    !previous || Boolean(previous.referenceRoot),
  );
  const captured = inspectDirectory(
    referenceRoot ? sourceDirectory : directory,
    referenceRoot ?? capturedRoot,
    referenceRoot ? outputRoot : undefined,
    Boolean(referenceRoot),
  );
  if (
    before.size !== after.size ||
    captured.size !== before.size ||
    [...before].some(([relative, member]) => {
      const current = after.get(relative);
      if (
        !current ||
        current.source !== member.source ||
        !pluginSourceIdentityChangedOnlyByCtime(member.identity, current.identity)
      ) {
        return true;
      }
      if (!managed && !previous && member.stat.isFile() && current.identity !== member.identity) {
        // A mutable source can preserve size and mtime across an edit. Reconcile
        // ctime-only drift with the copied bytes, not just the newer source stat.
        const copy = captured.get(relative);
        if (!copy) {
          return true;
        }
        const digest = hashPluginSourceFile(copy.source, capturedRoot);
        const sourceDigest = hashPluginSourceFile(member.source, member.boundary);
        const sourceIdentity = pluginSourceStatIdentity(
          fs.statSync(member.source, { bigint: true }),
        );
        const capturedIdentity = pluginSourceStatIdentity(
          fs.statSync(copy.source, { bigint: true }),
        );
        if (
          digest.contentHash !== sourceDigest.contentHash ||
          digest.sizeBytes !== sourceDigest.sizeBytes ||
          !pluginSourceIdentityChangedOnlyByCtime(current.identity, sourceIdentity) ||
          !pluginSourceIdentityChangedOnlyByCtime(copy.identity, capturedIdentity)
        ) {
          return true;
        }
        current.identity = sourceIdentity;
        copy.identity = capturedIdentity;
        content.set(relative, digest);
      }
      return false;
    })
  ) {
    throw new Error("Native plugin directory changed during admission");
  }
  const changed = new Map<string, string>();
  const packageParent = path.dirname(sourceDirectory);
  const scope = path.basename(packageParent);
  const siblingModules = path.join("node_modules", scope.startsWith("@") ? scope : "");
  const fact: PluginNativeNamespaceFact = {
    sourceDirectory,
    capturedRoot,
    managed,
    ...(referenceRoot ? { referenceRoot } : {}),
    members: Object.fromEntries(
      [...after].map(([relative, member]) => {
        // A successful link can share the filesystem's current ctime tick.
        if (
          linkedSources.has(member.source) &&
          member.identity === captured.get(relative)!.identity
        ) {
          changed.set(member.source, member.identity);
        }
        const old = previous && writablePluginNativeMember(previous, relative);
        if (old) {
          old.capturedIdentity = member.identity;
        }
        const source = old?.source ?? member.source;
        if (
          !referenceRoot &&
          member.stat.isDirectory() &&
          path.dirname(relative) === siblingModules &&
          isPluginSourceEntry(path.basename(relative)) &&
          source === path.join(packageParent, path.basename(relative))
        ) {
          linkPluginGenerationDependency(
            path.join(capturedRoot, path.basename(relative)),
            path.join(directory, relative),
          );
        }
        return [
          relative,
          {
            source,
            sourceIdentity: old?.sourceIdentity ?? member.identity,
            capturedIdentity: captured.get(relative)!.identity,
            boundaryChecked: old?.boundaryChecked ?? boundaryFiles.has(member.source),
            ...content.get(relative),
          },
        ];
      }),
    ),
  };
  // A managed inode has both installed and retained names; linking either changes both identities.
  if (previous?.managed) {
    for (const [relative, member] of Object.entries(fact.members)) {
      const current = fs.statSync(member.source, { bigint: true, throwIfNoEntry: false });
      if (
        linkedSources.has(after.get(relative)!.source) &&
        current &&
        current.dev === after.get(relative)!.stat.dev &&
        current.ino === after.get(relative)!.stat.ino &&
        pluginSourceStatIdentity(current) === member.capturedIdentity
      ) {
        member.sourceIdentity = pluginSourceStatIdentity(current);
        previous.members[relative]!.sourceIdentity = member.sourceIdentity;
        changed.set(member.source, member.sourceIdentity);
      }
    }
  }
  return { fact, changed };
}

/** Fill dormant companion digests after the legacy initial receipt has consumed native bytes. */
export function finishPluginNativeNamespace(fact: PluginNativeNamespaceFact): void {
  for (const [relative, indexed] of Object.entries(fact.members)) {
    if (indexed.sizeBytes === undefined || indexed.contentHash) {
      continue;
    }
    const filename = pluginNativeNamespaceMemberPath(fact, relative);
    const content = hashPluginSourceFile(filename, pluginNativeNamespaceBoundary(fact));
    const identity = pluginSourceStatIdentity(fs.statSync(filename, { bigint: true }));
    // The first read can stamp a security-software extended attribute. Retain
    // the observed identity with the digest so later reuse sees the admitted file.
    if (
      content.sizeBytes !== indexed.sizeBytes ||
      !pluginSourceIdentityChangedOnlyByCtime(indexed.capturedIdentity, identity)
    ) {
      throw new Error("Native plugin companion changed before admission completed");
    }
    const member = writablePluginNativeMember(fact, relative)!;
    if (member.sourceIdentity === member.capturedIdentity) {
      member.sourceIdentity = identity;
    }
    member.capturedIdentity = identity;
    member.contentHash = content.contentHash;
  }
}
