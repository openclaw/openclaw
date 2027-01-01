import {
  LINUX_NODE_RUNTIME_TARGETS,
  NODE_RUNTIME_VERSION,
  type LinuxNodeRuntimeArch,
} from "./node-runtime-release.ts";

export const SANDBOX_NODE_DIRECTORY = ".openclaw-runtime";
export const SANDBOX_NODE_REPAIR_REQUIRED = "SANDBOX_NODE_REPAIR_REQUIRED";
export const SANDBOX_NODE_ASSETS = "dist/assets/sandbox-node";
export const SANDBOX_NODE_ARCHIVE = `node-v${NODE_RUNTIME_VERSION}-linux.tar.zst`;
export const SANDBOX_JS_EXEC = `/bin/sh -c 'unset NODE_OPTIONS NODE_PATH && exec "$@"' openclaw-skill`;
// Guest scripts resolve relative inputs from the workspace without
// loading its bunfig.toml preloads. Disabling .env loading alone leaves those active.
export const SANDBOX_BUN_FLAGS = "--config=/dev/null --no-env-file --no-install";

export type VerifiedSandboxNode = {
  executable: string;
  stamp: string;
};

export type SandboxSkillRuntimeInvocation = {
  kind: "installed" | "bundled";
  executable: string;
  family: "node" | "bun";
};

export function sandboxNodeGeneration(arch: LinuxNodeRuntimeArch): string {
  return `node-${NODE_RUNTIME_VERSION}-${arch}-${LINUX_NODE_RUNTIME_TARGETS[arch].executableSha256}`;
}

export function sandboxNodeExecutable(arch: LinuxNodeRuntimeArch): string {
  return `${SANDBOX_NODE_DIRECTORY}/${sandboxNodeGeneration(arch)}/bin/node`;
}
