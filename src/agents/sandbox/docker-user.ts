import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import type { SandboxDockerConfig } from "./types.js";

export function sandboxDockerUserForWorkspaceOwner(
  backend: "docker" | "podman",
  { uid, gid }: Pick<Stats, "uid" | "gid">,
): string | undefined {
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid < 0 || gid < 0) {
    return undefined;
  }
  if (backend === "podman" && (uid === 0 || gid === 0)) {
    return undefined;
  }
  return `${uid}:${gid}`;
}

export async function resolveSandboxDockerUser(params: {
  backend: string;
  docker: SandboxDockerConfig;
  workspaceDir: string;
}): Promise<SandboxDockerConfig> {
  const configuredUser = params.docker.user?.trim();
  if (configuredUser) {
    return params.docker;
  }
  const backend = params.backend.trim().toLowerCase();
  if (backend !== "docker" && backend !== "podman") {
    return params.docker;
  }
  try {
    const user = sandboxDockerUserForWorkspaceOwner(backend, await fs.stat(params.workspaceDir));
    return user ? { ...params.docker, user } : params.docker;
  } catch {
    return params.docker;
  }
}
