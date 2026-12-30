import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readRootJsonObjectSync } from "@openclaw/fs-safe/json";
import { isEmbeddedStandaloneModule, resolveRuntimeScriptEnv } from "../../cli-invocation.mjs";
import { resolveRuntimeProcessDistRoot } from "../../runtime-process-bootstrap.generated.mjs";
import { resolveForwardedNodeCompilerArgs } from "../bootstrap/node-compiler-args.js";
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";

declare const SEALED_RUNTIME_BUILD: boolean;

export function resolveRuntimeWorkerUrl(params: {
  currentModuleUrl: string;
  sourceWorkerName: string;
  distWorkerPath: string;
  sourceExtension?: ".ts" | ".mts" | ".mjs";
  root?: string;
  package?: { name: string; distWorkerPath: string };
}): URL {
  if (params.root !== undefined) {
    return pathToFileURL(path.join(params.root, "dist", params.distWorkerPath));
  }
  const currentPath = fileURLToPath(params.currentModuleUrl);
  const distRoot = resolveRuntimeProcessDistRoot(currentPath);
  if (distRoot !== undefined) {
    let workerPath = params.distWorkerPath;
    if (params.package) {
      const packageRoot = path.resolve(distRoot, "..");
      const manifest = readRootJsonObjectSync({
        rootDir: packageRoot,
        relativePath: "package.json",
        boundaryLabel: "runtime worker package",
        rejectHardlinks: false,
      });
      if (!manifest.ok) {
        throw new Error(`Cannot resolve runtime worker package: ${packageRoot}/package.json`);
      }
      if (manifest.value.name === params.package.name) {
        workerPath = params.package.distWorkerPath;
      }
    }
    return pathToFileURL(path.join(distRoot, workerPath));
  }
  const extension = params.sourceExtension ?? (path.extname(currentPath) || ".js");
  return new URL(`./${params.sourceWorkerName}${extension}`, params.currentModuleUrl);
}

function isBunTargetRuntime(execPath: string): boolean {
  return execPath === process.execPath ? Boolean(process.versions.bun) : isBunRuntime(execPath);
}

/** Disable implicit package installation in OpenClaw-owned Bun processes, including service definitions. */
export function resolveRuntimeInstallPolicyArgs(execPath = process.execPath): string[] {
  return isBunTargetRuntime(execPath) ? ["--no-install"] : [];
}

/** The parent's reviewed compiler flags for an OpenClaw-owned Node child started now. */
export function resolveRuntimeCompilerArgs(execPath = process.execPath): string[] {
  return isBunTargetRuntime(execPath) ? [] : resolveForwardedNodeCompilerArgs();
}

/** Both launch policies for an OpenClaw-owned child started now. */
export function resolveRuntimeArgs(execPath = process.execPath): string[] {
  return [...resolveRuntimeInstallPolicyArgs(execPath), ...resolveRuntimeCompilerArgs(execPath)];
}

export function runtimeNeedsTypeScriptLoader(modulePath: string, execPath = process.execPath) {
  return /\.[cm]?ts$/.test(modulePath) && !isBunTargetRuntime(execPath);
}

function sourceWorkerPreload(): string[] {
  return ["--import", resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.workerThreadLoader).href];
}

export function resolveRuntimeWorkerArgv(url: URL, execPath = process.execPath): string[] {
  const entry = fileURLToPath(url);
  const preload = runtimeNeedsTypeScriptLoader(entry, execPath) ? sourceWorkerPreload() : [];
  return [...resolveRuntimeArgs(execPath), ...preload, entry];
}

export function resolveRuntimeWorkerEnv<Env extends NodeJS.ProcessEnv>(
  url: URL,
  env: Env,
): Env & { BUN_BE_BUN?: string } {
  if (isEmbeddedStandaloneModule(url.href)) {
    return { ...env, BUN_BE_BUN: "0" };
  }
  return resolveRuntimeScriptEnv(env);
}

export function resolveRuntimeWorkerThreadExecArgv(
  url: URL,
  execPath = process.execPath,
): string[] {
  if (typeof SEALED_RUNTIME_BUILD === "boolean" && SEALED_RUNTIME_BUILD) {
    return [];
  }
  return url.protocol === "file:" && runtimeNeedsTypeScriptLoader(fileURLToPath(url), execPath)
    ? sourceWorkerPreload()
    : [];
}
