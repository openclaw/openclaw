import path from "node:path";

const MATERIALIZED_SKILLS_REMOTE_PATH = ".openclaw/sandbox-skills";

export function resolveRemoteMaterializedSkillsWorkspaceDir(remoteWorkspaceDir: string): string {
  const root = remoteWorkspaceDir.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return path.posix.join(root, MATERIALIZED_SKILLS_REMOTE_PATH);
}

export function workspaceShadowPaths(
  root: string,
  laterRoots: ReadonlyArray<{ remote: string }>,
): string[] {
  const shadows = laterRoots
    .filter(({ remote }) => isOpenShellRemotePathInside(root, remote))
    .map(({ remote }) => path.posix.relative(root, remote))
    .filter(Boolean);
  if (path.sep === "\\" && shadows.some((shadow) => shadow.includes(path.sep))) {
    throw new Error(
      "OpenShell mirror cannot map a backslash in a nested sandbox root to a Windows workspace",
    );
  }
  return [...shadows, MATERIALIZED_SKILLS_REMOTE_PATH];
}

export type OpenShellWorkspaceRoot<T = unknown> = {
  remote: string;
  owner: "workspace" | "agent";
  value: T;
};

function remotePathDepth(remote: string): number {
  return remote.split("/").filter(Boolean).length;
}

function workspaceRootOwnerOrder(owner: OpenShellWorkspaceRoot["owner"]): number {
  return owner === "workspace" ? 0 : 1;
}

export function nestedWorkspacePaths(
  root: string,
  laterRoots: readonly { remote: string }[],
): string[] {
  return laterRoots
    .filter(({ remote }) => remote !== root && isOpenShellRemotePathInside(root, remote))
    .map(({ remote }) => path.posix.relative(root, remote));
}

export function isOpenShellRemotePathInside(root: string, candidate: string): boolean {
  const relative = path.posix.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith("../") && !path.posix.isAbsolute(relative))
  );
}

export function orderOpenShellWorkspaceRoots<T>(
  roots: readonly OpenShellWorkspaceRoot<T>[],
): OpenShellWorkspaceRoot<T>[] {
  // Outer roots publish first so a nested root can replace its full subtree.
  // Equal roots preserve the historical agent-root-last precedence.
  return roots.toSorted(
    (a, b) =>
      remotePathDepth(a.remote) - remotePathDepth(b.remote) ||
      workspaceRootOwnerOrder(a.owner) - workspaceRootOwnerOrder(b.owner),
  );
}

export function resolveOpenShellWorkspaceRoot<T>(
  roots: readonly OpenShellWorkspaceRoot<T>[],
  candidate: string,
): OpenShellWorkspaceRoot<T> | undefined {
  // The most-specific root owns nested paths. Exact ties retain the primary
  // workspace mapping used before agent roots became independently writable.
  return roots
    .toSorted(
      (a, b) =>
        remotePathDepth(b.remote) - remotePathDepth(a.remote) ||
        workspaceRootOwnerOrder(a.owner) - workspaceRootOwnerOrder(b.owner),
    )
    .find((root) => isOpenShellRemotePathInside(root.remote, candidate));
}
