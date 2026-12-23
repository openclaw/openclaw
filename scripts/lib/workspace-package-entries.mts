import fs from "node:fs";
import path from "node:path";
import { isRecord } from "./record-shared.mjs";

export function collectPackageDistRuntimeOutputs(packageJson: unknown): string[] {
  if (!isRecord(packageJson)) {
    throw new Error("Invalid workspace package manifest");
  }
  const outputs = new Set<string>();
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.startsWith("./dist/") && !value.includes("*") && !/\.d\.[cm]?ts$/u.test(value)) {
        outputs.add(value.slice(2));
      }
    } else if (Array.isArray(value)) {
      value.forEach(collect);
    } else if (isRecord(value)) {
      for (const [condition, target] of Object.entries(value)) {
        if (condition !== "types") {
          collect(target);
        }
      }
    }
  };
  collect(packageJson.exports);
  collect(packageJson.main);
  return [...outputs].toSorted();
}

export function buildPackageDistEntriesFromExports(packageDir: string): Record<string, string> {
  const packageJsonPath = path.join("packages", packageDir, "package.json");
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
    exports?: Record<string, unknown>;
  };
  const entries: Record<string, string> = {};
  for (const [exportKey, value] of Object.entries(packageJson.exports ?? {})) {
    const entry =
      exportKey === "." ? "index" : exportKey.startsWith("./") ? exportKey.slice(2) : "";
    if (!entry || entry.includes("..")) {
      continue;
    }
    const importPath =
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>).import
        : value;
    if (typeof importPath !== "string" || !importPath.startsWith("./dist/")) {
      continue;
    }
    const sourcePath = importPath
      .replace(/^\.\/dist\//u, `packages/${packageDir}/src/`)
      .replace(/\.mjs$/u, ".ts");
    entries[entry] = sourcePath;
  }
  return Object.fromEntries(Object.entries(entries).toSorted(([a], [b]) => a.localeCompare(b)));
}
