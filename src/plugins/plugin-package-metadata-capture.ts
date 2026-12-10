import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isPathInside } from "../infra/path-guards.js";
import { createSqliteLifecycleAggregateError } from "../infra/sqlite-lifecycle-errors.js";
import { escapeRegExp } from "../shared/regexp.js";
import {
  acquirePluginSource,
  createPluginSourceValidationError,
  markPluginSourceAcquisitionError,
} from "./plugin-instance-error.js";
import { pluginSourceCaptureDirectory } from "./plugin-source-capture-context.js";
import {
  retainLoadedPluginSourceCapture,
  retainPluginSourceCaptureInstance,
} from "./plugin-source-capture-directory.js";
import {
  mkdtempPluginCaptureSync,
  PLUGIN_SOURCE_CAPTURE_PREFIX,
} from "./plugin-source-capture-path.js";
import { createPluginSourceCaptureState } from "./plugin-source-capture-state.js";
import { isPluginSourceEntry } from "./plugin-source-file.js";

export type PluginDependencyResolution = { root: string; lookupDirectory: string };

const readPackageManifest = (filename: string, originalSource = false) => {
  const bytes = acquirePluginSource(() => fs.readFileSync(filename, "utf8"), originalSource);
  return acquirePluginSource(() => JSON.parse(bytes));
};

export function createPluginDependencyResolver(lookupBoundary?: {
  root: string;
  onUnresolvable: (name: string, importer: string) => void;
}) {
  const roots = new Map<string, PluginDependencyResolution | undefined>();
  return (name: string, importer: string): PluginDependencyResolution | undefined => {
    const key = `${path.dirname(importer)}\0${name}`;
    if (roots.has(key)) {
      return roots.get(key);
    }
    // Keep the lookup name: npm aliases can differ from the target package's name.
    for (const nodeModules of createRequire(importer).resolve.paths(`${name}/`) ?? []) {
      const candidate = path.join(nodeModules, name);
      if (fs.existsSync(path.join(candidate, "package.json"))) {
        if (
          lookupBoundary &&
          isPathInside(lookupBoundary.root, importer) &&
          !isPathInside(lookupBoundary.root, nodeModules)
        ) {
          const manifestFile = path.join(resolvePluginModulePackageRoot(importer), "package.json");
          const manifest = fs.existsSync(manifestFile)
            ? asOptionalRecord(readPackageManifest(manifestFile, true))
            : undefined;
          // Node walks ancestor node_modules up to the filesystem root. An undeclared
          // optional lookup must not acquire unrelated ancestor code for a rehearsal.
          // Declared packages and links inside the copy retain containment validation.
          if (!pluginDependencyNames(manifest).has(name)) {
            lookupBoundary.onUnresolvable(name, importer);
            roots.set(key, undefined);
            return undefined;
          }
        }
        const resolved = {
          root: acquirePluginSource(() => fs.realpathSync(candidate)),
          lookupDirectory: path.dirname(nodeModules),
        };
        roots.set(key, resolved);
        return resolved;
      }
    }
    roots.set(key, undefined);
    return undefined;
  };
}

/** Prepare each importer's package lookup once; Node still selects its export target. */
export function createPluginDependencyLookup(
  importer: string,
  manifest: Record<string, unknown> | undefined,
  resolve: ReturnType<typeof createPluginDependencyResolver>,
  capture: (name: string, dependency: PluginDependencyResolution) => void,
) {
  const prepared = new Map<string, boolean>();
  return (specifier: string): boolean | "package-map" | undefined => {
    if (
      !specifier ||
      specifier.startsWith(".") ||
      path.isAbsolute(specifier) ||
      URL.canParse(specifier) ||
      isBuiltin(specifier)
    ) {
      return undefined;
    }
    const name = packageName(specifier);
    if (name === "openclaw" || name === "@openclaw/plugin-sdk") {
      return undefined;
    }
    if (specifier.startsWith("#") || (manifest?.exports != null && manifest.name === name)) {
      return "package-map";
    }
    if (prepared.has(name)) {
      return prepared.get(name);
    }
    const dependency = resolve(name, importer);
    if (dependency) {
      capture(name, dependency);
    }
    prepared.set(name, dependency !== undefined);
    return dependency !== undefined;
  };
}

function pluginDependencyNames(manifest: Record<string, unknown> | undefined): Set<string> {
  return new Set([
    ...Object.keys(manifest?.dependencies ?? {}),
    ...Object.keys(manifest?.optionalDependencies ?? {}),
    ...Object.keys(manifest?.peerDependencies ?? {}),
  ]);
}

type PluginNativeDependencyScope = { prepareDependencies?: () => void };

export type PluginModuleCapture = {
  staticImports?: ReadonlySet<string>;
  isNativeImportPattern: (specifier: string) => boolean;
  isRequireReference: (specifier: string) => boolean;
  prepareDependency: ReturnType<typeof createPluginDependencyLookup>;
  nativeScope: PluginNativeDependencyScope;
  capture: (
    specifier: string,
    conditions: readonly string[],
  ) => { target: URL } | { retryNative: true } | undefined;
};

/** Native resolvers need declared package lookups before they can resolve a deferred import. */
export function createPluginNativeDependencyScopes(
  resolve: ReturnType<typeof createPluginDependencyResolver>,
  capture: (name: string, dependency: PluginDependencyResolution) => void,
) {
  const scopes = new Map<string, PluginNativeDependencyScope>();
  return (source: string, manifest: Record<string, unknown> | undefined) => {
    const key = path.dirname(source);
    let scope = scopes.get(key);
    if (!scope) {
      const dependencies = [...pluginDependencyNames(manifest)].filter(
        (name) => name !== "openclaw" && name !== "@openclaw/plugin-sdk",
      );
      scope = {
        prepareDependencies: dependencies.length
          ? () => {
              for (const name of dependencies) {
                const dependency = resolve(name, source);
                if (dependency) {
                  capture(name, dependency);
                }
              }
            }
          : undefined,
      };
      scopes.set(key, scope);
    }
    return scope;
  };
}

type PluginDependencyPlan = {
  manifest: Record<string, unknown>;
  names: readonly string[];
};

function createPluginDependencyPlan(manifest: Record<string, unknown>): PluginDependencyPlan {
  return { manifest, names: [...pluginDependencyNames(manifest)].toSorted() };
}

export function capturePluginDependencies(params: {
  root: string;
  manifestFile?: string;
  plan?: PluginDependencyPlan;
  /** Nested manifests nobody selected (benchmarks, examples) keep their declarations optional. */
  incidental?: boolean;
  references: ReadonlyMap<string, ReadonlySet<string>>;
  resolve: ReturnType<typeof createPluginDependencyResolver>;
  capture: (name: string, dependency: PluginDependencyResolution) => void;
}) {
  // Native namespace inspection supplies a fresh file; immutable captures supply their owner plan.
  const plan =
    params.plan ??
    (params.manifestFile
      ? createPluginDependencyPlan(readPackageManifest(params.manifestFile, true))
      : undefined);
  const manifest = plan?.manifest;
  const dependencies = [
    ...(plan?.names ?? []).map((name) => ({
      name,
      importer: path.join(params.root, "package.json"),
    })),
    ...[...params.references].flatMap(([importer, names]) =>
      [...names].toSorted().map((name) => ({ name, importer })),
    ),
  ];
  for (const { name, importer } of dependencies) {
    // The SDK keeps host identity; declared names otherwise use package lookup, including builtins.
    if (name === "openclaw" || name === "@openclaw/plugin-sdk") {
      continue;
    }
    const dependency = params.resolve(name, importer);
    if (!dependency) {
      if (
        !plan ||
        params.incidental ||
        name in (asOptionalRecord(manifest?.optionalDependencies) ?? {}) ||
        name in (asOptionalRecord(manifest?.peerDependencies) ?? {})
      ) {
        continue;
      }
      throw markPluginSourceAcquisitionError(
        new Error(
          `Plugin dependency ${name} is missing from ${params.root}; install its dependencies and reload.`,
        ),
      );
    }
    params.capture(name, dependency);
  }
}

export function resolvePluginModulePackageRoot(filename: string): string {
  let directory = path.dirname(filename);
  while (path.basename(directory) !== "node_modules") {
    if (fs.existsSync(path.join(directory, "package.json"))) {
      return directory;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }
  return path.dirname(filename);
}

export const packageName = (specifier: string) =>
  specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0]!;
export const importTargetNames = (value: unknown): string[] => {
  return [...pluginPackageTargets(value)]
    .filter(
      (target) =>
        target &&
        !target.startsWith(".") &&
        !target.startsWith("#") &&
        !path.isAbsolute(target) &&
        !isBuiltin(target),
    )
    .map(packageName);
};

/** Capture declared targets; native loading owns conditions and subpath selection. */
function* pluginPackageTargets(value: unknown): Generator<string> {
  if (typeof value === "string") {
    yield value;
  } else if (value && typeof value === "object") {
    for (const target of Object.values(value)) {
      yield* pluginPackageTargets(target);
    }
  }
}

type PluginPackageCaptureState = "metadata" | "entry" | "body" | { error: unknown };
export type PluginPackageCapture = {
  /** Absolute normalized root captured by the artifact producer. */
  readonly capturedRoot: string;
  sourceRoot: string;
  state: PluginPackageCaptureState;
  materialize(entry?: string): void;
  captureTarget(filename: string): void;
};

export const isPluginPackageFile = (root: string, file: string) =>
  isPathInside(root, file) && !path.relative(root, file).split(path.sep).includes("node_modules");

function isCapturedPathInside(root: string, file: string): boolean {
  return process.platform === "win32"
    ? isPathInside(root, file)
    : file === root ||
        (file.startsWith(root) && (root.endsWith("/") || file.charCodeAt(root.length) === 47));
}

// Windows containment folds case, so lookup roots do too.
const capturedLookupKey = (filename: string) =>
  process.platform === "win32" ? filename.toLowerCase() : filename;

type PluginCapturedLookupRoot<Owner> = { owner: Owner; root: string; order: number };

export type PluginCapturedPackages<Owner extends PluginPackageCapture = PluginPackageCapture> = {
  readonly size: number;
  get(sourceRoot: string): Owner | undefined;
  add(sourceRoot: string, owner: Owner): void;
  /** A dependency link resolves to its package instead of the enclosing one. */
  link(sourceRoot: string, root: string): void;
  /** Retain the matched lookup root; dependency links need their own source-relative mapping. */
  find(filename: string): { owner: Owner; root: string } | undefined;
  clear(): void;
};

/** One artifact's captured packages; every lookup root names its owner directly. */
export function createPluginCapturedPackages<Owner extends PluginPackageCapture>(
  directory: string,
): PluginCapturedPackages<Owner> {
  const packages = new Map<string, { owner: Owner; order: number }>();
  const roots = new Map<string, PluginCapturedLookupRoot<Owner>>();
  const claim = (root: string, entry: { owner: Owner; order: number }) => {
    const key = capturedLookupKey(root);
    const current = roots.get(key);
    // The first captured package keeps a shared root.
    if (!current || entry.order < current.order) {
      roots.set(key, { ...entry, root });
    }
  };
  return {
    get size() {
      return packages.size;
    },
    get: (sourceRoot: string) => packages.get(sourceRoot)?.owner,
    add(sourceRoot: string, owner: Owner) {
      const entry = { owner, order: packages.size };
      packages.set(sourceRoot, entry);
      claim(owner.capturedRoot, entry);
    },
    link(sourceRoot: string, root: string) {
      claim(root, packages.get(sourceRoot)!);
    },
    find(filename) {
      // The artifact producer normalizes its directory, captured roots, and dependency links.
      const file = path.resolve(filename);
      if (!isCapturedPathInside(directory, file)) {
        return undefined;
      }
      // Only ancestors up to the nearest node_modules directory can own the file.
      let match: PluginCapturedLookupRoot<Owner> | undefined;
      for (let current = file; ;) {
        const candidate = roots.get(capturedLookupKey(current));
        if (candidate && (!match || candidate.order < match.order)) {
          match = candidate;
        }
        const parent = path.dirname(current);
        if (parent === current || path.basename(current) === "node_modules") {
          break;
        }
        current = parent;
      }
      return match && { owner: match.owner, root: match.root };
    },
    clear() {
      packages.clear();
      roots.clear();
    },
  };
}

/** Captured metadata and declared target preparation share the artifact lifetime. */
export function createPluginPackageMetadataCapture(params: {
  retainedManifest?: (filename: string) => Record<string, unknown> | null | undefined;
  sourceForCaptured: (filename: string) => string | undefined;
  isRetainedReference?: (source: string, real: string) => boolean;
  resolveSource?: (source: string) => { path: string; boundary: string } | undefined;
  packageForFile: (filename: string) =>
    | {
        sourceRoot: string;
        state: PluginPackageCaptureState;
        captureTarget(filename: string): void;
      }
    | undefined;
}) {
  const metadataScopes = new Map<
    string,
    {
      manifest?: Record<string, unknown> | null;
      dependencyPlan?: PluginDependencyPlan;
      prepareAliases(manifest: Record<string, unknown>): void;
    }
  >();
  const getManifest = (metadata: string) => {
    const scope = metadataScopes.get(metadata)!;
    if (scope.manifest === undefined) {
      scope.manifest = asOptionalRecord(readPackageManifest(metadata)) ?? {};
    }
    return scope.manifest ?? {};
  };
  const inspectOptionalMetadata = (metadata: string) => {
    const scope = metadataScopes.get(metadata)!;
    if (scope.manifest === undefined) {
      try {
        scope.manifest = asOptionalRecord(readPackageManifest(metadata)) ?? null;
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          throw error;
        }
        // Unselected malformed bytes remain for native validation if their alias is selected.
        scope.manifest = null;
      }
    }
    return scope;
  };
  const pendingScopes = new Set<string>();
  const prepareNativeScopes = () => {
    for (const metadata of pendingScopes) {
      pendingScopes.delete(metadata);
      const scope = inspectOptionalMetadata(metadata);
      const manifest = scope.manifest;
      const owner = params.packageForFile(metadata);
      if (!manifest || !owner) {
        continue;
      }
      scope.prepareAliases(manifest);
      // Whole package captures already contain every local target, including nested scopes.
      if (owner.state === "body") {
        continue;
      }
      const sourceMetadata = params.sourceForCaptured(metadata)!;
      const packageExports = manifest.exports;
      const exportMap =
        packageExports &&
        typeof packageExports === "object" &&
        !Array.isArray(packageExports) &&
        Object.keys(packageExports).some((key) => key.startsWith("."))
          ? (asOptionalRecord(packageExports) ?? {})
          : { ".": packageExports };
      const declarations = [
        ...Object.entries(asOptionalRecord(manifest.imports) ?? {}),
        ...Object.entries(exportMap),
      ];
      for (const [key, value] of declarations) {
        for (const target of pluginPackageTargets(value)) {
          const boundary = owner.sourceRoot;
          const wildcard = key.includes("*");
          const { isRetainedReference, resolveSource } = params;
          // Package '*' substitutes one subpath everywhere; only its fixed prefix is walked.
          if (!target.startsWith("./")) {
            continue;
          }
          const marker = randomUUID();
          let filename: string;
          try {
            filename = fileURLToPath(
              new URL(
                wildcard ? target.replaceAll("*", marker) : target,
                pathToFileURL(sourceMetadata),
              ),
            );
          } catch {
            // Native selection owns invalid URL/target errors; unused branches remain inert.
            continue;
          }
          if (!isPathInside(boundary, filename)) {
            continue;
          }
          const parts = filename.split(marker);
          const matcher =
            parts.length > 1
              ? new RegExp(
                  `^${escapeRegExp(parts[0]!)}([\\s\\S]*)${parts.slice(1).map(escapeRegExp).join("\\1")}$`,
                  "i",
                )
              : undefined;
          const ancestors = new Set<string>();
          const visit = (source: string) => {
            if (
              path
                .relative(boundary, source)
                .split(path.sep)
                .some((name) => name === ".git" || name === "node_modules")
            ) {
              return;
            }
            const prepared = resolveSource?.(source);
            const input = prepared?.path ?? source;
            const stat = acquirePluginSource(
              () => fs.statSync(input, { throwIfNoEntry: false }),
              !prepared,
            );
            if (!stat) {
              return;
            }
            const real = acquirePluginSource(() => fs.realpathSync(input), !prepared);
            if (
              !isPathInside(prepared?.boundary ?? boundary, real) &&
              !(stat.isFile() && isRetainedReference?.(source, real))
            ) {
              return;
            }
            if (stat.isDirectory()) {
              if (!matcher) {
                return;
              }
              if (ancestors.has(real)) {
                throw createPluginSourceValidationError(
                  `Plugin source contains a directory cycle: ${source}`,
                  !prepared,
                );
              }
              ancestors.add(real);
              for (const name of acquirePluginSource(() => fs.readdirSync(input), !prepared)
                .filter(isPluginSourceEntry)
                .toSorted()) {
                visit(path.join(source, name));
              }
              ancestors.delete(real);
            } else if (stat.isFile()) {
              if (!matcher || matcher.test(source)) {
                owner.captureTarget(
                  path.join(
                    path.dirname(metadata),
                    path.relative(path.dirname(sourceMetadata), source),
                  ),
                );
              }
            }
          };
          visit(matcher ? path.dirname(parts[0]! + "_") : filename);
        }
      }
    }
  };

  return {
    capturePackage(
      root: string,
      destination: string,
      copy: (source: string, target: string) => void,
    ) {
      const { isRetainedReference, resolveSource } = params;
      const manifest = path.join(destination, "package.json");
      copy(path.join(root, "package.json"), manifest);
      const data = inspectOptionalMetadata(manifest).manifest;
      if (data && data.exports == null) {
        // Node's legacy package entry search is finite; raw entry bytes let native selection
        // succeed before the chosen owner's remaining body is materialized for execution.
        const main = typeof data.main === "string" && data.main ? data.main : undefined;
        const bases =
          main === undefined ? ["./index"] : [`./${main}`, `./${main}/index`, "./index"];
        const candidates = [
          ...(main === undefined ? [] : [main]),
          ...bases.flatMap((base) =>
            [".js", ".json", ".node"].map((extension) => base + extension),
          ),
        ];
        for (const candidate of candidates) {
          const url = new URL(candidate, pathToFileURL(path.join(root, "package.json")));
          if (url.protocol !== "file:") {
            continue;
          }
          const filename = fileURLToPath(url);
          const prepared = resolveSource?.(filename);
          const input = prepared?.path ?? filename;
          const insideRoot = isPathInside(root, filename);
          if (
            insideRoot &&
            acquirePluginSource(
              () => fs.statSync(input, { throwIfNoEntry: false }),
              !prepared,
            )?.isFile()
          ) {
            const real = acquirePluginSource(() => fs.realpathSync(input), !prepared);
            if (
              !isPathInside(prepared?.boundary ?? root, real) &&
              !isRetainedReference?.(filename, real)
            ) {
              continue;
            }
            copy(filename, path.join(destination, path.relative(root, filename)));
            break;
          }
        }
      }
    },
    record(metadata: string, prepareAliases: (manifest: Record<string, unknown>) => void) {
      if (metadataScopes.has(metadata)) {
        return;
      }
      let aliasesPrepared = false;
      metadataScopes.set(metadata, {
        manifest: params.retainedManifest?.(metadata),
        prepareAliases(manifest) {
          if (!aliasesPrepared) {
            prepareAliases(manifest);
            aliasesPrepared = true;
          }
        },
      });
      pendingScopes.add(metadata);
    },
    snapshot(directory: string): ReadonlyMap<string, Record<string, unknown> | null> {
      const manifests = new Map<string, Record<string, unknown> | null>();
      for (const [filename, scope] of metadataScopes) {
        if (scope.manifest !== undefined) {
          manifests.set(path.relative(directory, filename), scope.manifest);
        }
      }
      return manifests;
    },
    dependencyPlan(metadata: string): PluginDependencyPlan {
      const scope = metadataScopes.get(metadata)!;
      return (scope.dependencyPlan ??= createPluginDependencyPlan(getManifest(metadata)));
    },
    get pending() {
      return pendingScopes.size > 0;
    },
    prepare(scope?: PluginNativeDependencyScope) {
      // Bun invokes resolution hooks only after a package target exists.
      if (scope?.prepareDependencies) {
        scope.prepareDependencies();
        delete scope.prepareDependencies;
      }
      prepareNativeScopes();
    },
    createScope({
      root,
      destination,
      boundary,
      copy,
      hasSource,
    }: {
      root: string;
      destination: string;
      boundary: string;
      copy: (source: string, target: string) => void;
      hasSource: (source: string) => boolean;
    }) {
      type PackageScope = {
        source: string;
        manifest: Record<string, unknown>;
        aliases: Set<string>;
      };
      const capturedScopes = new Map<string, (() => PackageScope) | undefined>();
      const captureScopeMetadata = (scopeDirectory: string): (() => PackageScope) | undefined => {
        if (capturedScopes.has(scopeDirectory)) {
          return capturedScopes.get(scopeDirectory);
        }
        let scope: (() => PackageScope) | undefined;
        const source = path.join(scopeDirectory, "package.json");
        if (hasSource(source) || fs.existsSync(params.resolveSource?.(source)?.path ?? source)) {
          const target = path.join(destination, path.relative(root, source));
          copy(source, target);
          let parsed: PackageScope | undefined;
          scope = () => {
            if (!parsed) {
              const metadata = metadataScopes.get(target)!;
              const data = getManifest(target);
              metadata.prepareAliases(data);
              parsed = {
                source,
                manifest: data,
                aliases: new Set(importTargetNames(data.imports)),
              };
            }
            return parsed;
          };
        } else if (
          scopeDirectory !== boundary &&
          isPathInside(boundary, path.dirname(scopeDirectory))
        ) {
          scope = captureScopeMetadata(path.dirname(scopeDirectory));
        }
        capturedScopes.set(scopeDirectory, scope);
        return scope;
      };
      return {
        captureMetadata: captureScopeMetadata,
        resolve: (scopeDirectory: string) => captureScopeMetadata(scopeDirectory)?.(),
      };
    },
    clear() {
      metadataScopes.clear();
      pendingScopes.clear();
    },
  };
}

/** A compute worker's parent reclaims this scratch directory after confirmed exit. */
export function withPluginSourceCaptureDirectory<T>(
  directory: string,
  run: () => T,
  managedRoot?: string,
): T {
  return pluginSourceCaptureDirectory.run({ directory, managedRoot }, run);
}

/** Admissions and failed-input receipts belong to one source acquisition lifetime. */
export function createPluginSourceCapture() {
  const override = pluginSourceCaptureDirectory.getStore();
  const instance = override === undefined ? retainPluginSourceCaptureInstance() : undefined;
  let created: string | undefined;
  let directory: string;
  try {
    created =
      override !== undefined
        ? mkdtempPluginCaptureSync(path.join(override.directory, PLUGIN_SOURCE_CAPTURE_PREFIX))
        : instance!.createDirectory();
    // Copies admit only targets already in native spelling (Windows 8.3 names expanded).
    directory = fs.realpathSync.native(created);
    fs.chmodSync(directory, 0o700);
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    try {
      if (created) {
        fs.rmSync(created, { recursive: true, force: true });
      }
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
    try {
      instance?.release();
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
    if (cleanupErrors.length > 0) {
      throw createSqliteLifecycleAggregateError(
        [error, ...cleanupErrors],
        "Plugin source capture setup and cleanup failed",
        error,
      );
    }
    throw error;
  }
  return createPluginSourceCaptureState({
    directory,
    outputRoot: override?.managedRoot ?? instance?.managedRoot,
    dispose() {
      if (!retainLoadedPluginSourceCapture(directory)) {
        fs.rmSync(directory, { recursive: true, force: true });
      }
      instance?.release();
    },
    async disposeAsync() {
      if (!retainLoadedPluginSourceCapture(directory)) {
        await fsPromises.rm(directory, { recursive: true, force: true });
      }
      await instance?.releaseAsync();
    },
  });
}
