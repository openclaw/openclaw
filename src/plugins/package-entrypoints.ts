import type { Dirent } from "node:fs";
import path from "node:path";

export const PUBLIC_SURFACE_SOURCE_EXTENSIONS = [
  ".ts",
  ".mts",
  ".js",
  ".mjs",
  ".cts",
  ".cjs",
] as const;

export const PACKED_TYPESCRIPT_ENTRY_SUFFIX = ".openclaw-packed-ts";

export function isPackedTypeScriptEntry(file: string) {
  return path.parse(file).name.endsWith(PACKED_TYPESCRIPT_ENTRY_SUFFIX);
}

export function resolveOperationDirectory({
  rootDir,
  source,
}: {
  rootDir: string;
  source: string;
}) {
  return isTypeScriptPackageEntry(source) ? rootDir : path.dirname(source);
}

export function pluginStateOperationFiles(source: string, entries: Dirent[]) {
  const sourceFamily = isTypeScriptPackageEntry(source);
  return entries.filter(
    (entry) =>
      entry.isFile() &&
      /-operation-api\.[cm]?[jt]s$/u.test(entry.name) &&
      isTypeScriptPackageEntry(entry.name) === sourceFamily,
  );
}

export function pluginStateOperationStem(moduleName: string): string | undefined {
  return /^([a-z0-9][a-z0-9.-]*-operation-api)\.[cm]?[jt]s$/u.exec(moduleName)?.[1];
}

export function isTypeScriptPackageEntry(entryPath: string): boolean {
  return [".ts", ".tsx", ".mts", ".cts"].includes(path.extname(entryPath).toLowerCase());
}

export function listBuiltRuntimeEntryCandidates(entryPath: string): string[] {
  if (!isTypeScriptPackageEntry(entryPath)) {
    return [];
  }
  const normalized = entryPath.replace(/\\/g, "/");
  const withoutExtension = normalized.replace(/\.[^.]+$/u, "");
  const normalizedRelative = withoutExtension.replace(/^\.\//u, "");
  const distWithoutExtension = normalizedRelative.startsWith("src/")
    ? `./dist/${normalizedRelative.slice("src/".length)}`
    : `./dist/${normalizedRelative}`;
  const sourceExtension = path.extname(normalized).toLowerCase();
  const outputExtensions =
    sourceExtension === ".mts"
      ? [".mjs", ".js", ".cjs"]
      : sourceExtension === ".cts"
        ? [".cjs", ".js", ".mjs"]
        : [".js", ".mjs", ".cjs"];
  return [
    distWithoutExtension,
    ...(normalizedRelative.startsWith("src/") ? [`./dist/${normalizedRelative}`] : []),
    withoutExtension,
  ].flatMap((basePath) => outputExtensions.map((extension) => `${basePath}${extension}`));
}
