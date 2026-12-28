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
  return roots
    .toSorted(
      (a, b) =>
        remotePathDepth(b.remote) - remotePathDepth(a.remote) ||
        workspaceRootOwnerOrder(a.owner) - workspaceRootOwnerOrder(b.owner),
    )
    .find((root) => isOpenShellRemotePathInside(root.remote, candidate));
}

export function openShellPublicationPlan(params: {
  workspaceDir: string;
  agentWorkspaceDir: string;
  workspaceAccess: string;
  skillsWorkspaceDir?: string;
  remoteWorkspaceDir: string;
  remoteAgentWorkspaceDir: string;
}) {
  const roots: OpenShellWorkspaceRoot<string>[] = [
    { remote: params.remoteWorkspaceDir, owner: "workspace", value: params.workspaceDir },
  ];
  if (
    params.workspaceAccess !== "none" &&
    path.resolve(params.agentWorkspaceDir) !== path.resolve(params.workspaceDir)
  ) {
    roots.push({
      remote: params.remoteAgentWorkspaceDir,
      owner: "agent",
      value: params.agentWorkspaceDir,
    });
  }
  const workspaces = orderOpenShellWorkspaceRoots(roots).map(({ remote, owner, value: local }) => ({
    remote,
    owner,
    local,
  }));
  const skills =
    params.workspaceAccess === "rw" && params.skillsWorkspaceDir
      ? {
          remote: resolveRemoteMaterializedSkillsWorkspaceDir(params.remoteWorkspaceDir),
          local: params.skillsWorkspaceDir,
          owner: "workspace" as const,
        }
      : undefined;
  return { workspaces, skills };
}
