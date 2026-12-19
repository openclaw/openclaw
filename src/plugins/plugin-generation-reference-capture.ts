import fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isPathInside } from "../infra/path-guards.js";
import type { createPluginCaptureResolver } from "./plugin-capture-resolution.js";
import type { createPluginSourceLinkCapture } from "./plugin-generation-file-capture.js";
import type { PluginInspectedModule } from "./plugin-generation-source-lookup.js";
import type { createPluginNativeAdmission } from "./plugin-native-admission.js";
import {
  type createPluginDependencyResolver,
  type PluginPackageCapture,
  isPluginPackageFile as inPackage,
  packageName,
} from "./plugin-package-metadata-capture.js";
import { realpathPluginSource } from "./plugin-source-file.js";
import {
  type createPluginPackageMapReferences,
  visitPluginSourceReferences,
} from "./plugin-source-references.js";

type BunJavaScriptScanner = {
  Transpiler: new (options: { loader: "js" }) => {
    scan(source: string): { imports: Array<{ kind: string; path: string }> };
  };
};

function scanCapturedBunBundle(source: string, text: string) {
  if (!process.versions.bun || !/\.m?js$/.test(source)) {
    return undefined;
  }
  const body = text.replace(/\bconst\s+require\s*=\s*[\w$]+\(import\.meta\.url\);/, "");
  // A word following "require" on the same line (e.g. "require a cursor") cannot
  // be a call or property access. Keep comments, grouping and line breaks conservative.
  const mayUseRequire = /\brequire\b(?![ \t]+\w)/.test(body);
  if (mayUseRequire || /\b(?:__filename|meta)\b|\bimport\s*\(/.test(body)) {
    return undefined;
  }
  const bun: BunJavaScriptScanner | undefined = Reflect.get(globalThis, "Bun");
  if (!bun?.Transpiler) {
    return undefined;
  }
  try {
    const { imports } = new bun.Transpiler({ loader: "js" }).scan(text);
    if (imports.every((item) => item.kind === "import-statement")) {
      return new Set(imports.map((item) => item.path));
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function createPluginGenerationReferenceCapture({
  source,
  rootDir,
  root,
  boundary,
  destination,
  entry,
  executableEntry,
  execute,
  resolveFrozenInput,
  moduleSource,
  originalSources,
  nativeAdmission,
  resolution,
  references,
  inspected,
  scope,
  packageMap,
  capturedPaths,
  resolveDependency,
  captureFile: acquireFile,
  captureExecutableFile,
  owner,
  sourceLinks,
  linkSharedModule,
}: {
  source: string;
  rootDir: string;
  root: string;
  boundary: string;
  destination: string;
  entry?: string;
  executableEntry: boolean;
  execute: boolean;
  resolveFrozenInput?: (filename: string) => string;
  moduleSource?: (filename: string) => string;
  originalSources: ReadonlyMap<string, string>;
  nativeAdmission: Pick<
    ReturnType<typeof createPluginNativeAdmission>,
    "sourceForPrepared" | "resolvePreparedSource"
  >;
  resolution: ReturnType<typeof createPluginCaptureResolver>;
  references: Map<string, Set<string>>;
  inspected?: PluginInspectedModule;
  scope?: { source: string; manifest: Record<string, unknown>; aliases: ReadonlySet<string> };
  packageMap: ReturnType<typeof createPluginPackageMapReferences>;
  capturedPaths: Map<string, string>;
  resolveDependency: ReturnType<typeof createPluginDependencyResolver>;
  captureFile: (source: string) => void;
  captureExecutableFile: (filename: string) => string | undefined;
  owner: Pick<PluginPackageCapture, "state">;
  sourceLinks: Pick<ReturnType<typeof createPluginSourceLinkCapture>, "contains">;
  linkSharedModule?: (source: string, local: string, value: string) => boolean;
}) {
  let acquisitions: Array<PluginInspectedModule["acquisitions"][number]> | undefined;
  const captureFile = (filename: string) => {
    acquisitions?.push({ kind: "file", source: filename });
    acquireFile(filename);
  };
  const recordDependency = (importer: string, name: string) => {
    acquisitions?.push({ kind: "dependency", importer, name });
    const imports = references.get(importer) ?? new Set<string>();
    imports.add(name);
    references.set(importer, imports);
  };
  const capture = (
    reference: string,
    kind: "asset" | "import" | "require",
    conditions?: readonly string[],
  ): string | null | undefined => {
    const module = kind !== "asset";
    const importUrl =
      kind === "import" && reference.startsWith(".")
        ? new URL(reference, pathToFileURL(source))
        : undefined;
    let value = importUrl
      ? `./${path.relative(path.dirname(source), fileURLToPath(importUrl))}`
      : module && reference.startsWith("file:")
        ? fileURLToPath(reference)
        : reference;
    if (module && path.isAbsolute(value)) {
      value = resolveFrozenInput?.(value) ?? value;
    }
    const resolve = (specifier: string) => {
      const resolved = resolution.resolve(
        source,
        specifier,
        conditions ?? ["node", "module-sync", kind === "require" ? "require" : "import"],
      );
      if (!resolved?.startsWith("file:")) {
        return resolved;
      }
      const url = new URL(resolved);
      const filename = fileURLToPath(url);
      const captured = moduleSource?.(filename) ?? filename;
      url.pathname = pathToFileURL(
        originalSources.get(captured) ?? nativeAdmission.sourceForPrepared(captured) ?? captured,
      ).pathname;
      return url.href;
    };
    const addDependency = (name: string, importer = source) => recordDependency(importer, name);
    if (module && !value.startsWith(".") && !path.isAbsolute(value)) {
      if (isBuiltin(value)) {
        return undefined;
      }
      const name = packageName(value);
      const self = scope?.manifest.exports != null && scope.manifest.name === name;
      const resolved =
        value.startsWith("#") || self
          ? packageMap.resolveReference(value, source, conditions ?? ["node", "module-sync", kind])
          : resolve(value);
      const input = resolved?.startsWith("file:") ? fileURLToPath(resolved) : resolved;
      if (
        resolution.get(source).options.tsconfigPaths &&
        name !== "openclaw" &&
        name !== "@openclaw/plugin-sdk" &&
        resolved?.startsWith("file:") &&
        input
      ) {
        if (
          inPackage(boundary, input) &&
          (capturedPaths.has(path.resolve(input)) ||
            inPackage(boundary, realpathPluginSource(input)))
        ) {
          captureFile(input);
          return input;
        }
        if (!isPathInside(resolveDependency(name, source)?.root ?? boundary, input)) {
          return conditions && execute ? captureExecutableFile(input) : null;
        }
      }
      if (!value.startsWith("#") && !self) {
        if (conditions && !resolved) {
          return undefined;
        }
        addDependency(name);
        return resolved?.startsWith("file:") ? input : undefined;
      }
      if (!input || isBuiltin(input)) {
        return undefined;
      }
      let external = false;
      if (!self && scope) {
        for (const alias of scope.aliases) {
          const dependency = resolveDependency(alias, scope.source);
          if (dependency && isPathInside(dependency.root, input)) {
            if (conditions || !execute) {
              addDependency(alias, scope.source);
            }
            external = true;
          }
        }
      }
      if (!external) {
        captureFile(input);
      }
      return input;
    }
    const requested = path.resolve(path.dirname(source), value);
    const lexicalBoundary = entry && !executableEntry ? path.resolve(rootDir) : root;
    const local =
      module && path.isAbsolute(value) && isPathInside(lexicalBoundary, requested)
        ? path.join(boundary, path.relative(lexicalBoundary, requested))
        : requested;
    if (module && linkSharedModule?.(source, local, value)) {
      return undefined;
    }
    if (module && !isPathInside(boundary, local)) {
      if (!conditions || !execute) {
        return null;
      }
      const selected = resolve(local);
      if (!selected?.startsWith("file:")) {
        return undefined;
      }
      return captureExecutableFile(fileURLToPath(selected));
    }
    if (
      !value ||
      (!module && path.isAbsolute(value)) ||
      !isPathInside(boundary, local) ||
      local === boundary
    ) {
      return undefined;
    }
    if (
      module &&
      path.isAbsolute(value) &&
      path.relative(boundary, local).split(path.sep).includes("node_modules")
    ) {
      return undefined;
    }
    const fromCopy = owner.state === "body" && !sourceLinks.contains(local);
    const moduleRequest =
      nativeAdmission.resolvePreparedSource(local)?.path ??
      (fromCopy ? path.join(destination, path.relative(root, local)) : local);
    const resolved = module ? resolve(moduleRequest) : undefined;
    if (module && !resolved) {
      return undefined;
    }
    const input = resolved?.startsWith("file:") ? fileURLToPath(resolved) : (resolved ?? local);
    const capturedInput = capturedPaths.has(path.resolve(input));
    const preparedInput = nativeAdmission.resolvePreparedSource(input);
    if (capturedInput || fs.existsSync(preparedInput?.path ?? input)) {
      if (
        module &&
        execute &&
        !capturedInput &&
        !preparedInput &&
        !isPathInside(boundary, realpathPluginSource(input))
      ) {
        return conditions ? captureExecutableFile(input) : null;
      }
      captureFile(input);
      if (module && path.isAbsolute(value)) {
        capturedPaths.set(requested, capturedPaths.get(path.resolve(input))!);
      }
      return input;
    }
    return undefined;
  };
  const observed = new Map<string, string | null | undefined>(inspected?.observed);
  const captureObserved = (
    reference: string,
    kind: "asset" | "import" | "require",
    conditions?: readonly string[],
  ) => {
    const key = `${kind}\0${reference}`;
    if (!observed.has(key) || (conditions && execute && observed.get(key) === null)) {
      observed.set(key, capture(reference, kind, conditions));
    }
    return observed.get(key) ?? undefined;
  };
  return {
    observed,
    capture: captureObserved,
    *inspect(
      readSource: () => string,
      captureFileSteps: (filename: string) => Generator<void, void, void>,
    ): Generator<void, PluginInspectedModule, void> {
      if (inspected) {
        for (const acquisition of inspected.acquisitions) {
          if (acquisition.kind === "file") {
            yield* captureFileSteps(acquisition.source);
          } else {
            recordDependency(acquisition.importer, acquisition.name);
          }
        }
        return inspected;
      }
      const text = readSource();
      if (!entry) {
        const staticImports = scanCapturedBunBundle(source, text);
        if (staticImports) {
          for (const specifier of staticImports) {
            observed.set(`import\0${specifier}`, null);
          }
          return { staticImports, observed: new Map(observed), acquisitions: [] };
        }
      }
      acquisitions = [];
      const staticImports = visitPluginSourceReferences(
        source,
        text,
        () => resolution.get(source),
        entry && !executableEntry
          ? captureObserved
          : (reference, kind) => observed.set(`${kind}\0${reference}`, null),
      );
      const result = { staticImports, observed: new Map(observed), acquisitions };
      acquisitions = undefined;
      return result;
    },
  };
}
