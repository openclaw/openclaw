import path from "node:path";
import { isPathInside } from "./path-guards.js";
import type {
  UpdateCandidatePluginEntry,
  UpdateCandidatePluginTreePlan,
} from "./update-candidate-plugin-tree-schema.js";
import { createRuntimePathLookup } from "./update-runtime-path-index.js";
import { resolveRuntimeFileRelocator } from "./update-runtime-relocation.js";

const dataExtensions = new Set([
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".csv",
  ".xml",
]);
export function selectUpdateCandidatePluginFileAssets(
  plan: Pick<UpdateCandidatePluginTreePlan, "entries" | "edges">,
) {
  const files = new Map(
    plan.entries.filter((entry) => entry.kind === "file").map((entry) => [entry.path, entry]),
  );
  const packages = createRuntimePathLookup(
    [...files.keys()]
      .filter((file) => path.basename(file) === "package.json")
      .toSorted((left, right) => right.length - left.length)
      .map((file) => [path.dirname(file), path.dirname(file)] as const),
  );
  const edges = new Map(plan.edges.map((edge) => [edge.source, edge.real]));
  const assets = new Map<string, Extract<UpdateCandidatePluginEntry, { kind: "file" }>>();
  for (const entry of plan.entries) {
    if (entry.kind !== "symlink" || !dataExtensions.has(path.extname(entry.path))) {
      continue;
    }
    const target = files.get(edges.get(entry.path) ?? "");
    const owner = packages(entry.path);
    if (
      !target ||
      !owner ||
      isPathInside(owner, target.path) ||
      target.mode & 0o111 ||
      !dataExtensions.has(path.extname(target.path)) ||
      resolveRuntimeFileRelocator(entry.path) ||
      resolveRuntimeFileRelocator(target.path)
    ) {
      continue;
    }
    if (
      path.basename(entry.path) === "package.json" ||
      path.basename(target.path) === "package.json"
    ) {
      continue;
    }
    assets.set(entry.path, target);
  }
  return assets;
}
