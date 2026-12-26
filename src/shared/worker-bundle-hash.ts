import { createHash } from "node:crypto";
import { runtimeProcessDeployEntryFileName } from "../infra/runtime-process-manifest.ts";

export const WORKER_BUNDLE_MANIFEST_VERSION = "openclaw-worker-bundle-v1";
export const WORKER_BUNDLE_ARTIFACT_MODE = 0o700;
export const WORKER_BUNDLE_ENTRY_PATH = runtimeProcessDeployEntryFileName("worker");
const WORKER_BUNDLE_GITHUB_EXEC_LAUNCHER_PATH = "github-exec-launcher.mjs";
const WORKER_BUNDLE_IMAGE_PROCESSOR_PATH = "image-processor.worker.mjs";
const WORKER_BUNDLE_FILE_TOOL_PLANNING_PATH = "file-tool-planning.worker.mjs";
const WORKER_BUNDLE_FILE_TOOL_READ_PATH = "file-tool-read.worker.mjs";
export const WORKER_BUNDLE_RSYNC_RECEIVER_PATH = "workspace-rsync-receiver.mjs";
const WORKER_BUNDLE_SQLITE_SOURCE_REVISION_PATH = "sqlite-source-revision.worker.mjs";
const WORKER_BUNDLE_SQLITE_STORE_PATH = "sqlite-store.worker.mjs";
const WORKER_BUNDLE_CLIENT_CREDENTIAL_PATH = "client-credential.worker.mjs";
export const WORKER_BUNDLE_WINDOWS_SECURITY_HELPER_PATH = "windows-security-helper.exe";
export const WORKER_BUNDLE_DARWIN_NATIVE_ARTIFACTS = {
  "darwin-arm64": "fs-safe-darwin-arm64.node",
  "darwin-x64": "fs-safe-darwin-x64.node",
} as const;
export const WORKER_BUNDLE_ARTIFACT_PATHS = [
  WORKER_BUNDLE_CLIENT_CREDENTIAL_PATH,
  "code-mode-node.worker.mjs",
  "code-mode-quickjs.worker.mjs",
  "file-log.worker.mjs",
  "fs-safe-copy.worker.mjs",
  "openclaw-state-read.worker.mjs",
  "worker-native-lifecycle.worker.mjs",
  WORKER_BUNDLE_FILE_TOOL_PLANNING_PATH,
  WORKER_BUNDLE_FILE_TOOL_READ_PATH,
  ...Object.values(WORKER_BUNDLE_DARWIN_NATIVE_ARTIFACTS),
  "gateway-state-owner-heartbeat.worker.mjs",
  WORKER_BUNDLE_GITHUB_EXEC_LAUNCHER_PATH,
  WORKER_BUNDLE_IMAGE_PROCESSOR_PATH,
  "service-child-group-anchor.mjs",
  "service-child-relay.mjs",
  runtimeProcessDeployEntryFileName("session-transcript.worker"),
  WORKER_BUNDLE_SQLITE_SOURCE_REVISION_PATH,
  WORKER_BUNDLE_SQLITE_STORE_PATH,
  WORKER_BUNDLE_ENTRY_PATH,
  WORKER_BUNDLE_WINDOWS_SECURITY_HELPER_PATH,
  WORKER_BUNDLE_RSYNC_RECEIVER_PATH,
] as const;

/**
 * Next to a packaged `<bundleHash>.tar.zst`, lists the worker files the archive leaves
 * out because the npm package already ships them byte-identical.
 */
export const WORKER_BUNDLE_PACKAGE_FILES_SUFFIX = ".package-files.json";

export const WORKER_BUNDLE_CHUNK_PATH_PATTERN = /^worker-chunk-[A-Za-z0-9_-]+\.(?:mjs|wasm)$/u;

export function workerBundleArchiveRelativePath(sha256: string): string {
  if (!/^[a-f0-9]{64}$/u.test(sha256)) {
    throw new Error("Invalid worker bundle archive SHA-256");
  }
  return `worker-artifacts/${sha256}.tgz`;
}

export function compareWorkerBundlePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export type WorkerBundleHashEntry = {
  path: string;
  mode: number;
  size: number;
  sha256: string;
};

export function hashWorkerBundleManifest(entries: readonly WorkerBundleHashEntry[]): string {
  const hash = createHash("sha256");
  hash.update(`${WORKER_BUNDLE_MANIFEST_VERSION}\0`);
  for (const entry of entries) {
    hash.update(`${entry.path}\0${entry.mode.toString(8)}\0${entry.size}\0${entry.sha256}\0`);
  }
  return hash.digest("hex");
}
