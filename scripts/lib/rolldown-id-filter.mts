import path from "node:path";

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const toFilterPath = (value: string) => escapeRegExp(value.replaceAll("\\", "/"));

export function exactIdFilter(...ids: string[]) {
  return { id: new RegExp(`^(?:${ids.map(toFilterPath).join("|")})$`, "u") };
}

/** Matches relative imports that can resolve to one of these TypeScript sources. */
export function relativeImportFilter(...sources: string[]) {
  const names = sources.map((source) =>
    escapeRegExp(path.basename(source).replace(/\.[cm]?ts$/u, "")),
  );
  return { id: new RegExp(`^\\.{1,2}/(?:.*/)?(?:${names.join("|")})\\.[cm]?[jt]s$`, "u") };
}

export function directoryIdFilter(directory: string, basename: RegExp) {
  return { id: new RegExp(`^${toFilterPath(directory)}/${basename.source}$`, "u") };
}
