import path from "node:path";
import { normalizeWindowsPathForComparison } from "@openclaw/fs-safe/path";

export function instructionPathKey(value: string): string {
  if (!/^(?:[a-z]:[\\/]|[\\/]{2})/iu.test(value)) {
    return path.posix.normalize(value);
  }
  return normalizeWindowsPathForComparison(
    value.replace(/^([\\/]{2})\.(?=[\\/](?:[a-z]:|UNC)[\\/])/iu, "$1?"),
  );
}

type CodexRemoteWorkspacePathParams = {
  value: string;
  localWorkspaceRoot: string;
  remoteWorkspaceRoot?: string;
};

export function mapCodexAppServerRemoteWorkspacePath(
  params: CodexRemoteWorkspacePathParams,
): string {
  if (!params.remoteWorkspaceRoot) {
    return params.value;
  }
  const localRoot = normalizeWorkspaceMatchPath(params.localWorkspaceRoot);
  const remoteRoot = normalizeWorkspaceMatchPath(params.remoteWorkspaceRoot);
  const normalizedValue = normalizeWorkspaceMatchPath(params.value);
  if (!localRoot || !remoteRoot) {
    throw new Error("Codex remoteWorkspaceRoot requires non-empty workspace roots.");
  }
  if (normalizedValue === localRoot) {
    return remoteRoot;
  }
  const prefix = localRoot.endsWith("/") ? localRoot : `${localRoot}/`;
  if (!normalizedValue.startsWith(prefix)) {
    throw new Error(
      `Codex remoteWorkspaceRoot is configured but cwd ${params.value} is outside OpenClaw workspace root ${params.localWorkspaceRoot}; refusing to send a gateway-local cwd to the remote Codex app-server.`,
    );
  }
  const suffix = normalizedValue.slice(prefix.length);
  return `${remoteRoot}${remoteRoot.endsWith("/") ? "" : "/"}${suffix}`;
}

export function mapCodexAppServerLocalWorkspacePath(
  params: CodexRemoteWorkspacePathParams,
): string {
  if (!params.remoteWorkspaceRoot) {
    return params.value;
  }
  const localRoot = normalizeWorkspaceMatchPath(params.localWorkspaceRoot);
  const remoteRoot = normalizeWorkspaceMatchPath(params.remoteWorkspaceRoot);
  if (!localRoot || !remoteRoot) {
    throw new Error("Codex remoteWorkspaceRoot requires non-empty workspace roots.");
  }
  const normalizedValue = normalizeWorkspaceMatchPath(params.value);
  if (!normalizedValue || isCodexPassThroughMediaSource(normalizedValue)) {
    return params.value;
  }
  const usesWindowsPaths = /^[a-z]:\//iu.test(remoteRoot) || remoteRoot.startsWith("//");
  const matchValue = usesWindowsPaths ? normalizedValue.toLowerCase() : normalizedValue;
  const matchRoot = usesWindowsPaths ? remoteRoot.toLowerCase() : remoteRoot;
  if (matchValue === matchRoot) {
    return params.localWorkspaceRoot;
  }
  const prefix = matchRoot.endsWith("/") ? matchRoot : `${matchRoot}/`;
  const isRemoteWorkspacePath = matchValue.startsWith(prefix);
  if (!isRemoteWorkspacePath && isAbsoluteWorkspacePath(normalizedValue)) {
    throw new Error(
      `Codex remote workspace artifact ${params.value} is outside ${params.remoteWorkspaceRoot}.`,
    );
  }
  const suffix = isRemoteWorkspacePath ? normalizedValue.slice(prefix.length) : normalizedValue;
  const suffixSegments = suffix.split("/");
  if (suffixSegments.includes("..")) {
    throw new Error(
      `Codex remote workspace artifact ${params.value} must stay inside ${params.remoteWorkspaceRoot}.`,
    );
  }
  return path.join(
    params.localWorkspaceRoot,
    ...suffixSegments.filter((segment) => segment !== "."),
  );
}

function normalizeWorkspaceMatchPath(value: string): string {
  const normalized = value.replace(/\\/gu, "/");
  if (/^[a-z]:\/$/iu.test(normalized)) {
    return normalized;
  }
  return normalized.length > 1 ? normalized.replace(/[\\/]+$/u, "") : normalized;
}

export function isCodexPassThroughMediaSource(value: string): boolean {
  return /^(?:https?|mxc|buffer|media):\/\//iu.test(value) || /^data:/iu.test(value);
}

function isAbsoluteWorkspacePath(value: string): boolean {
  return value.startsWith("/") || /^[a-z][a-z0-9+.-]*:/iu.test(value);
}
