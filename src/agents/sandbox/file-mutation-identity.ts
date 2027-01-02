import path from "node:path";
import { resolveIdentityPathViaExistingAncestorSync } from "../../infra/path-existence.js";
import { normalizeWindowsPathForComparison } from "../../infra/path-guards.js";
import { assertNotOpenClawIdKey } from "../openclaw-id-key-path.js";
import type { SandboxFsBridge } from "./fs-bridge.types.js";

type SandboxFileIdentityParams = {
  filePath: string;
  cwd?: string;
  signal?: AbortSignal;
};

export const SANDBOX_FILE_IDENTITY = Symbol.for("openclaw.sandboxFileIdentity");

export const SANDBOX_REMOVE_TARGET_EXISTS = Symbol.for("openclaw.sandboxRemoveTargetExists");

type SandboxRemovalBridge = SandboxFsBridge & {
  [SANDBOX_REMOVE_TARGET_EXISTS](params: SandboxFileIdentityParams): Promise<boolean>;
};

export function hasSandboxRemovalCheck(bridge: SandboxFsBridge): bridge is SandboxRemovalBridge {
  return SANDBOX_REMOVE_TARGET_EXISTS in bridge;
}

type SandboxFileIdentityBridge = SandboxFsBridge & {
  [SANDBOX_FILE_IDENTITY](params: SandboxFileIdentityParams): string | Promise<string>;
};

function hasSandboxFileIdentity(bridge: SandboxFsBridge): bridge is SandboxFileIdentityBridge {
  return SANDBOX_FILE_IDENTITY in bridge;
}

async function resolveSandboxFileIdentity(params: {
  bridge: SandboxFsBridge;
  filePath: string;
  cwd?: string;
  signal?: AbortSignal;
}): Promise<string> {
  if (hasSandboxFileIdentity(params.bridge)) {
    return await params.bridge[SANDBOX_FILE_IDENTITY]({
      filePath: params.filePath,
      cwd: params.cwd,
      signal: params.signal,
    });
  }
  const resolved = params.bridge.resolvePath({ filePath: params.filePath, cwd: params.cwd });
  const containerPath = resolved.containerPath;
  return resolved.hostPath
    ? resolveIdentityPathViaExistingAncestorSync(resolved.hostPath)
    : !containerPath.startsWith("/") && path.win32.isAbsolute(containerPath)
      ? normalizeWindowsPathForComparison(containerPath)
      : path.posix.normalize(containerPath);
}

export async function resolveSandboxFileMutationQueueKey(params: {
  bridge: SandboxFsBridge;
  root: string;
  filePath: string;
  cwd?: string;
  signal?: AbortSignal;
}): Promise<string> {
  const identity = await resolveSandboxFileIdentity(params);
  assertNotOpenClawIdKey(identity);
  return `${params.root}\0${identity}`;
}
