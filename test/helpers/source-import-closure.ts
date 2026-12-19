import fs from "node:fs";
import path from "node:path";
import { createRuntimeImportGraph } from "../../scripts/lib/runtime-import-closure.mts";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const dependencyCache = new Map<string, readonly string[]>();
const rawImportPattern = /(?:\?|&)raw(?:&|$)/;

export function findSourceImportBackedges(
  entry: string | readonly string[],
  forbidden: readonly string[],
  // Single-bundle builds (`codeSplitting: false`) inline dynamic imports, so their
  // graphs must follow `import()` edges too.
  { includeDynamicImports = false }: { includeDynamicImports?: boolean } = {},
): string[] {
  const entries = typeof entry === "string" ? [entry] : entry;
  const pending = entries.map((file) => ({
    file: path.join(repoRoot, file),
    parents: [] as string[],
  }));
  const visited = new Set<string>();
  const forbiddenFiles = new Set(forbidden);
  const violations: string[] = [];
  let graph: ReturnType<typeof createRuntimeImportGraph> | undefined;
  try {
    for (const { file, parents } of pending) {
      if (visited.has(file)) {
        continue;
      }
      visited.add(file);
      const chain = [...parents, file];
      if (forbiddenFiles.has(path.relative(repoRoot, file).split(path.sep).join("/"))) {
        violations.push(chain.map((part) => path.relative(repoRoot, part)).join(" -> "));
        continue;
      }
      const cacheKey = `${includeDynamicImports ? "dynamic" : "static"}:${file}`;
      let dependencies = dependencyCache.get(cacheKey);
      if (!dependencies) {
        graph ??= createRuntimeImportGraph(repoRoot, entries, {
          includeCommonJs: true,
          includeDynamicImports,
          sourceImports: true,
          normalizeSpecifier: (specifier) =>
            rawImportPattern.test(specifier) ? specifier : specifier.split("?", 1)[0]!,
        });
        const resolved: string[] = [];
        for (const { specifier, resolvedFileName } of graph.dependencies(file)) {
          const assetPath = specifier.split("?", 1)[0]!;
          if (
            specifier.startsWith(".") &&
            (assetPath.endsWith(".css") || rawImportPattern.test(specifier)) &&
            fs
              .statSync(path.resolve(path.dirname(file), assetPath), { throwIfNoEntry: false })
              ?.isFile()
          ) {
            continue;
          }
          const mapped = Object.keys(graph.compilerOptions.paths ?? {}).some((pattern) => {
            const [prefix, suffix] = pattern.split("*");
            return suffix === undefined
              ? specifier === prefix
              : specifier.startsWith(prefix!) && specifier.endsWith(suffix);
          });
          const workspacePackage =
            specifier.startsWith("@openclaw/") &&
            fs.existsSync(
              path.join(repoRoot, "packages", specifier.split("/")[1]!, "package.json"),
            );
          if (
            !specifier.startsWith(".") &&
            !path.isAbsolute(specifier) &&
            !mapped &&
            !specifier.startsWith("openclaw/") &&
            !workspacePackage
          ) {
            continue;
          }
          if (!resolvedFileName) {
            throw new Error(
              `Unresolved source import: ${path.relative(repoRoot, file)} -> ${specifier}`,
            );
          }
          if (!resolvedFileName.endsWith(".json") && !/\.d\.[cm]?ts$/.test(resolvedFileName)) {
            resolved.push(resolvedFileName);
          }
        }
        dependencies = resolved;
        dependencyCache.set(cacheKey, dependencies);
      }
      for (const dependency of dependencies) {
        pending.push({ file: dependency, parents: chain });
      }
    }
    return violations;
  } finally {
    graph?.close();
  }
}
