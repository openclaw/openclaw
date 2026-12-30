import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const holder = resolveGlobalSingleton(
  Symbol.for("openclaw.processRuntimeWorkerGeneration"),
  (): { resolve?: (url: URL) => URL } => ({}),
);

export function setProcessRuntimeWorkerResolver(resolve: ((url: URL) => URL) | undefined): void {
  holder.resolve = resolve;
}

export function resolveProcessRuntimeWorkerFile<T extends string | URL>(
  filename: T,
): T | URL | string {
  const resolve = holder.resolve;
  if (!resolve) {
    return filename;
  }
  if (filename instanceof URL) {
    return filename.protocol === "file:" ? resolve(filename) : filename;
  }
  if (typeof filename === "string" && filename.startsWith("/")) {
    const resolved = resolve(pathToFileURL(filename));
    return resolved.protocol === "file:" ? fileURLToPath(resolved) : filename;
  }
  return filename;
}
