import fs from "node:fs";
import path from "node:path";
import { isBunRuntime, isNodeRuntime } from "./runtime-binary.js";

type RuntimeCommand = {
  programArguments: readonly string[];
  environment?: NodeJS.ProcessEnv;
};

function resolveExecutable(file: string): string | undefined {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile() ? fs.realpathSync.native(file) : undefined;
  } catch {
    return undefined;
  }
}

function resolveDirectoryEntry(entry: string): string | undefined {
  try {
    return path.posix.isAbsolute(entry) ? fs.realpathSync.native(entry) : undefined;
  } catch {
    return undefined;
  }
}

export function repairLinuxGatewayRuntimePath(
  servicePath: string,
  previous: RuntimeCommand | null,
  selected: RuntimeCommand,
): string {
  const oldExecutable = previous?.programArguments[0];
  const newExecutable = selected.programArguments[0];
  if (
    process.platform !== "linux" ||
    !oldExecutable ||
    !newExecutable ||
    oldExecutable === newExecutable ||
    previous?.environment?.OPENCLAW_WRAPPER ||
    selected.environment?.OPENCLAW_WRAPPER ||
    !path.posix.isAbsolute(oldExecutable) ||
    !path.posix.isAbsolute(newExecutable) ||
    oldExecutable.includes(":") ||
    newExecutable.includes(":")
  ) {
    return servicePath;
  }
  const name =
    isNodeRuntime(oldExecutable) && isNodeRuntime(newExecutable)
      ? "node"
      : isBunRuntime(oldExecutable) && isBunRuntime(newExecutable)
        ? "bun"
        : undefined;
  if (!name) {
    return servicePath;
  }
  const stale = resolveDirectoryEntry(path.posix.dirname(oldExecutable));
  const active = resolveDirectoryEntry(path.posix.dirname(newExecutable));
  if (!stale || !active || stale === active) {
    return servicePath;
  }
  const oldRuntime = resolveExecutable(oldExecutable);
  const newRuntime = resolveExecutable(newExecutable);
  if (
    !oldRuntime ||
    !newRuntime ||
    oldRuntime === newRuntime ||
    resolveExecutable(`${stale}/${name}`) !== oldRuntime ||
    resolveExecutable(`${active}/${name}`) !== newRuntime
  ) {
    return servicePath;
  }
  const entries = servicePath.split(":");
  const before: string[] = [];
  const shadowing: string[] = [];
  for (const [index, entry] of entries.entries()) {
    const directory = resolveDirectoryEntry(entry);
    if (directory === active) {
      return shadowing.length > 0
        ? [...before, entry, ...shadowing, ...entries.slice(index + 1)].join(":")
        : servicePath;
    }
    (directory === stale ? shadowing : before).push(entry);
  }
  return servicePath;
}
