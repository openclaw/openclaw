const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const toFilterPath = (value: string) => escapeRegExp(value.replaceAll("\\", "/"));

export function exactIdFilter(...ids: string[]) {
  return { id: new RegExp(`^(?:${ids.map(toFilterPath).join("|")})$`, "u") };
}

export function directoryIdFilter(directory: string, basename: RegExp) {
  return { id: new RegExp(`^${toFilterPath(directory)}/${basename.source}$`, "u") };
}
