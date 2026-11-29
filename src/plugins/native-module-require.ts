import fs from "node:fs";
import Module, { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hasErrnoCode } from "../infra/errno.js";
import { isPathInside } from "../infra/path-guards.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { escapeRegExp } from "../shared/regexp.js";
import { PLUGIN_SOURCE_CAPTURE_PREFIX } from "./plugin-source-capture-path.js";

/** Bun's native plugin resolver remains the owner even when Node hooks are available. */
export function useNodeModuleHooks(): boolean {
  return !process.versions.bun;
}

// Resolution and Jiti must accept the same source family, including typed JSX variants.
export const PLUGIN_SOURCE_MODULE_EXTENSIONS: readonly string[] = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".mtsx",
  ".ctsx",
];

export function isPluginSourceModulePath(modulePath: string): boolean {
  return PLUGIN_SOURCE_MODULE_EXTENSIONS.includes(path.extname(modulePath).toLowerCase());
}

// Failed ESM jobs survive require-cache eviction. Preserve an observed terminal error
// if a retry hits that job, rather than transforming its rejected graph through Jiti.
const nativeModuleLoadFailures = new Map<string, unknown>();
export type ResolveFilename = (
  request: string,
  parent: NodeJS.Module | undefined,
  isMain: boolean,
  options?: { paths?: string[] },
) => string;
const moduleWithResolver = Module as typeof Module & {
  _resolveFilename?: ResolveFilename;
};

type CapturedModuleBinding = {
  resolve: (request: string, parent: string, resolve: () => string) => string | undefined;
  prepare: (request: string, parent: string, kind?: BunPluginImportKind) => string | undefined;
  load?: (request: string) => { contents: string; loader: "js" } | undefined;
};
type BunPluginImportKind =
  | "import-statement"
  | "require-call"
  | "require-resolve"
  | "dynamic-import"
  | "import-rule"
  | "url-token"
  | "internal"
  | "entry-point-run"
  | "entry-point-build";
export type BunPluginRuntime = {
  main: string;
  resolveSync?: (specifier: string, parent: string) => string;
  Transpiler: new (options: {
    loader: "jsx" | "tsx";
    tsconfig: {
      compilerOptions: {
        jsx: "react";
        jsxFactory: string;
        jsxFragmentFactory: string;
      };
    };
  }) => { transformSync(source: string): string };
  plugin(options: {
    name: string;
    setup(builder: {
      onResolve(
        options: { filter: RegExp; namespace: "file" },
        callback: (args: {
          path: string;
          importer: string;
          kind?: BunPluginImportKind;
        }) => { path: string; namespace: string } | undefined,
      ): void;
      onLoad(
        options: { filter: RegExp; namespace: "file" },
        callback: (args: { path: string }) => { contents: string; loader: "js" | "jsx" | "tsx" },
      ): void;
    }): void;
  }): void;
};

const bunRuntimeOnResolveProbe = resolveGlobalSingleton(
  Symbol.for("openclaw.bunRuntimeOnResolveProbe"),
  () => ({ tested: false, supported: false }),
);

/** Whether Bun can redirect runtime-computed specifiers through public onResolve hooks. */
export function supportsBunRuntimeOnResolveTargets(): boolean {
  if (bunRuntimeOnResolveProbe.tested) {
    return bunRuntimeOnResolveProbe.supported;
  }
  bunRuntimeOnResolveProbe.tested = true;
  const bun = (globalThis as typeof globalThis & { Bun?: BunPluginRuntime }).Bun;
  if (!bun?.resolveSync) {
    return false;
  }
  const specifier = "openclaw-bun-runtime-onresolve-probe";
  const target = fileURLToPath(import.meta.url);
  let seen = false;
  try {
    bun.plugin({
      name: specifier,
      setup(builder) {
        builder.onResolve(
          { filter: /^openclaw-bun-runtime-onresolve-probe$/u, namespace: "file" },
          () => {
            seen = true;
            return { path: target, namespace: "file" };
          },
        );
      },
    });
    bunRuntimeOnResolveProbe.supported =
      bun.resolveSync(specifier, path.dirname(target)) === target && seen;
  } catch {
    bunRuntimeOnResolveProbe.supported = false;
  }
  return bunRuntimeOnResolveProbe.supported;
}

const capturedModuleResolvers = resolveGlobalSingleton(
  Symbol.for("openclaw.capturedModuleResolvers"),
  () => ({
    installed: false,
    loaderInstalled: false,
    resolving: false,
    owners: new Set<CapturedModuleBinding>(),
  }),
);

function resolveCapturedPluginModule<T>(
  resolve: (owner: CapturedModuleBinding) => T | undefined,
): T | undefined {
  if (capturedModuleResolvers.resolving) {
    return undefined;
  }
  capturedModuleResolvers.resolving = true;
  try {
    for (const owner of capturedModuleResolvers.owners) {
      const target = resolve(owner);
      if (target) {
        return target;
      }
    }
  } finally {
    capturedModuleResolvers.resolving = false;
  }
  return undefined;
}

function installCapturedPluginModuleResolver(bun: BunPluginRuntime | undefined): void {
  if (bun) {
    bun.plugin({
      name: "openclaw-plugin-source-capture",
      setup(builder) {
        // Compiled Bun refuses hooks whose filter includes its immutable entrypoint.
        const filter = new RegExp(`^(?!${escapeRegExp(bun.main)}(?![\\s\\S]))`);
        builder.onResolve({ filter, namespace: "file" }, ({ path: request, importer, kind }) => {
          const target = resolveCapturedPluginModule((owner) =>
            owner.prepare(request, importer, kind),
          );
          // Package selection stays native; owners redirect only captured physical source paths.
          return target ? { path: target, namespace: "file" } : undefined;
        });
      },
    });
    return;
  }

  const previous = moduleWithResolver["_resolveFilename"]!;
  moduleWithResolver["_resolveFilename"] = (request, parent, isMain, options) => {
    const filename = parent?.filename;
    const target = filename
      ? resolveCapturedPluginModule((owner) =>
          owner.resolve(request, filename, () => previous(request, parent, isMain, options)),
        )
      : undefined;
    return target ?? previous(request, parent, isMain, options);
  };
}

function installCapturedPluginModuleLoader(bun: BunPluginRuntime): void {
  bun.plugin({
    name: "openclaw-plugin-source-jsx",
    setup(builder) {
      builder.onLoad(
        {
          filter: new RegExp(
            `${PLUGIN_SOURCE_CAPTURE_PREFIX}[^/\\\\]+[/\\\\].*\\.[cm]?[jt]sx$`,
            "u",
          ),
          namespace: "file",
        },
        ({ path: modulePath }) =>
          resolveCapturedPluginModule((owner) => owner.load?.(modulePath)) ?? {
            contents: fs.readFileSync(modulePath, "utf8"),
            loader: modulePath.toLowerCase().endsWith(".jsx") ? "jsx" : "tsx",
          },
      );
    },
  });
}

/** Captured parents retain their resolver while their instance's consumers drain. */
export function registerCapturedPluginModuleResolver(binding: CapturedModuleBinding): () => void {
  // SAFETY: Bun supplies this synchronous public API; Node leaves the optional global absent.
  const bun = (globalThis as typeof globalThis & { Bun?: BunPluginRuntime }).Bun;
  if (!capturedModuleResolvers.installed) {
    installCapturedPluginModuleResolver(bun);
    capturedModuleResolvers.installed = true;
  }
  if (binding.load && bun && !capturedModuleResolvers.loaderInstalled) {
    installCapturedPluginModuleLoader(bun);
    capturedModuleResolvers.loaderInstalled = true;
  }
  capturedModuleResolvers.owners.add(binding);
  return () => {
    capturedModuleResolvers.owners.delete(binding);
  };
}

/** True for file extensions Node can load through the native JS module loader. */
export function isJavaScriptModulePath(modulePath: string): boolean {
  return [".js", ".mjs", ".cjs"].includes(path.extname(modulePath).toLowerCase());
}

export function resolvePluginLoaderTryNative(
  modulePath: string,
  options?: {
    preferBuiltDist?: boolean;
  },
): boolean {
  const nativeExtension = [".js", ".mjs", ".cjs", ".json"].includes(
    path.extname(modulePath).trim().toLowerCase(),
  );
  if (modulePath.replace(/\\/g, "/").includes("/dist/extensions/")) {
    return nativeExtension;
  }
  return (
    nativeExtension ||
    (options?.preferBuiltDist === true && modulePath.includes(`${path.sep}dist${path.sep}`))
  );
}

function isMissingTargetModuleError(
  error: { code?: unknown; message?: unknown },
  modulePath: string,
): boolean {
  if (error.code !== "MODULE_NOT_FOUND" || typeof error.message !== "string") {
    return false;
  }
  const firstLine = error.message.split("\n", 1)[0] ?? "";
  return firstLine.includes(`'${modulePath}'`) || firstLine.includes(`"${modulePath}"`);
}

function isSourceTransformFallbackError(error: unknown, modulePath: string): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return false;
  }
  const code = error.code;
  return (
    code === "ERR_REQUIRE_ESM" ||
    code === "ERR_REQUIRE_ASYNC_MODULE" ||
    code === "ERR_REQUIRE_ESM_RACE_CONDITION" ||
    code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" ||
    code === "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING" ||
    code === "ERR_UNKNOWN_FILE_EXTENSION" ||
    isMissingTargetModuleError(error, modulePath)
  );
}

/** Attempts native require before falling back to source transform paths. */
export function tryNativeRequireJavaScriptModule(
  moduleSpecifier: string,
  options: Parameters<typeof tryNativeRequireModule>[1] = {},
): { ok: true; moduleExport: unknown } | { ok: false } {
  const modulePath = toNativeRequirePath(moduleSpecifier);
  const bunNativeSource = Boolean(process.versions.bun) && isPluginSourceModulePath(modulePath);
  if (!isJavaScriptModulePath(modulePath) && !bunNativeSource) {
    return { ok: false };
  }
  return tryNativeRequireModule(moduleSpecifier, options);
}

/** Loads prepared host aliases, including source SDK paths supported by the runtime. */
export function tryNativeRequireModule(
  moduleSpecifier: string,
  options: {
    aliasMap?:
      | Record<string, string>
      | ((specifier: string, parent?: string) => string | undefined);
    fallbackOnMissingDependency?: boolean;
    hostRoot?: string;
  } = {},
): { ok: true; moduleExport: unknown } | { ok: false } {
  const modulePath = toNativeRequirePath(moduleSpecifier);
  // A process-wide require retains evicted graphs through its parent's children.
  // Keep that parent scoped to this load so retired graphs can be collected.
  const require = createRequire(import.meta.url);
  if (
    isPluginSourceModulePath(modulePath) &&
    !process.features.typescript &&
    typeof require.extensions?.[path.extname(modulePath)] !== "function"
  ) {
    return { ok: false };
  }
  let resolvedPath: string | undefined;
  try {
    resolvedPath = withNativeRequireAliases(options.aliasMap, options.hostRoot, () =>
      require.resolve(modulePath),
    );
    // Requiring the resolved target could apply a second alias to the same request.
    const moduleExport = withNativeRequireAliases(options.aliasMap, options.hostRoot, () =>
      require(modulePath),
    );
    nativeModuleLoadFailures.delete(resolvedPath);
    return { ok: true, moduleExport };
  } catch (error) {
    const code = error && typeof error === "object" ? Reflect.get(error, "code") : undefined;
    if (
      resolvedPath !== undefined &&
      nativeModuleLoadFailures.has(resolvedPath) &&
      (code === "ERR_REQUIRE_ESM_RACE_CONDITION" || code === "ERR_INTERNAL_ASSERTION")
    ) {
      throw nativeModuleLoadFailures.get(resolvedPath);
    }
    if (
      isSourceTransformFallbackError(error, modulePath) ||
      (resolvedPath === undefined &&
        options.fallbackOnMissingDependency === true &&
        (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND"))
    ) {
      return { ok: false };
    }
    if (resolvedPath !== undefined) {
      nativeModuleLoadFailures.set(resolvedPath, error);
    }
    throw error;
  }
}

/** Terminal capture disposal revokes its modules and ends original-error retry ownership. */
export function clearPluginSourceCaptureModuleCache(directory: string): void {
  // Jiti's Windows keys use forward slashes; containment follows filesystem identity.
  const urls = pathToFileURL(directory + path.sep).href;
  // Normalizing an absolute POSIX path can remove components, but cannot add the capture name.
  // Unrelated modules skip full containment. Windows aliases and case still require it.
  const captureName = process.platform === "win32" ? "" : path.basename(path.resolve(directory));
  const cache = createRequire(import.meta.url).cache;
  for (const id of Object.keys(cache)) {
    if (
      id.startsWith(urls) ||
      (path.isAbsolute(id) && id.includes(captureName) && isPathInside(directory, id))
    ) {
      delete cache[id];
    }
  }
  // Failed modules need not remain in require.cache, but their errors still retain plugin objects.
  for (const filename of nativeModuleLoadFailures.keys()) {
    if (isPathInside(directory, filename)) {
      nativeModuleLoadFailures.delete(filename);
    }
  }
}

/**
 * @internal Non-isolated test workers retire each file's module generation. Natively required
 * repository sources sit outside the test module graph, so evict them as well: a
 * later file must evaluate fresh copies bound to its own published singletons.
 */
export function clearNativeRepositorySourceModulesForTest(root: string): void {
  const cache = createRequire(import.meta.url).cache;
  const isRepositorySource = (filename: string) =>
    path.isAbsolute(filename) &&
    isPathInside(root, filename) &&
    !path.relative(root, filename).split(path.sep).includes("node_modules");
  for (const id of Object.keys(cache)) {
    if (isRepositorySource(id)) {
      delete cache[id];
    }
  }
  for (const filename of nativeModuleLoadFailures.keys()) {
    if (isRepositorySource(filename)) {
      nativeModuleLoadFailures.delete(filename);
    }
  }
}

/** Explicit public-library invalidation refreshes the current path synchronously. */
export function clearPluginModuleRequireCache(modulePath: string, dependencyRoot: string): void {
  const require = createRequire(import.meta.url);
  const seen = new Set<string>();
  const clear = (id: string) => {
    if (seen.has(id) || !isPathInside(dependencyRoot, id)) {
      return;
    }
    seen.add(id);
    for (const child of require.cache[id]?.children ?? []) {
      clear(child.id);
    }
    delete require.cache[id];
  };
  clear(modulePath);
}

// Native require and cache keys use paths; ESM/source loaders keep URL specifiers.
function toNativeRequirePath(specifier: string): string {
  try {
    return /^file:\/\//iu.test(specifier) ? fileURLToPath(specifier) : specifier;
  } catch {
    return specifier;
  }
}

/** Runs a native require block with temporary CJS/ESM alias hooks and restores both afterward. */
function withNativeRequireAliases<T>(
  aliasMap:
    | Record<string, string>
    | ((specifier: string, parent?: string) => string | undefined)
    | undefined,
  hostRoot: string | undefined,
  run: () => T,
): T {
  if ((!aliasMap && !hostRoot) || !moduleWithResolver["_resolveFilename"]) {
    return run();
  }
  const resolveAlias =
    typeof aliasMap === "function" ? aliasMap : (specifier: string) => aliasMap?.[specifier];
  const nativeHostRoot = hostRoot ? fs.realpathSync.native(hostRoot) : undefined;
  const resolveHostPath = (filename: string): string => {
    if (!hostRoot || !nativeHostRoot || hostRoot === nativeHostRoot || !path.isAbsolute(filename)) {
      return filename;
    }
    const physicalPath = fs.realpathSync.native(filename);
    if (!isPathInside(nativeHostRoot, physicalPath)) {
      return filename;
    }
    // Admission uses native spelling; packed chunks must share the running host's graph.
    return path.join(hostRoot, path.relative(nativeHostRoot, physicalPath));
  };
  const originalResolveFilename = moduleWithResolver["_resolveFilename"];
  const esmHooks = useNodeModuleHooks()
    ? Module.registerHooks({
        resolve(specifier, context, nextResolve) {
          const parent = context.parentURL?.startsWith("file:")
            ? fileURLToPath(context.parentURL)
            : undefined;
          const aliasTarget = resolveAlias(specifier, parent);
          if (aliasTarget) {
            return { shortCircuit: true, url: pathToFileURL(aliasTarget).href };
          }
          let resolved: ReturnType<typeof nextResolve>;
          try {
            resolved = nextResolve(specifier, context);
          } catch (error) {
            // Compiled workers can load source SDKs without a TypeScript resolver.
            // Keep the native graph while resolving its emitted JavaScript suffixes.
            if (
              parent &&
              isPluginSourceModulePath(parent) &&
              specifier.startsWith(".") &&
              /\.[cm]?js$/u.test(specifier) &&
              hasErrnoCode(error, "ERR_MODULE_NOT_FOUND")
            ) {
              const sourceUrl = new URL(
                specifier.replace(/\.([cm]?)js$/u, ".$1ts"),
                context.parentURL,
              );
              if (fs.existsSync(fileURLToPath(sourceUrl))) {
                resolved = nextResolve(sourceUrl.href, context);
              } else {
                throw error;
              }
            } else {
              throw error;
            }
          }
          if (!hostRoot || hostRoot === nativeHostRoot || !resolved.url.startsWith("file:")) {
            return resolved;
          }
          const url = new URL(resolved.url);
          if (url.search || url.hash) {
            return resolved;
          }
          return { ...resolved, url: pathToFileURL(resolveHostPath(fileURLToPath(url))).href };
        },
      })
    : undefined;
  moduleWithResolver["_resolveFilename"] = ((request, parent, isMain, options) => {
    const aliasTarget = resolveAlias(request, parent?.filename);
    if (aliasTarget) {
      // Callers may pass Jiti alias maps (forward slashes on Windows). Bun keys native
      // modules by this filename, so another spelling loads a second SDK instance.
      return path.normalize(aliasTarget);
    }
    return resolveHostPath(originalResolveFilename(request, parent, isMain, options));
  }) satisfies ResolveFilename;
  try {
    return run();
  } finally {
    moduleWithResolver["_resolveFilename"] = originalResolveFilename;
    esmHooks?.deregister();
  }
}
