import { toSafeImportPath } from "./import-specifier.js";

export async function importRuntimeModule<T>(
  baseUrl: string,
  parts: readonly string[],
): Promise<T> {
  const joined = parts.join("");
  const safeJoined = toSafeImportPath(joined);
  const specifier =
    safeJoined !== joined ? safeJoined : new URL(joined, toSafeImportPath(baseUrl)).href;
  return (await import(specifier)) as T;
}
